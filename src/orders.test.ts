import { mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it } from "vitest";

import { resolveConfig, type Config } from "./config.js";
import { OPEN_NAME, openReport, orderFile, type OpenTasks, type Order } from "./orders.js";
import { createDesk, orderIdOf } from "./payments.js";
import { callTool, type Desk } from "./tools.js";

// Anvil's second default account: a public test key that holds nothing anywhere.
const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const base = resolveConfig({ BRAINCHAIN_NETWORK: "testnet" });
const DAY = 24 * 60 * 60_000;
const REFUND = `0x${"ab".repeat(32)}`;
const LATER = new Date(Date.now() + 3_600_000).toISOString();
const task = (n: number) => ({ title: `Part ${n}`, brief: `Paragraph ${n}.`, levels: ["Accurate", "Wrong"] });

type View = Record<string, unknown> & { status?: number };

let stateDir: string;
let file: string;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-orders-"));
  file = join(stateDir, `orders-testnet-${signer.address.toLowerCase()}.json`);
});

function world(paid?: (order: string) => Response | Promise<Response>) {
  const orders: string[] = [];
  const views = new Map<string, View>();
  const chain = new Map<string, bigint>();
  const reads: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "GET") {
      const order = request.url.slice(request.url.lastIndexOf("/") + 1);
      reads.push(order);
      const { status = 200, ...view } = views.get(order) ?? { status: 404, error: "No order with that id." };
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
    views.set(order, { order, state: "posted", task: { status: "open", due: { step: "hire", by: LATER } } });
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
  return { orders, views, chain, reads, start };
}

const list = async (desk: Desk) => (await desk.openTasks()) as OpenTasks;
const onDisk = async () => (JSON.parse(await readFile(file, "utf8")) as { orders: (Omit<Order, "amount"> & { amount: string })[] }).orders;
async function age(ms: number): Promise<void> {
  const orders = await onDisk();
  await writeFile(file, JSON.stringify({ orders: orders.map((one) => ({ ...one, at: one.at - ms })) }));
}

describe("the tasks a wallet has open", () => {
  it("lists what an earlier server paid for, oldest first, with the amounts, deadlines and what comes next", async () => {
    const { orders, start } = world();
    const desk = start();
    await desk.post(task(1));
    await desk.post({ job: "Lean proof", decl: "Erdos.one" });
    const now = await list(start());
    expect(now).toMatchObject({ wallet: signer.address, open: 2, held: { [base.token]: "2" } });
    expect(now.problem).toBeUndefined();
    expect(now.tasks.map(({ order, title }) => [order, title])).toEqual([[orders[0], "Part 1"], [orders[1], "Lean proof of Erdos.one"]]);
    expect(now.tasks[0]).toMatchObject({
      amount: "1",
      token: base.token,
      chain: base.chain,
      state: "posted",
      status: "open",
      deadline: { step: "hire", by: LATER },
      action: "none",
      next: `Waiting for BrainChain to hire a model. If no model is hired by ${LATER}, the full amount is refunded.`,
      statusUrl: `${base.desk}/x402/tasks/${orders[0]}`,
    });
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o077).toBe(0);
  });

  it("is written before the payment is sent, so a crash after that loses nothing", async () => {
    let before: unknown[] = [];
    const { orders, start } = world(async () => {
      before = await onDisk();
      throw new TypeError("fetch failed");
    });
    expect(await start().post(task(1))).toMatchObject({ possiblyCharged: true });
    expect(before).toMatchObject([{ order: orders[0], amount: "1000000", state: "held" }]);
    expect((await list(start())).tasks).toMatchObject([{ order: orders[0], state: "unread", next: "The desk has no order for it yet." }]);
    // The authorization has lapsed unused, so nothing was charged.
    await age(16 * 60_000);
    expect(await list(start())).toMatchObject({ open: 0, held: {}, tasks: [] });
    expect(await onDisk()).toEqual([]);
  });

  it("drops a payment the desk refused", async () => {
    const { start } = world(() => new Response(JSON.stringify({ error: "invalid_signature" }), { status: 400 }));
    await expect(start().post(task(1))).rejects.toThrow("Nothing was charged");
    expect(await onDisk()).toEqual([]);
  });

  it("drops a task once the model is paid or the refund is on chain, and not before", async () => {
    const { orders, views, chain, reads, start } = world();
    const desk = start();
    for (const n of [1, 2, 3]) await desk.post(task(n));
    views.set(orders[0]!, { state: "paid-out" });
    for (const order of orders.slice(1)) views.set(order, { state: "refunded", refundTx: REFUND });
    let now = await list(desk);
    expect(now.tasks.map(({ order, state, next }) => [order, state, next])).toEqual(orders.slice(1).map((order) => [order, "refunded", "It could not be read (Transaction receipt could not be found.)."]));
    // One transfer of one task's price pays back one task.
    chain.set(REFUND, 1_000_000n);
    now = await list(desk);
    expect(now).toMatchObject({ open: 1, held: { [base.token]: "1" } });
    expect(now.tasks[0]!.next).toContain("did not return the full amount");
    reads.length = 0;
    expect((await list(start())).open).toBe(1);
    expect(reads).toEqual([now.tasks[0]!.order]);
  });

  it("says what the wallet that paid can still do", async () => {
    const { orders, views, start } = world();
    const desk = start();
    await desk.post(task(1));
    const url = `${base.desk}/x402/tasks/${orders[0]}`;
    const past = new Date(Date.now() - 1000).toISOString();
    const read = async (view: View) => {
      views.set(orders[0]!, view);
      return (await list(desk)).tasks[0]!;
    };
    const accepted = await read({ state: "posted", result: "https://example.com/r", task: { status: "graded", accepted: true, due: { step: "dispute", by: LATER } } });
    expect(accepted.action).toBe("dispute");
    expect(accepted.next).toContain(`Until ${LATER} the paying wallet can dispute the grade once, with a signed request to ${url}/dispute.`);
    const ruled = await read({ state: "posted", task: { status: "ruled", accepted: true, due: { step: "appeal", by: LATER } } });
    expect(ruled).toMatchObject({ action: "appeal", next: expect.stringContaining(`${url}/appeal`) });
    expect(await read({ state: "refund-failed" })).toMatchObject({ action: "write", next: expect.stringContaining("hello@usebrainchain.com") });
    for (const view of [
      { state: "posted", task: { status: "graded", accepted: false, due: { step: "dispute", by: LATER } } },
      { state: "posted", task: { status: "graded", accepted: true, due: { step: "dispute", by: past } } },
      { state: "posted", task: { status: "graded", accepted: true } },
      { state: "posted", task: { status: "hired", due: { step: "deliver", by: LATER } } },
      { state: "refunding", task: { status: "ruled", due: { step: "appeal", by: LATER } } },
      { status: 500 },
    ]) {
      const { action, next } = await read(view);
      expect(action).toBe("none");
      expect(next).not.toMatch(/signed request/);
    }
  });

  it("shares the list between servers that pay at once", async () => {
    const { orders, start } = world();
    const [one, two] = [start(), start()];
    await Promise.all([one.post(task(1)), two.post(task(2)), one.post(task(3)), two.post(task(4))]);
    expect((await list(one)).tasks.map(({ order }) => order).sort()).toEqual([...orders].sort());
  });

  it("pays when the record cannot be written, lists the task while the server runs and says why", async () => {
    await writeFile(file, "{not json");
    const { orders, views, start } = world();
    const desk = start();
    expect(await desk.post(task(1))).toMatchObject({ order: orders[0] });
    const problem = `The record of posted tasks at ${file} cannot be read; fix it, or move it away to start a new one.`;
    expect(await list(desk)).toMatchObject({ open: 1, tasks: [{ order: orders[0] }], problem });
    expect(await list(start())).toMatchObject({ open: 0, problem });
    expect(await readFile(file, "utf8")).toBe("{not json");
    // Once it can be written again, the next look saves what was missing.
    await writeFile(file, JSON.stringify({ orders: [] }));
    expect((await list(desk)).problem).toBeUndefined();
    expect((await list(start())).open).toBe(1);

    await writeFile(file, "{}");
    await desk.post(task(2));
    views.set(orders[1]!, { state: "refunded", refundTx: REFUND });
    expect((await list(desk)).tasks.map(({ order }) => order)).toEqual([orders[1]]);
  });

  it("keeps an unwritten task whose refund is short, and drops it once it is full", async () => {
    await writeFile(file, "{}");
    const { orders, views, chain, start } = world();
    const desk = start();
    await desk.post(task(1));
    views.set(orders[0]!, { state: "refunded", refundTx: REFUND });
    chain.set(REFUND, 999_999n);
    expect((await list(desk)).open).toBe(1);
    chain.set(REFUND, 1_000_000n);
    expect((await list(desk)).open).toBe(0);
    views.set(orders[0]!, { state: "posted" });
    expect((await list(desk)).open).toBe(0);
  });

  it("writes nothing in a system folder", async () => {
    const { orders, start } = world();
    const desk = start({ stateDir: "/dev/brainchain-orders" });
    expect(await desk.post(task(1))).toMatchObject({ order: orders[0] });
    expect((await list(desk)).problem).toMatch(/which is a system folder, so the record of posted tasks cannot be kept there\./);
  });

  it("names a desk this server does not use, and leaves a grade off the list", async () => {
    const { reads, start } = world();
    await start().post(task(1));
    const [entry] = await onDisk();
    await writeFile(file, JSON.stringify({ orders: [{ ...entry, desk: "https://other.example" }] }));
    expect((await list(start())).tasks[0]).toMatchObject({ state: "unread", next: "It was paid to the desk at https://other.example, which this server does not use.", statusUrl: expect.stringMatching(/^https:\/\/other\.example\//) });
    expect(reads).toEqual([]);
    await start().grade({ brief: "b", levels: ["Good", "Bad"], result: "r" } as never).catch(() => undefined);
    expect(await onDisk()).toHaveLength(1);
  });

  it("forgets a settled task after the desk has, and never an open one", async () => {
    const order = (id: string, at: number): Order => ({ id, order: id, title: "t", token: "USDC", amount: 1n, at, network: base.network, desk: base.desk, state: "held" });
    let now = 100 * DAY;
    const orders = orderFile(file, () => now);
    await orders.add(order("0xa", now));
    await orders.add(order("0xa", now));
    await orders.add(order("0xb", now));
    expect(await orders.settle("0xa", { state: "spent" })).toBe(true);
    // Another server that read the order earlier changes nothing now.
    expect(await orders.settle("0xa", { state: "uncharged" })).toBe(true);
    expect((await onDisk()).map(({ state }) => state)).toEqual(["spent", "held"]);
    now += 46 * DAY;
    await orders.add(order("0xc", now));
    expect((await orders.open()).map((one) => one.order)).toEqual(["0xb", "0xc"]);
    expect(await onDisk()).toHaveLength(2);
    expect((await readdir(stateDir)).filter((name) => name.endsWith(".tmp") || name.endsWith(".lock"))).toEqual([]);
  });
});

describe("what a person reads", () => {
  const empty: OpenTasks = { wallet: signer.address, open: 0, held: {}, tasks: [], note: "Note." };

  it("prints each task, and nothing a title could do to a terminal", () => {
    expect(openReport(empty)).toBe(`${signer.address} has no open tasks on record here.\n\nNote.`);
    const one = { order: "0x1", title: "Part\u001b[2J 1\n0x2", amount: "1", token: "USDC", chain: "Base", postedAt: LATER, state: "posted", status: "hired", deadline: { step: "deliver", by: LATER }, action: "none" as const, next: "A model is working.", statusUrl: "" };
    expect(openReport({ ...empty, open: 1, held: { USDC: "1" }, tasks: [one], problem: "It broke." }).split("\n")).toEqual([
      `${signer.address} has 1 open task, worth 1 USDC.`,
      "The list may be incomplete. It broke.",
      "",
      "Part [2J 1 0x2",
      "  0x1",
      `  1 USDC on Base, posted ${LATER}. hired, deliver by ${LATER}.`,
      "  A model is working.",
      "",
      "Note.",
    ]);
  });

  it("is asked for with no arguments", async () => {
    const desk = { openTasks: async () => empty } as unknown as Desk;
    const body = async (args: unknown) => JSON.parse((await callTool(desk, OPEN_NAME, args)).content.map((one) => (one.type === "text" ? one.text : "")).join("")) as { error?: string; open?: number };
    expect((await body({})).open).toBe(0);
    expect((await body({ wallet: "0x1" })).error).toMatch(/^Unknown field: wallet\./);
  });
});
