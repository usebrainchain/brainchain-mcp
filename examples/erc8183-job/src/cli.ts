import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { isAddress, parseUnits, type Address, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

import { baseChain, type Chain } from "./chain.ts";
import { createJudge, type Judge } from "./judge.ts";
import * as steps from "./steps.ts";

export const USAGE = `npm run job -- <command> [options]

  terms                                             what BrainChain asks of a job, and whether it is judging them
  show <job>                                        where a job stands and who moves next

  open --provider <address> --brief <file> --hours <n>   client: open a job, with n hours to deliver
  price <job> --budget <USDC>                       provider: name the price
  fund <job> --max <USDC>                           client: put the price in escrow
  submit <job> --result <file>                      provider: submit the hash of the result
  judge <job> --result <file> [--ruling]            either: pay for BrainChain's decision and submit it
  appeal <job>                                      the losing side: appeal once, with a bond
  finalize <job>                                    anyone: settle a decided job once its window closes
  refund <job>                                      anyone: refund a job that expired undecided

Every command that sends something only simulates it until you add --send.

JOB_KEY_FILE    a file holding the acting wallet's private key, readable only by you
BASE_RPC_URL    a Base RPC, by default https://mainnet.base.org
JOB_STATE_DIR   where signed payments are kept, by default state in this folder`;

function readKey(env: Record<string, string | undefined>): { key: Hex; account: PrivateKeyAccount } | undefined {
  const file = env.JOB_KEY_FILE?.trim();
  if (!file) return undefined;
  if (process.platform !== "win32" && (statSync(file).mode & 0o077) !== 0) throw new Error(`JOB_KEY_FILE ${file} can be read by other accounts. Run chmod 600 on it.`);
  const text = readFileSync(file, "utf8").trim().replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(text)) throw new Error(`JOB_KEY_FILE ${file} does not hold a private key of 64 hex characters.`);
  const key: Hex = `0x${text}`;
  return { key, account: privateKeyToAccount(key) };
}

/** A file's exact text. A byte order mark stays, since the job holds the hash of every byte. */
function readText(file: string, key?: Hex): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
  } catch (error) {
    throw new Error((error as NodeJS.ErrnoException).code === "ENOENT" ? `There is no file ${file}.` : `${file} could not be read as UTF-8 text.`);
  }
  if (key && text.toLowerCase().includes(key.slice(2).toLowerCase())) throw new Error(`${file} holds this wallet's private key, so it was not used.`);
  return text;
}

function amount(text: string | undefined, name: string): bigint {
  if (!text || !/^\d{1,9}(\.\d{1,6})?$/.test(text)) throw new Error(`${name} takes an amount in USDC, such as ${name} 5 or ${name} 2.50.`);
  return parseUnits(text, 6);
}

export interface Parts {
  chain?: Chain;
  judge?: Judge;
  log?: (line: string) => void;
}

/** Runs one command. Throws a plain sentence when it cannot. */
export async function run(argv: string[], env: Record<string, string | undefined>, parts: Parts = {}): Promise<void> {
  const log = parts.log ?? console.log;
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      provider: { type: "string" },
      brief: { type: "string" },
      hours: { type: "string" },
      budget: { type: "string" },
      max: { type: "string" },
      result: { type: "string" },
      ruling: { type: "boolean", default: false },
      send: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, name, ...rest] = positionals;
  if (values.help || !command) return log(USAGE);
  if (rest.length) throw new Error(`Unexpected argument ${rest[0]}.`);

  const { key, account } = (command === "terms" || command === "show" ? undefined : readKey(env)) ?? {};
  const dir = env.JOB_STATE_DIR?.trim() || fileURLToPath(new URL("../state", import.meta.url));
  const context: steps.Context = {
    chain: parts.chain ?? baseChain(env.BASE_RPC_URL?.trim() || "https://mainnet.base.org", account),
    judge: parts.judge ?? createJudge({ dir, log, ...(account ? { account } : {}) }),
    live: values.send,
    log,
    ...(account ? { wallet: account.address } : {}),
  };
  const id = () => {
    if (!name || !/^[1-9]\d{0,29}$/.test(name)) throw new Error(`Name the job by its number: npm run job -- ${command} 12`);
    return BigInt(name);
  };
  const file = (option: "brief" | "result") => {
    const path = values[option];
    if (!path) throw new Error(`Name the ${option}'s file with --${option}.`);
    return readText(path, key);
  };

  switch (command) {
    case "terms":
      return steps.terms(context);
    case "show":
      return steps.show(context, id());
    case "open": {
      const hours = Number(values.hours);
      if (!(hours >= 1 && hours <= 720)) throw new Error("--hours is how long the provider has to deliver, from 1 to 720.");
      if (!values.provider || !isAddress(values.provider)) throw new Error("--provider is the provider's address.");
      await steps.open(context, { provider: values.provider as Address, brief: file("brief"), hours });
      return;
    }
    case "price":
      return steps.price(context, id(), amount(values.budget, "--budget"));
    case "fund":
      return steps.fund(context, id(), amount(values.max, "--max"));
    case "submit":
      return steps.submit(context, id(), file("result"));
    case "judge":
      await steps.judge(context, id(), file("result"), values.ruling);
      return;
    case "appeal":
      return steps.appeal(context, id());
    case "finalize":
      return steps.finalize(context, id());
    case "refund":
      return steps.refund(context, id());
    default:
      throw new Error(`There is no command ${command}. Run npm run job -- --help.`);
  }
}
