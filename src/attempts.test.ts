import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { decodeFunctionData, encodeErrorResult, encodeFunctionData, encodeFunctionResult, keccak256, numberToHex, parseAbi, parseTransaction, recoverMessageAddress, toBytes, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import {
  attemptMessage,
  checkReceipt,
  createLeanProofs,
  createProofChain,
  MAX_LEAN_RESULT_BYTES,
  MAX_PROOF_BYTES,
  MAX_RESULT_BYTES,
  proofOf,
  proofSha256,
  receiptMessage,
  resultMessage,
  workerId,
  type AttemptView,
  type BoardTask,
  type ProofChain,
} from "./attempts.js";
import { resolveConfig } from "./config.js";
import { taskBoardAbi } from "./shipped.js";

// Anvil's default accounts 1 to 3: public test keys that hold nothing anywhere. The second stands in for BrainChain's brain key.
const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const brain = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const other = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");

const config = resolveConfig({ BRAINCHAIN_NETWORK: "mainnet" });
const { chainId: CHAIN, board: BOARD } = config.brainchain;
const DESK = config.desk;
const NOW = 1_800_000_000;
const DEADLINE = BigInt(NOW + 86_400);
const RECEIVED = NOW - 5;
const TX: Hex = `0x${"fe".repeat(32)}`;
const NONE: Hex = `0x${"0".repeat(64)}`;
const POSTER: Address = "0x00000000000000000000000000000000000000D1";
const FILE = "import FormalConjectures.Util.ProblemImports\n\ntheorem erdos_1 : True := by\n  trivial\n";
const SHA = createHash("sha256").update(FILE).digest("hex");
const HASH = keccak256(toBytes(FILE));
const me = account.address.toLowerCase();

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const view = (overrides: Partial<AttemptView> = {}): AttemptView => ({ attempt: 1, solver: me, sha256: SHA, receivedAt: new Date(RECEIVED * 1000).toISOString(), state: "queued", ...overrides });

interface Asked {
  method: string;
  url: string;
  body?: { task: string; text: string; signature: Hex };
}

/**
 * BrainChain's service as release 17 answers with OPEN_PROOFS on: an attempt's signer is its solver, the same file
 * from the same solver is the same place, and the receipt is signed with the brain key. `post` answers in its place.
 */
function service(options: { attempts?: AttemptView[]; post?: (body: Asked["body"]) => Response | Promise<Response>; results?: (body: Asked["body"]) => Response; list?: () => Response } = {}) {
  const asked: Asked[] = [];
  const attempts = [...(options.attempts ?? [])];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Asked["body"]) : undefined;
    asked.push({ method, url, ...(body ? { body } : {}) });
    if (method === "GET" && url === `${DESK}/lean/attempts/12`) return options.list ? options.list() : json({ task: "12", attempts });
    if (method === "POST" && url === `${DESK}/lean/attempts`) {
      if (options.post) return options.post(body);
      const hash = keccak256(toBytes(body!.text));
      const solver = (await recoverMessageAddress({ message: attemptMessage(CHAIN, BOARD, BigInt(body!.task), hash), signature: body!.signature })).toLowerCase() as Address;
      const sha256 = proofSha256(body!.text);
      const known = attempts.find((a) => a.sha256 === sha256 && a.solver === solver && a.state !== "undecided" && a.state !== "closed");
      const a = known ?? view({ attempt: attempts.length + 1, solver, sha256 });
      if (!known) attempts.push(a);
      const message = receiptMessage(CHAIN, BOARD, { task: 12n, attempt: a.attempt, solver, sha256, received: RECEIVED });
      const receipt = { message, signature: await brain.signMessage({ message }) };
      return json({ task: body!.task, attempt: a.attempt, solver, sha256, hash, receivedAt: a.receivedAt, state: a.state, receipt, ...(known ? {} : { slots: { used: 1, of: 2 } }) }, known ? 200 : 202);
    }
    if (method === "POST" && url === `${DESK}/results`) {
      if (options.results) return options.results(body);
      const hash = keccak256(toBytes(body!.text));
      return json({ uri: `${DESK}/results/${body!.task}/${hash}`, hash });
    }
    return json({ error: "Not found." }, 404);
  }) as typeof fetch;
  return { fetch: fetchImpl, asked, attempts };
}

function fakeChain(task: Partial<BoardTask> | null = {}, overrides: Partial<ProofChain> = {}) {
  return {
    account: account.address,
    task: vi.fn(async () => (task ? { poster: POSTER, deadline: DEADLINE, status: 1, model: NONE, resultHash: NONE, ...task } : undefined)),
    brain: vi.fn(async () => brain.address),
    ethBalance: vi.fn(async () => 10n ** 15n),
    sign: vi.fn((message: string) => account.signMessage({ message })),
    submit: vi.fn(async (): ReturnType<ProofChain["submit"]> => ({ tx: TX })),
    ...overrides,
  } satisfies ProofChain;
}

function setup(chain: ProofChain, svc = service(), now = NOW * 1000) {
  return createLeanProofs({ config, signer: () => account, fetch: svc.fetch, connect: () => chain, now: () => now });
}

const HIRED_HERE = { status: 2, model: workerId(account.address) };
/** A Lean file of `file` bytes as BrainChain reads it, in a fence whose opening line is padded to make `total` bytes in all. */
const fenced = (total: number, file = MAX_PROOF_BYTES) => `\`\`\`lean${" ".repeat(total - file - 11)}\n${"a".repeat(file - 1)}\n\`\`\``;

describe("the signed messages", () => {
  it("are byte for byte what release 17's brain and brainchain-worker sign", () => {
    expect(attemptMessage(CHAIN, BOARD, 12n, HASH)).toBe(`BrainChain lean attempt v1\nchain 274663\nboard 0xf72857aabb25fe1393b57d2356a090a7000ed13e\ntask 12\nhash ${HASH}`);
    expect(receiptMessage(CHAIN, BOARD, { task: 12n, attempt: 3, solver: account.address, sha256: SHA, received: RECEIVED })).toBe(
      `BrainChain lean attempt receipt v1\nchain 274663\nboard 0xf72857aabb25fe1393b57d2356a090a7000ed13e\ntask 12\nattempt 3\nsolver ${me}\nsha256 ${SHA}\nreceived ${RECEIVED}`,
    );
    expect(resultMessage(CHAIN, BOARD, 12n, HASH)).toBe(`BrainChain result v2\nchain 274663\nboard 0xf72857aabb25fe1393b57d2356a090a7000ed13e\ntask 12\nhash ${HASH}`);
    expect(workerId(account.address)).toBe(`0x000000000000000000000000${me.slice(2)}`);
  });

  it("name BrainChain's board and DecisionLog on each network", () => {
    expect(config.brainchain).toEqual({ rpc: "https://rpc.usebrainchain.com", chainId: 274663, board: "0xf72857aABB25Fe1393b57d2356A090A7000ED13e", decisionLog: "0x53e0137e45C8bAc1018802aD36060cDda3B159F0" });
    expect(config.bonds!.brainchain.board).toBe(config.brainchain.board);
    expect(resolveConfig({ BRAINCHAIN_NETWORK: "testnet" }).brainchain).toEqual({ rpc: "https://rpc.testnet.usebrainchain.com", chainId: 274630, board: "0x7A7cC5D35A642CCc268C7B263fF800bc7eBD52A4", decisionLog: "0x4E4cB48f3802bD519E0Eed896dF82197B0ecBc09" });
  });
});

describe("proofOf", () => {
  it("takes a raw file as it is, so its SHA-256 is the local file's", () => {
    expect(proofOf(FILE)).toBe(FILE);
    expect(proofSha256(FILE)).toBe(SHA);
    expect(proofOf("  theorem t : True := trivial  ")).toBe("  theorem t : True := trivial  ");
  });

  it("takes the inside of a text that is one fenced block, with a newline after it", () => {
    const inside = FILE.trimEnd();
    for (const fenced of [`\`\`\`lean\n${inside}\n\`\`\``, `\`\`\`lean4\n${inside}\n\`\`\``, `\`\`\`\n${inside}\`\`\``, `\n  \`\`\`LEAN  \n${inside}\n\`\`\`\n`]) {
      expect(proofOf(fenced)).toBe(`${inside}\n`);
      expect(proofSha256(fenced)).toBe(SHA);
    }
  });

  it("leaves a text with prose around its fence, or a fence inside, as sent", () => {
    for (const text of [`The proof:\n\`\`\`lean\n${FILE}\`\`\``, `\`\`\`lean\na\n\`\`\`\nb\n\`\`\``, `\`\`\`python\n${FILE}\`\`\``]) expect(proofOf(text)).toBe(text);
  });
});

describe("checkReceipt", () => {
  async function receiptFor(overrides: { attempt?: number; solver?: Address; sha256?: string; signer?: typeof brain } = {}) {
    const message = receiptMessage(CHAIN, BOARD, { task: 12n, attempt: overrides.attempt ?? 1, solver: overrides.solver ?? account.address, sha256: overrides.sha256 ?? SHA, received: RECEIVED });
    return { attempt: 1, solver: me, sha256: SHA, hash: HASH, receivedAt: new Date(RECEIVED * 1000).toISOString(), state: "queued", receipt: { message, signature: await (overrides.signer ?? brain).signMessage({ message }) } };
  }
  const expected = { chainId: CHAIN, board: BOARD, task: 12n, solver: account.address, text: FILE, brain: brain.address };

  it("verifies a receipt the brain key signed for this wallet, file, place and time", async () => {
    expect(await checkReceipt(await receiptFor(), expected)).toEqual({ verified: true, signer: brain.address });
  });

  it("refuses one signed by any other key", async () => {
    expect(await checkReceipt(await receiptFor({ signer: other }), expected)).toEqual({
      verified: false,
      signer: other.address,
      problem: `The receipt is signed by ${other.address}, and BrainChain's DecisionLog names ${brain.address} as its brain key.`,
    });
  });

  it("refuses one for another file, wallet or place, naming the line that differs", async () => {
    const wrongSha = "ab".repeat(32);
    expect(await checkReceipt({ ...(await receiptFor()), sha256: wrongSha }, expected)).toEqual({ verified: false, problem: `BrainChain recorded the SHA-256 ${wrongSha}, and the file sent has ${SHA}.` });
    expect(await checkReceipt(await receiptFor({ sha256: wrongSha }), expected)).toEqual({ verified: false, problem: `The receipt reads "sha256 ${wrongSha}" where this wallet and file give "sha256 ${SHA}".` });
    expect(await checkReceipt(await receiptFor({ solver: other.address }), expected)).toEqual({ verified: false, problem: `The receipt reads "solver ${other.address.toLowerCase()}" where this wallet and file give "solver ${me}".` });
    expect(await checkReceipt(await receiptFor({ attempt: 2 }), expected)).toEqual({ verified: false, problem: 'The receipt reads "attempt 2" where this wallet and file give "attempt 1".' });
    expect(await checkReceipt({ ...(await receiptFor()), hash: NONE }, expected)).toEqual({ verified: false, problem: `BrainChain recorded the keccak256 ${NONE}, and the text sent has ${HASH}.` });
    expect(await checkReceipt({ ...(await receiptFor()), receipt: undefined }, expected)).toEqual({ verified: false, problem: "The reply carries no signed receipt." });
  });
});

describe("brainchain_submit_lean_proof on an open Lean task", () => {
  it("signs and sends a new attempt, and returns its place, its slots and the receipt it checked", async () => {
    const chain = fakeChain();
    const svc = service();
    const reply = (await setup(chain, svc).submit(12n, FILE)) as Record<string, unknown>;
    expect(svc.asked.map(({ method, url }) => `${method} ${url}`)).toEqual([`GET ${DESK}/lean/attempts/12`, `POST ${DESK}/lean/attempts`]);
    const sent = svc.asked[1]!.body!;
    expect(sent.task).toBe("12");
    expect(sent.text).toBe(FILE);
    expect(await recoverMessageAddress({ message: attemptMessage(CHAIN, BOARD, 12n, HASH), signature: sent.signature })).toBe(account.address);
    expect(reply).toMatchObject({
      task: "12",
      wallet: account.address,
      attempt: 1,
      sha256: SHA,
      hash: HASH,
      state: "queued",
      slots: { used: 1, of: 2 },
      receiptCheck: { verified: true, signer: brain.address },
      deadline: new Date(Number(DEADLINE) * 1000).toISOString(),
      attemptsCloseAt: new Date((Number(DEADLINE) - 1_200) * 1000).toISOString(),
      done: false,
      retryAfterSeconds: 60,
    });
    expect(reply).not.toHaveProperty("duplicate");
    expect(reply.next).toMatch(/^BrainChain received attempt 1 for task 12\. Its receipt is signed by BrainChain's brain key\. .*the earliest one it accepts is hired\. Call this tool again with the same task and file/);
  });

  it("reads where the attempt stands on a second call, and sends nothing", async () => {
    const chain = fakeChain();
    const svc = service();
    const proofs = setup(chain, svc);
    await proofs.submit(12n, FILE);
    expect(chain.sign).toHaveBeenCalledTimes(1);
    for (const [state, extra, next, done] of [
      ["queued", { why: "The checker is building the commit." }, /^Attempt 1 waits for BrainChain's Lean check \(The checker is building the commit\)\. Attempts are checked in the order they were received\./, false],
      ["checking", {}, /^BrainChain's Lean check is reading attempt 1\./, false],
      ["accepted", {}, /^The Lean check accepted attempt 1\. BrainChain hires the earliest accepted attempt once no earlier one waits for its check\..* Once BrainChain hires this wallet, the call delivers the file\.$/, false],
      ["accepted", { passedOver: "Its worker could no longer be hired." }, /^The Lean check accepted attempt 1, and BrainChain passed it over: Its worker could no longer be hired\.$/, true],
      ["rejected", { stage: "lint", verdict: "cd".repeat(32) }, /^The Lean check rejected attempt 1 at the lint stage\. It keeps its slot for an hour after the verdict, or 24 hours at the lint or claim stage\. A corrected file is a new attempt/, true],
    ] as const) {
      svc.attempts[0] = view({ state, ...extra });
      const before = svc.asked.length;
      const reply = (await proofs.submit(12n, FILE)) as Record<string, unknown>;
      expect(svc.asked.slice(before).map(({ method }) => method)).toEqual(["GET"]);
      expect(reply).toMatchObject({ task: "12", attempt: 1, state, ...extra, done });
      expect(reply.next).toMatch(next);
    }
    expect(chain.sign).toHaveBeenCalledTimes(1);
  });

  it("sends the same file again, for a new place, when the check could not decide it", async () => {
    const svc = service({ attempts: [view({ state: "undecided", why: "The checker timed out." })] });
    const reply = (await setup(fakeChain(), svc).submit(12n, FILE)) as Record<string, unknown>;
    expect(svc.asked.map(({ method }) => method)).toEqual(["GET", "POST"]);
    expect(reply).toMatchObject({ attempt: 2, receiptCheck: { verified: true } });
  });

  it("marks the same file from the same wallet as a duplicate, with no slots", async () => {
    const svc = service({ list: () => json({ error: "busy" }, 503) });
    svc.attempts.push(view());
    const reply = (await setup(fakeChain(), svc).submit(12n, FILE)) as Record<string, unknown>;
    expect(reply).toMatchObject({ attempt: 1, duplicate: true, receiptCheck: { verified: true } });
    expect(reply).not.toHaveProperty("slots");
    expect(reply.next).toMatch(/^BrainChain received attempt 1 for task 12 earlier, and this is the same file from the same wallet\./);
  });

  it("says when a receipt does not check out, and when the brain key cannot be read", async () => {
    const forged = service({
      post: async (body) => {
        const message = receiptMessage(CHAIN, BOARD, { task: 12n, attempt: 1, solver: account.address, sha256: SHA, received: RECEIVED });
        return json({ task: body!.task, attempt: 1, solver: me, sha256: SHA, hash: HASH, receivedAt: new Date(RECEIVED * 1000).toISOString(), state: "queued", receipt: { message, signature: await other.signMessage({ message }) } }, 202);
      },
    });
    const reply = (await setup(fakeChain(), forged).submit(12n, FILE)) as Record<string, unknown>;
    expect(reply).toMatchObject({ attempt: 1, receiptCheck: { verified: false, signer: other.address } });
    expect(reply.next).toMatch(/Its receipt does not check out: The receipt is signed by 0x90F79bf6EB2c4f870365E785982E1f101E93b906, and BrainChain's DecisionLog names .* Tell your operator before sending more attempts\.$/);
    const unread = fakeChain({}, { brain: vi.fn(async () => Promise.reject(new Error("BrainChain could not be read just now: HTTP 429. Try again in a minute."))) });
    expect(await setup(unread).submit(12n, FILE)).toMatchObject({ attempt: 1, receiptCheck: { verified: false, problem: "BrainChain could not be read just now: HTTP 429. Try again in a minute." } });
  });

  it("answers each refusal as BrainChain gave it, and what to do", async () => {
    const answer = (response: () => Response) => service({ post: () => response() });
    const notStaked = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8 is not a staked worker the board can hire. Stake at least the minimum and apply to work first.";
    for (const [svc, error] of [
      [answer(() => json({ error: notStaked }, 403)), `BrainChain refused the attempt: ${notStaked} Only a worker BrainChain can hire may send one: \`npx -y brainchain-worker join\` stakes and applies, and this server must hold that worker's key.`],
      [answer(() => json({ error: `${me} posted task 12 and cannot send attempts for it.` }, 403)), `BrainChain refused the attempt: ${me} posted task 12 and cannot send attempts for it.`],
      [answer(() => json({ error: "Task 12 takes no more attempts: too little time is left before its deadline for a check and a delivery." }, 409)), "BrainChain refused the attempt: Task 12 takes no more attempts: too little time is left before its deadline for a check and a delivery."],
      [answer(() => json({ error: "This file was already sent for task 12." }, 409)), "BrainChain refused the attempt: This file was already sent for task 12."],
      [answer(() => json({ error: "The file is 524289 bytes; at most 524288 are accepted." }, 413)), "BrainChain refused the attempt: The file is 524289 bytes; at most 524288 are accepted."],
      [answer(() => json({ error: "The signature could not be read." }, 400)), "BrainChain refused the attempt: The signature could not be read."],
      [answer(() => json({ error: "Not found." }, 404)), `BrainChain's service at ${DESK} takes no open Lean attempts right now, so nothing was sent. Until it does, BrainChain hires for Lean tasks as it does for any other task.`],
    ] as const) {
      await expect(setup(fakeChain(), svc).submit(12n, FILE)).rejects.toThrow(error);
    }
    const frees = new Date((NOW + 1_800) * 1000).toISOString();
    const full = `${me} may have 1 attempt waiting for a check for its stake, one per minimum stake and at most 4, and 1 slot is in use. The next one frees at ${frees}.`;
    for (const [svc, error, retryAfterSeconds, next] of [
      [answer(() => json({ error: full }, 429)), full, 1_800, "No attempt was recorded. Call this tool again after retryAfterSeconds."],
      [answer(() => json({ error: "Too many attempts from this address. Try again in a minute." }, 429, { "retry-after": "60" })), "Too many attempts from this address. Try again in a minute.", 60, "No attempt was recorded. Call this tool again after retryAfterSeconds."],
      [answer(() => json({ error: "The stake could not be read just now. Try again shortly." }, 503)), "The stake could not be read just now. Try again shortly.", 30, /If BrainChain recorded the attempt, it answers with the same place\.$/],
      [answer(() => new Response("bad gateway", { status: 502 })), "BrainChain answered 502.", 30, /answers with the same place/],
      [answer(() => Promise.reject(new Error("fetch failed")) as unknown as Response), `Could not reach BrainChain's service at ${DESK} (fetch failed).`, 30, /answers with the same place/],
    ] as const) {
      const reply = (await setup(fakeChain(), svc).submit(12n, FILE)) as Record<string, unknown>;
      expect(reply).toMatchObject({ task: "12", error, done: false, retryAfterSeconds });
      expect(reply.next).toMatch(next);
    }
  });

  it("signs nothing while the service takes no open attempts", async () => {
    const chain = fakeChain();
    const svc = service({ list: () => json({ error: "Not found." }, 404) });
    await expect(setup(chain, svc).submit(12n, FILE)).rejects.toThrow(/^BrainChain's service at https:\/\/brain\.usebrainchain\.com takes no open Lean attempts right now, so nothing was sent\./);
    expect(svc.asked.map(({ method }) => method)).toEqual(["GET"]);
    expect(chain.sign).not.toHaveBeenCalled();
  });

  it("names a task the board does not have", async () => {
    await expect(setup(fakeChain(null)).submit(12n, FILE)).rejects.toThrow(`There is no task 12 on BrainChain's task board ${BOARD}. Check the task id.`);
  });
});

describe("brainchain_submit_lean_proof once the task is hired", () => {
  it("uploads exactly the file and submits the hash and address the service gave", async () => {
    const chain = fakeChain(HIRED_HERE);
    const svc = service({ attempts: [view({ state: "accepted" })] });
    const reply = await setup(chain, svc).submit(12n, FILE);
    expect(svc.asked.map(({ method, url }) => `${method} ${url}`)).toEqual([`GET ${DESK}/lean/attempts/12`, `POST ${DESK}/results`]);
    const uploaded = svc.asked[1]!.body!;
    expect(uploaded.text).toBe(FILE);
    expect(uploaded.task).toBe("12");
    expect(await recoverMessageAddress({ message: resultMessage(CHAIN, BOARD, 12n, HASH), signature: uploaded.signature })).toBe(account.address);
    const uri = `${DESK}/results/12/${HASH}`;
    expect(chain.submit).toHaveBeenCalledExactlyOnceWith(12n, HASH, uri);
    expect(reply).toEqual({
      task: "12",
      wallet: account.address,
      sha256: SHA,
      tx: TX,
      resultHash: HASH,
      resultURI: uri,
      deadline: new Date(Number(DEADLINE) * 1000).toISOString(),
      delivered: true,
      done: true,
      next: "The result is on the board. BrainChain's Lean check of the delivered file decides the grade, and a pass pays the bounty less BrainChain's 3% fee. Calling this tool again reads where the task stands.",
    });
  });

  it("delivers a Lean file of up to 524,288 bytes, or 525,312 with the fence around it, for the attempt BrainChain hired", async () => {
    for (const text of ["é".repeat(MAX_PROOF_BYTES / 2), fenced(MAX_LEAN_RESULT_BYTES)]) {
      const chain = fakeChain(HIRED_HERE);
      const svc = service({ attempts: [view({ state: "accepted", sha256: proofSha256(text) })] });
      expect(await setup(chain, svc).submit(12n, text)).toMatchObject({ delivered: true });
      expect(svc.asked[1]!.body!.text).toBe(text);
    }
  });

  it("refuses a Lean task's result one byte over either Lean limit before anything is uploaded", async () => {
    for (const [text, error] of [
      ["a".repeat(MAX_PROOF_BYTES + 1), "A Lean task's file may be at most 524,288 bytes, and this one is 524,289. Nothing was uploaded or submitted."],
      [fenced(MAX_LEAN_RESULT_BYTES + 1), "A Lean task's result may be at most 525,312 bytes, and this text is 525,313. Nothing was uploaded or submitted."],
    ] as const) {
      const chain = fakeChain(HIRED_HERE);
      const svc = service({ attempts: [view({ state: "accepted", sha256: proofSha256(text) })] });
      await expect(setup(chain, svc).submit(12n, text)).rejects.toThrow(error);
      expect(svc.asked.map(({ method }) => method)).toEqual(["GET"]);
      expect(chain.sign).not.toHaveBeenCalled();
    }
  });

  it("holds a hired task BrainChain took no attempts for to 100,000 bytes, and leaves it to BrainChain without the list", async () => {
    const edge = fakeChain(HIRED_HERE);
    expect(await setup(edge).submit(12n, "x".repeat(MAX_RESULT_BYTES))).toMatchObject({ delivered: true });
    const over = fakeChain(HIRED_HERE);
    const svc = service();
    await expect(setup(over, svc).submit(12n, "é".repeat(MAX_RESULT_BYTES / 2 + 1))).rejects.toThrow(
      "BrainChain took no attempts for task 12, so it is not a Lean task. A result for a task that is not a Lean task may be at most 100,000 bytes, and this file is 100,002. Nothing was uploaded or submitted.",
    );
    expect(svc.asked.map(({ method }) => method)).toEqual(["GET"]);
    expect(over.sign).not.toHaveBeenCalled();
    const unlisted = fakeChain(HIRED_HERE);
    expect(await setup(unlisted, service({ list: () => json({ error: "Not found." }, 404) })).submit(12n, "x".repeat(MAX_RESULT_BYTES + 1))).toMatchObject({ delivered: true });
  });

  it("delivers when the attempts cannot be read, since the hire is on the board", async () => {
    const chain = fakeChain(HIRED_HERE);
    expect(await setup(chain, service({ list: () => json({ error: "Not found." }, 404) })).submit(12n, FILE)).toMatchObject({ delivered: true });
    expect(chain.submit).toHaveBeenCalledOnce();
  });

  it("refuses to deliver a file other than the one that was hired", async () => {
    const chain = fakeChain(HIRED_HERE);
    const svc = service({ attempts: [view({ state: "rejected", attempt: 1, sha256: "ab".repeat(32) }), view({ state: "accepted", attempt: 2, sha256: "cd".repeat(32) })] });
    await expect(setup(chain, svc).submit(12n, FILE)).rejects.toThrow(
      `BrainChain hired this wallet for task 12 on attempt 2, whose SHA-256 is ${"cd".repeat(32)}, and this file's is ${SHA}. Deliver the file that attempt sent: the grade is the Lean check of the delivered file. Nothing was uploaded or submitted.`,
    );
    expect(svc.asked.map(({ method }) => method)).toEqual(["GET"]);
    expect(chain.submit).not.toHaveBeenCalled();
  });

  it("says the wallet needs ETH on BrainChain before anything is uploaded", async () => {
    const chain = fakeChain(HIRED_HERE, { ethBalance: vi.fn(async () => 0n) });
    const svc = service();
    await expect(setup(chain, svc).submit(12n, FILE)).rejects.toThrow(
      `${account.address} holds no ETH on BrainChain, and the submit is a transaction there. Send it a little ETH on BrainChain (\`npx -y brainchain-worker bridge --eth <amount>\` moves ETH there from Robinhood Chain), then call this tool again before 2027-01-16T08:00:00.000Z. Nothing was uploaded or submitted.`,
    );
    expect(svc.asked.map(({ method }) => method)).toEqual(["GET"]);
  });

  it("submits nothing after the deadline, or when the service does not take the result as sent", async () => {
    const late = fakeChain(HIRED_HERE);
    await expect(setup(late, service(), (Number(DEADLINE) + 1) * 1000).submit(12n, FILE)).rejects.toThrow("Task 12's deadline, 2027-01-16T08:00:00.000Z, has passed, so its result can no longer be submitted. Nothing was uploaded or submitted.");
    for (const [results, error] of [
      [() => json({ error: "Task 12 is not hired to this worker." }, 409), "BrainChain's service did not take the result (409: Task 12 is not hired to this worker). Nothing was submitted."],
      [() => json({ error: "busy" }, 503), "BrainChain's service did not take the result (503: busy). Nothing was submitted: call this tool again before the deadline."],
      [() => json({ uri: `${DESK}/results/12/x`, hash: NONE }), "BrainChain's service stored different bytes than were sent, so nothing was submitted. Call this tool again."],
      [() => json({ uri: `https://elsewhere.example/results/12/${HASH}`, hash: HASH }), `BrainChain's service gave a result address outside ${DESK}, so nothing was submitted.`],
    ] as const) {
      const chain = fakeChain(HIRED_HERE);
      await expect(setup(chain, service({ results })).submit(12n, FILE)).rejects.toThrow(error);
      expect(chain.submit).not.toHaveBeenCalled();
    }
  });

  it("passes on the board's refusal, and a submit it could not confirm as possiblyDelivered", async () => {
    const refused = fakeChain(HIRED_HERE, { submit: vi.fn(async () => Promise.reject(new Error("The task no longer waits for a result."))) });
    await expect(setup(refused).submit(12n, FILE)).rejects.toThrow("The task no longer waits for a result. The result was uploaded and is not on the board. Call this tool again to read where the task stands.");
    const unsure = fakeChain(HIRED_HERE, { submit: vi.fn(async () => ({ tx: TX, unconfirmed: "it has not confirmed yet" })) });
    expect(await setup(unsure).submit(12n, FILE)).toMatchObject({
      possiblyDelivered: true,
      tx: TX,
      done: false,
      retryAfterSeconds: 60,
      error: `The submit ${TX} was sent on BrainChain and it has not confirmed yet. It may still go through: call this tool again after retryAfterSeconds, which reads the board before it sends anything.`,
    });
  });

  it("reads a delivered task from the board, and sends nothing again", async () => {
    for (const [status, after] of [
      [3, "It waits for its grade, which BrainChain's Lean check of the delivered file decides."],
      [6, "The task is paid: the bounty less BrainChain's 3% fee."],
    ] as const) {
      const chain = fakeChain({ ...HIRED_HERE, status, resultHash: HASH });
      const svc = service({ attempts: [view({ state: "accepted" })] });
      expect(await setup(chain, svc).submit(12n, FILE)).toMatchObject({ status: ["", "", "", "submitted", "", "", "paid"][status], resultHash: HASH, done: true, next: `The result on the board is this file. ${after}` });
      expect(svc.asked.map(({ method }) => method)).toEqual(["GET"]);
      expect(chain.sign).not.toHaveBeenCalled();
    }
    const another = await setup(fakeChain({ ...HIRED_HERE, status: 3, resultHash: `0x${"11".repeat(32)}` })).submit(12n, FILE);
    expect(another).toMatchObject({ next: expect.stringMatching(/^The result on the board is another file: its keccak256 is 0x1111/) });
    const missed = await setup(fakeChain({ ...HIRED_HERE, status: 7 })).submit(12n, FILE);
    expect(missed).toMatchObject({ status: "refunded", next: "BrainChain hired this wallet for task 12, and no result reached the board before its deadline, 2027-01-16T08:00:00.000Z. The task reads refunded." });
  });

  it("says when the task was hired to another worker, with this wallet's attempts", async () => {
    const chain = fakeChain({ status: 2, model: workerId(other.address) });
    const svc = service({ attempts: [view({ attempt: 1, solver: other.address.toLowerCase(), sha256: "ab".repeat(32), state: "accepted" }), view({ attempt: 2, state: "queued" })] });
    const reply = (await setup(chain, svc).submit(12n, FILE)) as Record<string, unknown>;
    expect(reply).toMatchObject({ task: "12", status: "hired", hiredTo: other.address, attempts: [view({ attempt: 2, state: "queued" })], done: true, next: `Task 12 is hired to another worker, ${other.address}, so this wallet's attempts on it will not be hired.` });
    expect(svc.asked.map(({ method }) => method)).toEqual(["GET"]);
    expect(chain.sign).not.toHaveBeenCalled();
    expect(chain.submit).not.toHaveBeenCalled();
  });

  it("says when the task closed without a hire", async () => {
    expect(await setup(fakeChain({ status: 7 })).submit(12n, FILE)).toMatchObject({ status: "refunded", done: true, next: "Task 12 reads refunded and was never hired, so it takes no attempts." });
  });
});

/** A JSON-RPC node on this machine, answering as `answers` says. A thrown error carries the node's code and revert data. */
async function fakeNode(answers: Record<string, (params: unknown[]) => unknown>) {
  const received: Hex[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params: unknown[] };
    const reply = (body: object) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
    if (method === "eth_sendRawTransaction") received.push(params[0] as Hex);
    try {
      const answer = answers[method] ?? (method === "eth_sendRawTransaction" ? ([raw]: unknown[]) => keccak256(raw as Hex) : undefined);
      if (!answer) throw new Error(`no ${method} here`);
      reply({ result: answer(params) });
    } catch (error) {
      const { code = -32000, data } = error as { code?: number; data?: Hex };
      reply({ error: { code, message: (error as Error).message, ...(data ? { data } : {}) } });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received, close };
}

describe("the chain behind a Lean proof", () => {
  const boardErrors = parseAbi(["error TooLate()", "error BadStatus()", "error NotWorker()"]);
  const submitAbi = parseAbi(["function submit(uint256 id, bytes32 resultHash, string resultURI)"]);
  const URI = `${DESK}/results/12/${HASH}`;
  const onChain = {
    poster: POSTER,
    bounty: 1_000_000n,
    deadline: DEADLINE,
    status: 2,
    accepted: false,
    disputed: false,
    disputedByModel: false,
    model: workerId(account.address),
    briefHash: HASH,
    resultHash: NONE,
    submittedAt: 0n,
    gradedAt: 0n,
    disputedAt: 0n,
    postedAt: BigInt(NOW),
    payee: POSTER,
    feeRecipient: POSTER,
    feeBps: 300,
    hireThresholdBps: 0,
    gradeThresholdBps: 0,
    ruleThresholdBps: 0,
    gradeWindow: 0n,
    disputeWindow: 0n,
    ruleWindow: 0n,
  } as const;
  const ready = {
    eth_chainId: () => numberToHex(CHAIN),
    eth_getTransactionCount: () => "0x0",
    eth_getBlockByNumber: () => ({ number: "0x1", timestamp: "0x1", baseFeePerGas: "0x1" }),
    eth_maxPriorityFeePerGas: () => "0x1",
    eth_estimateGas: () => "0x30d40",
    eth_blockNumber: () => "0x2",
    eth_getBalance: () => "0x2386f26fc10000",
    eth_getTransactionByHash: ([hash]: unknown[]) => ({ hash, from: account.address, nonce: "0x0", blockNumber: null }),
    eth_getTransactionReceipt: ([hash]: unknown[]) => ({ transactionHash: hash, status: "0x1", blockNumber: "0x2", blockHash: `0x${"22".repeat(32)}`, logs: [], cumulativeGasUsed: "0x1", gasUsed: "0x1", effectiveGasPrice: "0x1", from: account.address, to: BOARD, transactionIndex: "0x0", type: "0x2", logsBloom: `0x${"0".repeat(512)}`, contractAddress: null }),
  };
  /** eth_call as the board and the DecisionLog answer it, with the board refusing a submit by `refuse` when given. */
  const calls = (refuse?: "TooLate" | "BadStatus" | "NotWorker") => ({
    eth_call: ([call]: unknown[]) => {
      const { to, data } = call as { to: string; data: Hex };
      if (to.toLowerCase() === config.brainchain.decisionLog.toLowerCase()) return encodeFunctionResult({ abi: parseAbi(["function brain() view returns (address)"]), functionName: "brain", result: brain.address });
      if (data.startsWith(encodeFunctionData({ abi: taskBoardAbi, functionName: "get", args: [12n] }).slice(0, 10))) return encodeFunctionResult({ abi: taskBoardAbi, functionName: "get", result: onChain });
      if (refuse) throw Object.assign(new Error("execution reverted"), { code: 3, data: encodeErrorResult({ abi: boardErrors, errorName: refuse }) });
      return "0x";
    },
  });
  const refusal = (message: string) => () => {
    throw new Error(message);
  };
  async function against(answers: Record<string, (params: unknown[]) => unknown>, work: (chain: ProofChain, node: Awaited<ReturnType<typeof fakeNode>>) => Promise<void>) {
    const node = await fakeNode({ ...ready, ...answers });
    try {
      await work(createProofChain({ ...config.brainchain, rpc: node.url }, account), node);
    } finally {
      node.close();
    }
  }

  it("reads the task from the board and the brain key from the DecisionLog", async () => {
    await against(calls(), async (chain) => {
      expect(await chain.task(12n)).toEqual({ poster: POSTER, deadline: DEADLINE, status: 2, model: workerId(account.address), resultHash: NONE });
      expect(await chain.brain()).toBe(brain.address);
      expect(await chain.ethBalance()).toBe(10n ** 16n);
    });
  });

  it("sends the submit to the board on BrainChain with the result's hash and address", async () => {
    await against(calls(), async (chain, node) => {
      expect(await chain.submit(12n, HASH, URI)).toEqual({ tx: keccak256(node.received[0]!) });
      const sent = parseTransaction(node.received[0]!);
      expect(sent).toMatchObject({ chainId: CHAIN, to: BOARD.toLowerCase(), gas: 200_000n });
      expect(decodeFunctionData({ abi: submitAbi, data: sent.data! })).toEqual({ functionName: "submit", args: [12n, HASH, URI] });
    });
  });

  it("names the board's refusal before anything is signed", async () => {
    for (const [refuse, said] of [
      ["TooLate", "The task's deadline passed before the result could be submitted."],
      ["BadStatus", "The task no longer waits for a result."],
      ["NotWorker", "The board has not hired this wallet for the task."],
    ] as const) {
      await against(calls(refuse), async (chain, node) => {
        await expect(chain.submit(12n, HASH, URI)).rejects.toThrow(said);
        expect(node.received).toHaveLength(0);
      });
    }
  });

  it("says the wallet needs ETH when the node refuses the submit for its balance, and hands back a submit it could not confirm", async () => {
    await against({ ...calls(), eth_sendRawTransaction: refusal("insufficient funds for gas * price + value") }, async (chain) => {
      await expect(chain.submit(12n, HASH, URI)).rejects.toThrow(`${account.address} needs a little ETH on BrainChain for the submit's gas.`);
    });
    await against({ ...calls(), eth_getTransactionReceipt: refusal("the node has no receipts") }, async (chain, node) => {
      expect(await chain.submit(12n, HASH, URI)).toEqual({ tx: keccak256(node.received[0]!), unconfirmed: "its receipt could not be read (the node has no receipts)" });
    });
  });
});
