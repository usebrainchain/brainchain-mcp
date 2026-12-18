// Open Lean tasks. While a Lean task is open, any worker BrainChain can hire sends it attempts, each signed with the
// worker's key, and BrainChain signs back a receipt that names the attempt's place. The earliest attempt received
// that BrainChain's Lean check accepts is hired by rule, and its worker delivers the same file as any hired worker
// does: uploaded to the service's /results and submitted on the task board before the deadline.
import { createHash } from "node:crypto";

import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  getAddress,
  http,
  InsufficientFundsError,
  InternalRpcError,
  keccak256,
  parseAbi,
  recoverMessageAddress,
  RpcError,
  RpcRequestError,
  toBytes,
  WaitForTransactionReceiptTimeoutError,
  type Address,
  type Hex,
  type PrivateKeyAccount,
} from "viem";

import type { BrainChainConfig, Config } from "./config.js";
import { brief, firstLine, jsonObject, retryAfter, sentence } from "./payments.js";
import { taskBoardAbi } from "./shipped.js";

/** The most BrainChain takes for a Lean file: sent as an attempt, paid for as an answer with solve, or delivered as a Lean task's result. */
export const MAX_PROOF_BYTES = 524_288;
/** A Lean task's result is its file, bare or in a ```lean fence, and may run longer. */
export const MAX_LEAN_RESULT_BYTES = MAX_PROOF_BYTES + 1_024;
/** The most BrainChain takes for any other result: delivered for a task, or sent with brainchain_grade. */
export const MAX_RESULT_BYTES = 100_000;
/** Attempts close this long before the task's deadline, which leaves time for a check and a delivery. */
export const CLOSE_SECONDS = 20n * 60n;

/** TaskBoard.Status, by number. */
const STATUS = ["none", "open", "hired", "submitted", "graded", "disputed", "paid", "refunded", "ruled", "appealed"] as const;
const OPEN = 1;
const HIRED = 2;
const NO_RESULT = `0x${"0".repeat(64)}`;

const boardAbi = parseAbi(["function submit(uint256 id, bytes32 resultHash, string resultURI)", "error TooLate()", "error BadStatus()", "error NotWorker()"]);
const decisionLogAbi = parseAbi(["function brain() view returns (address)"]);

/** What a worker signs to send an attempt: the keccak256 of exactly the text it sends, as /results has it. */
export const attemptMessage = (chainId: number, board: Address, task: bigint, hash: Hex): string =>
  `BrainChain lean attempt v1\nchain ${chainId}\nboard ${board.toLowerCase()}\ntask ${task}\nhash ${hash}`;

export interface ReceiptFields {
  task: bigint;
  attempt: number;
  solver: Address;
  sha256: string;
  /** Unix seconds. */
  received: number;
}

/** What BrainChain signs back with its brain key: the attempt's place among the task's attempts, and when it arrived. */
export const receiptMessage = (chainId: number, board: Address, r: ReceiptFields): string =>
  `BrainChain lean attempt receipt v1\nchain ${chainId}\nboard ${board.toLowerCase()}\ntask ${r.task}\nattempt ${r.attempt}\nsolver ${r.solver.toLowerCase()}\nsha256 ${r.sha256}\nreceived ${r.received}`;

/** What a hired worker signs to upload its result, as brainchain-worker does. */
export const resultMessage = (chainId: number, board: Address, task: bigint, hash: Hex): string =>
  `BrainChain result v2\nchain ${chainId}\nboard ${board.toLowerCase()}\ntask ${task}\nhash ${hash}`;

const WHOLE_FENCE = /^```(?:lean4?)?[^\S\n]*\n([\s\S]*?)\n?```$/i;

/** The Lean file BrainChain checks: the inside of a text that is one fenced block and nothing else, or the text as sent. */
export function proofOf(text: string): string {
  const fenced = WHOLE_FENCE.exec(text.trim())?.[1];
  return fenced !== undefined && !fenced.includes("```") ? `${fenced}\n` : text;
}

/** The SHA-256 BrainChain records for an attempt, which the check's verdict binds. */
export const proofSha256 = (text: string): string => createHash("sha256").update(proofOf(text), "utf8").digest("hex");

/**
 * Why BrainChain would refuse a text as a task's result, or its Lean check the file in it; undefined when neither would.
 * A Lean task's result may wrap its file in a fence, and the check holds the file to MAX_PROOF_BYTES.
 */
function oversized(text: string, lean: boolean): string | undefined {
  const n = (count: number) => count.toLocaleString("en-US");
  const bytes = toBytes(text).byteLength;
  if (!lean) return bytes > MAX_RESULT_BYTES ? `A result for a task that is not a Lean task may be at most ${n(MAX_RESULT_BYTES)} bytes, and this file is ${n(bytes)}.` : undefined;
  if (bytes > MAX_LEAN_RESULT_BYTES) return `A Lean task's result may be at most ${n(MAX_LEAN_RESULT_BYTES)} bytes, and this text is ${n(bytes)}.`;
  const file = toBytes(proofOf(text)).byteLength;
  return file > MAX_PROOF_BYTES ? `A Lean task's file may be at most ${n(MAX_PROOF_BYTES)} bytes, and this one is ${n(file)}.` : undefined;
}

/** A worker's id on the board, which a hire names: its address left-padded to 32 bytes. */
export const workerId = (account: Address): Hex => `0x${account.slice(2).toLowerCase().padStart(64, "0")}`;

export interface ReceiptCheck {
  verified: boolean;
  signer?: Address;
  problem?: string;
}

/**
 * Whether an attempt's receipt is BrainChain's word for this file from this wallet: signed by the brain key, and naming
 * the wallet, the SHA-256 of the file BrainChain checks, and the place and time the reply gives.
 */
export async function checkReceipt(
  reply: Record<string, unknown>,
  expected: { chainId: number; board: Address; task: bigint; solver: Address; text: string; brain: Address },
): Promise<ReceiptCheck> {
  const receipt = reply.receipt as { message?: unknown; signature?: unknown } | undefined;
  if (typeof receipt?.message !== "string" || typeof receipt.signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(receipt.signature)) return { verified: false, problem: "The reply carries no signed receipt." };
  const sha256 = proofSha256(expected.text);
  if (reply.sha256 !== sha256) return { verified: false, problem: `BrainChain recorded the SHA-256 ${String(reply.sha256)}, and the file sent has ${sha256}.` };
  const hash = keccak256(toBytes(expected.text));
  if (typeof reply.hash !== "string" || reply.hash.toLowerCase() !== hash) return { verified: false, problem: `BrainChain recorded the keccak256 ${String(reply.hash)}, and the text sent has ${hash}.` };
  const received = typeof reply.receivedAt === "string" ? Date.parse(reply.receivedAt) / 1000 : Number.NaN;
  if (typeof reply.attempt !== "number" || !Number.isInteger(received)) return { verified: false, problem: "The reply does not give the attempt's place and the time it was received." };
  const wanted = receiptMessage(expected.chainId, expected.board, { task: expected.task, attempt: reply.attempt, solver: expected.solver, sha256, received }).split("\n");
  const got = receipt.message.split("\n");
  const differs = got.length === wanted.length ? wanted.findIndex((line, i) => got[i] !== line) : Math.min(got.length, wanted.length);
  if (differs !== -1) return { verified: false, problem: `The receipt reads "${got[differs] ?? ""}" where this wallet and file give "${wanted[differs] ?? ""}".` };
  const signer = await recoverMessageAddress({ message: receipt.message, signature: receipt.signature as Hex }).catch(() => undefined);
  if (!signer) return { verified: false, problem: "The receipt's signature could not be read." };
  if (signer.toLowerCase() !== expected.brain.toLowerCase()) return { verified: false, signer, problem: `The receipt is signed by ${signer}, and BrainChain's DecisionLog names ${expected.brain} as its brain key.` };
  return { verified: true, signer };
}

export interface BoardTask {
  poster: Address;
  deadline: bigint;
  status: number;
  model: Hex;
  resultHash: Hex;
}

/** What the tool reads and sends on BrainChain. */
export interface ProofChain {
  account: Address;
  task(id: bigint): Promise<BoardTask | undefined>;
  /** The key BrainChain signs with, as its DecisionLog names it. */
  brain(): Promise<Address>;
  ethBalance(): Promise<bigint>;
  sign(message: string): Promise<Hex>;
  /** Throws when nothing was sent. With `unconfirmed` the submit was sent, and whether it went through is not known yet. */
  submit(id: bigint, resultHash: Hex, resultURI: string): Promise<{ tx: Hex; unconfirmed?: string }>;
}

/** The board's own reasons for refusing a submit. */
const REFUSALS: Record<string, string> = {
  TooLate: "The task's deadline passed before the result could be submitted.",
  BadStatus: "The task no longer waits for a result.",
  NotWorker: "The board has not hired this wallet for the task.",
};

function refusal(error: unknown, account: Address): string {
  const revert = error instanceof BaseError ? error.walk((cause) => cause instanceof ContractFunctionRevertedError) : null;
  const name = revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : undefined;
  if (name && REFUSALS[name]) return REFUSALS[name];
  // viem says the cost "exceeds the balance", and a node refusing the raw transaction says "insufficient funds" in its details.
  const poor = (error instanceof BaseError && error.walk((cause) => cause instanceof InsufficientFundsError)) || /insufficient funds|exceeds the balance/i.test(`${firstLine(error)} ${brief(error)}`);
  if (poor) return `${account} needs a little ETH on BrainChain for the submit's gas.`;
  return `The submit could not be sent: ${brief(error)}`;
}

export function createProofChain(brainchain: BrainChainConfig, account: PrivateKeyAccount): ProofChain {
  const chain = defineChain({ id: brainchain.chainId, name: "BrainChain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [brainchain.rpc] } } });
  const transport = http(brainchain.rpc, { retryCount: 2, timeout: 15_000 });
  // BrainChain makes a block per transaction, so a receipt is looked for every second.
  const client = createPublicClient({ chain, transport, pollingInterval: 1_000 });
  const wallet = createWalletClient({ account, chain, transport });
  const read = <T>(work: Promise<T>): Promise<T> =>
    work.catch((error: unknown) => {
      throw new Error(`BrainChain could not be read just now: ${brief(error)} Try again in a minute.`);
    });

  return {
    account: account.address,
    async task(id) {
      const t = await read(client.readContract({ address: brainchain.board, abi: taskBoardAbi, functionName: "get", args: [id] }));
      return t.status === 0 ? undefined : { poster: t.poster, deadline: t.deadline, status: t.status, model: t.model, resultHash: t.resultHash };
    },
    brain: () => read(client.readContract({ address: brainchain.decisionLog, abi: decisionLogAbi, functionName: "brain" })),
    ethBalance: () => read(client.getBalance({ address: account.address })),
    sign: (message) => account.signMessage({ message }),
    async submit(id, resultHash, resultURI) {
      const args = [id, resultHash, resultURI] as const;
      const unsent = (error: unknown) => new Error(refusal(error, account.address));
      // Simulated first, so the board's refusal comes back by its name before anything is signed.
      const signed = await client
        .simulateContract({ account, address: brainchain.board, abi: boardAbi, functionName: "submit", args })
        .then(() => wallet.prepareTransactionRequest({ to: brainchain.board, data: encodeFunctionData({ abi: boardAbi, functionName: "submit", args }) }))
        .then((request) => wallet.signTransaction(request))
        .catch((error: unknown) => {
          throw unsent(error);
        });
      const tx = keccak256(signed);
      try {
        await client.sendRawTransaction({ serializedTransaction: signed });
      } catch (error) {
        // A node that answered with a refusal took nothing. Past that, the submit may confirm whatever came back.
        const answered = error instanceof BaseError && error.walk((cause) => cause instanceof RpcRequestError || cause instanceof RpcError);
        if (answered && !error.walk((cause) => cause instanceof InternalRpcError)) throw unsent(error);
        return { tx, unconfirmed: `no answer came when it was sent (${brief(error).replace(/[.!?]+$/, "")})` };
      }
      const receipt = await client
        .waitForTransactionReceipt({ hash: tx, timeout: 90_000 })
        .catch((error: unknown) => (error instanceof WaitForTransactionReceiptTimeoutError ? "it has not confirmed yet" : `its receipt could not be read (${brief(error).replace(/[.!?]+$/, "")})`));
      if (typeof receipt === "string") return { tx, unconfirmed: receipt };
      if (receipt.status !== "success") throw new Error(`The submit ${tx} reverted.`);
      return { tx };
    },
  };
}

/** An attempt as GET /lean/attempts lists it. */
export interface AttemptView {
  attempt: number;
  solver: string;
  sha256: string;
  receivedAt: string;
  state: string;
  stage?: string;
  verdict?: string;
  passedOver?: string;
  why?: string;
}

export interface LeanProofs {
  /** Does what is next for this wallet and file on the task: sends the attempt, reads where it stands, or delivers it once hired. */
  submit(task: bigint, text: string): Promise<unknown>;
}

export interface LeanProofsOptions {
  config: Pick<Config, "desk" | "brainchain">;
  /** Called when the tool is used, so the server can start without a key. */
  signer: () => PrivateKeyAccount;
  fetch?: typeof fetch;
  connect?: (brainchain: BrainChainConfig, account: PrivateKeyAccount) => ProofChain;
  /** Milliseconds, Date.now when left out. */
  now?: () => number;
}

const iso = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();
const unstopped = (text: string) => text.trim().replace(/[.!?]+$/, "");

/** An attempt the check could not decide, or that was closed undecided, takes a new place when the same file is sent again. */
const SENDS_AGAIN = new Set(["undecided", "closed"]);
/** What the service answers, with its own JSON error, for a result it will never take. */
const REFUSED = new Set([400, 403, 409, 413]);

/** What a hired worker's delivered result waits on, by the task's status on the board. */
const AFTER: Record<number, string> = {
  3: "It waits for its grade, which BrainChain's Lean check of the delivered file decides.",
  4: "BrainChain has graded it, and the task pays or is refunded when its dispute window closes.",
  5: "Its grade is disputed and waits for a ruling.",
  6: "The task is paid: the bounty less BrainChain's 3% fee.",
  7: "The task was refunded to its poster.",
  8: "A ruling has decided the task.",
  9: "The ruling on the task is appealed.",
};

/** Seconds until the time a refusal for full slots names, when it names one. */
function freesIn(said: string, nowMs: number): number | undefined {
  const at = /frees at (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(said)?.[1];
  const ms = at === undefined ? Number.NaN : Date.parse(at) - nowMs;
  return Number.isFinite(ms) ? Math.max(1, Math.ceil(ms / 1000)) : undefined;
}

type Listing = { attempts: AttemptView[] } | { off: true } | { unread: string };

export function createLeanProofs(options: LeanProofsOptions): LeanProofs {
  const { desk, brainchain } = options.config;
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const origin = new URL(desk).origin;
  const notTaking = `BrainChain's service at ${desk} takes no open Lean attempts right now, so nothing was sent. Until it does, BrainChain hires for Lean tasks as it does for any other task.`;
  let chain: ProofChain | undefined;
  const connected = () => (chain ??= (options.connect ?? createProofChain)(brainchain, options.signer()));
  /** A second delivery of a task while one is under way is refused: both would read the board before either submit lands. */
  const delivering = new Set<bigint>();

  async function list(task: bigint): Promise<Listing> {
    let response: Response;
    try {
      response = await fetchImpl(`${desk}/lean/attempts/${task}`, { signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      return { unread: firstLine(error) };
    }
    // The address answers for every task while the service takes attempts, so a 404 says it takes none.
    if (response.status === 404) return { off: true };
    const body = await jsonObject(response);
    if (!response.ok || !Array.isArray(body?.attempts)) return { unread: `BrainChain answered ${response.status}` };
    return { attempts: (body.attempts as unknown[]).filter((a): a is AttemptView => typeof a === "object" && a !== null && typeof (a as AttemptView).solver === "string") };
  }

  function standing(base: Record<string, unknown>, a: AttemptView, t: BoardTask) {
    const where = {
      ...base,
      attempt: a.attempt,
      receivedAt: a.receivedAt,
      state: a.state,
      ...(a.stage ? { stage: a.stage } : {}),
      ...(a.verdict ? { verdict: a.verdict } : {}),
      ...(a.passedOver ? { passedOver: a.passedOver } : {}),
      ...(a.why ? { why: a.why } : {}),
      deadline: iso(t.deadline),
      attemptsCloseAt: iso(t.deadline - CLOSE_SECONDS),
    };
    const again = "Call this tool again with the same task and file after retryAfterSeconds.";
    if (a.state === "queued") return { ...where, done: false, retryAfterSeconds: 60, next: `Attempt ${a.attempt} waits for BrainChain's Lean check${a.why ? ` (${unstopped(a.why)})` : ""}. Attempts are checked in the order they were received. ${again}` };
    if (a.state === "checking") return { ...where, done: false, retryAfterSeconds: 30, next: `BrainChain's Lean check is reading attempt ${a.attempt}. ${again}` };
    if (a.state === "accepted" && a.passedOver) return { ...where, done: true, next: `The Lean check accepted attempt ${a.attempt}, and BrainChain passed it over: ${sentence(a.passedOver)}` };
    if (a.state === "accepted") {
      return {
        ...where,
        done: false,
        retryAfterSeconds: 30,
        next: `The Lean check accepted attempt ${a.attempt}. BrainChain hires the earliest accepted attempt once no earlier one waits for its check. ${again} Once BrainChain hires this wallet, the call delivers the file.`,
      };
    }
    if (a.state === "rejected") {
      return {
        ...where,
        done: true,
        next: `The Lean check rejected attempt ${a.attempt}${a.stage ? ` at the ${a.stage} stage` : ""}. It keeps its slot for an hour after the verdict, or 24 hours at the lint or claim stage. A corrected file is a new attempt, which can be sent until ${iso(t.deadline - CLOSE_SECONDS)}.`,
      };
    }
    return { ...where, done: false, retryAfterSeconds: 60, next: `Attempt ${a.attempt} reads ${a.state}. ${again}` };
  }

  async function send(c: ProofChain, base: Record<string, unknown>, task: bigint, text: string, hash: Hex, t: BoardTask) {
    const signature = await c.sign(attemptMessage(brainchain.chainId, brainchain.board, task, hash));
    const timing = { deadline: iso(t.deadline), attemptsCloseAt: iso(t.deadline - CLOSE_SECONDS) };
    const later = (error: string, retryAfterSeconds: number, next: string) => ({ ...base, ...timing, error, done: false, retryAfterSeconds, next });
    const unsure = "Call this tool again with the same task and file after retryAfterSeconds. If BrainChain recorded the attempt, it answers with the same place.";
    let response: Response;
    try {
      response = await fetchImpl(`${desk}/lean/attempts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task: task.toString(), text, signature }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      return later(`Could not reach BrainChain's service at ${desk} (${firstLine(error)}).`, 30, unsure);
    }
    const reply = await jsonObject(response);
    const said = typeof reply?.error === "string" ? reply.error.trim() : "";
    if (response.status === 200 || response.status === 202) {
      if (!reply || typeof reply.attempt !== "number") return later("BrainChain's reply could not be read.", 30, unsure);
      const receiptCheck: ReceiptCheck = await c.brain().then(
        (brain) => checkReceipt(reply, { chainId: brainchain.chainId, board: brainchain.board, task, solver: c.account, text, brain }),
        (error: unknown) => ({ verified: false, problem: sentence(firstLine(error)) }),
      );
      const { attempt, sha256, receivedAt, state, slots, receipt } = reply;
      const placed = `BrainChain received attempt ${attempt} for task ${task}${response.status === 200 ? " earlier, and this is the same file from the same wallet" : ""}.`;
      return {
        ...base,
        attempt,
        sha256,
        hash: reply.hash,
        receivedAt,
        state,
        ...(slots ? { slots } : {}),
        ...(response.status === 200 ? { duplicate: true } : {}),
        receipt,
        receiptCheck,
        ...timing,
        done: false,
        retryAfterSeconds: 60,
        next: receiptCheck.verified
          ? `${placed} Its receipt is signed by BrainChain's brain key. The Lean check reads attempts in the order received, and the earliest one it accepts is hired. Call this tool again with the same task and file after retryAfterSeconds to see where it stands, and to deliver it once BrainChain hires this wallet.`
          : `${placed} Its receipt does not check out: ${receiptCheck.problem} Tell your operator before sending more attempts.`,
      };
    }
    if (response.status === 429) return later(said ? sentence(said) : "BrainChain answered 429.", retryAfter(response) ?? freesIn(said, now()) ?? 60, "No attempt was recorded. Call this tool again after retryAfterSeconds.");
    if (response.status >= 500) return later(said ? sentence(said) : `BrainChain answered ${response.status}.`, retryAfter(response) ?? 30, unsure);
    if (response.status === 404) throw new Error(notTaking);
    const refused = `BrainChain refused the attempt: ${said ? sentence(said) : `it answered ${response.status}.`}`;
    if (response.status === 403 && !/posted/i.test(said)) throw new Error(`${refused} Only a worker BrainChain can hire may send one: \`npx -y brainchain-worker join\` stakes and applies, and this server must hold that worker's key.`);
    throw new Error(refused);
  }

  /** Uploads the result as brainchain-worker does, and returns the address the board is to keep for it. */
  async function upload(c: ProofChain, task: bigint, text: string, hash: Hex): Promise<string> {
    const signature = await c.sign(resultMessage(brainchain.chainId, brainchain.board, task, hash));
    let response: Response;
    try {
      response = await fetchImpl(`${desk}/results`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task: task.toString(), text, signature }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new Error(`Could not reach BrainChain's service at ${desk} to upload the result (${firstLine(error)}). Nothing was submitted: call this tool again before the deadline.`);
    }
    const reply = await jsonObject(response);
    const said = typeof reply?.error === "string" ? unstopped(reply.error) : "";
    if (!response.ok || typeof reply?.uri !== "string") {
      throw new Error(`BrainChain's service did not take the result (${response.status}${said ? `: ${said}` : ""}). Nothing was submitted${REFUSED.has(response.status) && said ? "." : ": call this tool again before the deadline."}`);
    }
    if (typeof reply.hash !== "string" || reply.hash.toLowerCase() !== hash) throw new Error("BrainChain's service stored different bytes than were sent, so nothing was submitted. Call this tool again.");
    // The board keeps the address for good, so one outside the service this server sent the file to is never submitted.
    if (!reply.uri.startsWith(`${origin}/`)) throw new Error(`BrainChain's service gave a result address outside ${origin}, so nothing was submitted.`);
    return reply.uri;
  }

  async function deliver(c: ProofChain, base: Record<string, unknown>, task: bigint, text: string, hash: Hex, t: BoardTask, mine: AttemptView[], lean: boolean) {
    const won = mine.filter((a) => a.state === "accepted" && !a.passedOver);
    if (won.length > 0 && !won.some((a) => a.sha256 === base.sha256)) {
      throw new Error(
        `BrainChain hired this wallet for task ${task} on attempt ${won[0]!.attempt}, whose SHA-256 is ${won[0]!.sha256}, and this file's is ${String(base.sha256)}. Deliver the file that attempt sent: the grade is the Lean check of the delivered file. Nothing was uploaded or submitted.`,
      );
    }
    const refused = oversized(text, lean);
    if (refused) throw new Error(`${lean ? "" : `BrainChain took no attempts for task ${task}, so it is not a Lean task. `}${refused} Nothing was uploaded or submitted.`);
    if (BigInt(Math.floor(now() / 1000)) >= t.deadline) throw new Error(`Task ${task}'s deadline, ${iso(t.deadline)}, has passed, so its result can no longer be submitted. Nothing was uploaded or submitted.`);
    if (delivering.has(task)) throw new Error(`This server is already delivering task ${task}. Wait for that call's reply; this call sent nothing.`);
    delivering.add(task);
    try {
      if ((await c.ethBalance()) === 0n) {
        throw new Error(
          `${c.account} holds no ETH on BrainChain, and the submit is a transaction there. Send it a little ETH on BrainChain (\`npx -y brainchain-worker bridge --eth <amount>\` moves ETH there from Robinhood Chain), then call this tool again before ${iso(t.deadline)}. Nothing was uploaded or submitted.`,
        );
      }
      const uri = await upload(c, task, text, hash);
      const sent = await c.submit(task, hash, uri).catch((error: unknown) => {
        throw new Error(`${sentence(firstLine(error))} The result was uploaded and is not on the board. Call this tool again to read where the task stands.`);
      });
      const delivered = { ...base, tx: sent.tx, resultHash: hash, resultURI: uri, deadline: iso(t.deadline) };
      if (sent.unconfirmed) {
        return {
          ...delivered,
          possiblyDelivered: true,
          done: false,
          retryAfterSeconds: 60,
          error: `The submit ${sent.tx} was sent on BrainChain and ${sent.unconfirmed}. It may still go through: call this tool again after retryAfterSeconds, which reads the board before it sends anything.`,
        };
      }
      return {
        ...delivered,
        delivered: true,
        done: true,
        next: "The result is on the board. BrainChain's Lean check of the delivered file decides the grade, and a pass pays the bounty less BrainChain's 3% fee. Calling this tool again reads where the task stands.",
      };
    } finally {
      delivering.delete(task);
    }
  }

  /** A task that takes no attempts: hired, to this wallet or another, or closed without a hire. */
  function moved(base: Record<string, unknown>, t: BoardTask, hiredHere: boolean, hash: Hex, mine: AttemptView[]) {
    const status = STATUS[t.status] ?? `status ${t.status}`;
    const read = { ...base, status, ...(mine.length > 0 ? { attempts: mine } : {}), done: true };
    if (hiredHere) {
      if (t.resultHash === NO_RESULT) return { ...read, next: `BrainChain hired this wallet for task ${base.task}, and no result reached the board before its deadline, ${iso(t.deadline)}. The task reads ${status}.` };
      const which = t.resultHash.toLowerCase() === hash ? "The result on the board is this file." : `The result on the board is another file: its keccak256 is ${t.resultHash}, and this file's is ${hash}.`;
      return { ...read, resultHash: t.resultHash, next: `${which} ${AFTER[t.status] ?? `The task reads ${status}.`}` };
    }
    if (BigInt(t.model) !== 0n) {
      const hiredTo = /^0x0{24}/.test(t.model) ? getAddress(`0x${t.model.slice(26)}`) : t.model;
      return { ...read, hiredTo, next: `Task ${base.task} is hired to another worker, ${hiredTo}, so this wallet's attempts on it will not be hired.` };
    }
    return { ...read, next: `Task ${base.task} reads ${status} and was never hired, so it takes no attempts.` };
  }

  return {
    async submit(task, text) {
      const c = connected();
      const [t, listing] = await Promise.all([c.task(task), list(task)]);
      if (!t) throw new Error(`There is no task ${task} on BrainChain's task board ${brainchain.board}. Check the task id.`);
      const hash = keccak256(toBytes(text));
      const base = { task: task.toString(), wallet: c.account, sha256: proofSha256(text) };
      const mine = "attempts" in listing ? listing.attempts.filter((a) => a.solver.toLowerCase() === c.account.toLowerCase()) : [];
      if (t.status === OPEN) {
        if ("off" in listing) throw new Error(notTaking);
        const sent = mine.find((a) => a.sha256 === base.sha256 && !SENDS_AGAIN.has(a.state));
        return sent ? standing(base, sent, t) : send(c, base, task, text, hash, t);
      }
      const hiredHere = t.status >= HIRED && t.model.toLowerCase() === workerId(c.account);
      // BrainChain takes attempts only for a task it reads as a Lean task, and while it takes them it hires a Lean task only
      // for one, so a hired task it lists none for is not a Lean task. Without the list, BrainChain's service decides.
      const lean = !("attempts" in listing) || listing.attempts.length > 0;
      if (hiredHere && t.status === HIRED && t.resultHash === NO_RESULT) return deliver(c, base, task, text, hash, t, mine, lean);
      return moved(base, t, hiredHere, hash, mine);
    },
  };
}
