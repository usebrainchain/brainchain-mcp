import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveConfig, type Config } from "./config.js";
import { budgetReport, keeper, runKeeper, serveBudget, type Keeper } from "./keeper.js";
import { createLimits } from "./limits.js";
import { createDesk, orderIdOf } from "./payments.js";
import { sharedBudget, sharedLine } from "./shared.js";

// Anvil's second and third default accounts: public test keys that hold nothing anywhere.
const wallets = {
  research: privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"),
  trading: privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"),
};
type Name = keyof typeof wallets;
const base = resolveConfig({ BRAINCHAIN_NETWORK: "testnet" });
const MINUTE = 60_000;
const REFUND = `0x${"ab".repeat(32)}`;
const task = (n: number) => ({ title: `Part ${n}`, brief: "In two paragraphs.", levels: ["Accurate", "Wrong"] });
const work = { title: "Note", brief: "One line.", levels: ["Good", "Bad"], work: "Done." };

let folder: string;
let file: string;
let clock: number;
let kept: Keeper;
let server: Server;
let url: string;
const tokens = {} as Record<Name, string>;

const stop = async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
};
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "brainchain-mcp-shared-"));
  file = join(folder, "shared-budget-testnet.json");
  clock = Date.now();
  kept = keeper(file, () => clock);
  await kept.set(2_000_000n);
  for (const name of ["research", "trading"] as const) tokens[name] = await kept.add(name);
  server = serveBudget(kept, "testnet", () => clock);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(stop);

const setup = async (name: Name, overrides: Partial<Config> = {}): Promise<Config> => ({ ...base, stateDir: await mkdtemp(join(tmpdir(), "brainchain-mcp-agent-")), shared: { url, token: tokens[name] }, ...overrides });

/** A desk that takes every payment, unless `paid` says otherwise, and answers each order, grade or sitting from `views`. */
function world(paid?: (id: string) => Response | Promise<Response>) {
  const sent: string[] = [];
  const views = new Map<string, Record<string, unknown>>();
  const chain = new Map<string, bigint>();
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "GET") {
      const view = views.get(request.url.slice(request.url.lastIndexOf("/") + 1));
      return Response.json(view ?? { error: "Nothing with that id." }, { status: view ? 200 : 404 });
    }
    const header = request.headers.get("payment-signature");
    const grade = request.url.endsWith("/grades");
    if (!header) {
      const accepts = [{ scheme: "exact", network: base.network, amount: grade ? "250000" : "1000000", asset: base.asset, payTo: base.payTo, maxTimeoutSeconds: 300, extra: { name: "USDC", version: "2" } }];
      const required = { x402Version: 2, error: "Payment required", resource: { url: request.url, description: "", mimeType: "application/json" }, accepts };
      return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64") } });
    }
    const id = orderIdOf(JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { payload: unknown });
    sent.push(id);
    if (paid) return paid(id);
    views.set(id, grade ? { grade: id, state: "grading" } : { order: id, state: "posted" });
    return Response.json(grade ? { grade: id, state: "grading" } : { order: id }, { status: 202 });
  }) as typeof fetch;
  const start = async (name: Name, overrides: Partial<Config> = {}) =>
    createDesk({
      config: await setup(name, overrides),
      signer: wallets[name],
      approveCommand: "approve-it",
      fetch: fetchImpl,
      refunded: async (tx) => {
        const moved = chain.get(tx);
        if (moved === undefined) throw new Error("Transaction receipt could not be found.");
        return moved;
      },
    });
  return { sent, views, chain, start };
}

const standing = async () => {
  const { limit, entries } = await kept.get();
  return budgetReport({ limit, agents: [], entries }).split("\n")[0];
};
const client = (name: Name) => sharedBudget({ url, token: tokens[name] }, base);

describe("one budget for several agents", () => {
  it("lets one of two agents through when both ask at once for the last of it", async () => {
    const { sent, start } = world();
    await kept.set(1_000_000n);
    const [research, trading] = [await start("research"), await start("trading")];
    const settled = await Promise.allSettled([research.post(task(1)), trading.post(task(2))]);
    expect(settled.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = settled.find((one) => one.status === "rejected")!;
    expect(String(refused.reason)).toContain("The budget this server shares with other agents has no room left for this payment: 0 is left of 1, with 0 spent and 1 held for payments that have not settled. Wait for a refund to come back, or ask your operator to raise it. Nothing was charged.");
    expect(sent).toHaveLength(1);
    expect(await standing()).toBe("0 left of 1: 0 spent, 1 held, 0 returned.");
  });

  it("holds a payment under its order before it is sent, and gives a refused one back", async () => {
    let onSend: unknown;
    const { start } = world(async (id) => {
      onSend = (await kept.get()).entries.map(({ agent, order, buys, state }) => ({ agent, mine: order === id, buys, state }));
      return Response.json({ error: "insufficient_funds" }, { status: 402 });
    });
    await expect((await start("research")).post(task(1))).rejects.toThrow("Nothing was charged.");
    expect(onSend).toEqual([{ agent: "research", mine: true, buys: "task", state: "held" }]);
    expect(await standing()).toBe("2 left of 2: 0 spent, 0 held, 0 returned.");
  });

  it("signs nothing while the budget does not answer, and says so", async () => {
    const { sent, start } = world();
    const desk = await start("research");
    await stop();
    await expect(desk.post(task(1))).rejects.toThrow(`The shared budget at ${url} did not answer, so nothing was signed. Nothing was charged.`);
    await expect(desk.post(task(1), undefined, 2)).rejects.toThrow(/did not answer/);
    expect(await desk.budget()).toEqual({ budgets: [], shared: { error: `The shared budget at ${url} did not answer. No payment is signed until it answers.` } });
    expect(sent).toEqual([]);
    expect(desk.spent()).toBe(0n);
  });

  it("sends nothing when the budget stops answering between the hold and the order", async () => {
    const { sent, start } = world();
    const desk = await start("research");
    server.prependListener("request", (request) => {
      if (request.url?.endsWith("/order")) request.socket.destroy();
    });
    await expect(desk.post(task(1))).rejects.toThrow(/did not answer, so nothing was signed/);
    expect(sent).toEqual([]);
    clock += 15 * MINUTE;
    expect(await standing()).toBe("2 left of 2: 0 spent, 0 held, 0 returned.");
  });

  it("does not take another server's answer for a hold", async () => {
    server.removeAllListeners("request");
    server.on("request", (_request, response) => response.end(JSON.stringify({ ok: true })));
    const { sent, start } = world();
    await expect((await start("research")).post(task(1))).rejects.toThrow(/sent an answer this server cannot read, so nothing was signed/);
    expect(sent).toEqual([]);
  });

  it("gives a confirmed refund to the other agent, and spends what was paid out", async () => {
    const { sent, views, chain, start } = world();
    const [research, trading] = [await start("research"), await start("trading")];
    await research.post(task(1));
    await research.post(task(2));
    await expect(trading.post(task(3))).rejects.toThrow(/has no room left/);

    views.set(sent[0]!, { order: sent[0], state: "refunded", refundTx: REFUND });
    views.set(sent[1]!, { order: sent[1], state: "paid-out" });
    await research.get(sent[0]!);
    expect(await standing(), "not found on the chain yet").toBe("0 left of 2: 0 spent, 2 held, 0 returned.");
    chain.set(REFUND, 1_000_000n);
    await research.get(sent[0]!);
    await research.get(sent[1]!);
    expect(await standing()).toBe("1 left of 2: 1 spent, 0 held, 1 returned.");
    await trading.post(task(3));
    expect(await standing()).toBe("0 left of 2: 1 spent, 1 held, 1 returned.");
  });

  it("looks for its own refunds before it turns a payment or a set of answers away", async () => {
    const { sent, views, chain, start } = world();
    const desk = await start("research");
    await desk.post(task(1), undefined, 2);
    for (const [n, order] of [...sent].entries()) {
      const tx = `0x${String(n + 1).repeat(64)}`;
      views.set(order, { order, state: "refunded", refundTx: tx });
      chain.set(tx, 1_000_000n);
    }
    await desk.post(task(2), undefined, 2);
    expect(await standing()).toBe("0 left of 2: 0 spent, 2 held, 2 returned.");
    await expect(desk.post(task(3), undefined, 2)).rejects.toThrow(/^The 2 answers to post cost 2 test USDC, more than this server may still spend, so none was posted\. The budget this server shares/);
    await expect(desk.post(task(3))).rejects.toThrow(/has no room left/);
    for (const order of sent.slice(2)) views.set(order, { order, state: "failed" });
    await desk.post(task(3));
    expect(await standing()).toBe("1 left of 2: 0 spent, 1 held, 2 returned.");
  });

  it("counts a grade, and spends it once it is graded", async () => {
    const { sent, views, start } = world();
    const desk = await start("trading");
    await desk.grade(work);
    expect(await desk.budget()).toEqual({ budgets: [], shared: { limit: "2", spent: "0", held: "0.25", returned: "0", left: "1.75" } });
    views.set(sent[0]!, { grade: sent[0], state: "graded", accepted: true, passProbability: 0.9 });
    await desk.getGrade(sent[0]!);
    expect(await standing()).toBe("1.75 left of 2: 0.25 spent, 0 held, 0 returned.");
  });

  it("settles a sitting from the exam's own route, and keeps one the desk cannot find", async () => {
    const { views, start } = world();
    const [open, unpaid, lost, paying] = ["1", "2", "3", "4"].map((digit) => `0x${digit.repeat(64)}`) as [string, string, string, string];
    const shared = client("research");
    await kept.set(2_500_000n);
    for (const order of [open, unpaid, lost, paying]) await shared.signed((await shared.hold(500_000n))!, order, "exam");
    views.set(open, { state: "open" });
    views.set(unpaid, { state: "unpaid" });
    views.set(paying, { state: "paying" });
    clock += 20 * MINUTE;
    expect(await (await start("research")).budget()).toMatchObject({ shared: { spent: "0.5", held: "1", left: "1" } });
  });

  it("returns a payment the desk never had, but only after it lapsed by the budget's own clock", async () => {
    const { views, start } = world(() => Promise.reject(new TypeError("socket hang up")));
    const desk = await start("research");
    expect(await desk.post(task(1))).toMatchObject({ possiblyCharged: true });
    expect(views.size).toBe(0);
    clock += 14 * MINUTE;
    expect(await desk.budget()).toMatchObject({ shared: { held: "1" } });
    clock += MINUTE;
    expect(await desk.budget()).toMatchObject({ shared: { held: "0", left: "2" } });
  });

  it("keeps a bond held, and gives back one that was never sent", async () => {
    const config = await setup("research");
    const limits = createLimits(config, () => wallets.research);
    const [sent, failed] = [await limits.take(1_000_000n), await limits.take(1_000_000n)];
    if (typeof sent === "string" || typeof failed === "string") throw new Error("refused");
    await limits.signed(sent, "bond:7:a", "bond");
    await limits.signed(failed, "bond:8:b", "bond");
    await limits.give(failed);
    clock += 60 * MINUTE;
    const { views, start } = world();
    views.set("bond:7:a", { state: "open" });
    expect(await (await start("research")).budget()).toMatchObject({ shared: { held: "1", left: "1" } });
  });

  it("draws on a named budget too, and holds nothing here when that one refuses", async () => {
    const { start } = world();
    const desk = await start("research");
    await desk.budget("small", 500_000n);
    await expect(desk.post(task(1), undefined, 1, "small")).rejects.toThrow(/the budget small has 0.5 left/);
    const limits = createLimits(await setup("research"), () => wallets.research);
    await limits.budgets().set("small", 500_000n);
    expect(await limits.take(1_000_000n, "small")).toBe("named budget");
    expect(await standing()).toBe("2 left of 2: 0 spent, 0 held, 0 returned.");
  });
});

describe("what an agent's server asks the budget", () => {
  it("asks once more for a hold whose answer was lost, and holds it once", async () => {
    let lost = 0;
    server.prependListener("request", (request, response) => {
      if (request.method !== "PUT" || lost++ > 0) return;
      const end = response.end.bind(response);
      response.end = (() => (end(), request.socket.destroy(), response)) as typeof response.end;
      response.writeHead = (() => (request.socket.destroy(), response)) as typeof response.writeHead;
    });
    expect(await client("research").hold(1_000_000n)).toMatch(/^[0-9a-f-]{36}$/);
    expect(lost).toBe(2);
    expect(await standing()).toBe("1 left of 2: 0 spent, 1 held, 0 returned.");
  });

  it("follows no redirect, which would carry its token along", async () => {
    const paths: string[] = [];
    server.removeAllListeners("request");
    server.on("request", (request, response) => {
      paths.push(request.url!);
      response.writeHead(307, { location: "/elsewhere" }).end();
    });
    await expect(client("research").read()).rejects.toThrow(/did not answer/);
    expect(paths).toEqual(["/testnet/budget"]);
  });
});

describe("the budget's keeper", () => {
  const ask = (path: string, { token = tokens.research, ...init }: RequestInit & { token?: string } = {}) =>
    fetch(`${url}${path}`, { ...init, headers: { authorization: `Bearer ${token}` } }).then(async (response) => ({ status: response.status, body: (await response.json()) as Record<string, unknown> }));
  const id = "0b8f2f5e-3c1c-4a53-9a59-5d9a3a7b1c11";
  const payment = { amount: "1000000", network: base.network, desk: base.desk };
  const hold = (body: unknown = payment, token?: string) => ask(`/testnet/holds/${id}`, { method: "PUT", body: JSON.stringify(body), ...(token ? { token } : {}) });

  it("holds once for a request sent twice, and refuses its id for anything else", async () => {
    expect(await Promise.all([hold(), hold()])).toEqual([{ status: 200, body: { held: id } }, { status: 200, body: { held: id } }]);
    expect(await standing()).toBe("1 left of 2: 0 spent, 1 held, 0 returned.");
    expect((await hold({ ...payment, amount: "5" })).status).toBe(400);
    expect((await hold(payment, tokens.trading)).status).toBe(400);
  });

  it("answers only a token it knows, on its own network", async () => {
    for (const token of ["bcb_wrong", ""]) expect((await ask("/testnet/budget", { token })).status).toBe(401);
    await kept.remove("research");
    expect((await ask("/testnet/budget")).status).toBe(401);
    expect(await ask("/mainnet/budget", { token: tokens.trading })).toEqual({ status: 404, body: { error: "This is a testnet budget." } });
    const old = tokens.trading;
    const fresh = await kept.add("trading");
    expect([(await ask("/testnet/budget", { token: old })).status, (await ask("/testnet/budget", { token: fresh })).status]).toEqual([401, 200]);
  });

  it("shows an agent its own payments, and lets no other agent settle them", async () => {
    await hold();
    clock += 1_000;
    expect((await ask("/testnet/budget")).body).toEqual({ agent: "research", limit: "2000000", spent: "0", held: "1000000", returned: "0", left: "1000000", holds: [{ id, amount: "1000000", network: base.network, desk: base.desk, age: 1_000 }] });
    expect((await ask("/testnet/budget", { token: tokens.trading })).body).toMatchObject({ held: "1000000", holds: [] });
    expect((await ask(`/testnet/holds/${id}/outcome`, { method: "POST", body: '{"state":"uncharged"}', token: tokens.trading })).body).toEqual({ settled: false });
    expect((await ask(`/testnet/holds/${id}/order`, { method: "POST", body: '{"order":"0x1","buys":"task"}', token: tokens.trading })).status).toBe(409);
  });

  it("turns away what it cannot read, and changes nothing", async () => {
    for (const body of [{ ...payment, amount: "0" }, { ...payment, amount: "-1" }, { ...payment, amount: 5 }, { ...payment, network: "base" }, { ...payment, desk: "x" }, "text", { ...payment, pad: "x".repeat(5_000) }]) {
      expect([400, 413]).toContain((await hold(body)).status);
    }
    for (const path of ["/", "/testnet", "/testnet/holds", "/testnet/holds/../budget2", `/testnet/holds/${id}/other`]) expect((await ask(path)).status).toBe(404);
    expect(await standing()).toBe("2 left of 2: 0 spent, 0 held, 0 returned.");
  });

  it("lets go of a payment that was never signed after 15 minutes, and refuses its order after that", async () => {
    const shared = client("research");
    const held = (await shared.hold(1_000_000n))!;
    clock += 15 * MINUTE;
    await expect(shared.signed(held, "0x1", "task")).rejects.toThrow("no longer holds this payment, so nothing was signed.");
    expect(await standing()).toBe("2 left of 2: 0 spent, 0 held, 0 returned.");
  });

  it("counts one refund once, however many payments name it", async () => {
    const shared = client("research");
    const [a, b] = [(await shared.hold(1_000_000n))!, (await shared.hold(1_000_000n))!];
    await shared.signed(a, "0xa", "task");
    await expect(shared.signed(b, "0xa", "task")).rejects.toThrow(/no longer holds/);
    await shared.signed(b, "0xb", "task");
    const refund = { state: "returned", refundTx: REFUND, received: 1_000_000n } as const;
    expect([await shared.settle(a, refund), await shared.settle(a, refund), await shared.settle(b, refund)]).toEqual([true, false, false]);
    expect(await standing()).toBe("1 left of 2: 0 spent, 1 held, 1 returned.");
  });

  it("keeps no token, survives a restart, and refuses everything while its record cannot be read", async () => {
    await hold();
    const raw = await readFile(file, "utf8");
    for (const token of Object.values(tokens)) expect(raw).not.toContain(token);
    expect(budgetReport(await keeper(file, () => clock).get())).toBe("1 left of 2: 0 spent, 1 held, 0 returned.\n  research: 0 spent, 1 held, 0 returned\n  trading: 0 spent, 0 held, 0 returned");
    await writeFile(file, raw.slice(0, -5));
    expect((await hold()).status).toBe(500);
    await expect(kept.set(9_000_000n)).rejects.toThrow(/cannot be read; fix or delete it/);
  });

  it("does not take back what was spent", async () => {
    const shared = client("research");
    const held = (await shared.hold(1_000_000n))!;
    expect([await shared.settle(held, { state: "spent" }), await shared.settle(held, { state: "uncharged" })]).toEqual([true, false]);
    expect(await standing()).toBe("1 left of 2: 1 spent, 0 held, 0 returned.");
  });

  it("lowers the limit under what is counted without going below zero", async () => {
    await hold();
    await kept.set(500_000n);
    expect(await standing()).toBe("0 left of 0.5: 0 spent, 1 held, 0 returned.");
  });
});

describe("the budget command and settings", () => {
  const run = async (...argv: string[]) => {
    const lines: string[] = [];
    const served = await runKeeper(argv, { env: { BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_STATE_DIR: folder }, log: (line) => lines.push(line) });
    served?.closeAllConnections();
    served?.close();
    return lines.join("\n");
  };

  it("sets the limit, adds an agent whose settings the server takes, and removes it", async () => {
    expect(await run("set", "2.5")).toMatch(/^2\.5 left of 2\.5: /);
    const printed = await run("add", "third");
    const env = Object.fromEntries([...printed.matchAll(/^(BRAINCHAIN_\w+)=(.*)$/gm)].map(([, name, value]) => [name, value]));
    const { shared } = resolveConfig({ BRAINCHAIN_NETWORK: "testnet", ...env });
    expect(shared!.url).toBe("http://127.0.0.1:8788");
    expect(await kept.agentOf(shared!.token)).toBe("third");
    expect(await run("remove", "third")).toContain("no longer works");
    expect(await kept.agentOf(shared!.token)).toBeUndefined();
    await expect(run("remove", "third")).rejects.toThrow("No agent named third draws on the budget.");
  });

  it("refuses arguments it cannot take, and a budget nobody set", async () => {
    for (const argv of [["set"], ["set", "-1"], ["set", "1.1234567"], ["add"], ["add", "a b"], ["serve", "0"], ["serve", "70000"], ["raise"], ["set", "1", "2"]]) await expect(run(...argv), argv.join(" ")).rejects.toThrow();
    folder = await mkdtemp(join(tmpdir(), "brainchain-mcp-none-"));
    for (const argv of [[], ["add", "a"], ["serve"]]) await expect(run(...argv)).rejects.toThrow("No budget is set.");
  });

  it("needs both settings, a token of its own and https off this machine", () => {
    const [BRAINCHAIN_SHARED_BUDGET_URL, BRAINCHAIN_SHARED_BUDGET_TOKEN] = [url, tokens.research];
    expect(() => resolveConfig({ BRAINCHAIN_SHARED_BUDGET_URL })).toThrow("must be set together");
    expect(() => resolveConfig({ BRAINCHAIN_SHARED_BUDGET_TOKEN })).toThrow("must be set together");
    expect(() => resolveConfig({ BRAINCHAIN_SHARED_BUDGET_URL, BRAINCHAIN_SHARED_BUDGET_TOKEN: "secret-value" })).toThrow(/^(?!.*secret-value).*must be a token/);
    expect(() => resolveConfig({ BRAINCHAIN_SHARED_BUDGET_URL: "http://10.0.0.2:8788", BRAINCHAIN_SHARED_BUDGET_TOKEN })).toThrow("BRAINCHAIN_SHARED_BUDGET_URL must be an https URL, or http on localhost or 127.0.0.1.");
  });

  it("is part of what the wallet command reports", async () => {
    const config = await setup("research");
    expect(await sharedLine(config)).toEqual({ line: `The budget it shares with other agents, at ${url}, has 2 left of 2.`, room: true });
    await kept.set(500_000n);
    expect((await sharedLine(config)).room).toBe(false);
    await stop();
    expect(await sharedLine(config)).toEqual({ line: `The shared budget at ${url} did not answer. No payment is signed until it answers.`, room: false });
    server.listen(0);
  });
});
