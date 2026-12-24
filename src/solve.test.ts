import { linkSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { english, generateMnemonic, generatePrivateKey } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import { MAX_PROOF_BYTES } from "./attempts.js";
import { LEAN_WAIT_MS, literal, readBoard, resultOf, runSolve, SOLVE_USAGE, SolveUsageError, type SolveOptions } from "./solve.js";

/** A literal string as a regular expression: every character a pattern treats specially, a backslash included, is escaped. */
const escapeRegExp = (text: string) => text.replace(/[\\^$.*+?()[\]{}|~-]/g, "\\$&");

const CHECKS = 'RECORD = 367\nprint("valid set of " + str(len(solution["words"])) + " words; record to beat: " + str(RECORD))\nassert len(solution["words"]) > RECORD, "valid, but not above the record"';
const BRIEF = `Zero-error code, 7-cycle, length 5.\n\n\`\`\`python checks\n${CHECKS}\n\`\`\``;
const SLUG = "shannon-capacity-c7-5";
const GRADE = `0x${"82".repeat(32)}`;
const PAYER = "0x269cd35D2ce871e70221b577e877893fe3fee042";
const CLAIM = { wallet: "0x11aa…22bb", decision: "4990", at: "2026-11-26T08:00:00.000Z", windowEnds: "2026-12-03T08:00:00.000Z" };
const DESK = "https://brain.usebrainchain.com";
const BASE_USDC = { network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x7B1E3A3fB6CbC1E7a3b8d2b4bF2a5C5c1c7fA3e9", token: "USDC", maxPrice: 1_000_000n };

const boardBody = (open: boolean, claim: typeof CLAIM | null = null) => ({
  board: "https://usebrainchain.com/problems",
  open,
  asset: "USDC",
  payoutChain: "Base",
  windowDays: 7,
  problems: [
    {
      problem: SLUG,
      name: "Zero-error code, 7-cycle, length 5",
      record: { display: "367 words", holder: "Polak and Schrijver" },
      bounty: open ? { amount: 500, asset: "USDC" } : null,
      claim,
      answer: { format: '{"words": [[0, 2, 0, 2, 0], ...]}', note: "Distinct lists of five integers from 0 to 6." },
      briefId: `0x${"19".repeat(32)}`,
      request: { title: "Fifth power of the 7-cycle: more than 367 words", brief: BRIEF, levels: ["Passes the checks", "Fails the checks"], pass: 0 },
    },
  ],
});

const graded = (accepted: boolean, checks: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  grade: GRADE,
  state: "graded",
  accepted,
  answer: accepted ? "accept" : "reject",
  passProbability: accepted ? 0.97 : 0,
  checks: { language: "python", ...checks },
  decision: { id: "5123", page: "https://usebrainchain.com/decision?id=5123" },
  done: true,
  ...extra,
});

function world(options: { open?: boolean; claim?: typeof CLAIM; reply?: Record<string, unknown>; later?: Record<string, unknown>[]; file?: string; at?: string } = {}) {
  const lines: string[] = [];
  const grade = vi.fn(async (_request: unknown) => options.reply ?? graded(true, { outcome: "passed", output: "valid set of 368 words; record to beat: 367\n" }));
  const later = [...(options.later ?? [])];
  const getGrade = vi.fn(async (_id: string) => later.shift() ?? {});
  const fetched: string[] = [];
  const clock = { value: Date.parse(options.at ?? "2026-11-27T19:31:00Z") };
  const solve: SolveOptions = {
    boardUrl: "https://usebrainchain.com/problems.json",
    fetch: (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      fetched.push(url);
      if (url.endsWith("/problems.json")) return Response.json(boardBody(options.open ?? true, options.claim ?? null));
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch,
    desk: () => ({ desk: { grade, getGrade }, origin: DESK, cost: "0.25 USDC", wallet: PAYER, chain: "Base", pays: BASE_USDC }),
    read: async () => new TextEncoder().encode(options.file ?? JSON.stringify({ words: [[0, 2, 0, 2, 0], [0, 2, 1, 1, 2]] })),
    wait: async (ms) => {
      clock.value += ms;
    },
    log: (line) => lines.push(line),
    now: () => clock.value,
  };
  return { solve, lines, grade, getGrade, fetched };
}

describe("literal", () => {
  it("writes whole numbers, plain strings, lists and objects as text Python reads the same way", () => {
    expect(literal({ words: ["0101", "1010"], matrix: [[1, -1], [-1, 1]] })).toBe('{"words":["0101","1010"],"matrix":[[1,-1],[-1,1]]}');
    expect(resultOf({ words: [[0, 2]] })).toBe('```python\nsolution = {"words":[[0,2]]}\n```');
  });

  it("refuses what JSON and Python write differently, or what could be more than data", () => {
    for (const bad of [{ a: true }, { a: null }, { a: 1.5 }, { a: 2 ** 60 }, { a: 'x"y' }, { a: "x\\y" }, { a: "x\ny" }, { a: "`" }, { 'a"': 1 }, [1, 2], "words", 7]) {
      expect(() => literal(bad), JSON.stringify(bad)).toThrow(SolveUsageError);
    }
  });
});

describe("readBoard", () => {
  it("reads the board, with no bounty while closed and the answer that holds one when the board shows it", () => {
    expect(readBoard(boardBody(false)).problems[0]).toMatchObject({ bounty: null, claim: null });
    expect(readBoard(boardBody(true, CLAIM)).problems[0]).toMatchObject({ bounty: { amount: 500, asset: "USDC" }, claim: CLAIM });
    expect(readBoard(boardBody(true, { ...CLAIM, at: "soon" })).problems[0]!.claim).toBeNull();
  });

  it("says to update when the board is not in a format it knows", () => {
    for (const bad of [undefined, {}, { ...boardBody(true), problems: [{ problem: "x" }] }, { ...boardBody(true), open: "yes" }]) expect(() => readBoard(bad)).toThrow(/could not be read/);
  });
});

describe("runSolve", () => {
  it("lists the problems without making a paying client, naming no amount while bounties are closed", async () => {
    const w = world({ open: false });
    const desk = vi.spyOn(w.solve, "desk");
    expect(await runSolve([], w.solve)).toBe(0);
    const text = w.lines.join("\n");
    expect(text).toContain(`${SLUG}\n      Zero-error code, 7-cycle, length 5. Record to beat: 367 words (Polak and Schrijver).\n      Format:`);
    expect(text).toContain("Bounties are not open");
    expect(text).not.toMatch(/\d+ USDC/);
    expect(desk).not.toHaveBeenCalled();
  });

  it("lists who holds a bounty through its window, and who won it after", async () => {
    const held = world({ claim: CLAIM });
    await runSolve([], held.solve);
    expect(held.lines.join("\n")).toContain("Bounty: 500 USDC, held for 0x11aa…22bb until 2026-12-03 08:00 UTC.");
    const won = world({ claim: CLAIM, at: "2026-12-03T08:00:00Z" });
    await runSolve([], won.solve);
    expect(won.lines.join("\n")).toContain("Bounty: 500 USDC, won by 0x11aa…22bb.");
    const open = world();
    await runSolve([], open.solve);
    expect(open.lines.join("\n")).toContain("(Polak and Schrijver). Bounty: 500 USDC.\n");
  });

  it("sends the answer as one assignment with the problem's own request, and never says it came first", async () => {
    const w = world();
    expect(await runSolve([SLUG, "answer.json"], w.solve)).toBe(0);
    expect(w.grade).toHaveBeenCalledWith({
      title: "Fifth power of the 7-cycle: more than 367 words",
      brief: BRIEF,
      levels: ["Passes the checks", "Fails the checks"],
      pass: 0,
      result: '```python\nsolution = {"words":[[0,2,0,2,0],[0,2,1,1,2]]}\n```',
    });
    // The board file is the only thing read besides the grade itself.
    expect(w.fetched).toEqual(["https://usebrainchain.com/problems.json"]);
    expect(w.lines).toEqual([
      "Zero-error code, 7-cycle, length 5. Record to beat: 367 words (Polak and Schrijver).",
      `Sending answer.json to be checked. This costs 0.25 USDC from ${PAYER} on Base, whatever the verdict.`,
      "Checked: valid set of 368 words; record to beat: 367",
      "Accepted. Decision 5123: https://usebrainchain.com/decision?id=5123",
      "The 500 USDC bounty goes to the earliest accepted answer. https://usebrainchain.com/problems shows the answer that holds it, through its 7-day objection window.",
    ]);
    expect(w.lines.join("\n")).not.toMatch(/first/i);
  });

  it("says an earlier answer holds the bounty when the board shows one", async () => {
    const w = world({ claim: CLAIM });
    expect(await runSolve([SLUG, "answer.json"], w.solve)).toBe(0);
    expect(w.lines.at(-1)).toBe("The board shows an answer accepted on 2026-11-26 08:00 UTC holding the 500 USDC bounty (decision 4990). Yours is recorded, and takes its place only if that answer is withdrawn in its objection window.");
  });

  it("promises no bounty while they are closed", async () => {
    const w = world({ open: false });
    expect(await runSolve([SLUG, "answer.json"], w.solve)).toBe(0);
    expect(w.lines.at(-1)).toBe("Bounties are not open, so no bounty is paid for this answer.");
    expect(w.fetched).toEqual(["https://usebrainchain.com/problems.json"]);
  });

  it("gives the checker's own reason for a refusal, and exits 1", async () => {
    const tie = world({ reply: graded(false, { outcome: "failed", error: "AssertionError", output: "valid set of 367 words; record to beat: 367\nTraceback (most recent call last):\n  File \"<exec>\", line 18, in <module>\nAssertionError: valid, but not above the record\n" }) });
    expect(await runSolve([SLUG, "answer.json"], tie.solve)).toBe(1);
    expect(tie.lines.slice(2)).toEqual(["Checked: valid set of 367 words; record to beat: 367", "Refused: valid, but not above the record. Decision 5123: https://usebrainchain.com/decision?id=5123"]);

    const slow = world({ reply: graded(false, { outcome: "timed out", output: "" }) });
    expect(await runSolve([SLUG, "answer.json"], slow.solve)).toBe(1);
    expect(slow.lines.at(-1)).toContain("Refused: the checker ran out of time on this answer.");

    const judged = world({ reply: graded(false, { outcome: "passed", output: "valid set of 368 words; record to beat: 367\n" }, { passProbability: 0.41 }) });
    expect(await runSolve([SLUG, "answer.json"], judged.solve)).toBe(1);
    expect(judged.lines.at(-1)).toContain("Refused: the checker passed, and the graders did not accept the answer (pass probability 41%).");
  });

  it("reads a verdict that is not in yet until it is, and never sends the answer twice", async () => {
    const w = world({
      reply: { grade: GRADE, state: "paid", done: false, retryAfterSeconds: 20 },
      later: [{ grade: GRADE, state: "paid", done: false, retryAfterSeconds: 20 }, graded(true, { outcome: "passed", output: "valid set of 368 words; record to beat: 367\n" })],
    });
    expect(await runSolve([SLUG, "answer.json"], w.solve)).toBe(0);
    expect(w.grade).toHaveBeenCalledOnce();
    expect(w.getGrade).toHaveBeenCalledTimes(2);
    expect(w.lines).toContain("Accepted. Decision 5123: https://usebrainchain.com/decision?id=5123");
  });

  it("keeps reading a grade whose first reply timed out after paying, and reports its verdict", async () => {
    const timedOut = { grade: GRADE, possiblyCharged: true, done: false, error: "The desk did not confirm the grade (timeout). The payment may have gone through. Read it with brainchain_get_grade." };
    const w = world({ reply: timedOut, later: [{ grade: GRADE, error: "The desk has no grade with this id.", done: false, retryAfterSeconds: 60 }, graded(true, { outcome: "passed", output: "valid set of 368 words; record to beat: 367\n" })] });
    expect(await runSolve([SLUG, "answer.json"], w.solve)).toBe(0);
    expect(w.grade).toHaveBeenCalledOnce();
    expect(w.getGrade).toHaveBeenCalledTimes(2);
    expect(w.lines).toContain("Waiting for the verdict. Checking and grading can take a few minutes.");
    expect(w.lines).toContain("Accepted. Decision 5123: https://usebrainchain.com/decision?id=5123");
  });

  it("exits 2 and says not to send again when the verdict is still not in after fifteen minutes", async () => {
    const w = world({ reply: { grade: GRADE, possiblyCharged: true, done: false, error: "The desk did not confirm the grade (timeout). The payment may have gone through. Read it with brainchain_get_grade." } });
    expect(await runSolve([SLUG, "answer.json"], w.solve)).toBe(2);
    expect(w.grade).toHaveBeenCalledOnce();
    expect(w.lines.slice(-2)).toEqual([
      "The verdict is not in yet.",
      `Do not send the answer again. Read the verdict at https://brain.usebrainchain.com/x402/grades/${GRADE}`,
    ]);
  });

  it("stops when the desk says a timed-out answer was never charged", async () => {
    const w = world({ reply: { grade: GRADE, possiblyCharged: true, done: false, error: "timeout" } });
    w.getGrade.mockRejectedValueOnce(new Error("The desk has no grade with this id. This server sent it more than 10 minutes ago, so it was never charged, and it can be sent again."));
    expect(await runSolve([SLUG, "answer.json"], w.solve)).toBe(2);
    expect(w.lines.at(-1)).toContain("never charged, and it can be sent again");
  });

  it("refuses before paying: an unknown problem, a file that is not JSON, and an answer too long to check", async () => {
    const w = world();
    const desk = vi.spyOn(w.solve, "desk");
    await expect(runSolve(["cap-sets", "answer.json"], w.solve)).rejects.toThrow(`The board has no problem named cap-sets. It lists: ${SLUG}.`);
    await expect(runSolve([SLUG], w.solve)).rejects.toThrow(SolveUsageError);
    await expect(runSolve([SLUG, "answer.json"], world({ file: "words: 0101" }).solve)).rejects.toThrow('answer.json is not JSON. The answer\'s format is {"words": [[0, 2, 0, 2, 0], ...]}');
    await expect(runSolve([SLUG, "answer.json"], world({ file: JSON.stringify({ words: Array.from({ length: 6000 }, () => [0, 2, 0, 2, 0]) }) }).solve)).rejects.toThrow(/too long to check: with the checker it comes to \d{2},\d{3} characters/);
    expect(desk).not.toHaveBeenCalled();
    expect(w.grade).not.toHaveBeenCalled();
  });
});

describe("Lean problems", () => {
  const COMMIT = "9097e2f90e66d2f6244209cb1c07f7120d17ec53";
  const DECL = "CollatzConjecture.collatz_conjecture";
  const FILE = `import FormalConjectures.Wikipedia.CollatzConjecture\n\ntheorem OMA.solution : type_of% @${DECL} := by\n  exact proof_here\n`;
  const BRIEF = { title: `Prove or refute ${DECL} in Lean`, brief: "# Prove or refute it\n\n```lean check\n{}\n```", levels: ["Accepted: ...", "Not accepted: ..."], passIndex: 0, json: "{}", briefHash: `0x${"aa".repeat(32)}` };
  const upstream = (commit = COMMIT) => ({ repo: "google-deepmind/formal-conjectures", commit, file: "FormalConjectures/Wikipedia/CollatzConjecture.lean", line: 53 });
  const row = (extra: Record<string, unknown> = {}) => ({
    problem: "collatz-conjecture",
    kind: "lean",
    version: 1,
    name: "Collatz conjecture",
    bounty: 1000,
    pool: null,
    opened: "2026-11-28T10:39:00.000Z",
    lean: { decl: DECL, statement: "theorem collatz_conjecture (n : ℕ) (hn : n > 0) : ∃ m, collatzStep^[m] n = 1", upstream: upstream() },
    claim: null,
    command: null,
    ...extra,
  });
  const solved = row({ problem: "erdos-588", name: "Erdős 588", bounty: 100, pool: "monthly", lean: { decl: "Erdos588.erdos_588", statement: "theorem erdos_588 : True", upstream: upstream() }, claim: { login: "ThVerg", solved: "2026-12-13T23:23:15.000Z" } });
  const elsewhere = row({ problem: "pnp-unit-7", name: "A pequalnp unit", lean: { decl: "Unit7.main", statement: "theorem main : True" }, source: { name: "pequalnp.com", kind: "pequalnp" } });
  const leanBoard = (open = true, rows = [row(), solved, elsewhere]) => ({ ...boardBody(open), lean: rows });
  const offer = (amount = "500000", terms: Partial<typeof BASE_USDC> = {}) => {
    const { network, asset, payTo } = { ...BASE_USDC, ...terms };
    return Buffer.from(JSON.stringify({ x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:4663", asset: "0x1", payTo, amount }, { scheme: "exact", network, asset, payTo, amount }] })).toString("base64");
  };
  const leanGraded = (accepted: boolean, lean: Record<string, unknown>) => ({
    grade: GRADE,
    state: "graded",
    accepted,
    answer: accepted ? "accept" : "reject",
    passProbability: accepted ? 1 : 0,
    lean,
    decision: { id: "6120", page: "https://usebrainchain.com/decision?id=6120" },
    done: true,
  });
  const ACCEPTED = { outcome: "accepted", claim: "proof", reason: "", axioms: ["Classical.choice", "Quot.sound", "propext"], seconds: 997.4 };

  function leanWorld(options: { board?: unknown; file?: Uint8Array | string; brief?: Response; probe?: Response; reply?: Record<string, unknown>; later?: Record<string, unknown>[]; pays?: Partial<typeof BASE_USDC> } = {}) {
    const lines: string[] = [];
    const fetched: { url: string; method: string; body?: string }[] = [];
    const later = [...(options.later ?? [])];
    const grade = vi.fn(async (_request: unknown) => options.reply ?? { grade: GRADE, state: "paid", reason: "the Lean check is queued", done: false, retryAfterSeconds: 20 });
    const getGrade = vi.fn(async (_id: string) => later.shift() ?? { grade: GRADE, state: "paid", reason: "the Lean check is running", done: false, retryAfterSeconds: 20 });
    const waits: number[] = [];
    const clock = { value: Date.parse("2026-12-20T09:00:00Z") };
    const file = options.file ?? FILE;
    const solve: SolveOptions = {
      boardUrl: "https://usebrainchain.com/problems.json",
      fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        fetched.push({ url, method: init?.method ?? "GET", ...(typeof init?.body === "string" ? { body: init.body } : {}) });
        if (url.endsWith("/problems.json")) return Response.json(options.board ?? leanBoard());
        if (url.startsWith(`${DESK}/lean/brief?`)) return options.brief ?? Response.json(BRIEF);
        if (url === `${DESK}/x402/grades`) return options.probe ?? Response.json({ error: "Payment required" }, { status: 402, headers: { "payment-required": offer() } });
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch,
      desk: () => ({ desk: { grade, getGrade }, origin: DESK, cost: "0.25 USDC", wallet: PAYER, chain: "Base", pays: { ...BASE_USDC, ...options.pays } }),
      read: async () => (typeof file === "string" ? new TextEncoder().encode(file) : file),
      wait: async (ms) => {
        waits.push(ms);
        clock.value += ms;
      },
      log: (line) => lines.push(line),
      now: () => clock.value,
    };
    return { solve, lines, grade, getGrade, fetched, waits };
  }

  it("reads the Lean problems beside the records: the pinned commit, a bounty, and a problem the board shows solved", () => {
    const board = readBoard(leanBoard());
    expect(board.problems).toHaveLength(1);
    expect(board.asset).toBe("USDC");
    expect(board.lean).toEqual([
      { problem: "collatz-conjecture", name: "Collatz conjecture", bounty: 1000, pool: null, opened: "2026-11-28T10:39:00.000Z", decl: DECL, commit: COMMIT, claim: null },
      { problem: "erdos-588", name: "Erdős 588", bounty: 100, pool: "monthly", opened: "2026-11-28T10:39:00.000Z", decl: "Erdos588.erdos_588", commit: COMMIT, claim: { login: "ThVerg", solved: "2026-12-13T23:23:15.000Z" } },
      { problem: "pnp-unit-7", name: "A pequalnp unit", bounty: 1000, pool: null, opened: "2026-11-28T10:39:00.000Z", decl: "Unit7.main", claim: null },
    ]);
    // A board from before the Lean array reads as before; a Lean row without its theorem is not one this version knows.
    expect(readBoard(boardBody(true)).lean).toEqual([]);
    expect(() => readBoard(leanBoard(true, [row({ lean: { statement: "x" } })]))).toThrow(/could not be read/);
    expect(readBoard(leanBoard(true, [row({ lean: { decl: DECL, upstream: upstream("main") } })])).lean[0]).not.toHaveProperty("commit");
  });

  it("lists them a line each after the records, without making a paying client", async () => {
    const w = leanWorld();
    const desk = vi.spyOn(w.solve, "desk");
    expect(await runSolve([], w.solve)).toBe(0);
    const text = w.lines.join("\n");
    expect(text).toContain("Send an answer with: brainchain-mcp solve <problem> <file>\n\nLean problems: prove or disprove the theorem in Lean 4\n\n");
    expect(text).toContain("  collatz-conjecture: Collatz conjecture. Bounty: 1000 USDC.\n");
    expect(text).toContain("  erdos-588: Erdős 588. Solved by @ThVerg on 2026-12-13.\n");
    expect(text).toContain("  pnp-unit-7: A pequalnp unit. Its proof is not sent to BrainChain: https://usebrainchain.com/problems/pnp-unit-7.txt says where it goes.\n");
    expect(text).toContain("The first proof or disproof BrainChain accepts after a bounty opened wins it.\nSend a proof with: brainchain-mcp solve <problem> <file.lean>");
    expect(desk).not.toHaveBeenCalled();
    const pool = leanWorld({ board: leanBoard(true, [row({ pool: "monthly" })]) });
    await runSolve([], pool.solve);
    expect(pool.lines.join("\n")).toContain("  collatz-conjecture: Collatz conjecture. Bounty: 1000 USDC, from the monthly pool.\n");
    const closed = leanWorld({ board: leanBoard(false) });
    await runSolve([], closed.solve);
    expect(closed.lines.join("\n")).toContain("  collatz-conjecture: Collatz conjecture.\n");
    expect(closed.lines.join("\n")).toContain("Bounties are not open: proofs are checked and recorded, and none is paid.");
  });

  it("sends the file as it is under the desk's own brief, at the price the desk asks for it, and waits for the check", async () => {
    const w = leanWorld({
      later: [
        { grade: GRADE, state: "paid", reason: "the Lean check is running", done: false, retryAfterSeconds: 20 },
        ...Array.from({ length: 20 }, () => ({ grade: GRADE, state: "paid", reason: "the Lean check is running", done: false, retryAfterSeconds: 20 })),
        leanGraded(true, ACCEPTED),
      ],
    });
    expect(await runSolve(["collatz-conjecture", "Collatz.lean"], w.solve)).toBe(0);
    // The brief, then the 402 for this very answer, then the paid grade: nothing is paid before the price is known.
    expect(w.fetched.map((f) => `${f.method} ${f.url}`)).toEqual([
      "GET https://usebrainchain.com/problems.json",
      `GET ${DESK}/lean/brief?decl=${encodeURIComponent(DECL)}&commit=${COMMIT}&kind=either`,
      `POST ${DESK}/x402/grades`,
    ]);
    const sent = { title: BRIEF.title, brief: BRIEF.brief, levels: BRIEF.levels, pass: 0, result: FILE };
    expect(JSON.parse(w.fetched[2]!.body!)).toEqual(sent);
    expect(w.grade).toHaveBeenCalledExactlyOnceWith(sent);
    // A check is asked about once a minute, whatever the desk suggests for a grade.
    expect(w.waits.every((ms) => ms === 60_000)).toBe(true);
    expect(w.getGrade).toHaveBeenCalledTimes(22);
    expect(w.lines).toEqual([
      `Collatz conjecture. Sending Collatz.lean (${FILE.length} bytes) to BrainChain's Lean check, against ${DECL} at formal-conjectures 9097e2f9.`,
      `This costs 0.5 USDC from ${PAYER} on Base, whatever the verdict.`,
      `Paid. The verdict will be at ${DESK}/x402/grades/${GRADE}, free to read: this command can be stopped and the verdict read there later. Do not send the file again.`,
      "09:00 UTC  the Lean check is queued.",
      "09:01 UTC  the Lean check is running.",
      "09:16 UTC  Still waiting for the check, 16 min in.",
      `Accepted: the Lean kernel accepts the file as a proof of ${DECL}, on Classical.choice, Quot.sound, propext. Checked in 997 s. Decision 6120: https://usebrainchain.com/decision?id=6120`,
      "The 1000 USDC bounty goes to the first proof or disproof BrainChain accepts after it opened on 2026-11-28 10:39 UTC. https://usebrainchain.com/problems shows who holds it.",
    ]);
    expect(w.lines.join("\n")).not.toMatch(/you (came|were) first|wins the bounty/i);
  });

  it("sends a file with a byte order mark byte for byte, and says a disproof is one", async () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(FILE)]);
    const w = leanWorld({ file: bom, reply: leanGraded(true, { ...ACCEPTED, claim: "disproof", axioms: [] }) });
    expect(await runSolve(["collatz-conjecture", "Collatz.lean"], w.solve)).toBe(0);
    expect((w.grade.mock.calls[0]![0] as { result: string }).result).toBe(`﻿${FILE}`);
    expect(w.lines).toContain(`Accepted: the Lean kernel accepts the file as a disproof of ${DECL}. Checked in 997 s. Decision 6120: https://usebrainchain.com/decision?id=6120`);
  });

  it("gives the check's reason for a rejected file, and exits 1", async () => {
    const w = leanWorld({ reply: leanGraded(false, { outcome: "rejected", stage: "lint", reason: "lint: sorry is not allowed (4:3)", seconds: 2 }) });
    expect(await runSolve(["collatz-conjecture", "Collatz.lean"], w.solve)).toBe(1);
    expect(w.lines.at(-1)).toBe("Refused: lint: sorry is not allowed (4:3). Decision 6120: https://usebrainchain.com/decision?id=6120");
    expect(w.getGrade).not.toHaveBeenCalled();
  });

  it("says a proof of a problem the board shows solved wins no bounty, before and after paying", async () => {
    const w = leanWorld({ reply: leanGraded(true, ACCEPTED) });
    expect(await runSolve(["erdos-588", "Erdos588.lean"], w.solve)).toBe(0);
    expect(w.lines[1]).toBe("The board shows this problem solved, so a proof sent now is checked and recorded, and wins no bounty.");
    expect(w.lines.at(-1)).toBe("The board showed this problem solved before this proof was sent, so it wins no bounty.");
    const closed = leanWorld({ board: leanBoard(false), reply: leanGraded(true, ACCEPTED) });
    expect(await runSolve(["collatz-conjecture", "Collatz.lean"], closed.solve)).toBe(0);
    expect(closed.lines.at(-1)).toBe("Bounties are not open, so no bounty is paid for this proof.");
  });

  it("never reads a key file, a file that links to one or sits with keys, or a file that is not Lean, and never sends key material", async () => {
    const home = mkdtempSync(join(tmpdir(), "solve-home-"));
    const work = mkdtempSync(join(tmpdir(), "solve-work-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    try {
      const key = generatePrivateKey();
      mkdirSync(join(home, ".brainchain"), { mode: 0o700 });
      const payer = join(home, ".brainchain", "payer.key");
      writeFileSync(payer, `${key}\n`, { mode: 0o600 });
      const at = (name: string, text = FILE) => (writeFileSync(join(work, name), text), join(work, name));
      const { symlinkSync } = await import("node:fs");
      symlinkSync(payer, join(work, "Proof.lean"));
      linkSync(payer, join(work, "Hard.lean"));
      mkdirSync(join(home, ".ssh"));
      writeFileSync(join(home, ".ssh", "Id.lean"), FILE);
      mkdirSync(join(work, "Dir.lean"));
      const wallet = at("wallet.key", key.slice(2));
      const env = { BRAINCHAIN_PAYER_KEY_FILE: wallet };
      const keyFile = (what: string) => new RegExp(`which is ${escapeRegExp(what)}\\. brainchain-mcp never sends a key file, so nothing was read or sent\\.$`);
      const keyFolder = (folder: string) => new RegExp(`which is inside ${escapeRegExp(folder)}, where keys and settings are kept\\. brainchain-mcp reads no file there, so nothing was read or sent\\.$`);
      const send = (problem: string, file: string) => {
        const w = leanWorld({ reply: leanGraded(true, ACCEPTED) });
        const solve = { ...w.solve, env, read: (path: string) => readFile(path) };
        return { w, done: runSolve([problem, file], solve) };
      };
      for (const [problem, file, why] of [
        ["collatz-conjecture", "~/.brainchain/payer.key", keyFile("the key file ~/.brainchain/payer.key")],
        ["collatz-conjecture", payer, keyFile("the key file ~/.brainchain/payer.key")],
        ["collatz-conjecture", join(work, "Proof.lean"), keyFile("the key file ~/.brainchain/payer.key")],
        ["collatz-conjecture", join(work, "Hard.lean"), keyFile("the key file ~/.brainchain/payer.key")],
        ["collatz-conjecture", wallet, keyFile("the key file BRAINCHAIN_PAYER_KEY_FILE names")],
        ["collatz-conjecture", "~/.brainchain/notes.lean", keyFolder("~/.brainchain")],
        ["collatz-conjecture", join(home, ".ssh", "Id.lean"), keyFolder("~/.ssh")],
        ["collatz-conjecture", at(".env", "DEPLOYER=1\n"), /which is an environment file, where settings and often keys are kept\. brainchain-mcp never sends one/],
        ["collatz-conjecture", join(work, "Dir.lean"), /Dir\.lean is not a regular file\.$/],
        ["collatz-conjecture", at("notes.txt"), /notes\.txt(?:, which leads to \S+notes\.txt,)? is not a Lean file: send the \.lean file itself\.$/],
        ["collatz-conjecture", at("Leak.lean", `${FILE}-- ${key.slice(2)}\n`), /Leak\.lean contains 64 hex digits in a row, the form of a private key\. A Lean proof never needs one, so nothing was signed or sent\./],
        ["collatz-conjecture", at("Words.lean", `${FILE}-- ${generateMnemonic(english)}\n`), /Words\.lean contains a seed phrase\. A Lean proof never needs one/],
        [SLUG, payer, keyFile("the key file ~/.brainchain/payer.key")],
        [SLUG, at("answer.json", `{"words": [[0, 2, 0, 2, 0]], "note": "-----BEGIN PRIVATE KEY-----"}`), /answer\.json contains a private key\./],
      ] as const) {
        const { w, done } = send(problem, file);
        const desk = vi.spyOn(w.solve, "desk");
        await expect(done).rejects.toThrow(SolveUsageError);
        await expect(send(problem, file).done).rejects.toThrow(why);
        expect(desk).not.toHaveBeenCalled();
        expect(w.grade).not.toHaveBeenCalled();
        expect(w.fetched.filter((f) => !f.url.endsWith("/problems.json"))).toEqual([]);
      }
      const ok = send("collatz-conjecture", at("Solution.lean"));
      expect(await ok.done).toBe(0);
      expect(ok.w.grade).toHaveBeenCalledTimes(1);
      expect((ok.w.grade.mock.calls[0]![0] as { result: string }).result).toBe(FILE);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("holds a paid Lean answer to the limit of a worker's attempt, and says so in its usage", () => {
    expect(MAX_PROOF_BYTES).toBe(524_288);
    expect(SOLVE_USAGE).toContain("The file is sent as it is, up to 524,288 bytes.");
  });

  it("refuses before paying a file the check would refuse, and a problem whose proof goes elsewhere", async () => {
    const big = `${FILE}${"-".repeat(MAX_PROOF_BYTES - FILE.length)}`;
    const fits = leanWorld({ file: big, reply: leanGraded(true, ACCEPTED) });
    expect(await runSolve(["collatz-conjecture", "Collatz.lean"], fits.solve)).toBe(0);
    for (const [file, why] of [
      [`${big}-`, "Collatz.lean is 524,289 bytes. BrainChain's Lean check takes at most 524,288."],
      [new Uint8Array([0x74, 0x68, 0xff, 0x0a]), "Collatz.lean is not UTF-8 text. Send the .lean file itself."],
      [" \n", "Collatz.lean is empty."],
      ["\u0001".repeat(400_000), /comes to 2,400,\d{3} bytes once escaped for sending, and the desk reads at most 2,097,152/],
    ] as const) {
      const w = leanWorld({ file });
      const desk = vi.spyOn(w.solve, "desk");
      await expect(runSolve(["collatz-conjecture", "Collatz.lean"], w.solve)).rejects.toThrow(why);
      expect(w.grade).not.toHaveBeenCalled();
      if (typeof file !== "string" || file.length < 400_000) expect(desk).not.toHaveBeenCalled();
    }
    const w = leanWorld();
    await expect(runSolve(["pnp-unit-7", "Unit.lean"], w.solve)).rejects.toThrow("pnp-unit-7 is not proved by sending the proof to BrainChain: https://usebrainchain.com/problems/pnp-unit-7.txt says where its proof goes.");
    await expect(runSolve(["cap-sets", "a.json"], w.solve)).rejects.toThrow(`The board has no problem named cap-sets. It lists: ${SLUG}, and 3 Lean problems, which brainchain-mcp solve lists.`);
    expect(w.grade).not.toHaveBeenCalled();
  });

  it("exits 2 without paying when the desk gives no brief, is not taking Lean answers, is full, or asks more than this server pays", async () => {
    const cases: [Parameters<typeof leanWorld>[0], string][] = [
      [{ brief: Response.json({ error: "Erdos1.erdos_1 is not a theorem of formal-conjectures at 9097e2f9." }, { status: 400 }) }, `BrainChain gave no brief for ${DECL}: Erdos1.erdos_1 is not a theorem of formal-conjectures at 9097e2f9. Nothing was charged.`],
      [{ brief: new Response("not found", { status: 404 }) }, `BrainChain gave no brief for ${DECL}: it answered 404. Nothing was charged.`],
      [{ probe: Response.json({ error: "BrainChain is not taking Lean answers yet. Nothing was charged." }, { status: 400 }) }, "BrainChain is not taking Lean answers yet. Nothing was charged."],
      [
        { probe: Response.json({ error: "BrainChain's Lean check already has 4 paid answers to decide, the most it takes at once. Nothing was charged; try again later." }, { status: 503, headers: { "retry-after": "600" } }) },
        "BrainChain's Lean check already has 4 paid answers to decide, the most it takes at once. Nothing was charged; try again later.",
      ],
      [{ probe: new Response(null, { status: 402, headers: { "payment-required": offer("5000000") } }) }, "The desk asks 5 USDC for a Lean answer, above this server's limit of 1 USDC a payment. Set BRAINCHAIN_MAX_PRICE_UNITS to 5000000 or more to pay it. Nothing was charged."],
      [{ pays: { payTo: "0x0000000000000000000000000000000000000001" } }, "The desk does not take a Lean answer in USDC paid to 0x0000000000000000000000000000000000000001 on eip155:8453, which is how this server pays. Check BRAINCHAIN_PAY_ON. Nothing was charged."],
    ];
    for (const [options, why] of cases) {
      const w = leanWorld(options);
      expect(await runSolve(["collatz-conjecture", "Collatz.lean"], w.solve)).toBe(2);
      expect(w.lines.at(-1)).toBe(why);
      expect(w.grade).not.toHaveBeenCalled();
    }
  });

  it("waits six hours at most, then says where to read the verdict and not to send the file again", async () => {
    const w = leanWorld();
    expect(await runSolve(["collatz-conjecture", "Collatz.lean"], w.solve)).toBe(2);
    expect(w.waits.reduce((a, b) => a + b, 0)).toBe(LEAN_WAIT_MS);
    expect(w.grade).toHaveBeenCalledOnce();
    expect(w.lines.filter((line) => line.includes("Still waiting"))).toHaveLength(23);
    expect(w.lines.slice(-2)).toEqual(["The verdict is not in after 6.0 h (state: paid).", `Do not send the file again. Read the verdict at ${DESK}/x402/grades/${GRADE}`]);
  });

  it("stops waiting when the check gives up on the file, which is no verdict", async () => {
    const why = "BrainChain's Lean check could not decide this file, so no verdict is recorded. BrainChain is looking into it; write to hello@usebrainchain.com with this grade's id.";
    const w = leanWorld({ later: [{ grade: GRADE, state: "paid", reason: why, undecidedAt: "2026-12-20T09:01:00.000Z", done: false }] });
    expect(await runSolve(["collatz-conjecture", "Collatz.lean"], w.solve)).toBe(2);
    expect(w.getGrade).toHaveBeenCalledOnce();
    expect(w.lines.slice(-2)).toEqual([why, `Do not send the file again: BrainChain settles this one. Its grade is at ${DESK}/x402/grades/${GRADE}`]);
  });
});
