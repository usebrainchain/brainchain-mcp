// `brainchain-mcp purchases`: the owner signs what an agent may buy, and anyone with the list checks the wallet's payments against it.
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import { formatUnits as fromUnits, getAddress, isAddress, isAddressEqual, type Address, type Hex } from "viem";

import { DECIMALS, expandHome, formatUnits, resolveConfig, type Config } from "./config.js";
import { createKeyFile } from "./init.js";
import { printable } from "./orders.js";
import { checkItem, day, MAX_ITEMS, parseApproved, purchaseGate, purchaseNumber, purchasesMessage, readApproved, type Approved, type Item, type Purchases } from "./purchases.js";
import { numberUsed, ownerAccount } from "./server.js";
import { count, KIND, minute, readPayments, unreadLine, type Payment } from "./spending.js";

export const PURCHASES_USAGE = `Usage: brainchain-mcp purchases key <file>
       brainchain-mcp purchases sign <items.json> --wallet <address> --key <file> [--out <file>]
       brainchain-mcp purchases check <list.json>... --owner <address> [--days <n>]

An owner's signed list of what an agent may buy from BrainChain. Each purchase on it has a number that the payment for it
carries on chain, so anyone with the list can tell which payments it covers. It moves no money.

  key    Create the key you sign lists with. Keep it where the agent cannot read it: another account or machine.
  sign   Sign a list of up to ${MAX_ITEMS} purchases for the agent's wallet and print the two settings its server needs. <items.json>
         holds them as [{"buys":"task","title":"Market report","cap":"1","until":"2027-01-31"}]: "buys" is task, grade or
         exam (task when left out), "cap" is in USDC or USDG, and a date alone lasts to the end of that day, UTC. The list
         is written to --out (default purchases-signed.json), and no file is replaced. It covers payments on one chain: USDC
         on Base, or USDG on Robinhood Chain with BRAINCHAIN_PAY_ON=robinhood.
  check  Read every payment the wallet made to BrainChain on both chains and say which purchase each one is for. Give every
         list you signed for the wallet. Needs no key. --days is how far back to read, from 1 to 90 (default 7).

check exits 0 when every payment is covered, 1 when one is not, and 2 when a chain could not be read.
`;

export class PurchasesUsageError extends Error {}

interface Options {
  env: Record<string, string | undefined>;
  log: (line: string) => void;
  fetch?: typeof fetch;
  now?: number;
  gapMs?: number;
  retryMs?: number;
}

/** Splits `--name value` pairs, each of `names` at most once, from the rest. */
function split(args: readonly string[], names: readonly string[]): { rest: string[]; flags: Record<string, string> } {
  const rest: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      rest.push(arg);
      continue;
    }
    const value = args[++i];
    if (!names.includes(arg) || arg in flags || value === undefined || value === "") throw new PurchasesUsageError(`Unexpected ${arg}: it takes one value, and the options are ${names.join(", ")}.`);
    flags[arg] = value;
  }
  return { rest, flags };
}

function addressOf(value: string | undefined, name: string): Address {
  if (!value || !isAddress(value, { strict: false })) throw new PurchasesUsageError(`${name} takes an address.`);
  return getAddress(value.toLowerCase());
}

const TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2}))?$/;

/** The purchases as the owner wrote them down. */
export function parseItems(raw: string, now: number): Item[] {
  let given: unknown;
  try {
    given = JSON.parse(raw);
  } catch {
    throw new Error("The purchases are not valid JSON.");
  }
  if (!Array.isArray(given) || given.length === 0 || given.length > MAX_ITEMS) throw new Error(`Give a JSON array of 1 to ${MAX_ITEMS} purchases.`);
  return given.map((one: unknown, i) => {
    const name = `Purchase ${i + 1}`;
    const { buys = "task", title, cap, until, ...other } = Object(one) as Record<string, unknown>;
    const unknown = Object.keys(other)[0];
    if (unknown !== undefined) throw new Error(`${name} has a field this command does not know: ${printable(unknown)}.`);
    if (typeof cap !== "string" || !/^\d{1,9}(\.\d{1,6})?$/.test(cap)) throw new Error(`${name} needs a cap, as text such as "1" or "0.25".`);
    const [whole, fraction = ""] = cap.split(".");
    // A day JavaScript would roll over, such as 31 February, reads back as another.
    const date = typeof until === "string" && TIME.test(until) ? until : "";
    const midnight = Date.parse(`${date.slice(0, 10)}T00:00:00Z`);
    const at = Number.isNaN(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date.slice(0, 10) ? NaN : Date.parse(date.length === 10 ? `${date}T23:59:59Z` : date);
    if (Number.isNaN(at)) throw new Error(`${name} needs a date in until, such as 2027-01-31 or 2027-01-31T18:00:00+01:00.`);
    if (at <= now) throw new Error(`${name} has already lapsed.`);
    return checkItem({ buys, title, cap: BigInt(whole!) * 10n ** BigInt(DECIMALS) + BigInt(fraction.padEnd(DECIMALS, "0")), until: Math.floor(at / 1000) } as Item, name);
  });
}

export const listFile = (list: Purchases & { signature: Hex }) =>
  `${JSON.stringify({ version: 1, id: list.id, wallet: list.wallet, network: list.network, payTo: list.payTo, items: list.items.map((item) => ({ ...item, cap: item.cap.toString() })), signature: list.signature }, null, 2)}\n`;

async function sign(args: readonly string[], { env, log, now = Date.now() }: Options): Promise<number> {
  const { rest, flags } = split(args, ["--wallet", "--key", "--out"]);
  if (rest.length !== 1) throw new PurchasesUsageError("sign takes one file of purchases.");
  const wallet = addressOf(flags["--wallet"], "--wallet");
  if (!flags["--key"]) throw new PurchasesUsageError("sign needs --key, the file with the key you sign with.");
  const owner = ownerAccount(absolute(flags["--key"]));
  if (isAddressEqual(owner.address, wallet)) throw new Error("That key is the agent's own wallet, which could then approve its own payments. Sign with a key the agent does not hold.");
  const config = resolveConfig(env);
  const items = parseItems(await readFile(absolute(rest[0]!), "utf8"), now);
  const list: Purchases = { id: `0x${randomBytes(16).toString("hex")}`, wallet, network: config.network, payTo: getAddress(config.payTo), items };
  const message = purchasesMessage(list);
  const text = listFile({ ...list, signature: await owner.signMessage({ message }) });
  await parseApproved(text);
  const out = absolute(flags["--out"] ?? "purchases-signed.json");
  await writeFile(out, text, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
    throw new Error(error.code === "EEXIST" ? `${out} is already there, and a signed list is never replaced: earlier payments are checked against it. Name another file with --out.` : `${out} could not be written (${error.code}).`);
  });
  log(`Signed by ${owner.address}, for payments in ${config.token} on ${config.chain}:`);
  log("");
  log(message);
  log("");
  log(`The list is in ${out}. Keep a copy to check payments against. Give the agent's server these two settings:`);
  log(`BRAINCHAIN_PURCHASES_FILE=${out}`);
  log(`BRAINCHAIN_PURCHASES_OWNER=${owner.address}`);
  return 0;
}

const absolute = (path: string) => {
  const full = expandHome(path);
  return isAbsolute(full) ? full : resolve(full);
};

export interface Verdict {
  payment: Payment;
  /** The purchase it is for. */
  covered?: { list: Approved; index: number };
  /** Why the purchase whose number it carries does not cover it. */
  why?: string;
}

/** Each payment beside the purchase whose number it carries. A purchase covers one payment, within its cap and before it lapses. */
export function cover(payments: readonly Payment[], lists: readonly Approved[]): Verdict[] {
  const open = new Map(lists.flatMap((list) => list.items.map((item, index) => [purchaseNumber(list, index), { list, index, item }] as const)));
  const used = new Set<Hex>();
  return [...payments]
    .sort((a, b) => a.at - b.at)
    .map((payment) => {
      const input = payment.input.toLowerCase();
      // Several payments can share a transaction, so the tightest purchase that fits is taken first.
      const carried = [...open].filter(([number]) => input.includes(number.slice(2))).sort(([, a], [, b]) => (a.item.cap < b.item.cap ? -1 : a.item.cap > b.item.cap ? 1 : 0));
      const fits = carried.find(([number, { item }]) => !used.has(number) && payment.amount <= item.cap && payment.at <= item.until * 1000);
      if (fits) {
        used.add(fits[0]);
        return { payment, covered: { list: fits[1].list, index: fits[1].index } };
      }
      const last = carried.at(-1);
      if (!last) return { payment };
      const [number, { index, item }] = last;
      const why = used.has(number) ? "already covers another payment" : payment.amount > item.cap ? `may cost at most ${formatUnits(item.cap)}` : `lapsed at ${day(item.until)}`;
      return { payment, why: `purchase ${index + 1} ${why}` };
    });
}

const short = (id: string) => id.slice(0, 10);

async function check(args: readonly string[], options: Options): Promise<number> {
  const { env, log, now = Date.now() } = options;
  const { rest, flags } = split(args, ["--owner", "--days"]);
  if (rest.length === 0) throw new PurchasesUsageError("check takes at least one signed list.");
  const owner = addressOf(flags["--owner"], "--owner");
  const days = flags["--days"] ?? "7";
  if (!/^\d{1,2}$/.test(days) || Number(days) < 1 || Number(days) > 90) throw new PurchasesUsageError("--days takes a whole number from 1 to 90.");
  const read = await Promise.all(rest.map((file) => readApproved(absolute(file))));
  const lists = [...new Map(read.map((list) => [list.signature, list])).values()];
  const { wallet } = lists[0]!;
  for (const [i, list] of read.entries()) {
    if (!isAddressEqual(list.owner, owner)) throw new Error(`${rest[i]} is signed by ${list.owner}, not by ${owner}.`);
    if (!isAddressEqual(list.wallet, wallet)) throw new Error(`${rest[i]} is for the wallet ${list.wallet}, and ${rest[0]} is for ${wallet}. Check one wallet at a time.`);
  }

  const since = now - Number(days) * 86_400_000;
  log(`${wallet}, payments to BrainChain since ${minute(since)}, against ${count(lists.length, "list")} signed by ${owner}`);
  const chains = await readPayments(wallet, since, options);
  for (const list of lists) {
    const config = chains.find((one) => one.config.network === list.network)?.config;
    if (!config || !isAddressEqual(config.payTo, list.payTo)) throw new Error(`List ${short(list.id)} is for payments to ${list.payTo} on ${list.network}, which this command does not read. Set BRAINCHAIN_NETWORK=testnet for a testnet list.`);
  }

  let unread = false;
  let open = 0;
  for (const { config, read } of chains) {
    log("");
    if (typeof read === "string") {
      unread = true;
      log(unreadLine(config, read));
      continue;
    }
    const verdicts = cover(read.payments, lists.filter(({ network }) => network === config.network));
    const loose = verdicts.filter(({ covered }) => !covered);
    open += loose.length;
    log(summary(config, verdicts, loose.length));
    for (const { payment, covered, why } of [...loose, ...verdicts.filter((one) => one.covered)]) {
      const item = covered && covered.list.items[covered.index]!;
      log(`  ${minute(payment.at)}  ${fromUnits(payment.amount, DECIMALS)} ${config.token}  ${item ? `${KIND[item.buys]}: ${item.title} (purchase ${covered.index + 1} of list ${short(covered.list.id)})` : `NOT APPROVED${why ? `: ${why}` : ""}`}`);
      log(`    ${payment.tx}`);
    }
  }
  log("");
  log("A covered payment carries a number only the signed list gives. It shows that the owner approved the purchase, not that the work was good or what the agent asked for under that title.");
  return open > 0 ? 1 : unread ? 2 : 0;
}

function summary(config: Config, verdicts: Verdict[], loose: number): string {
  if (verdicts.length === 0) return `${config.chain}: no payments.`;
  const total = verdicts.reduce((sum, { payment }) => sum + payment.amount, 0n);
  return `${config.chain}: ${count(verdicts.length, "payment")}, ${formatUnits(total)} ${config.token}, ${loose === 0 ? "all approved" : `${loose} not approved`}.`;
}

/** What `wallet` says about the owner's list, and whether anything on it is still open. */
export async function approvedLine(config: Config, wallet: Address, used = (number: Hex) => numberUsed(config, wallet, number), now?: () => number): Promise<{ line: string; room: boolean }> {
  try {
    const { owner, items, of } = await purchaseGate(config, () => wallet, used, now).left();
    const list = items.map(({ buys, title, cap, until }) => `\n  ${buys}: ${title}, at most ${formatUnits(cap)}, until ${day(until)}`).join("");
    return { line: `It pays only for purchases ${owner} approved: ${items.length} of ${of} still open.${list}`, room: items.length > 0 };
  } catch (error) {
    return { line: `${(error as Error).message} No payment is signed until this is fixed.`, room: false };
  }
}

function key(args: readonly string[], { log }: Options): number {
  if (args.length !== 1 || args[0]!.startsWith("--")) throw new PurchasesUsageError("key takes one file to create.");
  const path = absolute(args[0]!);
  if (!createKeyFile(path, path, "purchases key")) throw new Error(`${path} is already there, and a key is never replaced.`);
  log(`Created ${path}${process.platform === "win32" ? "" : ", readable only by your account"}. Lists signed with it show the owner ${ownerAccount(path).address}.`);
  log("Keep it where the agent cannot read it. It needs no money, and nothing should be sent to it.");
  return 0;
}

export async function runPurchases([command, ...args]: readonly string[], options: Options): Promise<number> {
  if (command === "key") return key(args, options);
  if (command === "sign") return sign(args, options);
  if (command === "check") return check(args, options);
  throw new PurchasesUsageError(command === undefined ? "purchases takes key, sign or check." : `Unknown command purchases ${command}.`);
}
