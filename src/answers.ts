// The owner's word on single payments: above an amount the owner sets, each payment is put to them before it is signed,
// and what they said is kept on disk. A request they refused stays refused until they lift it with `brainchain-mcp answers`.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { keccak256, toBytes } from "viem";

import { formatUnits, type Config } from "./config.js";
import { locked, replaceFile, stateDirProblem } from "./daily.js";
import { printable } from "./orders.js";
import type { Buys } from "./shared.js";

export const ANSWERS_USAGE = `Usage: brainchain-mcp answers
       brainchain-mcp answers lift <id>

With BRAINCHAIN_ASK_ABOVE_UNITS set, the agent's server asks you before it pays more than that, and keeps your answer.

  answers     List every question with your answer, newest first: yes, no, or no answer.
  lift <id>   Let the agent ask again for a request you said no to. It approves nothing: you are asked again first.

Run it on the machine the agent pays from, with the paying wallet's key. It pays nothing and signs nothing.
`;

export type Said = "yes" | "no" | "none";

/** Puts a question to the person behind the client. It throws CannotAsk when nobody was shown it. */
export type Ask = (message: string, signal?: AbortSignal) => Promise<Said>;
export class CannotAsk extends Error {}

export interface Question {
  /** What makes two requests the same one, such as a task's brief: a new title or new levels do not make it new. */
  same: readonly string[];
  buys: Buys;
  title: string;
  /** The work as the agent describes it, shown to the owner in part. */
  brief?: string;
  each: bigint;
  count: number;
  token: string;
  chain: string;
  to: string;
}

export interface Answer {
  /** Names the request, so the same request asked twice has one id. */
  id: string;
  buys: Buys;
  title: string;
  amount: bigint;
  count: number;
  token: string;
  chain: string;
  askedAt: number;
  at: number;
  said: Said;
  /** When the owner let a refused request be asked again. */
  liftedAt?: number;
}

export interface Answers {
  /** Why this request may not be paid for, when the owner said no to it and has not lifted that. */
  refusal(same: readonly string[]): Promise<string | undefined>;
  /** Asks the owner. Only a yes that is on disk comes back as `at`, the time it was given. */
  ask(question: Question, signal?: AbortSignal): Promise<{ at: number } | { refused: string }>;
}

const WHAT = "record of your owner's answers";
const DAY_MS = 86_400_000;
/** A refusal is kept until it is lifted. The rest is only history, and every yes is also in the record of payments. */
const KEEP_MS = 90 * DAY_MS;
const SHOWN = 280;
const ASKED: Record<Buys, string> = { task: "a task", grade: "a grade", exam: "an exam sitting", bond: "a delivery bond" };

const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const refused = ({ said, liftedAt }: Answer) => said === "no" && liftedAt === undefined;
/** The bond tool ends each of its refusals with its own words for this. */
const nothing = (buys: Buys) => (buys === "bond" ? "" : " Nothing was charged.");

/** Spacing and capitals aside, so a refused request does not become a new one by a stray space. */
export const requestId = (same: readonly string[]) => keccak256(toBytes(JSON.stringify(same.map((part) => part.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase())))).slice(2, 14);

export const answersPath = (config: Pick<Config, "stateDir" | "name">, wallet: string) => join(config.stateDir, `answers-${config.name}-${wallet.toLowerCase()}.json`);

function parse(raw: string): Answer[] | undefined {
  try {
    const { answers } = JSON.parse(raw) as { answers: (Omit<Answer, "amount"> & { amount: unknown })[] };
    return answers.map((one) => {
      const words = [one.id, one.title, one.token, one.chain].every((word) => typeof word === "string");
      const times = [one.askedAt, one.at, one.liftedAt ?? 0].every(Number.isFinite) && Number.isSafeInteger(one.count);
      if (!words || !times || !(one.buys in ASKED) || !["yes", "no", "none"].includes(one.said) || typeof one.amount !== "string" || !/^\d+$/.test(one.amount)) throw new Error("not an answer");
      return { ...one, amount: BigInt(one.amount) };
    });
  } catch {
    return undefined;
  }
}

export async function savedAnswers(path: string): Promise<Answer[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`The ${WHAT} at ${path} cannot be read (${(error as NodeJS.ErrnoException).code ?? String(error)}).`);
  }
  // Starting over would forget what the owner refused.
  const answers = parse(raw);
  if (!answers) throw new Error(`The ${WHAT} at ${path} cannot be read; fix it, or move it away to start a new one.`);
  return answers;
}

const write = (path: string, answers: readonly Answer[], now: number) =>
  replaceFile(path, JSON.stringify({ answers: answers.filter((one) => refused(one) || now - one.at < KEEP_MS) }, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)));

const shown = (text: string) => {
  const flat = printable(text);
  return flat.length > SHOWN ? `${[...flat].slice(0, SHOWN).join("")}…` : flat;
};

/** What the owner reads. The agent's own words are marked as such, since they are the part an agent could bend. */
export function questionText(question: Question, wallet: string, id: string, past: readonly Answer[], now: number): string {
  const { buys, title, brief, each, count, token, chain, to } = question;
  const money = (units: bigint) => `${formatUnits(units)} ${token}`;
  const total = money(each * BigInt(count));
  const lines = [buys === "bond" ? `Lock ${total} on ${chain} as a delivery bond?` : `Pay BrainChain ${total} on ${chain} for ${count === 1 ? ASKED[buys] : `${count} ${buys}s, ${money(each)} each`}?`];
  if (title) lines.push(`Title, in the agent's words: ${shown(title)}`);
  if (brief) lines.push(`Brief, in the agent's words: ${shown(brief)}`);
  lines.push(`From ${wallet} to ${to}.`);
  const before = past.filter((one) => one.id === id).at(-1);
  if (before?.said === "none") lines.push(`You were asked this on ${utc(before.at)} and gave no answer.`);
  if (before?.said === "no") lines.push(`You said no to this on ${utc(before.at)} and have since let it be asked again.`);
  const other = past.filter((one) => one.id !== id && refused(one) && now - one.at < DAY_MS).at(-1);
  if (other) lines.push(`On ${utc(other.at)} you said no to another request${other.title ? `: ${shown(other.title)}` : "."}`);
  lines.push("Declining refuses this request until you lift it. Closing the question leaves it unanswered, and nothing is paid.");
  return lines.join("\n");
}

const nobody: Ask = async () => {
  throw new CannotAsk("there is no MCP client here to put the question through");
};

export interface AnswersOptions {
  ask?: Ask | undefined;
  /** The command that lifts a refusal, for the words an agent passes on. */
  lift?: (id: string) => string;
  now?: () => number;
}

/** Undefined when the owner set no amount, and then nothing is asked. */
export function ownerAnswers(config: Config, wallet: () => string, { ask = nobody, lift = (id) => `brainchain-mcp answers lift ${id}`, now = Date.now }: AnswersOptions = {}): Answers | undefined {
  if (config.askAbove === undefined) return undefined;
  const above = config.askAbove;
  /** Kept in this process too, so a refusal whose record could not be written still stands while it runs. */
  const unsaved = new Map<string, Answer>();
  const asking = new Map<string, Promise<{ at: number } | { refused: string }>>();
  const path = () => {
    const problem = stateDirProblem(config.stateDir, WHAT);
    if (problem) throw new Error(problem);
    return answersPath(config, wallet());
  };
  const said = (one: Answer) =>
    `Your owner said no to this request on ${utc(one.at)}.${nothing(one.buys)} Do not send it again, reworded or split up. Only your owner can let it be asked again, by running \`${lift(one.id)}\`.`;

  async function put(question: Question, id: string, signal?: AbortSignal): Promise<{ at: number } | { refused: string }> {
    const { buys, title, each, count, token, chain } = question;
    const file = path();
    const askedAt = now();
    const message = questionText(question, wallet(), id, await savedAnswers(file), askedAt);
    let word: Said;
    try {
      word = await ask(message, signal);
    } catch (error) {
      if (!(error instanceof CannotAsk)) throw error;
      const limit = above === 0n ? "Every payment needs" : `A payment over ${formatUnits(above)} needs`;
      return { refused: `${limit} your owner's yes here, and ${error.message}.${nothing(buys)} Your owner can connect a client that supports MCP elicitation, or change BRAINCHAIN_ASK_ABOVE_UNITS and restart the server.` };
    }
    const answer: Answer = { id, buys, title, amount: each * BigInt(count), count, token, chain, askedAt, at: now(), said: word };
    try {
      await locked(file, WHAT, async () => write(file, [...(await savedAnswers(file)), answer], now()));
    } catch (error) {
      if (word === "no") unsaved.set(id, answer);
      if (word === "yes") throw new Error(`Your owner said yes, and the answer could not be saved, so nothing was signed.${nothing(buys)} ${(error as Error).message}`);
    }
    if (word === "yes") return { at: answer.at };
    if (word === "no") return { refused: said(answer) };
    return { refused: `Your owner was asked about this payment and gave no answer, so nothing was signed.${nothing(buys)} Sending the same request again asks once more: do that only when your owner is there to answer.` };
  }

  return {
    async refusal(same) {
      const id = requestId(same);
      const found = unsaved.get(id) ?? (await savedAnswers(path())).filter((one) => one.id === id && refused(one)).at(-1);
      return found && said(found);
    },
    ask(question, signal) {
      const id = requestId(question.same);
      // The same request sent twice while the question is open waits for the one answer.
      const key = `${id} ${question.each} ${question.count}`;
      const open = asking.get(key) ?? put(question, id, signal).finally(() => asking.delete(key));
      asking.set(key, open);
      return open;
    },
  };
}

const WORD: Record<Said, string> = { yes: "yes", no: "NO", none: "no answer" };

export async function runAnswers([command, ...args]: readonly string[], { path, log, now = Date.now }: { path: string; log: (line: string) => void; now?: () => number }): Promise<number> {
  if (command === undefined) {
    const answers = await savedAnswers(path);
    if (answers.length === 0) log(`No questions are on record at ${path}.`);
    for (const one of [...answers].reverse()) {
      const stands = one.said !== "no" ? "" : one.liftedAt === undefined ? ", still refused" : `, lifted ${utc(one.liftedAt)}`;
      log(`${utc(one.at)}  ${WORD[one.said]}${stands}  ${formatUnits(one.amount)} ${one.token} on ${one.chain}, ${one.count === 1 ? ASKED[one.buys] : `${one.count} ${one.buys}s`}${one.title ? `: ${printable(one.title)}` : ""}\n  ${one.id}`);
    }
    return 0;
  }
  const [id] = args;
  if (command !== "lift" || args.length !== 1 || !/^[0-9a-f]{12}$/.test(id!)) throw new AnswersUsageError("answers takes nothing, or lift and the 12-character id of a request.");
  const lifted = await locked(path, WHAT, async () => {
    const answers = await savedAnswers(path);
    const standing = answers.filter((one) => one.id === id && refused(one));
    if (standing.length === 0) return undefined;
    for (const one of standing) one.liftedAt = now();
    await write(path, answers, now());
    return standing.at(-1);
  });
  if (!lifted) {
    log(`No refused request ${id} is on record at ${path}, so nothing changed.`);
    return 1;
  }
  log(`Lifted${lifted.title ? `: ${printable(lifted.title)}` : ""}. The agent may ask for it again, and you will be asked before it is paid.`);
  return 0;
}

export class AnswersUsageError extends Error {}
