import { readFileSync } from "node:fs";

import { encodeAbiParameters, encodeEventTopics, keccak256, numberToHex, parseAbi, toBytes, toEventSelector, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import { resolveConfig } from "./config.js";
import { HOSTED_TOOLS } from "./hosted.js";
import { taskKind } from "./kind.js";
import { wire } from "./server.js";
import { BOARDS, ENOUGH_TASKS, gradeTimes, MAX_RECENT, SIMILAR_NAME, SIMILAR_TOOL, similarTasks, spoken } from "./similar.js";

const config = resolveConfig({});
const { board, executor } = BOARDS.mainnet.at(-1)!;
const first = BOARDS.mainnet[0]!;
const AGENT: Address = "0x00000000000000000000000000000000000000d1";
const ZERO = `0x${"0".repeat(64)}` as Hex;
const EXTRACTION = "Turn the invoice below into JSON with vendor and total.";
const CODE = "Write a Python function that adds two numbers.";

const v3 = parseAbi([
  "event Posted(uint256 indexed id, address indexed poster, uint128 bounty, uint64 deadline, bytes32 briefHash, string briefURI)",
  "event WorkerHired(uint256 indexed id, bytes32 indexed model, uint256 indexed decisionId)",
  "event WorkGraded(uint256 indexed id, uint256 indexed decisionId, bool accepted)",
  "event BountyPaid(uint256 indexed id, bytes32 indexed model, address indexed account, uint128 bounty, uint128 fee)",
  "event BountyRefunded(uint256 indexed id, address indexed poster, uint128 amount, uint8 reason)",
]);
const v2 = parseAbi([
  "event BountyPaid(uint256 indexed id, bytes32 indexed model, address indexed account, uint128 amount)",
  "event BountyRefunded(uint256 indexed id, address indexed poster, uint128 amount)",
]);
const POSTED = toEventSelector(v3[0]);

interface Fake {
  id: number;
  block?: number;
  on?: Address;
  poster?: Address;
  title?: string;
  brief?: string;
  uri?: string;
  hired?: number;
  graded?: number;
  accepted?: boolean;
  paid?: boolean;
  /** A refund's reason, or null on the first board, which gave none. */
  refund?: number | null;
}

function world(tasks: Fake[], head = 1_500) {
  const state = { head, down: false, sent: [] as string[], posted: [] as [number, number][] };
  const logsOf = (task: Fake) => {
    const on = task.on ?? board;
    const id = BigInt(task.id);
    const log = (abi: typeof v3 | typeof v2, eventName: string, indexed: Record<string, unknown>, types: string[], data: unknown[], at = 0) => ({
      address: on.toLowerCase(),
      topics: encodeEventTopics({ abi, eventName, args: { id, ...indexed } } as never),
      data: encodeAbiParameters(types.map((type) => ({ type })), data),
      blockNumber: numberToHex(task.block ?? 1), blockTimestamp: numberToHex(at), blockHash: ZERO, transactionHash: ZERO, transactionIndex: "0x0", logIndex: "0x0", removed: false,
    });
    const json = JSON.stringify({ title: task.title ?? `Task ${task.id}`, brief: task.brief ?? EXTRACTION });
    const uri = task.uri ?? `data:application/json;base64,${Buffer.from(json).toString("base64")}`;
    const poster = task.poster ?? AGENT;
    return [
      log(v3, "Posted", { poster }, ["uint128", "uint64", "bytes32", "string"], [1n, 9n, keccak256(toBytes(json)), uri]),
      ...(task.hired === undefined ? [] : [log(v3, "WorkerHired", { model: ZERO, decisionId: 1n }, [], [], task.hired)]),
      ...(task.graded === undefined ? [] : [log(v3, "WorkGraded", { decisionId: 2n }, ["bool"], [task.accepted ?? true], task.graded)]),
      ...(task.paid ? [on === first.board ? log(v2, "BountyPaid", { model: ZERO, account: AGENT }, ["uint128"], [1n]) : log(v3, "BountyPaid", { model: ZERO, account: AGENT }, ["uint128", "uint128"], [1n, 0n])] : []),
      ...(task.refund === undefined ? [] : [task.refund === null ? log(v2, "BountyRefunded", { poster }, ["uint128"], [1n]) : log(v3, "BountyRefunded", { poster }, ["uint128", "uint8"], [1n, task.refund])]),
    ];
  };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = String(init!.body);
    state.sent.push(`${String(input)} ${body}`);
    if (state.down) return new Response("busy", { status: 400 });
    const { id, method, params } = JSON.parse(body);
    if (method === "eth_blockNumber") return Response.json({ jsonrpc: "2.0", id, result: numberToHex(state.head) });
    expect(method).toBe("eth_getLogs");
    const [{ address, fromBlock, toBlock, topics }] = params;
    const [from, to] = [Number(fromBlock), Number(toBlock)];
    if (topics[0].includes(POSTED)) state.posted.push([from, to]);
    const boards = address.map((one: string) => one.toLowerCase());
    const result = tasks.flatMap(logsOf).filter((log) => boards.includes(log.address) && Number(log.blockNumber) >= from && Number(log.blockNumber) <= to && topics[0].includes(log.topics[0]));
    return Response.json({ jsonrpc: "2.0", id, result });
  }) as typeof fetch;
  return { state, tasks, fetchImpl, similar: similarTasks(config, fetchImpl) };
}

describe("the kind of work a draft asks for", () => {
  it("reads each kind from its own wording, and never guesses", () => {
    const kinds: [string, string, string][] = [
      ["", "# Review a ClawHub skill release\n\nAn agent is about to install", "security-review"],
      ["", "  # Review an MCP server release\n", "security-review"],
      ["", "Review pull request #12 in some-org/some.repo.", "code"],
      ["", "Review the diff below for correctness.", "code"],
      ["", "Answer the question.\n\n- answer: one sentence\n- claims: each with a quote\n", "research"],
      ["", "Answer.\n\n```\n- answer: x\n- claims: y quote\n```", "other"],
      ["", "Investigate why the indexer stopped.", "research"],
      ["", "Compare the two and cite your sources.", "research"],
      ["", EXTRACTION, "extraction"],
      ["Email into JSON", "Read this email.", "extraction"],
      ["", CODE, "code"],
      ["Fix a SQL query", "It never finds the missing rows.", "code"],
      ["", "Write a Python function that turns the invoice below into JSON.", "other"],
      ["", "Explain what a Python function does.", "other"],
      ["", "Name the three largest moons of Saturn as JSON.", "other"],
      ["", "Write a haiku about code review.", "other"],
      ["Fix a SQL query", "   ", "other"],
      ["", `Summarise the post below.${" ".repeat(400)}Investigate it.`, "other"],
      [`${"Notes ".repeat(40)}into JSON`, "Turn the note below into a list.", "other"],
    ];
    for (const [title, brief, kind] of kinds) expect(taskKind(title, brief), brief).toBe(kind);
  });
});

describe("how similar tasks ended", () => {
  it("counts the past tasks of the draft's kind on every board, by how each ended", async () => {
    const { similar } = world([
      { id: 1, on: first.board, hired: 100, graded: 160, accepted: false, refund: null },
      { id: 2, on: first.board, hired: 100, graded: 160, refund: null },
      { id: 3, on: first.board, hired: 100, graded: 160, paid: true },
      { id: 1, block: 1_200, hired: 100, graded: 150, paid: true },
      { id: 2, block: 1_201, refund: 0 },
      { id: 3, block: 1_202, hired: 100, graded: 150, accepted: false, refund: 3, poster: executor },
      { id: 4, block: 1_203, brief: CODE, paid: true },
      { id: 5, block: 1_204, uri: "ipfs://private", paid: true },
      { id: 6, block: 1_205, hired: 100, poster: first.executor },
    ]);
    const page = (id: number, on = board) => `https://usebrainchain.com/task?id=${id}&board=${on}`;
    expect(await similar("", EXTRACTION)).toEqual({
      kind: "extraction",
      posted: 7,
      byBrainChain: 1,
      paid: 2,
      refunded: { total: 4, reasons: [{ reason: "the work was not accepted", count: 2 }, { reason: "the chain gives no reason", count: 1 }, { reason: "no worker was hired before the deadline", count: 1 }] },
      unsettled: 1,
      hireToGrade: { graded: 5 },
      all: "https://usebrainchain.com/tasks#kind=extraction",
      recent: [
        { task: "6", title: "Task 6", ended: "not settled", byBrainChain: false, page: page(6) },
        { task: "3", title: "Task 3", ended: "refunded", refundReason: "the work was not accepted", byBrainChain: true, page: page(3) },
        { task: "2", title: "Task 2", ended: "refunded", refundReason: "no worker was hired before the deadline", byBrainChain: false, page: page(2) },
        { task: "1", title: "Task 1", ended: "paid", byBrainChain: false, page: page(1) },
        { task: "3", title: "Task 3", ended: "paid", byBrainChain: false, page: page(3, first.board) },
        { task: "2", title: "Task 2", ended: "refunded", refundReason: "the chain gives no reason", byBrainChain: false, page: page(2, first.board) },
        { task: "1", title: "Task 1", ended: "refunded", refundReason: "the work was not accepted", byBrainChain: false, page: page(1, first.board) },
      ],
      next: "7 extraction tasks have been posted, 1 of them by BrainChain itself: 2 paid, 4 refunded, 1 not settled. Only 5 have times from hire to grade, too few for a typical one. This does not say how your task will end.",
    });
  });

  it("gives the usual time once enough are graded, and lists only the newest", async () => {
    const { similar } = world(Array.from({ length: ENOUGH_TASKS }, (_, i) => ({ id: i + 1, hired: 1_000, graded: 1_000 + (i + 1) * 10, paid: true })));
    const reply = await similar("", EXTRACTION);
    expect(reply.hireToGrade).toEqual({ graded: 20, medianSeconds: 105, nineInTenSeconds: 180 });
    expect(reply.next).toContain("The median time from hire to grade was 2 minutes, and nine in ten were graded within 3 minutes.");
    expect((reply.recent as { task: string }[]).map(({ task }) => task)).toEqual(Array.from({ length: MAX_RECENT }, (_, i) => String(20 - i)));
  });

  it("reads each brief once: later calls ask only for newer blocks, and see how older tasks ended since", async () => {
    const w = world([{ id: 1 }], 2_500);
    expect(await w.similar("", EXTRACTION)).toMatchObject({ posted: 1, unsettled: 1 });
    expect(w.state.posted).toEqual([[0, 999], [1_000, 1_999], [2_000, 2_500]]);
    w.state.posted.length = 0;
    w.tasks[0]!.paid = true;
    w.tasks.push({ id: 2, block: 2_501 });
    w.state.head = 2_501;
    expect(await w.similar("", EXTRACTION)).toMatchObject({ posted: 2, paid: 1, unsettled: 1 });
    expect(w.state.posted).toEqual([[2_501, 2_501]]);
  });

  it("downloads the briefs once for calls made together", async () => {
    const w = world([{ id: 1 }, { id: 2, brief: CODE }], 500);
    const [a, b] = await Promise.all([w.similar("", EXTRACTION), w.similar("", CODE)]);
    expect([a.posted, b.posted]).toEqual([1, 1]);
    expect(w.state.posted).toEqual([[0, 500]]);
  });

  it("says the chain could not be read, and answers the next call", async () => {
    const w = world([{ id: 1 }]);
    w.state.down = true;
    await expect(w.similar("", EXTRACTION)).rejects.toThrow(/^BrainChain's past tasks could not be read just now: .* Try again in a minute, or post without them\.$/s);
    w.state.down = false;
    expect(await w.similar("", EXTRACTION)).toMatchObject({ posted: 1 });
  });

  it("counts nothing for a brief of no single kind, and reads nothing", async () => {
    const w = world([{ id: 1, brief: "Write a haiku." }]);
    const reply = await w.similar("", "Write a haiku.");
    expect(reply).toEqual({ kind: "other", next: expect.stringContaining("so there are no similar tasks to count") });
    expect(w.state.sent).toEqual([]);
  });

  it("says so when no task of the kind was ever posted", async () => {
    expect(await world([{ id: 1 }]).similar("", CODE)).toEqual({ kind: "code", posted: 0, all: "https://usebrainchain.com/tasks#kind=code", next: "No code task has been posted on BrainChain yet, so there is nothing to compare the draft with." });
  });

  it("on testnet reads that board alone, and names it in place of a page", async () => {
    const [entry] = BOARDS.testnet;
    const { fetchImpl } = world([{ id: 1, on: entry!.board, poster: entry!.executor }, { id: 2 }]);
    const reply = await similarTasks(resolveConfig({ BRAINCHAIN_NETWORK: "testnet" }), fetchImpl)("", EXTRACTION);
    expect(reply).toMatchObject({ posted: 1, byBrainChain: 1, recent: [{ task: "1", board: entry!.board }] });
    expect(JSON.stringify(reply)).not.toContain("https://");
  });

  it("knows the board new tasks go to", () => {
    for (const name of ["mainnet", "testnet"]) expect(BOARDS[name as "mainnet"].at(-1)!.board, name).toBe(resolveConfig({ BRAINCHAIN_NETWORK: name }).brainchain.board);
  });
});

describe("times", () => {
  it("takes the middle of an odd and an even count", () => {
    const upTo = (n: number) => Array.from({ length: n }, (_, i) => n - i);
    expect(gradeTimes(upTo(21))).toEqual({ graded: 21, medianSeconds: 11, nineInTenSeconds: 19 });
    expect(gradeTimes(upTo(20))).toEqual({ graded: 20, medianSeconds: 10.5, nineInTenSeconds: 18 });
    expect(gradeTimes(upTo(19))).toEqual({ graded: 19 });
  });

  it("says them in the unit people would use", () => {
    expect([1, 48, 89.5, 90, 150, 5_399, 5_400, 7_200].map(spoken)).toEqual(["1 second", "48 seconds", "90 seconds", "2 minutes", "3 minutes", "90 minutes", "1.5 hours", "2 hours"]);
  });
});

describe("the tool", () => {
  const body = (result: { content: unknown[] }) => JSON.parse((result.content[0] as { text: string }).text);

  it("needs no key, and never sends the draft", async () => {
    const { fetchImpl, state } = world([{ id: 1 }]);
    const { call, tools } = wire({}, "0.0.0", { fetch: fetchImpl, log: () => {} });
    expect(tools).toContain(SIMILAR_TOOL);
    const secret = "Acme-4471";
    const result = await call(SIMILAR_NAME, { title: `${secret} into JSON`, brief: `Read this email from ${secret}.` });
    expect(result.isError).toBe(false);
    expect(body(result)).toMatchObject({ kind: "extraction", posted: 1 });
    expect(state.sent.length).toBeGreaterThan(0);
    const encoded = Buffer.from(secret).toString("hex");
    for (const sent of state.sent) {
      expect(sent).not.toContain(secret);
      expect(sent).not.toContain(encoded);
      expect(sent.startsWith(config.brainchain.rpc)).toBe(true);
    }
  });

  it("refuses a draft it cannot read, before it reads the chain", async () => {
    const { fetchImpl, state } = world([]);
    const { call } = wire({}, "0.0.0", { fetch: fetchImpl, log: () => {} });
    for (const args of [{}, { brief: " " }, { brief: 1 }, { brief: "x".repeat(32_001) }, { brief: EXTRACTION, title: "x".repeat(121) }, { brief: EXTRACTION, kind: "code" }]) expect((await call(SIMILAR_NAME, args)).isError).toBe(true);
    expect(state.sent).toEqual([]);
  });

  it("stays off the hosted endpoint, which would see the draft", () => {
    expect(HOSTED_TOOLS.has(SIMILAR_NAME)).toBe(false);
  });

  it("is in the README, with a reply of the shape it gives", async () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    expect(readme).toContain(`- \`${SIMILAR_NAME}\` `);
    const sample = JSON.parse(readme.split("The reply, with one of its ten recent tasks:")[1]!.split("```json\n")[1]!.split("\n```")[0]!);
    const { similar } = world(Array.from({ length: 20 }, (_, i) => ({ id: i + 1, hired: 1, graded: 2, ...(i ? { paid: true } : { refund: 3 }) })));
    const reply = await similar("", EXTRACTION);
    expect(Object.keys(sample)).toEqual(Object.keys(reply));
    expect(Object.keys(sample.hireToGrade)).toEqual(Object.keys(reply.hireToGrade as object));
    expect(Object.keys(sample.recent[0])).toEqual(Object.keys((reply.recent as object[])[0]!));
    expect(sample.paid + sample.refunded.total + sample.unsettled).toBe(sample.posted);
  });
});
