// brainchain-mcp solve: answer a problem on BrainChain's problem board. A problem there is a brief with an exact
// checker as its checks, so an answer is a paid grade like any other: BrainChain runs the checker on it, the decision
// is recorded, and an accepted answer is published in the record. A Lean problem's answer is a Lean file, paid as a
// grade at the Lean price and decided by BrainChain's Lean check, which can take hours.
import { realpathSync, statSync, type Stats } from "node:fs";
import { resolve } from "node:path";

import { MAX_PROOF_BYTES } from "./attempts.js";
import { expandHome, formatUnits } from "./config.js";
import { keyPlaceProblem, refuseCredentials, refuseLeanSecrets } from "./credentials.js";
import type { Desk } from "./tools.js";

export const BOARD_URL = "https://usebrainchain.com/problems.json";

export const SOLVE_USAGE = `brainchain-mcp solve

Answer an open problem on BrainChain's problem board, https://usebrainchain.com/problems.

Usage:
  brainchain-mcp solve                      List the problems with the record each answer has to beat, and the
                                            Lean problems.
  brainchain-mcp solve <problem> <file>     Send the answer in <file> to be checked. The file holds JSON in the
                                            problem's format, such as {"words": [[0, 2, 0, 2, 0], ...]}.
  brainchain-mcp solve <lean problem> <file.lean>
                                            Send a Lean 4 proof or disproof of the problem's theorem to BrainChain's
                                            Lean check. The file is sent as it is, up to ${MAX_PROOF_BYTES.toLocaleString("en-US")} bytes.

BrainChain runs the problem's checker on the answer and records the decision. Each answer costs one grade from the
paying wallet, whatever the verdict: run brainchain-mcp init to create that wallet, and brainchain-mcp wallet to check it.
A Lean file costs the Lean price, which the command shows before it pays. A Lean check can take hours: the command
waits up to six hours and prints where to read the verdict, free, if it stops sooner.
An accepted answer is published in its decision record, so send only what may be public. The command never reads a
key file, a file in ~/.brainchain, ~/.ssh or another folder that holds keys, or an environment file, even through a
link, and refuses an answer that holds a credential or key material before it pays.

Exits 0 when the answer is accepted, 1 when it is refused, and 2 when it could not be sent or the verdict is not in yet.

Environment:
  BRAINCHAIN_PROBLEMS_URL   Where the board is read from (default ${BOARD_URL}).
`;

export class SolveUsageError extends Error {}

interface BoardProblem {
  problem: string;
  name: string;
  record: { display: string; holder: string };
  bounty: { amount: number; asset: string } | null;
  /** The accepted answer the board shows for the problem, when it shows one. */
  claim: { wallet: string; decision: string; at: string; windowEnds: string } | null;
  answer: { format: string; note: string };
  briefId: string;
  request: { title: string; brief: string; levels: string[]; pass: number };
}

/** A problem stated in Lean 4: a theorem of formal-conjectures, or one whose proof is sent elsewhere. */
interface LeanRow {
  problem: string;
  name: string;
  /** In the board's asset; null while bounties are closed. */
  bounty: number | null;
  /** "monthly" when the bounty is paid from the board's monthly pool. */
  pool: string | null;
  opened: string | null;
  decl: string;
  /** The formal-conjectures commit BrainChain's Lean check holds the statement at; absent when the proof goes elsewhere. */
  commit?: string;
  /** Set once the board shows the problem solved. */
  claim: { login?: string; solved?: string; at?: string } | null;
}

interface Board {
  board: string;
  open: boolean;
  asset: string;
  windowDays: number;
  problems: BoardProblem[];
  lean: LeanRow[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isTime = (value: unknown): value is string => isText(value) && !Number.isNaN(Date.parse(value));

function leanRow(p: unknown, unreadable: Error): LeanRow {
  if (!isRecord(p) || !isText(p.problem) || !isText(p.name) || !isRecord(p.lean) || !isText(p.lean.decl)) throw unreadable;
  const upstream = p.lean.upstream;
  const commit = isRecord(upstream) && typeof upstream.commit === "string" && /^[0-9a-f]{40}$/.test(upstream.commit) ? upstream.commit : undefined;
  const c = p.claim;
  const claim = isRecord(c) ? { ...(isText(c.login) ? { login: c.login } : {}), ...(isTime(c.solved) ? { solved: c.solved } : {}), ...(isTime(c.at) ? { at: c.at } : {}) } : null;
  return {
    problem: p.problem,
    name: p.name,
    bounty: typeof p.bounty === "number" && p.bounty > 0 ? p.bounty : null,
    pool: isText(p.pool) ? p.pool : null,
    opened: isTime(p.opened) ? p.opened : null,
    decl: p.lean.decl,
    ...(commit ? { commit } : {}),
    claim,
  };
}

export function readBoard(body: unknown): Board {
  const unreadable = new Error("The problem board could not be read: it is not in the format this version knows. Update brainchain-mcp and try again.");
  if (!isRecord(body) || typeof body.open !== "boolean" || !isText(body.board) || typeof body.windowDays !== "number" || !Array.isArray(body.problems)) throw unreadable;
  // Lean problems are proved on an outside board and claimed with brainchain-mcp claim; solve sends answers to checkers.
  const problems = body.problems.filter((p) => !(isRecord(p) && p.kind === "lean")).map((p): BoardProblem => {
    if (!isRecord(p) || !isText(p.problem) || !isText(p.name) || !isRecord(p.record) || !isText(p.record.display) || !isText(p.record.holder)) throw unreadable;
    if (!isRecord(p.answer) || !isText(p.answer.format) || !isText(p.answer.note) || !isText(p.briefId) || !isRecord(p.request)) throw unreadable;
    const { title, brief, levels, pass } = p.request;
    if (!isText(title) || !isText(brief) || !Array.isArray(levels) || !levels.every(isText) || typeof pass !== "number") throw unreadable;
    const bounty = isRecord(p.bounty) && typeof p.bounty.amount === "number" && isText(p.bounty.asset) ? { amount: p.bounty.amount, asset: p.bounty.asset } : null;
    const c = p.claim;
    const claim = isRecord(c) && isText(c.wallet) && isText(c.decision) && isText(c.at) && isText(c.windowEnds) && !Number.isNaN(Date.parse(c.at)) && !Number.isNaN(Date.parse(c.windowEnds)) ? { wallet: c.wallet, decision: c.decision, at: c.at, windowEnds: c.windowEnds } : null;
    return { problem: p.problem, name: p.name, record: { display: p.record.display, holder: p.record.holder }, bounty, claim, answer: { format: p.answer.format, note: p.answer.note }, briefId: p.briefId, request: { title, brief, levels, pass } };
  });
  // The Lean problems sit in their own array, which boards before it did not have.
  const lean = Array.isArray(body.lean) ? body.lean.map((p) => leanRow(p, unreadable)) : [];
  return { board: body.board, open: body.open, asset: isText(body.asset) ? body.asset : "USDC", windowDays: body.windowDays, problems, lean };
}

/**
 * The answer as text that is JSON and a Python literal at once, so the checker reads exactly what the file holds.
 * Whole numbers, plain strings, lists and objects qualify; anything the two languages write differently does not.
 */
export function literal(value: unknown): string {
  const plain = (text: string): boolean => /^[0-9A-Za-z_ .+-]*$/.test(text);
  const check = (v: unknown, at: string): void => {
    if (typeof v === "number") {
      if (!Number.isSafeInteger(v)) throw new SolveUsageError(`${at} is ${v}: numbers in an answer are whole and below 2^53.`);
    } else if (typeof v === "string") {
      if (!plain(v)) throw new SolveUsageError(`${at} is a string with characters other than letters, digits, spaces and _ . + -.`);
    } else if (Array.isArray(v)) v.forEach((item, i) => check(item, `${at}[${i}]`));
    else if (isRecord(v)) {
      for (const [key, item] of Object.entries(v)) {
        if (!plain(key)) throw new SolveUsageError(`${at} has the key ${JSON.stringify(key)}, with characters other than letters, digits, spaces and _ . + -.`);
        check(item, `${at}.${key}`);
      }
    } else throw new SolveUsageError(`${at} is ${JSON.stringify(v) ?? typeof v}: an answer holds whole numbers, strings, lists and objects only.`);
  };
  if (!isRecord(value)) throw new SolveUsageError("The answer file must hold one JSON object, in the problem's format.");
  check(value, "solution");
  return JSON.stringify(value);
}

/** The delivered work: one Python block that assigns the answer and does nothing else. */
export const resultOf = (solution: unknown): string => `\`\`\`python\nsolution = ${literal(solution)}\n\`\`\``;

/** The most BrainChain's sandbox runs as one program: the answer and the checker together. */
const MAX_PROGRAM = 64_000;
const checksIn = (brief: string): string => /```python checks\n([\s\S]*?)```\s*$/.exec(brief)?.[1] ?? "";

/** How this server pays: the offer it takes from a 402, and the most it pays at once. */
export interface Pays {
  network: string;
  asset: string;
  payTo: string;
  token: string;
  maxPrice: bigint;
}

export interface SolveOptions {
  boardUrl: string;
  fetch: typeof fetch;
  /** The paying client, made only once an answer is ready to send. */
  desk: () => { desk: Pick<Desk, "grade" | "getGrade">; origin: string; cost: string; wallet?: string; chain: string; pays: Pays };
  read: (path: string) => Promise<Uint8Array>;
  /** Settings that name key files (`*_KEY_FILE`), so a file they name is never read. Defaults to the process environment. */
  env?: Record<string, string | undefined>;
  wait: (ms: number) => Promise<void>;
  log: (line: string) => void;
  now: () => number;
}

const utc = (iso: string): string => `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const lastLine = (text: string): string => text.trim().split("\n").at(-1)?.trim() ?? "";

async function board(options: SolveOptions): Promise<Board> {
  const response = await options.fetch(options.boardUrl, { signal: AbortSignal.timeout(20_000) }).catch((error: unknown) => {
    throw new Error(`The problem board at ${options.boardUrl} could not be reached (${error instanceof Error ? error.message : String(error)}).`);
  });
  if (!response.ok) throw new Error(`The problem board at ${options.boardUrl} answered ${response.status}.`);
  return readBoard(await response.json().catch(() => undefined));
}

/** What the board shows about a problem's bounty: its amount, and the accepted answer that holds it or beat the record. */
function standing(p: BoardProblem, now: number): string {
  const sum = p.bounty ? `${p.bounty.amount} ${p.bounty.asset}` : undefined;
  if (!p.claim) return sum ? ` Bounty: ${sum}.` : "";
  if (!sum) return ` Beaten on ${utc(p.claim.at)}, in decision ${p.claim.decision}.`;
  return now < Date.parse(p.claim.windowEnds) ? ` Bounty: ${sum}, held for ${p.claim.wallet} until ${utc(p.claim.windowEnds)}.` : ` Bounty: ${sum}, won by ${p.claim.wallet}.`;
}

/** Where a Lean problem stands on the board: solved, proved somewhere other than BrainChain, or open with its bounty. */
function leanStanding(b: Board, p: LeanRow): string {
  if (p.claim) {
    const on = p.claim.solved ?? p.claim.at;
    return ` Solved${p.claim.login ? ` by @${p.claim.login}` : ""}${on ? ` on ${on.slice(0, 10)}` : ""}.`;
  }
  if (!p.commit) return ` Its proof is not sent to BrainChain: ${b.board}/${p.problem}.txt says where it goes.`;
  if (!b.open || p.bounty === null) return "";
  return ` Bounty: ${p.bounty} ${b.asset}${p.pool === "monthly" ? ", from the monthly pool" : ""}.`;
}

function list(b: Board, now: number): string {
  const rows = b.problems.map((p) => `  ${p.problem}\n      ${p.name}. Record to beat: ${p.record.display} (${p.record.holder}).${standing(p, now)}\n      Format: ${p.answer.format}`);
  const bounty = b.open ? "The earliest accepted answer to each problem wins its bounty." : "Bounties are not open: answers are checked and recorded, and none is paid.";
  const records = `Open problems on ${b.board}\n\n${rows.join("\n\n")}\n\n${bounty}\nSend an answer with: brainchain-mcp solve <problem> <file>`;
  if (b.lean.length === 0) return records;
  const lean = b.lean.map((p) => `  ${p.problem}: ${p.name}.${leanStanding(b, p)}`);
  const leanBounty = b.open ? "The first proof or disproof BrainChain accepts after a bounty opened wins it." : "Bounties are not open: proofs are checked and recorded, and none is paid.";
  return `${records}\n\nLean problems: prove or disprove the theorem in Lean 4\n\n${lean.join("\n")}\n\n${leanBounty}\nSend a proof with: brainchain-mcp solve <problem> <file.lean>`;
}

/** The guard's refusal as this command says it: there is no server here, and the file is the one given on the command line. */
const asCommand = (problem: string) => problem.replace(/^file names /, "").replace(/\bThe server\b/g, "brainchain-mcp");

/**
 * Reads the answer file, never one that is, links to or sits with a key or settings file: the same guard the Lean proof
 * tool has, checked on the path as given and again with every link resolved, before a byte is read. A Lean answer must
 * also be a regular .lean file within the limit. The file read is the resolved one, so a link swapped after the check
 * is not followed.
 */
async function readFile(path: string, options: SolveOptions, lean = false): Promise<Uint8Array> {
  const env = options.env ?? process.env;
  const given = resolve(expandHome(path));
  const before = keyPlaceProblem(given, given, undefined, env);
  if (before) throw new SolveUsageError(asCommand(before));
  let real: string | undefined;
  let stats: Stats | undefined;
  try {
    real = realpathSync.native(given);
    stats = statSync(real);
  } catch {
    // Not on disk: the read below says why.
  }
  if (real && stats) {
    const problem = keyPlaceProblem(given, real, stats, env);
    if (problem) throw new SolveUsageError(asCommand(problem));
    if (!stats.isFile()) throw new SolveUsageError(`${path} is not a regular file.`);
    if (lean && !/\.lean$/i.test(real)) throw new SolveUsageError(`${path}${real === given ? "" : `, which leads to ${real},`} is not a Lean file: send the .lean file itself.`);
    if (lean && stats.size > MAX_PROOF_BYTES) throw new SolveUsageError(`${path} is ${count(stats.size)} bytes. BrainChain's Lean check takes at most ${count(MAX_PROOF_BYTES)}.`);
  } else if (lean && !/\.lean$/i.test(given)) {
    throw new SolveUsageError(`${path} is not a Lean file: send the .lean file itself.`);
  }
  return options.read(real ?? path).catch((error: unknown) => {
    throw new SolveUsageError(`${path} could not be read (${error instanceof Error ? error.message : String(error)}).`);
  });
}

/** A credential or key material in an answer is refused before anything is paid or sent: an accepted answer is published. */
function refuseSecrets(lean: boolean, path: string, text: string): void {
  try {
    if (lean) refuseLeanSecrets(path, text);
    else refuseCredentials([[path, text]]);
  } catch (error) {
    throw new SolveUsageError(error instanceof Error ? error.message : String(error));
  }
}

/** The most the desk reads as a grade's body: the file escaped into JSON has to fit. */
const MAX_GRADE_BODY = 2 * 1024 * 1024;
/** How long a Lean answer is waited for. A check runs up to half an hour a try, up to six tries, and may wait its turn. */
export const LEAN_WAIT_MS = 6 * 60 * 60_000;
const LEAN_POLL_MS = 60_000;
/** How often a wait with nothing new to say still prints a line. */
const LEAN_HEARTBEAT_MS = 15 * 60_000;

const count = (n: number) => n.toLocaleString("en-US");
const clock = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;
const span = (ms: number) => (ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);
const said = (text: string) => text.trim().replace(/[.]+$/, "");

/** The brief the desk builds for the theorem, as GET /lean/brief gives it, or why there is none. */
async function leanBrief(origin: string, row: LeanRow & { commit: string }, options: SolveOptions): Promise<{ title: string; brief: string; levels: string[] } | string> {
  const url = `${origin}/lean/brief?${new URLSearchParams({ decl: row.decl, commit: row.commit, kind: "either" })}`;
  let response: Response;
  try {
    response = await options.fetch(url, { signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    return `The desk at ${origin} could not be reached (${error instanceof Error ? error.message : String(error)}). Nothing was charged.`;
  }
  const body = (await response.json().catch(() => undefined)) as unknown;
  if (!response.ok) {
    const why = isRecord(body) && isText(body.error) ? said(body.error) : `it answered ${response.status}`;
    return `BrainChain gave no brief for ${row.decl}: ${why}. Nothing was charged.`;
  }
  if (!isRecord(body) || !isText(body.title) || !isText(body.brief) || !Array.isArray(body.levels) || !body.levels.every(isText)) {
    return `The desk's brief for ${row.decl} could not be read. Update brainchain-mcp and try again. Nothing was charged.`;
  }
  return { title: body.title, brief: body.brief, levels: body.levels };
}

/**
 * What the desk asks for a Lean answer, from the 402 for the answer itself, or why it will not take it. The desk refuses
 * a Lean answer before payment when it is not taking them or its check has as many waiting as it takes.
 */
async function leanPrice(origin: string, body: string, pays: Pays, options: SolveOptions): Promise<bigint | string> {
  let response: Response;
  try {
    response = await options.fetch(`${origin}/x402/grades`, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    return `The desk at ${origin} could not be reached (${error instanceof Error ? error.message : String(error)}). Nothing was charged.`;
  }
  const header = response.headers.get("payment-required");
  if (response.status !== 402 || !header) {
    const reply = (await response.json().catch(() => undefined)) as unknown;
    const why = isRecord(reply) && isText(reply.error) ? reply.error.trim() : `The desk answered ${response.status}.`;
    return /Nothing was charged/.test(why) ? why : `${why} Nothing was charged.`;
  }
  let offers: unknown;
  try {
    offers = (JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { accepts?: unknown }).accepts;
  } catch {
    offers = undefined;
  }
  const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
  const offer = (Array.isArray(offers) ? offers : []).find((o): o is { amount: string } => isRecord(o) && o.network === pays.network && same(o.asset, pays.asset) && same(o.payTo, pays.payTo) && typeof o.amount === "string" && /^\d+$/.test(o.amount));
  if (!offer) return `The desk does not take a Lean answer in ${pays.token} paid to ${pays.payTo} on ${pays.network}, which is how this server pays. Check BRAINCHAIN_PAY_ON. Nothing was charged.`;
  const price = BigInt(offer.amount);
  if (price > pays.maxPrice) {
    return `The desk asks ${formatUnits(price)} ${pays.token} for a Lean answer, above this server's limit of ${formatUnits(pays.maxPrice)} ${pays.token} a payment. Set BRAINCHAIN_MAX_PRICE_UNITS to ${price} or more to pay it. Nothing was charged.`;
  }
  return price;
}

/** Sends a Lean file for BrainChain's Lean check, paid as a grade, and waits for the verdict. Returns the exit code. */
async function solveLean(b: Board, row: LeanRow, path: string, options: SolveOptions): Promise<number> {
  const { log } = options;
  const { commit } = row;
  if (!commit) throw new SolveUsageError(`${row.problem} is not proved by sending the proof to BrainChain: ${b.board}/${row.problem}.txt says where its proof goes.`);
  const bytes = await readFile(path, options, true);
  let file: string;
  try {
    // Sent exactly as it is, a byte order mark included: the check reads these bytes and no others.
    file = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SolveUsageError(`${path} is not UTF-8 text. Send the .lean file itself.`);
  }
  if (file.trim().length === 0) throw new SolveUsageError(`${path} is empty.`);
  // One limit for a Lean file, whether it is sent as a paid answer here or as a worker's attempt.
  if (bytes.byteLength > MAX_PROOF_BYTES) throw new SolveUsageError(`${path} is ${count(bytes.byteLength)} bytes. BrainChain's Lean check takes at most ${count(MAX_PROOF_BYTES)}.`);
  refuseSecrets(true, path, file);

  const { desk, origin, wallet, chain, pays } = options.desk();
  log(`${row.name}. Sending ${path} (${count(bytes.byteLength)} bytes) to BrainChain's Lean check, against ${row.decl} at formal-conjectures ${commit.slice(0, 8)}.`);
  if (row.claim) log("The board shows this problem solved, so a proof sent now is checked and recorded, and wins no bounty.");
  const brief = await leanBrief(origin, { ...row, commit }, options);
  if (typeof brief === "string") {
    log(brief);
    return 2;
  }
  const request = { ...brief, pass: 0, result: file };
  const body = JSON.stringify(request);
  if (Buffer.byteLength(body) > MAX_GRADE_BODY) {
    throw new SolveUsageError(`${path} comes to ${count(Buffer.byteLength(body))} bytes once escaped for sending, and the desk reads at most ${count(MAX_GRADE_BODY)}. Its control characters escape six to one: take them out.`);
  }
  const price = await leanPrice(origin, body, pays, options);
  if (typeof price === "string") {
    log(price);
    return 2;
  }
  log(`This costs ${formatUnits(price)} ${pays.token}${wallet ? ` from ${wallet}` : ""} on ${chain}, whatever the verdict.`);

  let reply = (await desk.grade(request)) as Record<string, unknown>;
  const id = typeof reply.grade === "string" ? reply.grade : undefined;
  const status = id && `${origin}/x402/grades/${id}`;
  const done = () => reply.state === "graded" || reply.done === true || isText(reply.undecidedAt);
  if (status && !done()) log(`Paid. The verdict will be at ${status}, free to read: this command can be stopped and the verdict read there later. Do not send the file again.`);
  const started = options.now();
  let shown = "";
  let heard = started;
  for (const until = started + LEAN_WAIT_MS; id && !done() && options.now() < until; ) {
    const now = options.now();
    const news = isText(reply.reason) ? reply.reason : isText(reply.error) ? reply.error : "";
    if (news && news !== shown) {
      log(`${clock(now)}  ${said(news)}.`);
      shown = news;
      heard = now;
    } else if (now - heard >= LEAN_HEARTBEAT_MS) {
      log(`${clock(now)}  Still waiting for the check, ${span(now - started)} in.`);
      heard = now;
    }
    await options.wait(Math.max(LEAN_POLL_MS, typeof reply.retryAfterSeconds === "number" ? reply.retryAfterSeconds * 1000 : 0));
    try {
      reply = (await desk.getGrade(id)) as Record<string, unknown>;
    } catch (error) {
      log(error instanceof Error ? error.message : String(error));
      return 2;
    }
  }
  if (isText(reply.undecidedAt)) {
    log(isText(reply.reason) ? reply.reason : "BrainChain's Lean check could not decide this file, so no verdict is recorded.");
    if (status) log(`Do not send the file again: BrainChain settles this one. Its grade is at ${status}`);
    return 2;
  }
  if (reply.state !== "graded") {
    log(isText(reply.error) ? reply.error : `The verdict is not in after ${span(options.now() - started)}${isText(reply.state) ? ` (state: ${reply.state})` : ""}.`);
    if (status) log(`Do not send the file again. Read the verdict at ${status}`);
    return 2;
  }

  const verdict = isRecord(reply.lean) ? reply.lean : {};
  const decision = isRecord(reply.decision) ? reply.decision : {};
  const record = typeof decision.id === "string" ? ` Decision ${decision.id}${typeof decision.page === "string" ? `: ${decision.page}` : typeof decision.record === "string" ? `: ${decision.record}` : ""}` : "";
  if (reply.accepted !== true) {
    const why = isText(verdict.reason) ? said(verdict.reason) : isText(verdict.stage) ? `the file failed at ${verdict.stage}` : "BrainChain's Lean check rejected the file";
    log(`Refused: ${why}.${record}`);
    return 1;
  }
  const axioms = Array.isArray(verdict.axioms) && verdict.axioms.every(isText) && verdict.axioms.length > 0 ? `, on ${verdict.axioms.join(", ")}` : "";
  const seconds = typeof verdict.seconds === "number" ? ` Checked in ${count(Math.round(verdict.seconds))} s.` : "";
  log(`Accepted: the Lean kernel accepts the file as ${verdict.claim === "disproof" ? "a disproof" : "a proof"} of ${row.decl}${axioms}.${seconds}${record}`);
  // Which proof came first is BrainChain's to say: the command knows its own proof and what the board showed.
  if (!b.open || row.bounty === null) log("Bounties are not open, so no bounty is paid for this proof.");
  else if (row.claim) log("The board showed this problem solved before this proof was sent, so it wins no bounty.");
  else {
    const opened = row.opened ? ` on ${utc(row.opened)}` : "";
    log(`The ${row.bounty} ${b.asset} bounty goes to the first proof or disproof BrainChain accepts after it opened${opened}. ${b.board} shows who holds it.`);
  }
  return 0;
}

/** Runs the command and returns its exit code. */
export async function runSolve(args: readonly string[], options: SolveOptions): Promise<number> {
  const { log } = options;
  if (args.length !== 0 && args.length !== 2) throw new SolveUsageError("solve takes a problem and a file, or nothing to list the problems.");
  const b = await board(options);
  if (args.length === 0) {
    log(list(b, options.now()));
    return 0;
  }
  const [slug, path] = args as [string, string];
  const lean = b.lean.find((p) => p.problem === slug);
  if (lean) return solveLean(b, lean, path, options);
  const problem = b.problems.find((p) => p.problem === slug);
  if (!problem) {
    const others = b.lean.length > 0 ? `, and ${b.lean.length.toLocaleString("en-US")} Lean problems, which brainchain-mcp solve lists` : "";
    throw new SolveUsageError(`The board has no problem named ${slug}. It lists: ${b.problems.map((p) => p.problem).join(", ")}${others}.`);
  }
  const text = new TextDecoder().decode(await readFile(path, options));
  refuseSecrets(false, path, text);
  let solution: unknown;
  try {
    solution = JSON.parse(text);
  } catch {
    throw new SolveUsageError(`${path} is not JSON. The answer's format is ${problem.answer.format}`);
  }
  const result = resultOf(solution);
  const program = result.length + checksIn(problem.request.brief).length;
  if (program > MAX_PROGRAM) throw new SolveUsageError(`The answer is too long to check: with the checker it comes to ${program.toLocaleString("en-US")} characters, and BrainChain runs at most ${MAX_PROGRAM.toLocaleString("en-US")}.`);

  const { desk, origin, cost, wallet, chain } = options.desk();
  log(`${problem.name}. Record to beat: ${problem.record.display} (${problem.record.holder}).`);
  log(`Sending ${path} to be checked. This costs ${cost}${wallet ? ` from ${wallet}` : ""} on ${chain}, whatever the verdict.`);
  let reply = (await desk.grade({ ...problem.request, result })) as Record<string, unknown>;
  const id = typeof reply.grade === "string" ? reply.grade : undefined;
  // A verdict that takes longer than the desk's first reply is read until it is in, for up to fifteen minutes. That
  // includes a reply that timed out after paying: reading the grade is free, and the desk says when it was never charged.
  if (id && reply.state !== "graded" && reply.done !== true) log("Waiting for the verdict. Checking and grading can take a few minutes.");
  for (const until = options.now() + 15 * 60_000; id && reply.state !== "graded" && reply.done !== true && options.now() < until; ) {
    await options.wait((typeof reply.retryAfterSeconds === "number" ? reply.retryAfterSeconds : 20) * 1000);
    try {
      reply = (await desk.getGrade(id)) as Record<string, unknown>;
    } catch (error) {
      log(error instanceof Error ? error.message : String(error));
      return 2;
    }
  }
  if (reply.state !== "graded") {
    log(typeof reply.error === "string" ? reply.error : `The verdict is not in yet${typeof reply.state === "string" ? ` (state: ${reply.state})` : ""}.`);
    if (id) log(`Do not send the answer again. Read the verdict at ${origin}/x402/grades/${id}`);
    return 2;
  }

  const checks = isRecord(reply.checks) ? reply.checks : {};
  const output = typeof checks.output === "string" ? checks.output : "";
  const printed = output.split("\n").find((line) => line.startsWith("valid "));
  if (printed) log(`Checked: ${printed.trim()}`);
  const decision = isRecord(reply.decision) ? reply.decision : {};
  const record = typeof decision.id === "string" ? ` Decision ${decision.id}${typeof decision.page === "string" ? `: ${decision.page}` : typeof decision.record === "string" ? `: ${decision.record}` : ""}` : "";
  if (reply.accepted !== true) {
    const why =
      checks.outcome === "timed out"
        ? "the checker ran out of time on this answer"
        : checks.outcome === "failed"
          ? lastLine(output).replace(/^AssertionError:\s*/, "") || "the answer failed the checker"
          : `the checker passed, and the graders did not accept the answer${typeof reply.passProbability === "number" ? ` (pass probability ${Math.round(reply.passProbability * 100)}%)` : ""}`;
    log(`Refused: ${why}.${record}`);
    return 1;
  }
  log(`Accepted.${record}`);
  // Which answer came first is BrainChain's to say: the command knows its own answer and what the board showed.
  if (!problem.bounty) {
    log("Bounties are not open, so no bounty is paid for this answer.");
    return 0;
  }
  const sum = `${problem.bounty.amount} ${problem.bounty.asset}`;
  if (problem.claim && problem.claim.decision !== decision.id) {
    log(`The board shows an answer accepted on ${utc(problem.claim.at)} holding the ${sum} bounty (decision ${problem.claim.decision}). Yours is recorded, and takes its place only if that answer is withdrawn in its objection window.`);
  } else log(`The ${sum} bounty goes to the earliest accepted answer. ${b.board} shows the answer that holds it, through its ${b.windowDays}-day objection window.`);
  return 0;
}
