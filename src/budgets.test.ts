import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encodeAbiParameters, encodeEventTopics, pad, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it } from "vitest";

import { BUDGET_NAME, budgetFile } from "./budgets.js";
import { resolveConfig, type Config } from "./config.js";
import { createDesk, orderIdOf } from "./payments.js";
import { receivedIn } from "./server.js";
import { callTool, POST_LEAN_PROOF_NAME, POST_TASK_NAME, type Desk } from "./tools.js";

// Anvil's second default account: a public test key that holds nothing anywhere.
const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const base = resolveConfig({ BRAINCHAIN_NETWORK: "testnet" });
const MINUTE = 60_000;
const REFUND = `0x${"ab".repeat(32)}`;
const task = (n: number) => ({ title: `Part ${n}`, brief: "In two paragraphs.", levels: ["Accurate", "Wrong"] });

interface View {
  status?: number;
  [field: string]: unknown;
}
interface Read {
  limit: string;
  spent: string;
  held: string;
  returned: string;
  left: string;
  tasks: { order?: string; state: string; refundTx?: string; why?: string }[];
}

let stateDir: string;
let file: string;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-budget-"));
  file = join(stateDir, `budgets-testnet-${signer.address.toLowerCase()}.json`);
});

/** A desk that takes every payment, unless `paid` says otherwise, and answers each order from `views`. */
function world(paid?: (order: string) => Response | Promise<Response>) {
  const orders: string[] = [];
  const views = new Map<string, View>();
  const chain = new Map<string, bigint>();
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "GET") {
      const { status = 200, ...view } = views.get(request.url.slice(request.url.lastIndexOf("/") + 1)) ?? { status: 404, error: "No order with that id." };
      return new Response(JSON.stringify(view), { status });
    }
    const header = request.headers.get("payment-signature");
    if (!header) {
      const accepts = [{ scheme: "exact", network: base.network, amount: "1000000", asset: base.asset, payTo: base.payTo, maxTimeoutSeconds: 300, extra: { name: "USDC", version: "2" } }];
      const required = { x402Version: 2, error: "Payment required", resource: { url: request.url, description: "", mimeType: "application/json" }, accepts };
      return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64") } });
    }
    const order = orderIdOf(JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { payload: unknown });
    orders.push(order);
    if (paid) return paid(order);
    views.set(order, { order, state: "posted" });
    return new Response(JSON.stringify({ order }), { status: 202 });
  }) as typeof fetch;
  /** A server started now on this machine: nothing in memory, the same folder. */
  const start = (overrides: Partial<Config> = {}) =>
    createDesk({
      config: { ...base, stateDir, ...overrides },
      signer,
      approveCommand: "approve-it",
      fetch: fetchImpl,
      refunded: async (tx) => {
        const moved = chain.get(tx);
        if (moved === undefined) throw new Error("Transaction receipt could not be found.");
        return moved;
      },
    });
  return { orders, views, chain, start };
}

const read = async (desk: Desk, name = "report") => (await desk.budget(name)) as Read;
const post = (desk: Desk, n: number, answers = 1) => desk.post(task(n), undefined, answers, "report") as Promise<Record<string, unknown>>;

/** Moves every entry on disk into the past, as if its payment had been signed then. */
async function age(ms: number): Promise<void> {
  const record = JSON.parse(await readFile(file, "utf8")) as { budgets: { entries: { at: number }[] }[] };
  for (const { entries } of record.budgets) for (const entry of entries) entry.at -= ms;
  await writeFile(file, JSON.stringify(record));
}

describe("a budget for a set of tasks", () => {
  it("holds each payment, spends what was paid out and gives a confirmed refund back to the next task", async () => {
    const { orders, views, chain, start } = world();
    const desk = start();
    await desk.budget("report", 2_000_000n);
    expect(await post(desk, 1)).toMatchObject({ order: orders[0], budget: "report" });
    await post(desk, 2);
    expect(await read(desk)).toMatchObject({ limit: "2", spent: "0", held: "2", returned: "0", left: "0" });

    await expect(post(desk, 3)).rejects.toThrow(
      `The task costs 1 test USDC, and the budget report has 0 left of 2: 0 is spent and 2 is held for tasks that have not settled. Nothing was charged. Wait for a refund to come back, or ask whoever set the budget before raising it with ${BUDGET_NAME}.`,
    );
    expect(orders).toHaveLength(2);
    expect(desk.spent()).toBe(2_000_000n);

    views.set(orders[0]!, { state: "paid-out" });
    views.set(orders[1]!, { state: "refunded", refundTx: REFUND });
    chain.set(REFUND, 1_000_000n);
    // The post finds the refund itself.
    await post(desk, 3);
    const now = await read(desk);
    expect(now).toMatchObject({ spent: "1", held: "1", returned: "1", left: "0" });
    expect(now.tasks.map(({ order, state }) => [order, state])).toEqual([[orders[0], "spent"], [orders[1], "returned"], [orders[2], "held"]]);
    expect(now.tasks[1]!.refundTx).toBe(REFUND);
    // The run's own budget is not raised by a refund.
    expect(desk.spent()).toBe(3_000_000n);
  });

  it("lets only as many posts at once through as fit, from two servers", async () => {
    const { orders, start } = world();
    const [one, two] = [start(), start()];
    await one.budget("report", 2_000_000n);
    const settled = await Promise.allSettled([post(one, 1), post(two, 2), post(one, 3), post(two, 4)]);
    expect(settled.filter(({ status }) => status === "fulfilled")).toHaveLength(2);
    for (const one of settled) if (one.status === "rejected") expect(String(one.reason)).toMatch(/budget.*Nothing was charged/);
    expect(orders).toHaveLength(2);
    expect(one.spent() + two.spent()).toBe(2_000_000n);
    expect(await read(one)).toMatchObject({ held: "2", left: "0" });
  });

  it("refuses a set of answers whole when it does not fit", async () => {
    const { orders, start } = world();
    const desk = start();
    await desk.budget("report", 2_000_000n);
    await expect(post(desk, 1, 3)).rejects.toThrow(/^The 3 answers to post cost 3 test USDC, and the budget report has 2 left of 2: /);
    expect(orders).toHaveLength(0);
    const { answers } = (await post(desk, 1, 2)) as { answers: { budget: string }[] };
    expect(answers.map(({ budget }) => budget)).toEqual(["report", "report"]);
    expect((await read(desk)).left).toBe("0");
  });

  it("survives a restart, and an identical post is not counted twice", async () => {
    const { orders, views, start } = world();
    const desk = start();
    await desk.budget("report", 5_000_000n);
    await post(desk, 1);
    expect(await post(desk, 1)).toMatchObject({ duplicate: true });
    const later = start();
    expect(await read(later)).toMatchObject({ limit: "5", held: "1", left: "4" });
    views.set(orders[0]!, { state: "paid-out" });
    expect(await read(later)).toMatchObject({ spent: "1", held: "0", left: "4" });
    // Settled for good: the desk is not asked about it again.
    views.set(orders[0]!, { state: "refunded", refundTx: REFUND });
    expect(await read(later)).toMatchObject({ spent: "1", returned: "0" });
  });

  it("keeps a refund held until the chain shows this wallet was paid it, once for each order", async () => {
    const { orders, views, chain, start } = world();
    const desk = start();
    await desk.budget("report", 3_000_000n);
    await post(desk, 1);
    await post(desk, 2);
    for (const order of orders) views.set(order, { state: "refunded", refundTx: REFUND });
    let now = await read(desk);
    expect(now).toMatchObject({ held: "2", returned: "0" });
    expect(now.tasks[0]!.why).toBe("It could not be read (Transaction receipt could not be found.).");
    // Reverted, or short of the amount.
    for (const moved of [0n, 999_999n]) {
      chain.set(REFUND, moved);
      now = await read(desk);
      expect(now).toMatchObject({ held: "2", returned: "0" });
      expect(now.tasks[0]!.why).toBe(`The desk says ${REFUND} refunded it, and that transaction did not return the full amount to this wallet for this order.`);
    }
    // One order's refund, named by two orders in different letter case.
    chain.set(REFUND, 1_000_000n);
    views.set(orders[1]!, { state: "refunded", refundTx: `0x${"AB".repeat(32)}` });
    expect(await read(desk)).toMatchObject({ held: "1", returned: "1", left: "2" });
    chain.set(REFUND, 2_000_000n);
    expect(await read(desk)).toMatchObject({ held: "0", returned: "2", left: "3" });
  });

  it("does not take a refund from another budget's order", async () => {
    const { orders, views, chain, start } = world();
    const desk = start();
    await desk.budget("report", 1_000_000n);
    await desk.budget("other", 1_000_000n);
    await post(desk, 1);
    await desk.post(task(2), undefined, 1, "other");
    for (const order of orders) views.set(order, { state: "refunded", refundTx: REFUND });
    chain.set(REFUND, 1_000_000n);
    expect((await read(desk)).returned).toBe("1");
    expect(await read(desk, "other")).toMatchObject({ held: "1", returned: "0" });
  });

  it("keeps what has not settled held, and says why", async () => {
    const { orders, views, start } = world();
    const desk = start();
    await desk.budget("report", 1_000_000n);
    await post(desk, 1);
    for (const [view, why] of [
      [{ state: "posted", task: { status: "graded", accepted: true } }, "The order has not settled yet."],
      [{ state: "refunding" }, "The order has not settled yet."],
      [{ state: "refund-failed" }, "The desk could not send the refund. Write to hello@usebrainchain.com with this order id."],
      [{ state: "refunded" }, "The desk reads the order as refunded and names no transaction."],
      [{ status: 503, error: "busy" }, "The desk answered 503."],
      [{ status: 403, error: "no" }, "The desk answered 403."],
      [{ status: 404, error: "No order with that id." }, "The desk has no order for it yet."],
    ] as [View, string][]) {
      views.set(orders[0]!, view);
      const now = await read(desk);
      expect(now).toMatchObject({ held: "1", left: "0" });
      expect(now.tasks[0]!.why).toBe(why);
    }
    // Deleted before its refund was seen, so it is not given back.
    views.set(orders[0]!, { status: 410, deletedAt: "2026-12-28T00:00:00Z" });
    expect(await read(desk)).toMatchObject({ spent: "1", held: "0", left: "0" });
  });

  it("asks only the desk that was paid, and confirms a refund only on the chain that was paid on", async () => {
    const { orders, views, chain, start } = world();
    const desk = start();
    await desk.budget("report", 1_000_000n);
    await post(desk, 1);
    await age(60 * MINUTE);
    views.clear();
    const elsewhere = await read(start({ desk: "https://desk.example" }));
    expect(elsewhere).toMatchObject({ held: "1" });
    expect(elsewhere.tasks[0]!.why).toBe(`It was paid to the desk at ${base.desk}, which this server does not use.`);
    views.set(orders[0]!, { state: "refunded", refundTx: REFUND });
    chain.set(REFUND, 1_000_000n);
    const other = await read(start({ network: "eip155:46630" }));
    expect(other).toMatchObject({ held: "1", returned: "0" });
    expect(other.tasks[0]!.why).toBe(`Refunded in ${REFUND} on Base Sepolia, which a server that pays there can confirm.`);
    expect((await read(desk)).returned).toBe("1");
  });
});

describe("a payment that was never taken", () => {
  it("leaves the budget at once when the desk or the daily limit refuses it", async () => {
    const { start } = world(() => new Response(JSON.stringify({ error: "Too many requests." }), { status: 429 }));
    const desk = start({ daily: 1_000_000n });
    await desk.budget("report", 5_000_000n);
    await expect(post(desk, 1)).rejects.toThrow("Too many requests. Nothing was charged.");
    expect(await read(desk)).toMatchObject({ held: "0", left: "5", tasks: [] });
    expect(desk.spent()).toBe(0n);

    const { orders, start: again } = world();
    const limited = again({ daily: 1_000_000n });
    await post(limited, 1);
    await expect(post(limited, 2)).rejects.toThrow(/daily limit/);
    expect(orders).toHaveLength(1);
    expect(await read(limited)).toMatchObject({ held: "1", left: "4" });
    expect(limited.spent()).toBe(1_000_000n);
  });

  it("stays held after a dropped connection until the desk shows it never arrived", async () => {
    const { orders, start } = world(() => {
      throw new TypeError("fetch failed");
    });
    const desk = start();
    await desk.budget("report", 1_000_000n);
    expect(await post(desk, 1)).toMatchObject({ possiblyCharged: true, order: orders[0], budget: "report" });
    await age(14 * MINUTE);
    expect(await read(desk)).toMatchObject({ held: "1", left: "0" });
    await age(MINUTE);
    expect(await read(desk)).toMatchObject({ held: "0", left: "1", tasks: [] });
    // The run that signed it gets it back too.
    expect(desk.spent()).toBe(0n);
  });

  it("leaves the budget when the desk reads its payment as failed", async () => {
    const { orders, views, start } = world();
    const desk = start();
    await desk.budget("report", 1_000_000n);
    await post(desk, 1);
    views.set(orders[0]!, { state: "failed" });
    expect(await read(start())).toMatchObject({ held: "0", returned: "0", left: "1", tasks: [] });
  });

  it("is on disk with its order before it is sent, and a hold a crash left unsigned lapses", async () => {
    let onDisk: unknown;
    const { orders, start } = world(async (order) => {
      onDisk = (JSON.parse(await readFile(file, "utf8")) as { budgets: { entries: { order?: string }[] }[] }).budgets[0]!.entries[0]!.order;
      return new Response(JSON.stringify({ order }), { status: 202 });
    });
    const desk = start();
    await desk.budget("report", 2_000_000n);
    await post(desk, 1);
    expect(onDisk).toBe(orders[0]);

    await budgetFile(file, { network: base.network, desk: base.desk }).hold("report", 1_000_000n);
    const now = await read(desk);
    expect(now).toMatchObject({ held: "2", left: "0" });
    expect(now.tasks[1]).toMatchObject({ state: "held", why: "It is being signed." });
    await age(15 * MINUTE);
    expect((await read(desk)).left).toBe("2");
  });

  it("is not sent when its order cannot be recorded", async () => {
    const budgets = budgetFile(file, { network: base.network, desk: base.desk });
    await budgets.set("report", 1_000_000n);
    const share = (await budgets.hold("report", 1_000_000n))!;
    await budgets.settle(share, { state: "uncharged" });
    await expect(budgets.signed(share, REFUND)).rejects.toThrow("no longer holds this payment");
  });
});

describe("the budget record", () => {
  it("never holds more than the limit when several payments are taken at once", async () => {
    const servers = [1, 2].map(() => budgetFile(file, { network: base.network, desk: base.desk }));
    await servers[0]!.set("report", 2_500_000n);
    const held = await Promise.all([0, 1, 0, 1].map((i) => servers[i]!.hold("report", 1_000_000n)));
    expect(held.filter(Boolean)).toHaveLength(2);
    expect((await servers[0]!.get("report")).entries).toHaveLength(2);
  });

  it("settles a payment once", async () => {
    const budgets = budgetFile(file, { network: base.network, desk: base.desk });
    await budgets.set("report", 1_000_000n);
    const share = (await budgets.hold("report", 1_000_000n))!;
    expect(await budgets.settle(share, { state: "spent" })).toBe(true);
    for (const outcome of [{ state: "uncharged" }, { state: "returned", refundTx: REFUND, received: 1_000_000n }] as const) expect(await budgets.settle(share, outcome)).toBe(false);
    expect((await budgets.get("report")).entries).toMatchObject([{ state: "spent" }]);
  });

  it("keeps what is counted when the limit changes, and can be lowered under it", async () => {
    const { start } = world();
    const desk = start();
    await desk.budget("report", 3_000_000n);
    await post(desk, 1);
    await post(desk, 2);
    expect(await desk.budget("report", 1_500_000n)).toMatchObject({ limit: "1.5", held: "2", left: "0" });
    expect(await desk.budget("report", 4_000_000n)).toMatchObject({ limit: "4", held: "2", left: "2" });
    await desk.budget("empty", 1n);
    expect(await desk.budget()).toEqual({
      budgets: [
        { budget: "report", limit: "4", spent: "0", held: "2", returned: "0", left: "2" },
        { budget: "empty", limit: "0.000001", spent: "0", held: "0", returned: "0", left: "0.000001" },
      ],
    });
  });

  it("refuses a budget nobody set, and one it cannot read, before anything is signed", async () => {
    const { orders, start } = world();
    const desk = start();
    for (const name of ["report", "constructor"]) {
      await expect(desk.post(task(1), undefined, 1, name)).rejects.toThrow(`There is no budget named ${name}. Create it with ${BUDGET_NAME}, giving its name and a limit.`);
    }
    for (const broken of ["", "{}", '{"budgets":[{"name":"report","limit":"-1","entries":[]}]}', '{"budgets":[{"name":"report","limit":"5","entries":[{"id":"a","amount":"1","at":1,"state":"gone"}]}]}']) {
      await writeFile(file, broken);
      await expect(post(desk, 1)).rejects.toThrow(`The budget record at ${file} cannot be read; fix or delete it to use budgets again.`);
      await expect(desk.budget("report", 1n)).rejects.toThrow("cannot be read");
      expect(await readFile(file, "utf8")).toBe(broken);
    }
    expect(orders).toHaveLength(0);
    // A post that names no budget does not need the record.
    await desk.post(task(1));
    expect(orders).toHaveLength(1);
  });
});

describe("the budget tool", () => {
  const calls: unknown[][] = [];
  const recording = { budget: async (...args: unknown[]) => (calls.push(args), {}), post: async (...args: unknown[]) => (calls.push(args), {}) } as unknown as Desk;
  const run = async (name: string, input: Record<string, unknown>) => {
    calls.length = 0;
    const result = await callTool(recording, name, input);
    return { args: calls[0], error: result.isError ? (JSON.parse((result.content[0] as { text: string }).text) as { error: string }).error : undefined };
  };

  it("takes a name and a limit in the token, and refuses anything else", async () => {
    expect((await run(BUDGET_NAME, {})).args).toEqual([undefined, undefined]);
    expect((await run(BUDGET_NAME, { name: "report" })).args).toEqual(["report", undefined]);
    expect((await run(BUDGET_NAME, { name: "Q4.report_1-a", limit: "2.5" })).args).toEqual(["Q4.report_1-a", 2_500_000n]);
    expect((await run(BUDGET_NAME, { limit: "5" })).error).toBe("name is required with a limit.");
    for (const limit of ["0", "-1", "1e3", "1.0000001", "five"]) expect((await run(BUDGET_NAME, { name: "report", limit })).error).toBe('limit is in USDC or USDG, above zero with at most 6 decimals, such as "5".');
    for (const name of ["", "-a", "a b", "a\n", "__proto__", "x".repeat(65), 5, null]) expect((await run(BUDGET_NAME, { name })).error).toMatch(/^name must be a budget's name: /);
    expect((await run(BUDGET_NAME, { budget: "report" })).error).toMatch(/^Unknown field: budget\./);
  });

  it("is named on a post", async () => {
    expect((await run(POST_TASK_NAME, { ...task(1), budget: "report" })).args).toEqual([task(1), undefined, 1, "report"]);
    expect((await run(POST_LEAN_PROOF_NAME, { decl: "Erdos.one", budget: "report" })).args?.slice(1)).toEqual([undefined, 1, "report"]);
    expect((await run(POST_TASK_NAME, { ...task(1), budget: "no such name" })).error).toMatch(/^budget must be a budget's name: /);
  });
});

describe("a refund on chain", () => {
  const event = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
  const desk = base.payTo;
  const transfer = (from: `0x${string}`, to: `0x${string}`, value: bigint, token: `0x${string}` = base.asset) => ({
    address: token,
    topics: encodeEventTopics({ abi: event, eventName: "Transfer", args: { from, to } }),
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
    blockHash: REFUND,
    blockNumber: "0x1",
    logIndex: "0x0",
    transactionHash: REFUND,
    transactionIndex: "0x0",
    removed: false,
  });

  async function received(status: string, logs: unknown[]): Promise<bigint> {
    const rpc = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const { id } = JSON.parse(body) as { id: number };
        const result = { status, logs, blockHash: REFUND, blockNumber: "0x1", contractAddress: null, cumulativeGasUsed: "0x1", effectiveGasPrice: "0x1", from: desk, gasUsed: "0x1", logsBloom: pad("0x0", { size: 256 }), to: base.asset, transactionHash: REFUND, transactionIndex: "0x0", type: "0x2" };
        response.setHeader("content-type", "application/json").end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    });
    await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
    try {
      return await receivedIn({ ...base, rpc: `http://127.0.0.1:${(rpc.address() as AddressInfo).port}` }, signer.address, REFUND as `0x${string}`);
    } finally {
      rpc.close();
    }
  }

  it("counts only the payment token, sent to this wallet by someone else, in a transaction that went through", async () => {
    const other = "0x00000000000000000000000000000000000000aa";
    const logs = [transfer(desk, signer.address, 700_000n), transfer(other, signer.address, 300_000n), transfer(signer.address, signer.address, 5n), transfer(desk, other, 7n), transfer(desk, signer.address, 9n, other)];
    expect(await received("0x1", logs)).toBe(1_000_000n);
    expect(await received("0x0", logs)).toBe(0n);
    expect(await received("0x1", [])).toBe(0n);
  });
});
