// brainchain_submit_lean_proof against the brain's own code. The blocks marked below are copied verbatim from
// the brain BrainChain runs on mainnet (release 19): the two messages, the lines that read the text, hash it and
// recover the worker from its signature, the receipt it answers with, proofOf and sha256; then the sizes a delivered
// result may have. A change on either side that would make the live brain refuse the tool's attempt or delivery, or
// the tool refuse what the brain takes, fails here.
import { createHash } from "node:crypto";

import { keccak256, recoverMessageAddress, toBytes, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import {
  attemptMessage as toolAttemptMessage,
  createLeanProofs,
  MAX_LEAN_RESULT_BYTES as TOOL_MAX_LEAN_RESULT_BYTES,
  MAX_PROOF_BYTES as TOOL_MAX_PROOF_BYTES,
  MAX_RESULT_BYTES as TOOL_MAX_RESULT_BYTES,
  proofSha256,
  receiptMessage as toolReceiptMessage,
  workerId,
  type ProofChain,
} from "./attempts.js";
import { leanAttempt } from "./tools.js";

// ---- verbatim from the release 19 brain ----------------------------------------------------------------------------
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const MAX_PROOF_BYTES = 524_288;
const WHOLE_FENCE = /^```(?:lean4?)?[^\S\n]*\n([\s\S]*?)\n?```$/i;

/** The Lean file a result delivers: the result itself, or the one ```lean fence it consists of. */
function proofOf(result: string): string {
  const trimmed = result.trim();
  const fenced = WHOLE_FENCE.exec(trimmed)?.[1];
  return fenced !== undefined && !fenced.includes("```") ? `${fenced}\n` : result;
}

interface Attempt {
  task: string;
  seq: number;
  solver: Address;
  sha256: string;
  hash: Hex;
  receivedAt: number;
  receipt: Hex;
  state: string;
}

/** What the worker signs: the chain, the board, the task and the keccak256 of exactly the text it sends, as /results has it. */
function attemptMessage(chainId: bigint, board: Address, task: bigint, hash: Hex): string {
  return `BrainChain lean attempt v1\nchain ${chainId}\nboard ${board.toLowerCase()}\ntask ${task}\nhash ${hash}`;
}

/** What the brain signs back: the attempt's place among the task's attempts and when it was received. */
function receiptMessage(chainId: bigint, board: Address, a: Pick<Attempt, "task" | "seq" | "solver" | "sha256" | "receivedAt">): string {
  return `BrainChain lean attempt receipt v1\nchain ${chainId}\nboard ${board.toLowerCase()}\ntask ${a.task}\nattempt ${a.seq}\nsolver ${a.solver}\nsha256 ${a.sha256}\nreceived ${a.receivedAt}`;
}
// ---- end of the verbatim copy -------------------------------------------------------------------------------------

// ---- verbatim from the release 19 brain: results.ts ------------------------------------------------------------------
/** Most bytes of text one result may carry. */
const MAX_RESULT_BYTES = 100_000;
/** A Lean task's result is its file, bare or in a ```lean fence, and may run longer. */
const MAX_LEAN_RESULT_BYTES = MAX_PROOF_BYTES + 1_024;
// ---- end of the verbatim copy -------------------------------------------------------------------------------------

/**
 * Whether the brain, with its Lean check on, takes a result for a task and goes on to grade it: the two size checks of
 * its /results upload, then the one its loop makes on a Lean task's delivery before it asks the check, in its own words.
 */
function brainDelivers(text: string, lean: boolean): boolean {
  const bytes = toBytes(text);
  if (bytes.byteLength > MAX_LEAN_RESULT_BYTES) return false;
  if (bytes.byteLength > MAX_RESULT_BYTES && !lean) return false;
  if (!lean) return true;
  const proof = proofOf(text);
  const size = Buffer.byteLength(proof, "utf8");
  return !(size === 0 || size > MAX_PROOF_BYTES);
}

/** The brain's submit() for one attempt, its checks in its own words, with a fixed clock and every worker hireable. */
async function brainTakes(options: { chainId: bigint; board: Address; sign: (message: string) => Promise<Hex>; now: number }, body: { task: string; text: string; signature: string }) {
  const { task, text, signature } = body;
  const fail = (status: number, error: string) => ({ status, body: { error } });
  // verbatim from submit():
  const bytes = toBytes(text);
  if (bytes.byteLength > MAX_PROOF_BYTES) return fail(413, `The file is ${bytes.byteLength} bytes; at most ${MAX_PROOF_BYTES} are accepted.`);
  const hash = keccak256(bytes);
  let solver: Address;
  try {
    solver = (await recoverMessageAddress({ message: attemptMessage(options.chainId, options.board, BigInt(task), hash), signature: signature as Hex })).toLowerCase() as Address;
  } catch {
    return fail(400, "The signature could not be read.");
  }
  const proof = proofOf(text);
  const digest = sha256(proof);
  // receiptOf(), as submit() answers a new attempt:
  const a: Attempt = { task, seq: 1, solver, sha256: digest, hash, receivedAt: options.now, receipt: "0x", state: "queued" };
  a.receipt = await options.sign(receiptMessage(options.chainId, options.board, a));
  return {
    status: 202,
    body: {
      task: a.task,
      attempt: a.seq,
      solver: a.solver,
      sha256: a.sha256,
      hash: a.hash,
      receivedAt: new Date(a.receivedAt * 1000).toISOString(),
      state: a.state,
      receipt: { message: receiptMessage(options.chainId, options.board, a), signature: a.receipt },
      slots: { used: 1, of: 2 },
    },
  };
}

const NOW = 1_800_000_000;
const DESK = "https://brain.usebrainchain.com";
const NO_HASH: Hex = `0x${"0".repeat(64)}`;
const MAINNET = { rpc: "http://127.0.0.1:1", chainId: 274663, board: "0xf72857aABB25Fe1393b57d2356A090A7000ED13e", decisionLog: "0x53e0137e45C8bAc1018802aD36060cDda3B159F0" } as const;
const TESTNET = { rpc: "http://127.0.0.1:1", chainId: 274630, board: "0x7A7cC5D35A642CCc268C7B263fF800bc7eBD52A4", decisionLog: "0x4E4cB48f3802bD519E0Eed896dF82197B0ecBc09" } as const;

function setup(brainchain: typeof MAINNET | typeof TESTNET) {
  const worker = privateKeyToAccount(generatePrivateKey());
  const brain = privateKeyToAccount(generatePrivateKey());
  const taken: { recovered: Address; status: number }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${DESK}/lean/attempts/12`) return new Response(JSON.stringify({ task: "12", attempts: [] }), { status: 200 });
    const response = await brainTakes({ chainId: BigInt(brainchain.chainId), board: brainchain.board, sign: (message) => brain.signMessage({ message }), now: NOW }, JSON.parse(String(init?.body)));
    if ("solver" in response.body) taken.push({ recovered: response.body.solver, status: response.status });
    return new Response(JSON.stringify(response.body), { status: response.status });
  }) as typeof globalThis.fetch;
  const chain: ProofChain = {
    account: worker.address,
    task: async () => ({ poster: "0x00000000000000000000000000000000000000Aa", deadline: BigInt(NOW + 7_200), status: 1, model: NO_HASH, resultHash: NO_HASH }),
    brain: async () => brain.address,
    ethBalance: async () => 0n,
    sign: (message) => worker.signMessage({ message }),
    submit: async () => {
      throw new Error("not delivering");
    },
  };
  const proofs = createLeanProofs({ config: { desk: DESK, brainchain }, signer: () => worker, fetch, connect: () => chain, now: () => NOW * 1000 });
  return { worker, brain, taken, proofs };
}

describe("brainchain_submit_lean_proof against the live brain's code", () => {
  const files = [
    "import FormalConjectures.ErdosProblems.«1»\n\ntheorem OMA.solution : type_of% @Erdos1.erdos_1 := by\n  decide\n",
    "﻿import Mathlib\r\n-- ∀ ε > 0, ∃ δ\r\ntheorem OMA.solution : True := trivial", // a byte order mark, CRLF, no final newline
    "```lean\ntheorem OMA.solution : True := trivial\n```\n", // one fence: the brain records the SHA-256 of what is inside it
  ];

  it("signs the message the brain recovers the wallet from, and verifies the receipt the brain signs back", async () => {
    for (const brainchain of [MAINNET, TESTNET]) {
      for (const text of files) {
        const { worker, brain, taken, proofs } = setup(brainchain);
        const reply = (await proofs.submit(12n, text)) as Record<string, unknown>;
        expect(taken).toEqual([{ recovered: worker.address.toLowerCase(), status: 202 }]);
        expect(reply.receiptCheck).toEqual({ verified: true, signer: brain.address });
        expect(reply.sha256).toBe(sha256(proofOf(text)));
        expect(proofSha256(text)).toBe(sha256(proofOf(text)));
      }
    }
  });

  it("writes both messages character for character as the brain does", () => {
    const board = "0xF72857aABB25Fe1393b57d2356A090A7000ED13e" as Address;
    for (const [chainId, task] of [[274663, 1n], [274630, 12n], [4663, 999_999_999_999_999_999n]] as const) {
      const hash = keccak256(toBytes(`file ${task}`));
      expect(toolAttemptMessage(chainId, board, task, hash)).toBe(attemptMessage(BigInt(chainId), board, task, hash));
      const digest = sha256(`file ${task}`);
      expect(toolReceiptMessage(chainId, board, { task, attempt: 3, solver: "0xABCDEF0000000000000000000000000000000001", sha256: digest, received: NOW })).toBe(
        receiptMessage(BigInt(chainId), board, { task: task.toString(), seq: 3, solver: "0xabcdef0000000000000000000000000000000001", sha256: digest, receivedAt: NOW }),
      );
    }
  });
});

describe("brainchain_submit_lean_proof's delivery against the live brain's limits", () => {
  /** A task hired to the tool's wallet: for a Lean task, on the attempt BrainChain lists for this text; otherwise with none listed. */
  function hired(text: string, lean: boolean) {
    const worker = privateKeyToAccount(generatePrivateKey());
    const uploads: string[] = [];
    const listed = lean ? [{ attempt: 1, solver: worker.address.toLowerCase(), sha256: proofSha256(text), receivedAt: new Date(NOW * 1000).toISOString(), state: "accepted" }] : [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === `${DESK}/lean/attempts/12`) return new Response(JSON.stringify({ task: "12", attempts: listed }), { status: 200 });
      const body = JSON.parse(String(init?.body)) as { text: string };
      uploads.push(body.text);
      const hash = keccak256(toBytes(body.text));
      return new Response(JSON.stringify({ uri: `${DESK}/records/${hash}.txt`, hash }), { status: 200 });
    }) as typeof globalThis.fetch;
    const chain: ProofChain = {
      account: worker.address,
      task: async () => ({ poster: "0x00000000000000000000000000000000000000Aa", deadline: BigInt(NOW + 7_200), status: 2, model: workerId(worker.address), resultHash: NO_HASH }),
      brain: async () => worker.address,
      ethBalance: async () => 1n,
      sign: (message) => worker.signMessage({ message }),
      submit: async () => ({ tx: `0x${"fe".repeat(32)}` }),
    };
    return { uploads, proofs: createLeanProofs({ config: { desk: DESK, brainchain: MAINNET }, signer: () => worker, fetch, connect: () => chain, now: () => NOW * 1000 }) };
  }

  it("uses the brain's limits", () => {
    expect([TOOL_MAX_PROOF_BYTES, TOOL_MAX_RESULT_BYTES, TOOL_MAX_LEAN_RESULT_BYTES]).toEqual([MAX_PROOF_BYTES, MAX_RESULT_BYTES, MAX_LEAN_RESULT_BYTES]);
  });

  it("uploads exactly the results the brain takes and grades, at each limit and one byte past it", async () => {
    // A fence whose opening line is padded with spaces to `total` bytes in all, around a Lean file of `file` bytes.
    const fenced = (total: number, file: number) => `\`\`\`lean${" ".repeat(total - file - 11)}\n${"a".repeat(file - 1)}\n\`\`\``;
    const texts = [
      ...[MAX_RESULT_BYTES, MAX_PROOF_BYTES, MAX_LEAN_RESULT_BYTES].flatMap((n) => ["a".repeat(n), "a".repeat(n + 1), "é".repeat(n / 2), "é".repeat(n / 2 + 1)]),
      fenced(MAX_LEAN_RESULT_BYTES, MAX_PROOF_BYTES),
      fenced(MAX_LEAN_RESULT_BYTES + 1, MAX_PROOF_BYTES),
      fenced(MAX_PROOF_BYTES + 12, MAX_PROOF_BYTES + 1),
      fenced(MAX_RESULT_BYTES + 12, MAX_RESULT_BYTES),
    ];
    for (const lean of [false, true]) {
      for (const text of texts) {
        const { uploads, proofs } = hired(text, lean);
        const outcome = await proofs.submit(12n, text).then(
          () => "delivered",
          (error: Error) => error.message,
        );
        const what = `${lean ? "Lean" : "other"} task, ${toBytes(text).byteLength} bytes`;
        if (brainDelivers(text, lean)) {
          expect(outcome, what).toBe("delivered");
          expect(uploads, what).toEqual([text]);
        } else {
          expect(outcome, what).toMatch(/ Nothing was uploaded or submitted\.$/);
          expect(uploads, what).toEqual([]);
        }
      }
    }
  });

  it("sends an attempt of exactly 524,288 bytes, which the brain takes, and none a byte longer", async () => {
    const { taken, proofs } = setup(MAINNET);
    const text = "é".repeat(MAX_PROOF_BYTES / 2);
    await proofs.submit(12n, leanAttempt({ task: "12", proof: text }).proof);
    expect(taken.map((t) => t.status)).toEqual([202]);
    expect(() => leanAttempt({ task: "12", proof: `${text}a` })).toThrow("proof is 524,289 bytes; the limit is 524,288.");
  });
});
