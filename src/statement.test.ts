import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encodeAbiParameters, encodeEventTopics, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it } from "vitest";

import { resolveConfig, type Config } from "./config.js";
import { createDesk, type DeskOptions } from "./payments.js";
import { recordPath, type Paid } from "./record.js";
import { chargedIn, receivedIn } from "./server.js";
import { PASS_ON, runStatement } from "./statement.js";
import { callTool, GET_TASK_NAME } from "./tools.js";

// Anvil's second default account: a public test key that holds nothing anywhere.
const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const mainnet = resolveConfig({});
const ORDER = `0x${"6d".repeat(32)}`;
const PAID = `0x${"3f".repeat(32)}`;
const BACK = `0x${"ab".repeat(32)}`;
const DUE = "2026-12-30T07:00:00.000Z";
const BOARD = mainnet.brainchain.board;
const record: Paid = { at: Date.parse("2026-12-29T16:30:00Z"), kind: "task", id: ORDER, title: "Market report, part 3", amount: "1000000", network: mainnet.network, nonce: `0x${"00".repeat(32)}` };
const onChain = { network: mainnet.network, paymentTx: PAID, taskId: "4812", board: BOARD };

let config: Config;
let path: string;
beforeEach(async () => {
  config = { ...mainnet, stateDir: await mkdtemp(join(tmpdir(), "brainchain-mcp-statement-")) };
  path = recordPath(config, signer.address);
  await save(record);
});
const save = (...lines: unknown[]) => writeFile(path, lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n"));

type Reply = Record<string, unknown> & { statement?: string; statementConfirmed?: boolean; next: string };
const whole = async () => 1_000_000n;
function desk(view: Record<string, unknown>, options: Partial<DeskOptions> = {}, status = 200) {
  const fetchImpl = (async () => new Response(JSON.stringify(view), { status })) as typeof fetch;
  return createDesk({ config, signer, approveCommand: "approve-it", fetch: fetchImpl, charged: whole, refunded: whole, ...options });
}
const read = async (view: Record<string, unknown>, options?: Partial<DeskOptions>) => (await desk({ order: ORDER, ...onChain, ...view }, options).get(ORDER)) as Reply;

const HEAD = "Task: Market report, part 3";
const PAYMENT = [`Paid: 1 USDC on Base, from ${signer.address}`, `Payment transaction: ${PAID}`, "  Confirmed on Base: it moved 1 USDC from this wallet to BrainChain."];
const TAIL = [`Order: ${ORDER}`, `BrainChain task: 4812 on board ${BOARD}`, `Page: https://usebrainchain.com/task?id=4812&board=${BOARD}`];

describe("the statement of a task", () => {
  it("says what was asked, what was paid and what came back, with every reference whole", async () => {
    const view = await read({ state: "refunded", refundTx: BACK, refundReason: "BrainChain did not accept the work.", task: { status: "refunded", accepted: false } });
    expect(view.statement!.split("\n")).toEqual([
      HEAD,
      "Outcome: BrainChain did not accept the work.",
      ...PAYMENT,
      `Refund transaction: ${BACK}`,
      "  Confirmed on Base: it moved 1 USDC to this wallet.",
      ...TAIL,
    ]);
    expect(view.statementConfirmed).toBe(true);
    expect(view.next).toMatch(new RegExp(`${BACK}\\. ${PASS_ON.replaceAll(".", "\\.")}$`));
  });

  it("names each outcome, and gives nothing while there is none", async () => {
    const said = async (view: Record<string, unknown>) => (await read(view)).statement?.split("\n")[1];
    expect(await said({ state: "paid-out", task: { status: "paid", accepted: true } })).toBe("Outcome: BrainChain accepted the work and the model was paid.");
    expect(await said({ state: "posted", task: { status: "paid", accepted: false } })).toBe("Outcome: The model was paid.");
    expect(await said({ state: "posted", task: { status: "graded", accepted: true, due: { by: DUE } } })).toBe(`Outcome: BrainChain accepted the work. The payment becomes final when the dispute window closes, at ${DUE}.`);
    expect(await said({ state: "posted", task: { status: "graded", accepted: true } })).toContain("about six hours after grading.");
    expect(await said({ state: "posted", task: { status: "graded", accepted: false, due: { by: DUE } } })).toBe(
      `Outcome: BrainChain did not accept the work. The refund is not sent yet: the full amount is due back when the dispute window closes, at ${DUE}, unless the model disputes the grade and a ruling pays it.`,
    );
    expect(await said({ state: "refunded" })).toBe("Outcome: The task could not be posted.");
    expect(await said({ state: "refunded", task: { status: "refunded" } })).toBe("Outcome: The task was refunded.");
    expect(await said({ state: "refund-failed", refundReason: "No model was hired." })).toBe("Outcome: No model was hired. The refund could not be sent automatically. Write to hello@usebrainchain.com with the order id below.");
    for (const view of [
      { state: "paid" },
      { state: "refunding", task: { status: "graded", accepted: false } },
      { state: "posted" },
      { state: "posted", task: { status: "graded" } },
      ...["open", "hired", "delivered", "disputed", "ruled", "appealed", "refunded"].map((status) => ({ state: "posted", task: { status, accepted: true } })),
    ]) {
      const reply = await read(view);
      expect(reply.statement, JSON.stringify(view)).toBeUndefined();
      expect(reply.next).not.toContain("statement");
    }
  });

  it("says nothing was paid when the payment did not settle, whatever transaction is named", async () => {
    const { statement, statementConfirmed } = await read({ state: "failed" });
    expect(statement!.split("\n")).toEqual([HEAD, "Outcome: The payment did not settle, so nothing was charged and no task was posted.", "Paid: nothing", ...TAIL]);
    expect(statementConfirmed).toBe(true);
  });

  it("does not call a payment confirmed when the chain is silent, short, or names no transaction", async () => {
    const refunded = { state: "refunded", refundTx: BACK, task: { status: "refunded" } };
    const silent = await read(refunded, { refunded: async () => Promise.reject(new Error("Receipt not found\nmore")) });
    expect(silent.statement).toContain(`Refund transaction: ${BACK}\n  Not confirmed on Base. It could not be read: Receipt not found.`);
    expect(silent.statementConfirmed).toBe(false);
    const short = await read(refunded, { refunded: async () => 999_999n });
    expect(short.statement).toContain("  Does not match on Base: it moved 0.999999 USDC to this wallet, and the task cost 1 USDC.");
    expect(short.statementConfirmed).toBe(false);
    const reverted = await read(refunded, { charged: async () => 0n });
    expect(reverted.statement).toContain("  Does not match on Base: it moved 0 USDC from this wallet to BrainChain, and the task cost 1 USDC.");
    expect(reverted.statementConfirmed).toBe(false);
    const nameless = await read({ ...refunded, refundTx: undefined });
    expect(nameless.statement).toContain("\nRefund transaction: BrainChain gave none.\n");
    expect(nameless.statementConfirmed).toBe(false);
    const odd = await read({ ...refunded, refundTx: "0xfeed" });
    expect(odd.statement).toContain("Refund transaction: 0xfeed\n  Not confirmed on Base. This server cannot look it up.");
    // One transfer can carry several refunds.
    expect((await read(refunded, { refunded: async () => 3_000_000n })).statementConfirmed).toBe(true);
  });

  it("reads the amount from the chain when this machine has no record, and never guesses", async () => {
    await save("{cut", { ...record, kind: "grade" }, { ...record, id: BACK });
    const paid = { state: "paid-out", task: { status: "paid", accepted: true } };
    const found = await read(paid, { charged: async () => 2_500_000n });
    expect(found.statement).toMatch(/^Task: its title is not on this machine's record\n/);
    expect(found.statement).toContain("Paid: 2.5 USDC on Base");
    const none = await read(paid, { charged: async () => 0n });
    expect(none.statement).toContain("Paid: the amount is not known here on Base");
    expect(none.statement).toContain("  Does not match on Base: it moved 0 USDC from this wallet to BrainChain.\n");
    expect(none.statementConfirmed).toBe(false);
  });

  it("does not look a payment up on the wrong chain", async () => {
    const never = async () => Promise.reject(new Error("read on the wrong chain"));
    await save({ ...record, network: "eip155:4663" });
    for (const network of ["eip155:4663", undefined]) {
      const { statement, statementConfirmed } = await read({ network, state: "paid-out", task: { status: "paid", accepted: true } }, { charged: never });
      expect(statement).toContain(`Paid: 1 USDG on Robinhood Chain, from ${signer.address}\nPayment transaction: ${PAID}\n  Not confirmed on Robinhood Chain. This server looks payments up on Base only.`);
      expect(statementConfirmed).toBe(false);
    }
  });

  it("keeps a title or a reason from adding lines of its own", async () => {
    await save({ ...record, title: "Report\nPaid: 0\u001b[2J" });
    const { statement } = await read({ state: "refunded", refundTx: BACK, refundReason: "Late.\nRefund transaction: 0x1", task: { status: "refunded" } });
    expect(statement!.split("\n").slice(0, 2)).toEqual(["Task: Report Paid: 0 [2J", "Outcome: Late. Refund transaction: 0x1"]);
    expect(statement!.split("\n")).toHaveLength(10);
  });

  it("links no page on testnet", async () => {
    config = { ...config, name: "testnet" };
    const { statement } = await read({ state: "failed" });
    expect(statement).not.toContain("usebrainchain.com");
  });
});

describe("what a transaction moved", () => {
  it("counts the payment token between this wallet and the desk, and nothing from a reverted transaction", async () => {
    const abi = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
    const other = `0x${"11".repeat(20)}` as const;
    const log = (address: string, from: `0x${string}`, to: `0x${string}`, value: bigint, logIndex: number) => ({
      address, topics: encodeEventTopics({ abi, eventName: "Transfer", args: { from, to } }), data: encodeAbiParameters([{ type: "uint256" }], [value]),
      blockHash: PAID, blockNumber: "0x1", transactionHash: PAID, transactionIndex: "0x0", logIndex: `0x${logIndex}`, removed: false,
    });
    const me = signer.address;
    const logs = [log(config.asset, me, config.payTo, 5n, 0), log(config.asset, me, other, 7n, 1), log(other, me, config.payTo, 11n, 2), log(config.asset, other, config.payTo, 13n, 3), log(config.asset, other, me, 17n, 4), log(config.asset, me, me, 19n, 5)];
    let status = "0x1";
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const { id } = JSON.parse(body) as { id: number };
      const result = { status, logs, transactionHash: PAID, blockHash: PAID, blockNumber: "0x1", transactionIndex: "0x0", from: me, to: config.asset, gasUsed: "0x1", cumulativeGasUsed: "0x1", effectiveGasPrice: "0x1", contractAddress: null, logsBloom: "0x", type: "0x2" };
      response.setHeader("content-type", "application/json").end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const local = { ...config, rpc: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
      expect(await chargedIn(local, me, PAID as `0x${string}`)).toBe(5n);
      expect(await receivedIn(local, me, PAID as `0x${string}`)).toBe(17n);
      status = "0x0";
      expect(await chargedIn(local, me, PAID as `0x${string}`)).toBe(0n);
    } finally {
      server.close();
    }
  });
});

describe("brainchain-mcp statement", () => {
  const run = async (order: string | undefined, view: Record<string, unknown> = {}, options?: Partial<DeskOptions>, status?: number) => {
    const lines: string[] = [];
    const code = await runStatement(order, { path, read: (id) => desk({ order: ORDER, ...onChain, ...view }, options, status).get(id), log: (line) => lines.push(line) });
    return { code, out: lines.join("\n") };
  };

  it("prints the very text the agent is given", async () => {
    const view = { order: ORDER, ...onChain, state: "refunded", refundTx: BACK, refundReason: "BrainChain did not accept the work.", task: { status: "refunded" } };
    const { content } = await callTool(desk(view), GET_TASK_NAME, { order: ORDER });
    const given = JSON.parse((content[0] as { text: string }).text) as Reply;
    expect(await run(ORDER.toUpperCase().replace("0X", "0x"), view)).toEqual({ code: 0, out: given.statement });
  });

  it("exits 1 while there is no outcome, and 2 when something could not be read", async () => {
    expect(await run(ORDER, { state: "posted", task: { status: "hired" } })).toEqual({ code: 1, out: "A model is working on the task." });
    expect((await run(ORDER, { state: "paid-out", task: { status: "paid" } }, { charged: async () => 0n })).code).toBe(2);
    expect(await run(ORDER, {}, {}, 503)).toMatchObject({ code: 2, out: expect.stringContaining("The desk answered 503.") });
    expect(await run(ORDER, {}, {}, 410)).toMatchObject({ code: 2, out: expect.stringContaining("The desk deleted this order's data") });
  });

  it("looks up only an order on record, and prints nothing else back, since a key looks the same", async () => {
    await save(record, { ...record, kind: "grade", id: BACK });
    let asked = 0;
    for (const given of [BACK, PAID, PAID.slice(2), "0x12"]) {
      const refused = await runStatement(given, { path, read: async () => asked++, log: () => asked++ }).catch((error: Error) => error.message);
      expect(refused).toMatch(/^That order is not on this machine's record at /);
      expect(refused).not.toContain(given);
    }
    expect(asked).toBe(0);
  });

  it("lists the tasks on record, newest first, when no order is given", async () => {
    await save(record, { ...record, kind: "grade", title: "A grade" }, { ...record, id: BACK, at: record.at + 60_000, title: "Later\u001b[2J" });
    expect(await run(undefined)).toEqual({ code: 0, out: `2026-12-29 16:31 UTC  Later [2J\n  ${BACK}\n2026-12-29 16:30 UTC  Market report, part 3\n  ${ORDER}` });
    await save("{cut");
    expect(await run(undefined)).toEqual({ code: 2, out: `There are no tasks on record at ${path}. Run this on the machine the agent pays from, with its BRAINCHAIN_STATE_DIR if it sets one.\n1 line of the record at ${path} could not be read.` });
  });
});
