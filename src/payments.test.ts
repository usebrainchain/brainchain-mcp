import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { recoverMessageAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import { REPOST_AFTER_MINUTES, resolveConfig } from "./config.js";
import { nonceOf, planSalt, stageOrder } from "./escrow.js";
import type { Held } from "./reclaim.js";
import { createLimits } from "./limits.js";
import { BODY_LIMIT, canonicalStringify, createDesk, guidance, orderIdOf, paidOn, READ_SECONDS, readMessage } from "./payments.js";
import { callTool, checkBrief, POST_STAGED_NAME, POST_TASK_NAME, type Desk } from "./tools.js";

// Anvil's second default account: a public test key that holds nothing anywhere.
const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const config = resolveConfig({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_PAY_ON: "robinhood" });
const endpoint = `${config.desk}/x402/tasks`;
const task = { title: "Explain a Merkle proof", brief: "In two paragraphs.", levels: ["Accurate and complete", "Accurate", "Wrong"] };

interface ChallengeOverrides {
  amount?: string;
  payTo?: string;
  maxTimeoutSeconds?: unknown;
}

function challenge(terms: ChallengeOverrides = {}): string {
  const required = {
    x402Version: 2,
    error: "Payment required",
    resource: { url: endpoint, description: "A BrainChain task", mimeType: "application/json" },
    accepts: [
      {
        scheme: "exact",
        network: config.network,
        amount: terms.amount ?? "1000000",
        asset: config.asset,
        payTo: terms.payTo ?? config.payTo,
        maxTimeoutSeconds: terms.maxTimeoutSeconds ?? 300,
        extra: { assetTransferMethod: "permit2" },
      },
    ],
  };
  return Buffer.from(JSON.stringify(required)).toString("base64");
}

const noOrder = () => new Response(JSON.stringify({ error: "No order with that id." }), { status: 404 });

/** A desk that challenges unpaid requests, hands paid ones to `paid`, and reads an order as `view` says: by default it has none. */
function fakeDesk(paid: (payment: { payload: unknown }) => Response | Promise<Response>, terms?: ChallengeOverrides, view: (order: string) => Response | Promise<Response> = noOrder) {
  const seen: { payload: unknown }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "GET") return view(request.url.slice(request.url.lastIndexOf("/") + 1));
    const header = request.headers.get("payment-signature");
    if (!header) return new Response("{}", { status: 402, headers: { "payment-required": challenge(terms) } });
    const payment = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { payload: unknown };
    seen.push(payment);
    return paid(payment);
  }) as typeof fetch;
  return { fetchImpl, seen };
}

const accepted = (payment: { payload: unknown }) =>
  new Response(JSON.stringify({ order: orderIdOf(payment), status: `/x402/tasks/${orderIdOf(payment)}` }), { status: 202 });

function desk(fetchImpl: typeof fetch, overrides: Partial<typeof config> = {}) {
  return createDesk({ config: { ...config, ...overrides }, signer, approveCommand: "npx -y brainchain-mcp approve", fetch: fetchImpl, postTimeoutMs: 10_000 });
}

describe("order ids", () => {
  it("match the desk's: keccak256 of the payload with sorted keys", () => {
    const payload = {
      signature: "0xabc",
      permit2Authorization: {
        permitted: { token: "0x1eC185467cA2D5d1c24f0EdCB91301Bca4d0a787", amount: "1000000" },
        spender: "0x402",
        nonce: "123",
        deadline: "1792900000",
        witness: { to: "0xf848984c8A0D9E49Cc9C97380C62b34C6f3b97D1", validAfter: "0", extra: "0x" },
        from: "0x01",
      },
    };
    // Computed with the desk's own serializer.
    expect(orderIdOf({ payload })).toBe("0xd3df7ba38a2d01e400f6c151b798543edf69d329ee7f44709c1c4b9da48ce955");
    expect(canonicalStringify({ b: [1, { d: null, c: true }], a: "x" })).toBe('{"a":"x","b":[1,{"c":true,"d":null}]}');
  });
});

describe("posting", () => {
  it("pays once and returns the desk's order, the price paid and where to read it", async () => {
    const { fetchImpl, seen } = fakeDesk(accepted);
    const d = desk(fetchImpl);
    const reply = (await d.post(task)) as Record<string, unknown>;
    const order = orderIdOf(seen[0]!);
    expect(seen).toHaveLength(1);
    expect(reply).toMatchObject({ order, price: "1 test USDG", statusUrl: `${endpoint}/${order}` });
    expect(reply).not.toHaveProperty("duplicate");
    expect(d.spent()).toBe(1_000_000n);
  });

  it("returns the order id when the paid request fails, so the model does not pay twice", async () => {
    const { fetchImpl, seen } = fakeDesk(() => {
      throw new TypeError("fetch failed");
    });
    const reply = (await desk(fetchImpl).post(task)) as { order: string; possiblyCharged: boolean; error: string };
    expect(reply.possiblyCharged).toBe(true);
    expect(reply).toMatchObject({ order: orderIdOf(seen[0]!), price: "1 test USDG", statusUrl: `${endpoint}/${orderIdOf(seen[0]!)}` });
    expect(reply.error).toMatch(/do not post the task again/);
  });

  it("treats a duplicate (409) and a gateway error as possibly charged", async () => {
    for (const status of [409, 502]) {
      const { fetchImpl, seen } = fakeDesk(() => new Response(JSON.stringify({ error: "busy" }), { status }));
      const reply = (await desk(fetchImpl).post(task)) as { order: string; possiblyCharged: boolean };
      expect(reply).toMatchObject({ possiblyCharged: true, order: orderIdOf(seen[0]!) });
    }
  });

  it("treats a 408 to a signed payment as possibly charged, and any other 4xx but a 409 as refused before settling", async () => {
    const { fetchImpl, seen } = fakeDesk(() => new Response("{}", { status: 408 }));
    const timedOut = desk(fetchImpl);
    expect(await timedOut.post(task)).toMatchObject({ possiblyCharged: true, order: orderIdOf(seen[0]!) });
    expect(timedOut.spent()).toBe(1_000_000n);
    for (const status of [403, 413, 429]) {
      const refused = fakeDesk(() => new Response(JSON.stringify({ error: "Not this one." }), { status }));
      const d = desk(refused.fetchImpl);
      await expect(d.post(task)).rejects.toThrow(/^Not this one\. Nothing was charged\.$/);
      expect(d.spent()).toBe(0n);
      // Nothing is kept of it, so the same task posted again signs anew.
      await d.post(task).catch(() => undefined);
      expect(refused.seen).toHaveLength(2);
    }
  });

  it("says how to let Permit2 spend the wallet's USDG when the desk answers 412, with nothing charged or held", async () => {
    const unapproved = "Permit2 is not yet approved to spend this wallet's test USDG. Ask your operator to run `npx -y brainchain-mcp approve` once with the key this server uses; it needs a little ETH on Robinhood Chain testnet. Nothing was charged.";
    // x402 answers 412 to a payment Permit2 may not move yet, before the desk takes anything; the code may be in the body or left out.
    for (const body of [{ error: "permit2_allowance_required" }, {}]) {
      const stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-"));
      const { fetchImpl } = fakeDesk(() => new Response(JSON.stringify(body), { status: 412 }));
      const d = createDesk({ config: { ...config, daily: 5_000_000n, stateDir }, signer, approveCommand: "npx -y brainchain-mcp approve", fetch: fetchImpl });
      await expect(d.post(task)).rejects.toThrow(unapproved);
      await expect(d.grade({ brief: "Sort 3, 1 and 2.", result: "1, 2, 3" })).rejects.toThrow(unapproved);
      expect(d.spent()).toBe(0n);
      expect(JSON.parse(await readFile(join(stateDir, `spend-testnet-${signer.address.toLowerCase()}.json`), "utf8"))).toMatchObject({ units: "0" });
    }
  });

  it("reads the order before believing a 402, and keeps the payment counted while the desk still holds it", async () => {
    const pending = () => new Response(JSON.stringify({ error: "settlement_pending" }), { status: 402 });
    for (const state of ["unconfirmed", "paying", "paid", "posted"]) {
      const stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-"));
      const { fetchImpl, seen } = fakeDesk(pending, undefined, (order) => new Response(JSON.stringify({ order, state })));
      const d = desk(fetchImpl, { daily: 5_000_000n, stateDir });
      const order = () => orderIdOf(seen[0]!);
      const reply = await d.post(task);
      expect(reply).toEqual({
        order: order(),
        price: "1 test USDG",
        statusUrl: `${endpoint}/${order()}`,
        possiblyCharged: true,
        error: `The desk answered 402 (settlement_pending), and it holds the order as ${state}. The payment may have gone through. Read this order with brainchain_get_task; do not post the task again.`,
      });
      expect(d.spent()).toBe(1_000_000n);
      expect(JSON.parse(await readFile(join(stateDir, `spend-testnet-${signer.address.toLowerCase()}.json`), "utf8"))).toMatchObject({ units: "1000000" });
      // The same task again signs nothing.
      expect(await d.post(task)).toEqual({ ...(reply as object), duplicate: true });
      expect(seen).toHaveLength(1);
    }
  });

  it("treats a 402 as possibly charged when the order cannot be read", async () => {
    const pending = () => new Response(JSON.stringify({ error: "The payment could not be settled." }), { status: 402 });
    const unreadable: (() => Response)[] = [
      () => new Response("{}", { status: 503 }),
      () => new Response("<html>maintenance</html>", { status: 200 }),
      () => new Response(JSON.stringify({ order: "0x01" }), { status: 200 }),
      () => {
        throw new TypeError("fetch failed");
      },
    ];
    for (const view of unreadable) {
      const { fetchImpl, seen } = fakeDesk(pending, undefined, view);
      const d = desk(fetchImpl);
      expect(await d.post(task)).toMatchObject({
        possiblyCharged: true,
        order: orderIdOf(seen[0]!),
        error: "The desk answered 402 (The payment could not be settled), and the order could not be read. The payment may have gone through. Read this order with brainchain_get_task; do not post the task again.",
      });
      expect(d.spent()).toBe(1_000_000n);
    }
  });

  it("says nothing was charged after a 402 only when the desk has no order or gave the payment up", async () => {
    const refused = () => new Response(JSON.stringify({ error: "invalid_exact_evm_payload_signature" }), { status: 402 });
    for (const view of [noOrder, (order: string) => new Response(JSON.stringify({ order, state: "failed" }))]) {
      const { fetchImpl, seen } = fakeDesk(refused, undefined, view);
      const d = desk(fetchImpl);
      await expect(d.post(task)).rejects.toThrow("The desk refused the payment: invalid_exact_evm_payload_signature. Nothing was charged.");
      expect(d.spent()).toBe(0n);
      // Nothing is remembered of it, so the task can be posted again.
      await expect(d.post(task)).rejects.toThrow("Nothing was charged.");
      expect(seen).toHaveLength(2);
    }
  });

  it("answers possiblyCharged by its deadline while the desk holds a paid request, through garbage collection", async () => {
    // The real fetch, against a desk that never answers the paid request, with garbage collected all along.
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const held: ServerResponse[] = [];
    const server = createServer((request, response) => {
      request.resume();
      if (request.headers["payment-signature"]) return void held.push(response);
      response.writeHead(402, { "payment-required": challenge() }).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const collect = setInterval(gc, 20);
    try {
      const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const d = createDesk({ config: { ...config, desk: local }, signer, approveCommand: "npx -y brainchain-mcp approve", postTimeoutMs: 500 });
      const started = Date.now();
      const reply = (await d.post(task)) as { possiblyCharged?: boolean; error?: string };
      expect(Date.now() - started).toBeLessThan(2_500);
      expect(held).toHaveLength(1);
      expect(reply.possiblyCharged).toBe(true);
      expect(reply.error).toMatch(/do not post the task again/);
    } finally {
      clearInterval(collect);
      for (const response of held) response.destroy();
      server.closeAllConnections();
      server.close();
    }
  });

  it("answers by its deadline when the desk sends its headers and then stalls the body", async () => {
    for (const status of [202, 502]) {
      const { fetchImpl, seen } = fakeDesk(() => new Response(new ReadableStream({ start() {} }), { status }));
      const d = createDesk({ config, signer, approveCommand: "npx -y brainchain-mcp approve", fetch: fetchImpl, postTimeoutMs: 300 });
      const started = Date.now();
      const reply = (await d.post(task)) as { order: string; possiblyCharged?: boolean };
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(reply.order).toBe(orderIdOf(seen[0]!));
      expect(reply.possiblyCharged).toBe(status === 202 ? undefined : true);
      expect(d.spent()).toBe(1_000_000n);
    }
  });

  it("releases the budget when the desk rejects the request", async () => {
    const { fetchImpl } = fakeDesk(() => new Response(JSON.stringify({ error: "brief must be 1 to 32,000 characters." }), { status: 400 }));
    const d = desk(fetchImpl);
    await expect(d.post(task)).rejects.toThrow(/Nothing was charged/);
    expect(d.spent()).toBe(0n);
  });

  it("reports a task too large to post as the desk's error, before or after signing", async () => {
    const tooLarge = () => new Response(JSON.stringify({ error: "The task is too large to post." }), { status: 400 });
    const { fetchImpl, seen } = fakeDesk(tooLarge);
    const d = desk(fetchImpl);
    await expect(d.post(task)).rejects.toThrow("The task is too large to post. Nothing was charged.");
    expect(seen).toHaveLength(1);
    expect(d.spent()).toBe(0n);
    await expect(desk((async () => tooLarge()) as typeof fetch).post(task)).rejects.toThrow("The task is too large to post. Nothing was charged.");
  });

  it("ends the desk's reason as a sentence before saying nothing was charged", async () => {
    for (const [error, said] of [
      ["brief refused", "brief refused. Nothing was charged."],
      ["The brief is refused.", "The brief is refused. Nothing was charged."],
      ["", "The desk answered 400. Nothing was charged."],
    ]) {
      const refuse = (async () => new Response(JSON.stringify({ error }), { status: 400 })) as typeof fetch;
      await expect(desk(refuse).post(task)).rejects.toThrow(said);
    }
    const { fetchImpl } = fakeDesk(() => new Response(JSON.stringify({ error: "invalid_exact_evm_nonce_already_used" }), { status: 402 }));
    await expect(desk(fetchImpl).post(task)).rejects.toThrow("The desk refused the payment: invalid_exact_evm_nonce_already_used. Nothing was charged.");
  });

  it("explains the desk's balance and allowance codes as the wallet's own figures would when the chain cannot be read", async () => {
    const short = `The paying wallet holds less than the 1 test USDG a task costs on Robinhood Chain testnet. Nothing was charged. Send test USDG to ${signer.address} on Robinhood Chain testnet, then post again.`;
    const unapproved = "Permit2 is not yet approved to spend this wallet's test USDG. Ask your operator to run `npx -y brainchain-mcp approve` once with the key this server uses; it needs a little ETH on Robinhood Chain testnet. Nothing was charged.";
    const down = async () => Promise.reject(new Error("HTTP request failed.\n\nURL: http://127.0.0.1:47011"));
    for (const [code, said] of [
      ["permit2_insufficient_balance", short],
      ["insufficient_funds", short],
      ["invalid_exact_evm_insufficient_balance", short],
      ["permit2_allowance_required", unapproved],
      ["insufficient_allowance", unapproved],
      ["invalid_exact_evm_payload_signature", "The desk refused the payment: invalid_exact_evm_payload_signature. Nothing was charged."],
    ]) {
      const { fetchImpl } = fakeDesk(() => new Response(JSON.stringify({ error: code }), { status: 402 }));
      for (const funds of [down, undefined]) {
        const d = createDesk({ config, signer, approveCommand: "npx -y brainchain-mcp approve", fetch: fetchImpl, ...(funds ? { funds } : {}) });
        await expect(d.post(task)).rejects.toThrow(said);
        expect(d.spent()).toBe(0n);
      }
    }
  });

  it("names a grade's own price when the desk refuses one for the balance and its price cannot be read", async () => {
    const grade = { brief: "Sort 3, 1 and 2.", result: "1, 2, 3" };
    // The desk challenges the grade, then refuses the payment and answers nothing to a second look at its price.
    let asked = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "GET") return noOrder();
      if (request.headers.get("payment-signature")) return new Response(JSON.stringify({ error: "permit2_insufficient_balance" }), { status: 402 });
      if (asked++ > 0) throw new TypeError("fetch failed");
      return new Response("{}", { status: 402, headers: { "payment-required": challenge({ amount: "250000" }) } });
    }) as typeof fetch;
    const d = createDesk({ config, signer, approveCommand: "unused", fetch: fetchImpl, funds: async () => ({ balance: 100_000n, allowance: 0n }) });
    await expect(d.grade(grade)).rejects.toThrow(`The paying wallet holds 0.1 test USDG on Robinhood Chain testnet; a grade costs 0.25. Nothing was charged. Send at least 0.15 test USDG to ${signer.address}`);
  });

  it("keeps the desk's reason when the amount cannot be given back, and leaves it counted", async () => {
    for (const [status, said] of [
      [400, "brief refused. Nothing was charged."],
      [402, "The desk refused the payment: brief refused. Nothing was charged."],
    ] as const) {
      const counted = createLimits(config, () => signer);
      const limits = { ...counted, give: vi.fn(async () => Promise.reject(new Error("EACCES: the daily record cannot be written"))) };
      const { fetchImpl } = fakeDesk(() => new Response(JSON.stringify({ error: "brief refused" }), { status }));
      const d = createDesk({ config, signer, approveCommand: "npx -y brainchain-mcp approve", fetch: fetchImpl, limits });
      await expect(d.post(task)).rejects.toThrow(said);
      expect(limits.give).toHaveBeenCalledOnce();
      expect(d.spent()).toBe(1_000_000n);
    }
  });

  it("refuses a desk that answers without asking for payment", async () => {
    const free = (async () => new Response("<html>ok</html>", { status: 200 })) as typeof fetch;
    await expect(desk(free).post(task)).rejects.toThrow(`The desk at ${config.desk} answered 200 without asking for payment`);
  });

  it("stops at the budget before signing", async () => {
    const { fetchImpl, seen } = fakeDesk(accepted);
    const d = desk(fetchImpl, { budget: 1_500_000n });
    await d.post(task);
    await expect(d.post({ ...task, brief: "In one paragraph." })).rejects.toThrow(/BRAINCHAIN_BUDGET_UNITS/);
    expect(seen).toHaveLength(1);
    expect(d.spent()).toBe(1_000_000n);
  });

  it("keeps the daily limit across a restart", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-"));
    const { fetchImpl, seen } = fakeDesk(accepted);
    await desk(fetchImpl, { daily: 1_500_000n, stateDir }).post(task);
    const restarted = desk(fetchImpl, { daily: 1_500_000n, stateDir });
    await expect(restarted.post({ ...task, brief: "In one paragraph." })).rejects.toThrow(
      /already signed payments for 1 of its daily limit of 1\.5, counting USDG and USDC together\. The limit resets at 00:00 UTC.*Nothing was charged\.$/,
    );
    expect(seen).toHaveLength(1);
  });

  it("holds the budget and the daily limit for posts made at once", async () => {
    const tasks = ["one", "two", "three"].map((brief) => ({ ...task, brief }));
    const stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-"));
    const byBudget = fakeDesk(accepted);
    const d = desk(byBudget.fetchImpl, { budget: 1_000_000n, daily: 5_000_000n, stateDir });
    const replies = await Promise.allSettled(tasks.map((t) => d.post(t)));
    expect(byBudget.seen).toHaveLength(1);
    expect(replies.filter((r) => r.status === "rejected").map((r) => String(r.reason))).toEqual([expect.stringMatching(/BRAINCHAIN_BUDGET_UNITS/), expect.stringMatching(/BRAINCHAIN_BUDGET_UNITS/)]);
    expect(d.spent()).toBe(1_000_000n);
    expect(JSON.parse(await readFile(join(stateDir, `spend-testnet-${signer.address.toLowerCase()}.json`), "utf8"))).toMatchObject({ units: "1000000" });

    const byDay = fakeDesk(accepted);
    const e = desk(byDay.fetchImpl, { daily: 1_000_000n, stateDir: await mkdtemp(join(tmpdir(), "brainchain-mcp-")) });
    const daily = await Promise.allSettled(tasks.map((t) => e.post(t)));
    expect(byDay.seen).toHaveLength(1);
    expect(daily.filter((r) => r.status === "rejected").map((r) => String(r.reason))).toEqual([expect.stringMatching(/daily limit/), expect.stringMatching(/daily limit/)]);
    // A payment the daily limit refused gives its share of the budget back.
    expect(e.spent()).toBe(1_000_000n);
  });

  it("gives the budget back when the daily record cannot be read", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-"));
    await writeFile(join(stateDir, `spend-testnet-${signer.address.toLowerCase()}.json`), "{not json");
    const { fetchImpl, seen } = fakeDesk(accepted);
    const d = desk(fetchImpl, { daily: 5_000_000n, stateDir });
    await expect(d.post(task)).rejects.toThrow(/cannot be read/);
    expect(seen).toHaveLength(0);
    expect(d.spent()).toBe(0n);
  });

  it("returns to the daily limit what the desk refused", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-"));
    let refuse = true;
    const { fetchImpl, seen } = fakeDesk((payment) =>
      refuse ? new Response(JSON.stringify({ error: "brief must be 1 to 32,000 characters." }), { status: 400 }) : accepted(payment),
    );
    const d = desk(fetchImpl, { daily: 1_000_000n, stateDir });
    await expect(d.post(task)).rejects.toThrow(/Nothing was charged/);
    refuse = false;
    await expect(d.post(task)).resolves.toMatchObject({ price: expect.stringMatching(/^1 /) });
    expect(seen).toHaveLength(2);
  });

  it("refuses to pay anyone but the desk, or for anything but whole seconds from 1 to 600, and names only what failed", async () => {
    const stranger = "0x000000000000000000000000000000000000dEaD";
    const check = "Check BRAINCHAIN_NETWORK and BRAINCHAIN_PAY_ON, or set BRAINCHAIN_PAY_TO for a custom BRAINCHAIN_DESK_URL.";
    const lasting = (seconds: string) => `The desk asked to be paid on terms this server does not accept: it asked for an authorization that lasts ${seconds} seconds, and this server signs only whole seconds from 1 to 600. Nothing was charged.`;
    for (const [terms, said] of [
      [{ payTo: stranger }, `The desk asked to be paid on terms this server does not accept: it named ${stranger} as the payee, and this server pays only ${config.payTo}. ${check} Nothing was charged.`],
      [{ maxTimeoutSeconds: 3_600 }, lasting("3600")],
      [{ payTo: stranger, maxTimeoutSeconds: 3_600 }, `The desk asked to be paid on terms this server does not accept: the payee must be ${config.payTo} and the authorization may last at most 600 seconds. ${check} Nothing was charged.`],
      // x402 adds the lifetime to the clock: a string would be appended as digits, an authorization that never lapses.
      [{ maxTimeoutSeconds: "600" }, lasting('"600"')],
      [{ maxTimeoutSeconds: "60" }, lasting('"60"')],
      [{ maxTimeoutSeconds: 0 }, lasting("0")],
      [{ maxTimeoutSeconds: -1 }, lasting("-1")],
      [{ maxTimeoutSeconds: 300.5 }, lasting("300.5")],
      [{ maxTimeoutSeconds: 601 }, lasting("601")],
    ] as const) {
      const { fetchImpl, seen } = fakeDesk(accepted, terms);
      const d = desk(fetchImpl);
      const message = await d.post(task).catch((error: Error) => error.message);
      expect(message).toBe(said);
      expect(seen).toHaveLength(0);
      expect(d.spent()).toBe(0n);
    }
  });

  it("names the price when the desk asks more than the cap", async () => {
    const { fetchImpl, seen } = fakeDesk(accepted, { amount: "2000000" });
    await expect(desk(fetchImpl).post(task)).rejects.toThrow(/asks 2 test USDG per task, above this server's limit of 1/);
    expect(seen).toHaveLength(0);
  });

  it("gives the approve command for whichever way the key was set when Permit2 is not approved", async () => {
    for (const approveCommand of ["npx -y brainchain-mcp approve", "BRAINCHAIN_PAYER_KEY_FILE=~/.brainchain/payer.key npx -y brainchain-mcp approve"]) {
      const { fetchImpl } = fakeDesk(() => new Response(JSON.stringify({ error: "insufficient_allowance" }), { status: 402 }));
      const d = createDesk({ config, signer, approveCommand, fetch: fetchImpl, funds: async () => ({ balance: 5_000_000n, allowance: 0n }) });
      const message = await d.post(task).catch((error: Error) => error.message);
      expect(message).toBe(`Permit2 is not yet approved to spend this wallet's test USDG. Ask your operator to run \`${approveCommand}\` once with the key this server uses; it needs a little ETH on Robinhood Chain testnet. Nothing was charged.`);
    }
  });
});

describe("a call cancelled before payment", () => {
  /** A desk whose answer to the unpaid request waits until `release` is called, as a slow desk's 402 would. */
  function slowTerms() {
    let release = (): void => {};
    const arrived = new Promise<void>((resolve) => (release = resolve));
    const { fetchImpl, seen } = fakeDesk(accepted);
    let asked = 0;
    const slow = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!new Request(input, init).headers.get("payment-signature")) {
        asked += 1;
        await arrived;
      }
      return fetchImpl(input, init);
    }) as typeof fetch;
    return { fetchImpl: slow, seen, release, asked: () => asked };
  }

  it("signs nothing when the cancel comes while the desk's terms are on their way", async () => {
    for (const kind of ["post", "grade"] as const) {
      const { fetchImpl, seen, release, asked } = slowTerms();
      const d = desk(fetchImpl);
      const call = new AbortController();
      const pending = kind === "post" ? d.post(task, call.signal) : d.grade({ title: task.title, brief: task.brief, result: "A proof.", levels: task.levels }, call.signal);
      await vi.waitFor(() => expect(asked()).toBe(1));
      call.abort();
      release();
      await expect(pending).rejects.toThrow(/cancelled before any payment was signed.*Nothing was charged/);
      expect(seen).toEqual([]);
      expect(d.spent()).toBe(0n);
    }
  });

  it("signs nothing when the cancel comes while the limits are read, and gives the amount back", async () => {
    const call = new AbortController();
    const { fetchImpl, seen } = fakeDesk(accepted);
    const limits = createLimits(config, () => signer);
    const take = limits.take.bind(limits);
    limits.take = async (amount) => {
      const taken = await take(amount);
      call.abort();
      return taken;
    };
    const d = createDesk({ config, signer, approveCommand: "approve", fetch: fetchImpl, limits, postTimeoutMs: 10_000 });
    await expect(d.post(task, call.signal)).rejects.toThrow(/cancelled before any payment was signed/);
    expect(seen).toEqual([]);
    expect(d.spent()).toBe(0n);
  });

  it("sends nothing for a call that was cancelled before it started", async () => {
    const { fetchImpl, seen, asked } = slowTerms();
    const call = new AbortController();
    call.abort();
    await expect(desk(fetchImpl).post(task, call.signal)).rejects.toThrow(/cancelled before any payment was signed/);
    expect([asked(), seen.length]).toEqual([0, 0]);
  });

  it("follows a payment already signed to its order when the cancel comes after", async () => {
    const call = new AbortController();
    const { fetchImpl, seen } = fakeDesk((payment) => {
      call.abort();
      return accepted(payment);
    });
    const d = desk(fetchImpl);
    const reply = (await d.post(task, call.signal)) as Record<string, unknown>;
    expect(reply).toMatchObject({ order: orderIdOf(seen[0]!), price: "1 test USDG" });
    expect(d.spent()).toBe(1_000_000n);
  });

  it("reaches the tool's caller as an error from callTool", async () => {
    const { fetchImpl, seen } = slowTerms();
    const call = new AbortController();
    call.abort();
    const result = await callTool(desk(fetchImpl), POST_TASK_NAME, task, undefined, undefined, undefined, undefined, call.signal);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/Nothing was charged/);
    expect(seen).toEqual([]);
  });
});

describe("a signed payment", () => {
  it("is sent with redirects refused, so it goes to the desk and nowhere else", async () => {
    const redirects: RequestRedirect[] = [];
    const { fetchImpl, seen } = fakeDesk(accepted);
    const d = desk((async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.headers.has("payment-signature")) redirects.push(request.redirect);
      return fetchImpl(request);
    }) as typeof fetch);
    await d.post(task);
    await d.grade({ brief: task.brief, result: "A proof." });
    expect(seen).toHaveLength(2);
    expect(redirects).toEqual(["error", "error"]);
  });
});

describe("posting the same task again", () => {
  it("signs once for two identical posts in flight", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { fetchImpl, seen } = fakeDesk(async (payment) => {
      await gate;
      return accepted(payment);
    });
    const d = desk(fetchImpl);
    const first = d.post(task);
    const second = d.post({ ...task, levels: [...task.levels] });
    release();
    expect(await second).toEqual({ ...(await first as object), duplicate: true });
    expect(seen).toHaveLength(1);
    expect(d.spent()).toBe(1_000_000n);
  });

  it("returns the first order for an identical post after it completed, and signs again once the window has passed", async () => {
    const { fetchImpl, seen } = fakeDesk(accepted);
    const d = desk(fetchImpl);
    const first = (await d.post(task)) as { order: string };
    expect(await d.post(task)).toEqual({ ...first, duplicate: true });
    expect(seen).toHaveLength(1);

    const later = Date.now() + REPOST_AFTER_MINUTES * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await d.post(task);
    } finally {
      vi.restoreAllMocks();
    }
    expect(seen).toHaveLength(2);
  });

  it("keeps a possiblyCharged reply, so a retry does not pay again", async () => {
    const { fetchImpl, seen } = fakeDesk(() => new Response("{}", { status: 502 }));
    const d = desk(fetchImpl);
    const first = (await d.post(task)) as { possiblyCharged: boolean };
    expect(first.possiblyCharged).toBe(true);
    expect(await d.post(task)).toEqual({ ...first, duplicate: true });
    expect(seen).toHaveLength(1);
  });

  it("posts the task again at once, and counts nothing for it, after its order reads failed", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-"));
    const ledger = async () => (JSON.parse(await readFile(join(stateDir, `spend-testnet-${signer.address.toLowerCase()}.json`), "utf8")) as { units: string }).units;
    let state = "unconfirmed";
    let down = true;
    const { fetchImpl, seen } = fakeDesk(
      (payment) => (down ? new Response(JSON.stringify({ error: "The payment could not be checked just now." }), { status: 502 }) : accepted(payment)),
      undefined,
      (order) => new Response(JSON.stringify({ order, state })),
    );
    const d = desk(fetchImpl, { budget: 1_000_000n, daily: 1_000_000n, stateDir });
    const first = (await d.post(task)) as { order: string; possiblyCharged: boolean };
    expect(first.possiblyCharged).toBe(true);

    // While the desk checks the payment, the advice is to wait, and a repost signs nothing.
    expect(await d.get(first.order)).toMatchObject({ done: false, next: expect.stringContaining("Do not post the task again.") });
    expect(await d.post(task)).toEqual({ ...first, duplicate: true });
    expect([seen.length, d.spent(), await ledger()]).toEqual([1, 1_000_000n, "1000000"]);

    state = "failed";
    expect(await d.get(first.order)).toMatchObject({ done: true, next: "The payment did not settle: nothing was charged and no task was posted. You can post the task again." });
    expect([d.spent(), await ledger()]).toEqual([0n, "0"]);
    // Reading it twice gives the amount back once.
    await d.get(first.order);
    expect(d.spent()).toBe(0n);

    down = false;
    const again = (await d.post(task)) as { order: string };
    expect(again).not.toHaveProperty("duplicate");
    expect(again).not.toHaveProperty("possiblyCharged");
    expect(again.order).not.toBe(first.order);
    expect([seen.length, d.spent(), await ledger()]).toEqual([2, 1_000_000n, "1000000"]);
  });

  it("frees the budget for another task once an order reads failed", async () => {
    const { fetchImpl, seen } = fakeDesk(
      (payment) => (seen.length === 1 ? new Response("{}", { status: 502 }) : accepted(payment)),
      undefined,
      (order) => new Response(JSON.stringify({ order, state: "failed" })),
    );
    const d = desk(fetchImpl, { budget: 1_000_000n });
    const first = (await d.post(task)) as { order: string };
    await expect(d.post({ ...task, brief: "In one paragraph." })).rejects.toThrow(/BRAINCHAIN_BUDGET_UNITS/);
    await d.get(first.order);
    await expect(d.post({ ...task, brief: "In one paragraph." })).resolves.toMatchObject({ price: "1 test USDG" });
    expect(seen).toHaveLength(2);
  });

  it("signs anew for a different brief, or after a post that charged nothing", async () => {
    let refuse = true;
    const { fetchImpl, seen } = fakeDesk((payment) => (refuse ? new Response(JSON.stringify({ error: "busy" }), { status: 400 }) : accepted(payment)));
    const d = desk(fetchImpl);
    await expect(d.post(task)).rejects.toThrow(/Nothing was charged/);
    refuse = false;
    const retried = (await d.post(task)) as { order: string };
    const other = (await d.post({ ...task, brief: "In one paragraph." })) as { order: string };
    expect(seen).toHaveLength(3);
    expect(other.order).not.toBe(retried.order);
    expect(d.spent()).toBe(2_000_000n);
  });
});

describe("paying on Base", () => {
  const base = resolveConfig({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_PAY_ON: "base" });
  /** The desk's real challenge: USDG on Robinhood Chain first, then USDC on Base. */
  function bothLanes(paid: (payment: { payload: unknown; accepted?: { network?: string } }) => Response) {
    const usdc = { scheme: "exact", network: base.network, amount: "1000000", asset: base.asset, payTo: base.payTo, maxTimeoutSeconds: 300, extra: { name: "USDC", version: "2" } };
    const usdg = { ...usdc, network: config.network, asset: config.asset, extra: { assetTransferMethod: "permit2" } };
    const header = Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: endpoint }, accepts: [usdg, usdc] })).toString("base64");
    const seen: { payload: unknown; accepted?: { network?: string } }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "GET") return noOrder();
      const signature = request.headers.get("payment-signature");
      if (!signature) return new Response(JSON.stringify({ error: "not enough USDC" }), { status: 402, headers: { "payment-required": header } });
      const payment = JSON.parse(Buffer.from(signature, "base64").toString("utf8")) as { payload: unknown; accepted?: { network?: string } };
      seen.push(payment);
      return paid(payment);
    }) as typeof fetch;
    return { fetchImpl, seen };
  }

  it("holds one daily limit for a wallet on either chain, and a separate one per network", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-"));
    const robinhood = fakeDesk(accepted);
    await desk(robinhood.fetchImpl, { daily: 1_500_000n, stateDir }).post(task);
    const onBase = bothLanes(accepted);
    await expect(createDesk({ config: { ...base, daily: 1_500_000n, stateDir }, signer, approveCommand: "unused", fetch: onBase.fetchImpl }).post({ ...task, brief: "On the other chain." })).rejects.toThrow(
      /already signed payments for 1 of its daily limit of 1\.5, counting USDG and USDC together\./,
    );
    expect(onBase.seen).toHaveLength(0);
    expect(await readdir(stateDir)).toEqual([`spend-testnet-${signer.address.toLowerCase()}.json`]);
  });

  it("picks the Base accept and signs a transfer authorization, not a Permit2 transfer", async () => {
    const { fetchImpl, seen } = bothLanes(accepted);
    await createDesk({ config: base, signer, approveCommand: "unused", fetch: fetchImpl }).post(task);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.accepted?.network).toBe("eip155:84532");
    expect(seen[0]!.payload).toHaveProperty("authorization");
    expect(seen[0]!.payload).not.toHaveProperty("permit2Authorization");
  });

  it("never suggests a Permit2 approval when a payment on Base is refused", async () => {
    const { fetchImpl } = bothLanes(() => new Response(JSON.stringify({ error: "insufficient_funds" }), { status: 402 }));
    const d = createDesk({ config: base, signer, approveCommand: "npx -y brainchain-mcp approve", fetch: fetchImpl, funds: async () => ({ balance: 5_000_000n }) });
    const error = await d.post(task).catch((e: Error) => e);
    expect(String(error)).toMatch(/refused the payment/);
    expect(String(error)).not.toMatch(/Permit2|approve/);
  });

  it("says how much to send, and where, when the wallet is short", async () => {
    const { fetchImpl } = bothLanes(() => new Response(JSON.stringify({ error: "insufficient_funds" }), { status: 402 }));
    const d = createDesk({ config: base, signer: () => signer, approveCommand: "unused", fetch: fetchImpl, funds: async () => ({ balance: 400_000n }) });
    await expect(d.post(task)).rejects.toThrow(`Send at least 0.6 test USDC to ${signer.address} on Base Sepolia, then post again.`);
  });
});

describe("paying for a task into escrow", () => {
  const base = resolveConfig({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_PAY_ON: "base" });
  const OPERATOR = "0x1111111111111111111111111111111111111111";
  const held = { ...base, escrow: OPERATOR } as const;
  type Signed = { payload: Record<string, unknown>; accepted: { scheme: string } };

  /** The desk with its escrow lane open on Base: USDC paid outright, and USDC held under `operator`, with terms fresh at each 402. */
  function escrowDesk(paid: (payment: Signed) => Response, { operator = OPERATOR, escrow = true } = {}) {
    const seen: Signed[] = [];
    const usdc = { scheme: "exact", network: base.network, amount: "1000000", asset: base.asset, payTo: base.payTo, maxTimeoutSeconds: 300, extra: { name: "USDC", version: "2" } };
    const hold = () => {
      const windowsClose = Math.floor(Date.now() / 1000) + 86_400 + 21_600;
      return {
        ...usdc,
        scheme: "auth-capture",
        extra: {
          ...usdc.extra,
          authCaptureEscrow: "0xf96815976523E00e65Be8f34cA5e64b4f41EB19c",
          captureAuthorizer: operator,
          operatorType: "custom",
          paymentFlow: "escrow",
          captureMode: "deferred",
          feeRecipient: "0x2222222222222222222222222222222222222222",
          minFeeBps: 100,
          maxFeeBps: 100,
          assetTransferMethod: "eip3009",
          barBps: 8000,
          task: `0x${"ab".repeat(24)}`,
          windowsClose,
          captureDeadline: windowsClose + 86_400,
          refundDeadline: windowsClose + 86_400,
        },
      };
    };
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "GET") return noOrder();
      const signature = request.headers.get("payment-signature");
      if (!signature) {
        const header = Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: request.url }, accepts: escrow ? [hold(), usdc] : [usdc] })).toString("base64");
        return new Response("{}", { status: 402, headers: { "payment-required": header } });
      }
      const payment = JSON.parse(Buffer.from(signature, "base64").toString("utf8")) as Signed;
      seen.push(payment);
      return paid(payment);
    }) as typeof fetch;
    return { fetchImpl, seen };
  }
  const make = (fetchImpl: typeof fetch, using = held) => createDesk({ config: using, signer, approveCommand: "unused", fetch: fetchImpl });

  it("holds a task's payment in escrow under BrainChain's contract, and the reply says until when", async () => {
    const { fetchImpl, seen } = escrowDesk(accepted);
    const d = make(fetchImpl);
    const reply = (await d.post(task)) as Record<string, unknown>;
    expect(seen).toHaveLength(1);
    expect(seen[0]!.accepted.scheme).toBe("auth-capture");
    expect(seen[0]!.payload).toMatchObject({ authorization: { to: "0x8612dfdc421f80336cd14E8EF9cb1E765dB5ab88", value: "1000000" } });
    expect(seen[0]!.payload.salt).toMatch(/^0xabababababababababababababababababababababababab1f40/);
    expect(reply).toMatchObject({ order: orderIdOf(seen[0]!), price: "1 test USDC", escrow: { contract: OPERATOR, barBps: 8000 } });
    expect(Date.parse((reply.escrow as { captureDeadline: string }).captureDeadline) - Date.parse((reply.escrow as { windowsClose: string }).windowsClose)).toBe(86_400_000);
    expect(d.spent()).toBe(1_000_000n);
  });

  it("records the payment's terms before the payment leaves, and posts when the record cannot be written", async () => {
    for (const full of [false, true]) {
      const kept: Held[] = [];
      const { fetchImpl, seen } = escrowDesk((payment) => {
        expect(kept).toHaveLength(1);
        return accepted(payment);
      });
      const holds = { keep: async (held: Held) => { kept.push(held); if (full) throw new Error("ENOSPC"); }, find: async () => undefined };
      await createDesk({ config: held, signer, approveCommand: "unused", fetch: fetchImpl, holds }).post(task);
      const { authorization, salt } = seen[0]!.payload as { authorization: { nonce: string }; salt: string };
      expect(kept[0]).toMatchObject({ network: held.network, orders: [orderIdOf(seen[0]!)], info: { operator: OPERATOR, payer: signer.address, maxAmount: 1_000_000n, salt: BigInt(salt) } });
      // The nonce is the escrow's hash of every term, so a record that yields it is the payment that was signed.
      expect(nonceOf(kept[0]!.info, held.chainId)).toBe(authorization.nonce);
    }
  });

  it("records nothing for a payment made to the desk outright", async () => {
    const keep = vi.fn(async () => {});
    const { fetchImpl } = escrowDesk(accepted);
    await createDesk({ config: base, signer, approveCommand: "unused", fetch: fetchImpl, holds: { keep, find: async () => undefined } }).post(task);
    expect(keep).not.toHaveBeenCalled();
  });

  it("pays a grade to the desk as before, since the desk holds only tasks in escrow", async () => {
    const { fetchImpl, seen } = escrowDesk((payment) => new Response(JSON.stringify({ grade: orderIdOf(payment), state: "grading" }), { status: 202 }));
    const reply = (await make(fetchImpl).grade({ brief: "Sort 3, 1 and 2.", result: "1, 2, 3" })) as Record<string, unknown>;
    expect(seen[0]!.accepted.scheme).toBe("exact");
    expect(seen[0]!.payload).not.toHaveProperty("salt");
    expect(reply).not.toHaveProperty("escrow");
  });

  it("signs nothing when the desk offers no escrow for the task", async () => {
    const { fetchImpl, seen } = escrowDesk(accepted, { escrow: false });
    const d = make(fetchImpl);
    await expect(d.post(task)).rejects.toThrow(
      "The desk offered no way to pay for a task into escrow on Base Sepolia, and with BRAINCHAIN_ESCROW on this server pays for tasks only into escrow. Post again later, or unset BRAINCHAIN_ESCROW to pay the desk directly. Nothing was charged.",
    );
    expect(seen).toHaveLength(0);
    expect(d.spent()).toBe(0n);
  });

  it("signs nothing when the escrow offered is held by another contract", async () => {
    const { fetchImpl, seen } = escrowDesk(accepted, { operator: "0x3333333333333333333333333333333333333333" });
    const d = make(fetchImpl);
    await expect(d.post(task)).rejects.toThrow(
      `The payment could not be prepared: The desk named 0x3333333333333333333333333333333333333333 to hold the payment, and this server pays only into escrow held by ${OPERATOR}. Nothing was charged.`,
    );
    expect(seen).toHaveLength(0);
    expect(d.spent()).toBe(0n);
  });

  it("pays the desk outright with escrow off, even when the desk offers escrow first", async () => {
    const { fetchImpl, seen } = escrowDesk(accepted);
    const reply = (await make(fetchImpl, base).post(task)) as Record<string, unknown>;
    expect(seen[0]!.accepted.scheme).toBe("exact");
    expect(reply).not.toHaveProperty("escrow");
  });
});

describe("paying for a staged job", () => {
  const base = resolveConfig({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_PAY_ON: "base" });
  const STAGED = "0x5555555555555555555555555555555555555555";
  const open = { ...base, staged: { contract: STAGED } } as const;
  const stages = [task, { ...task, title: "Summarise the proof" }, { ...task, title: "Translate the summary" }];
  type Signed = { payload: { salt: `0x${string}`; authorization: { value: string } }; accepted: { amount: string; extra: { stages: { task: `0x${string}`; windowsClose: number; amount: string }[] } } };

  /**
   * The desk's staged route on Base: a 402 with a fresh plan of one stage per brief at `price`, all closing together,
   * and `paid` for a paid request. `count` changes how many stages the plan has, and `amounts` what each asks.
   */
  function stagedDesk(
    paid: (payment: Signed, job: `0x${string}`) => Response,
    { price = "1000000", count, amounts, operator = STAGED, view = noOrder }: { price?: string; count?: number; amounts?: string[]; operator?: string; view?: (order: string) => Response } = {},
  ) {
    const seen: Signed[] = [];
    const bodies: unknown[] = [];
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      urls.push(request.url);
      if (request.method === "GET") return view(request.url.slice(request.url.lastIndexOf("/") + 1));
      const body = (await request.json()) as { stages: unknown[] };
      const signature = request.headers.get("payment-signature");
      if (!signature) {
        const windowsClose = Math.floor(Date.now() / 1000) + 86_400 + 21_600;
        const n = count ?? body.stages.length;
        const plan = Array.from({ length: n }, (_, i) => ({ task: `0x${String(i + 1).padStart(2, "0").repeat(24)}`, windowsClose, amount: amounts?.[i] ?? price }));
        const accept = {
          scheme: "auth-capture",
          network: base.network,
          amount: String(plan.reduce((sum, stage) => sum + BigInt(stage.amount), 0n)),
          asset: base.asset,
          payTo: base.payTo,
          maxTimeoutSeconds: 300,
          extra: {
            name: "USDC",
            version: "2",
            authCaptureEscrow: "0xf96815976523E00e65Be8f34cA5e64b4f41EB19c",
            captureAuthorizer: operator,
            operatorType: "custom",
            paymentFlow: "escrow",
            captureMode: "deferred",
            feeRecipient: "0x2222222222222222222222222222222222222222",
            minFeeBps: 100,
            maxFeeBps: 100,
            assetTransferMethod: "eip3009",
            barBps: 8000,
            stages: plan,
            captureDeadline: windowsClose + 86_400,
            refundDeadline: windowsClose + 86_400,
          },
        };
        const header = Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: request.url }, accepts: [accept] })).toString("base64");
        return new Response("{}", { status: 402, headers: { "payment-required": header } });
      }
      bodies.push(body);
      const payment = JSON.parse(Buffer.from(signature, "base64").toString("utf8")) as Signed;
      seen.push(payment);
      return paid(payment, orderIdOf(payment));
    }) as typeof fetch;
    return { fetchImpl, seen, bodies, urls };
  }
  const held = (_: Signed, job: `0x${string}`) =>
    new Response(JSON.stringify({ job, orders: [0, 1, 2].map((i) => ({ order: stageOrder(job, i), status: `/x402/tasks/${stageOrder(job, i)}`, state: "held" })) }), { status: 202 });
  const make = (fetchImpl: typeof fetch, using: typeof base = open, funds?: () => Promise<{ balance: bigint }>) =>
    createDesk({ config: using, signer, approveCommand: "unused", fetch: fetchImpl, postTimeoutMs: 10_000, ...(funds ? { funds } : {}) });

  it("pays once for every stage into escrow under BrainChain's StagedCapture, and returns each stage's order", async () => {
    const { fetchImpl, seen, bodies, urls } = stagedDesk(held);
    const d = make(fetchImpl);
    const reply = (await d.postStaged(stages)) as { job: string; price: string; stages: { order: string; statusUrl: string; state: string }[]; escrow: Record<string, unknown>; next: string };
    expect(urls.every((url) => url === `${base.desk}/x402/staged`)).toBe(true);
    expect(bodies).toEqual([{ stages }]);
    expect(seen).toHaveLength(1);
    const plan = { barBps: 8000, stages: seen[0]!.accepted.extra.stages.map((s) => ({ task: s.task, windowsClose: s.windowsClose, amount: BigInt(s.amount) })) };
    expect(BigInt(seen[0]!.payload.salt)).toBe(planSalt(plan));
    expect(seen[0]!.payload.authorization.value).toBe("3000000");
    const job = orderIdOf(seen[0]!);
    expect(reply).toMatchObject({ job, price: "3 test USDC", escrow: { contract: STAGED, barBps: 8000 } });
    expect(reply.stages).toEqual([0, 1, 2].map((i) => ({ order: stageOrder(job, i), statusUrl: `${base.desk}/x402/tasks/${stageOrder(job, i)}`, state: "held" })));
    expect(reply.next).toContain("A refused stage's amount comes back to this wallet when the last stage is decided.");
    expect(d.spent()).toBe(3_000_000n);
  });

  it("returns the first job for an identical one, instead of paying again", async () => {
    const { fetchImpl, seen } = stagedDesk(held);
    const d = make(fetchImpl);
    const first = (await d.postStaged(stages)) as { job: string };
    expect(await d.postStaged(stages)).toMatchObject({ job: first.job, duplicate: true });
    expect(seen).toHaveLength(1);
    expect(d.spent()).toBe(3_000_000n);
  });

  it("signs nothing, and asks the desk nothing, while it has no contract to pay into", async () => {
    const { fetchImpl, urls } = stagedDesk(held);
    const closed = resolveConfig({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_PAY_ON: "robinhood" });
    await expect(make(fetchImpl, closed).postStaged(stages)).rejects.toThrow(
      "Staged jobs are paid in USDC on Base, and this server pays on Robinhood Chain testnet. Set BRAINCHAIN_PAY_ON to base to post one. Nothing was charged.",
    );
    await expect(make(fetchImpl, base).postStaged(stages)).rejects.toThrow("BrainChain has no contract on Base Sepolia to hold a staged job's payment yet, so staged jobs cannot be paid for. Nothing was charged.");
    expect(urls).toEqual([]);
  });

  it("signs nothing for a plan with a stage more than the briefs sent", async () => {
    const { fetchImpl, seen } = stagedDesk(held, { count: 4 });
    const d = make(fetchImpl, { ...open, maxPrice: 2_000_000n });
    await expect(d.postStaged(stages)).rejects.toThrow("The payment could not be prepared: The desk's staged offer has 4 stages, and this job has 3. Nothing was charged.");
    expect(seen).toHaveLength(0);
    expect(d.spent()).toBe(0n);
  });

  it("signs nothing for stages above this server's price per task", async () => {
    const { fetchImpl, seen } = stagedDesk(held, { price: "1000001" });
    const d = make(fetchImpl);
    await expect(d.postStaged(stages)).rejects.toThrow(
      "The desk asked more for 3 stages than this server pays: at most 1 test USDC a stage (BRAINCHAIN_MAX_PRICE_UNITS), 3 in all. Nothing was charged.",
    );
    expect(seen).toHaveLength(0);
    expect(d.spent()).toBe(0n);
  });

  it("signs nothing for one stage above this server's price per task, though the job's total is within it", async () => {
    const { fetchImpl, seen } = stagedDesk(held, { amounts: ["500000", "1500000", "1000000"] });
    const d = make(fetchImpl);
    await expect(d.postStaged(stages)).rejects.toThrow("The payment could not be prepared: The desk's staged offer asks 1500000 for stage 2, and this server pays at most 1000000 a stage. Nothing was charged.");
    expect(seen).toHaveLength(0);
    expect(d.spent()).toBe(0n);
  });

  it("signs nothing for a plan held by another contract", async () => {
    const { fetchImpl, seen } = stagedDesk(held, { operator: "0x3333333333333333333333333333333333333333" });
    await expect(make(fetchImpl).postStaged(stages)).rejects.toThrow(`The desk named 0x3333333333333333333333333333333333333333 to hold the payment, and this server pays only into escrow held by ${STAGED}.`);
    expect(seen).toHaveLength(0);
  });

  it("says so when the desk takes no staged jobs", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ error: "Not found." }), { status: 404 })) as unknown as typeof fetch;
    await expect(make(fetchImpl).postStaged(stages)).rejects.toThrow(
      `The desk at ${base.desk} takes no staged jobs just now, so nothing was signed. Post each stage with brainchain_post_task instead. Nothing was charged.`,
    );
  });

  it("gives the amount back and says how much to send when the desk refuses a short wallet's payment", async () => {
    const { fetchImpl, seen } = stagedDesk(() => new Response(JSON.stringify({ error: "invalid_auth_capture_evm_insufficient_balance" }), { status: 402 }));
    const d = make(fetchImpl, open, async () => ({ balance: 1_200_000n }));
    await expect(d.postStaged(stages)).rejects.toThrow(
      `The paying wallet holds 1.2 test USDC on Base Sepolia, and these 3 stages cost 3 test USDC in all. Nothing was charged. Send at least 1.8 test USDC to ${signer.address} on Base Sepolia, then post the job again.`,
    );
    expect(seen).toHaveLength(1);
    expect(d.spent()).toBe(0n);
  });

  it("keeps the amount counted when the desk refuses a payment it already holds a stage for", async () => {
    const holding = () => new Response(JSON.stringify({ state: "held", network: base.network }));
    const { fetchImpl, seen } = stagedDesk(() => new Response(JSON.stringify({ error: "Payment failed." }), { status: 402 }), { view: holding });
    const d = make(fetchImpl, open, async () => ({ balance: 1_200_000n }));
    const reply = (await d.postStaged(stages)) as { job: string; possiblyCharged: boolean; error: string };
    expect(reply).toMatchObject({ job: orderIdOf(seen[0]!), possiblyCharged: true, error: expect.stringContaining("The desk answered 402 (Payment failed), and it holds the order as held.") });
    expect(d.spent()).toBe(3_000_000n);
  });

  it("records the one payment under the job and every stage, also when the desk's answer is lost", async () => {
    const kept: Held[] = [];
    const { fetchImpl, seen } = stagedDesk(() => new Response("{}", { status: 502 }));
    const holds = { keep: async (held: Held) => void kept.push(held), find: async () => undefined };
    await createDesk({ config: open, signer, approveCommand: "unused", fetch: fetchImpl, holds }).postStaged(stages);
    const job = orderIdOf(seen[0]!);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.orders).toEqual([job, ...stages.map((_, index) => stageOrder(job, index))]);
    expect(nonceOf(kept[0]!.info, open.chainId)).toBe((seen[0]!.payload.authorization as { nonce: string }).nonce);
  });

  it("keeps the amount counted and names every stage's order when the payment may have gone into escrow", async () => {
    const { fetchImpl, seen } = stagedDesk(() => new Response(JSON.stringify({ error: "The payment may have gone into escrow and is being checked." }), { status: 502 }));
    const d = make(fetchImpl);
    const reply = (await d.postStaged(stages)) as { job: string; stages: { order: string }[]; possiblyCharged: boolean; error: string };
    const job = orderIdOf(seen[0]!);
    expect(reply).toMatchObject({ job, possiblyCharged: true, error: "The desk answered 502. The payment may have gone through. Read each stage's order with brainchain_get_task; do not post the job again." });
    expect(reply.stages.map((s) => s.order)).toEqual([0, 1, 2].map((i) => stageOrder(job, i)));
    expect(d.spent()).toBe(3_000_000n);
  });

  it("gives the amount back once when the payment failed, however many of its stages are read", async () => {
    const failed = () => new Response(JSON.stringify({ state: "failed", network: base.network }));
    const { fetchImpl } = stagedDesk(held, { view: failed });
    const d = make(fetchImpl);
    const { stages: orders } = (await d.postStaged(stages)) as { stages: { order: string }[] };
    expect(d.spent()).toBe(3_000_000n);
    for (const { order } of orders) await d.get(order);
    expect(d.spent()).toBe(0n);
  });

  it("knows a stage it paid for when the desk has no record of it yet", async () => {
    const { fetchImpl } = stagedDesk(held);
    const d = make(fetchImpl);
    const { stages: orders } = (await d.postStaged(stages)) as { stages: { order: string }[] };
    expect(await d.get(orders[1]!.order)).toMatchObject({ error: "The desk has no order with this id.", done: false, retryAfterSeconds: 60 });
  });
});

describe("input checks", () => {
  const never: Desk = {
    post: async () => {
      throw new Error("should not be called");
    },
    get: async () => ({}),
  };
  it("rejects briefs the desk would refuse, before anything is signed", async () => {
    for (const input of [
      { ...task, title: "   " },
      { ...task, title: "x".repeat(121) },
      { ...task, brief: "" },
      { ...task, brief: "x".repeat(32_001) },
      { ...task, levels: ["only one"] },
      { ...task, levels: ["a", "b", "c", "d"] },
      { ...task, levels: ["a", "x".repeat(201)] },
    ]) {
      const result = await callTool(never, POST_TASK_NAME, input);
      expect(result.isError).toBe(true);
    }
  });

  it("refuses a staged job the desk would refuse, naming the stage, before anything is signed", async () => {
    const staged: Desk = { ...never, postStaged: async () => {
      throw new Error("should not be called");
    } };
    for (const [input, error] of [
      [{}, "stages is required."],
      [{ stages: task }, "stages must be an array of tasks, not an object."],
      [{ stages: [task] }, "stages must list 2 to 16 tasks; this lists 1. A single task is posted with brainchain_post_task."],
      [{ stages: Array(17).fill(task) }, "stages must list 2 to 16 tasks; this lists 17."],
      [{ stages: [task, "x"] }, "stages[1] must be an object with title, brief and levels, not a string."],
      [{ stages: [task, { title: "t", brief: "b" }] }, "stages[1]: levels is required."],
      [{ stages: [{ ...task, title: "   " }, task] }, "stages[0]: title"],
      [{ stages: [task, { ...task, private: true }] }, "stages[1]: "],
      [{ stages: [task, task], private: true }, "private"],
    ] as const) {
      const result = await callTool(staged, POST_STAGED_NAME, input);
      expect(result.isError, JSON.stringify(input).slice(0, 80)).toBe(true);
      expect(JSON.parse((result.content[0] as { text: string }).text).error).toContain(error);
    }
  });

  it("hands a staged job's checked stages to the desk, trimmed, in order", async () => {
    const postStaged = vi.fn(async (stages: unknown) => ({ stages }));
    const second = { title: "Second", brief: "Do the second part.", levels: ["no", "yes"] };
    const result = await callTool({ ...never, postStaged }, POST_STAGED_NAME, { stages: [{ ...task, title: ` ${task.title} ` }, second] });
    expect(result.isError).toBeFalsy();
    expect(postStaged).toHaveBeenCalledOnce();
    expect(postStaged.mock.calls[0]![0]).toEqual([checkBrief(task), checkBrief(second)]);
  });

  it("measures what is sent: trimmed, with briefs up to 32,000 characters", () => {
    expect(checkBrief({ ...task, title: ` ${"x".repeat(120)} `, brief: "x".repeat(32_000) })).toMatchObject({ title: "x".repeat(120) });
  });

  it("measures the whole task in bytes as the desk does, with its pass level, as canonical JSON", () => {
    const levels = ["a", "b"];
    const overhead = Buffer.byteLength('{"brief":"","levels":["a","b"],"passIndex":0,"title":"t"}');
    // 21,000 characters at three bytes each, then one-byte characters up to the cap.
    const brief = `${"漢".repeat(21_000)}${"x".repeat(64_000 - 63_000 - overhead)}`;
    expect(checkBrief({ title: "t", brief, levels }).brief).toBe(brief);
    expect(() => checkBrief({ title: "t", brief: `${brief}x`, levels })).toThrow("The task is 64,001 bytes as JSON; the limit is 64,000. Shorten the brief.");
    // A quote is escaped, so it takes two bytes.
    expect(() => checkBrief({ title: "t", brief: `${brief.slice(0, -1)}"`, levels })).toThrow("The task is 64,001 bytes as JSON");
  });
});

describe("reading an order", () => {
  it("signs each read with the wallet that paid, for ten minutes, as the desk answers an order to that wallet alone", async () => {
    const order = `0x${"ab".repeat(32)}`;
    const asked: Request[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      asked.push(new Request(input, init));
      return new Response(JSON.stringify({ order, state: "posted", task: { status: "hired" } }));
    }) as typeof fetch;
    const before = Math.floor(Date.now() / 1000);
    expect(await desk(fetchImpl).get(order)).toMatchObject({ order, state: "posted" });
    const [read] = asked;
    expect(read!.url).toBe(`${endpoint}/${order}`);
    const expires = Number(read!.headers.get("x-brainchain-expires"));
    expect(expires - before).toBeGreaterThanOrEqual(READ_SECONDS);
    expect(expires - before).toBeLessThanOrEqual(READ_SECONDS + 5);
    const message = readMessage(config.brainchainId, order, expires);
    expect(message).toBe(`BrainChain read v1\nchain ${config.brainchainId}\norder ${order}\nroute GET /x402/tasks/${order}\nexpires ${expires}`);
    expect(await recoverMessageAddress({ message, signature: read!.headers.get("x-brainchain-signature") as `0x${string}` })).toBe(signer.address);
  });

  it("says an order is done once the desk has deleted its data, and that another wallet's order is not this server's to read", async () => {
    const order = `0x${"ab".repeat(32)}`;
    const gone = (async () => new Response(JSON.stringify({ order, state: "deleted", deletedAt: "2026-12-31T00:00:00.000Z", error: "The desk deleted this order's data on 2026-12-31T00:00:00.000Z." }), { status: 410 })) as typeof fetch;
    expect(await desk(gone).get(order)).toMatchObject({ order, state: "deleted", deletedAt: "2026-12-31T00:00:00.000Z", done: true, next: expect.stringContaining("What is on chain stays") });
    const other = (async () => new Response(JSON.stringify({ error: "The read must be signed by the wallet that paid for this order." }), { status: 403 })) as typeof fetch;
    await expect(desk(other).get(order)).rejects.toThrow(`This order was paid by another wallet, and only the wallet that paid can read it. This server signs with ${signer.address}.`);
  });

  it("stops at an order the desk does not know, unless this server paid for it in the last 15 minutes", async () => {
    const order = `0x${"ab".repeat(32)}`;
    // An id this server never posted is an error, and nothing can be said of what it was charged.
    await expect(desk((async () => new Response("{}", { status: 404 })) as typeof fetch).get(order)).rejects.toThrow(
      /^The desk has no order with this id\. Check the id: it must be one that brainchain_post_task returned\.$/,
    );

    // The paid request drops, so the desk may not have recorded the order yet.
    let paid = "";
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "GET") return new Response(JSON.stringify({ error: "No order with that id." }), { status: 404 });
      const header = request.headers.get("payment-signature");
      if (!header) return new Response("{}", { status: 402, headers: { "payment-required": challenge() } });
      paid = orderIdOf(JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { payload: unknown });
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const d = desk(fetchImpl);
    expect(await d.post(task)).toMatchObject({ possiblyCharged: true, order: paid });
    const settling = (await d.get(paid)) as { done: boolean; next: string; retryAfterSeconds: number };
    expect(settling).toMatchObject({ done: false, retryAfterSeconds: 60 });
    expect(settling.next).toMatch(/nothing was charged and you can post the task again/);
    expect(d.spent()).toBe(1_000_000n);

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + REPOST_AFTER_MINUTES * 60_000);
    try {
      await expect(d.get(paid)).rejects.toThrow("The desk has no order with this id. This server posted it more than 15 minutes ago, so it was never charged, and the task can be posted again.");
    } finally {
      vi.restoreAllMocks();
    }
    // It was never charged, so it no longer counts against the budget.
    expect(d.spent()).toBe(0n);
  });

  it("guides the caller through an unavailable desk instead of failing", async () => {
    const order = `0x${"ab".repeat(32)}`;
    const reply = (status: number) => (async () => new Response("{}", { status })) as typeof fetch;
    expect(await desk(reply(502)).get(order)).toMatchObject({ done: false, retryAfterSeconds: 30 });
    const offline = (async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
    expect(await desk(offline).get(order)).toMatchObject({ done: false, retryAfterSeconds: 30 });
  });

  it("waits out a busy desk, honouring Retry-After", async () => {
    const order = `0x${"ab".repeat(32)}`;
    const reply = (status: number, headers: Record<string, string> = {}) => (async () => new Response("{}", { status, headers })) as typeof fetch;
    for (const status of [408, 425, 429, 503]) expect(await desk(reply(status)).get(order)).toMatchObject({ done: false, retryAfterSeconds: 30 });
    expect(await desk(reply(429, { "retry-after": "120" })).get(order)).toMatchObject({ done: false, retryAfterSeconds: 120 });
    const at = new Date(Date.now() + 90_000).toUTCString();
    const { retryAfterSeconds } = (await desk(reply(503, { "retry-after": at })).get(order)) as { retryAfterSeconds: number };
    expect(retryAfterSeconds).toBeGreaterThan(80);
    expect(retryAfterSeconds).toBeLessThanOrEqual(91);
  });

  it("reads an order again when a 2xx reply is not JSON", async () => {
    const html = (async () => new Response("<html>maintenance</html>", { status: 200 })) as typeof fetch;
    expect(await desk(html).get(`0x${"ab".repeat(32)}`)).toMatchObject({ done: false, retryAfterSeconds: 30, error: "The desk's reply could not be read." });
  });

  it("cuts a long result and links the full record", async () => {
    const result = `${config.desk}/records/0x${"1".repeat(64)}.txt`;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input) === result) return new Response("y".repeat(25_000));
      return new Response(JSON.stringify({ order: "0x01", state: "posted", task: { status: "graded", accepted: true }, result }));
    }) as typeof fetch;
    const view = (await desk(fetchImpl).get(`0x${"a".repeat(64)}`)) as { resultText: string; done: boolean };
    expect(view.done).toBe(true);
    expect(view.resultText.startsWith("y".repeat(20_000))).toBe(true);
    expect(view.resultText).not.toContain("y".repeat(20_001));
    expect(view.resultText).toContain(`Cut at 20,000 of 25,000 UTF-16 units. The full result is at ${result}.`);
  });

  it("stops reading a result or a reply at the byte cap", async () => {
    const result = `${config.desk}/records/0x${"1".repeat(64)}.txt`;
    let pulled = 0;
    const endless = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1 << 16;
          controller.enqueue(new TextEncoder().encode("y".repeat(1 << 16)));
        },
      });
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input) === result) return new Response(endless());
      return new Response(JSON.stringify({ order: "0x01", state: "posted", task: { status: "graded", accepted: true }, result }));
    }) as typeof fetch;
    const view = (await desk(fetchImpl).get(`0x${"a".repeat(64)}`)) as { resultText: string; done: boolean };
    expect(view.done).toBe(true);
    expect(view.resultText.startsWith("y".repeat(20_000))).toBe(true);
    expect(view.resultText).toContain(`Cut at 20,000 of more than ${BODY_LIMIT.toLocaleString("en-US")} UTF-16 units. The full result is at ${result}.`);
    expect(pulled).toBeLessThanOrEqual(BODY_LIMIT + 3 * (1 << 16));

    pulled = 0;
    const flood = (async () => new Response(endless(), { status: 200 })) as typeof fetch;
    expect(await desk(flood).get(`0x${"ab".repeat(32)}`)).toMatchObject({ done: false, retryAfterSeconds: 30, error: "The desk's reply could not be read." });
    expect(pulled).toBeLessThanOrEqual(BODY_LIMIT + 3 * (1 << 16));
  });

  it("keeps the order when the result cannot be fetched", async () => {
    const result = `${config.desk}/records/0x${"1".repeat(64)}.txt`;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input) === result) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ order: "0x01", state: "posted", task: { status: "graded", accepted: true }, result }));
    }) as typeof fetch;
    const view = (await desk(fetchImpl).get(`0x${"a".repeat(64)}`)) as Record<string, unknown>;
    expect(view.resultError).toMatch(/could not be fetched/);
    expect(view.done).toBe(false);
  });

  it("says the task is posted when the order reads posted before the task's status reaches it", () => {
    expect(guidance({ state: "posted" }, config)).toEqual({ done: false, next: "The task is posted; its status shows here shortly.", retryAfterSeconds: 20 });
    expect(guidance({ state: "posted", task: { status: "something-new" } }, config)).toEqual({ done: false, next: "The order is in progress.", retryAfterSeconds: 60 });
  });

  it("says when to stop polling", () => {
    expect(guidance({ resultText: "done", task: { status: "graded", accepted: true } }, config)).toMatchObject({ done: true });
    // A desk that serves results before grading must not read as accepted.
    expect(guidance({ resultText: "draft", state: "posted", task: { status: "delivered" } }, config)).toMatchObject({ done: false, retryAfterSeconds: 30 });
    expect(guidance({ state: "posted", task: { status: "submitted" } }, config)).toMatchObject({ done: false, retryAfterSeconds: 30 });
    for (const state of ["paid-out", "refunded", "refund-failed", "failed"]) expect(guidance({ state }, config).done).toBe(true);
    expect(guidance({ state: "unconfirmed" }, config)).toMatchObject({ done: false, retryAfterSeconds: 30 });
    expect(guidance({ state: "posted", task: { status: "hired" } }, config)).toMatchObject({ done: false, retryAfterSeconds: 60 });
    expect(guidance({ state: "something-new" }, config)).toMatchObject({ done: false });
  });

  it("keeps waiting while a dispute, a ruling or an appeal can still change a rejected grade", () => {
    const by = "2026-11-10T12:00:00.000Z";
    for (const status of ["disputed", "ruled", "appealed"]) {
      expect(guidance({ state: "posted", task: { status, accepted: false, due: { step: status === "ruled" ? "appeal" : "rule", by } } }, config)).toMatchObject({ done: false });
    }
    expect(guidance({ state: "posted", task: { status: "ruled", accepted: false, due: { step: "appeal", by } } }, config).next).toBe(
      `BrainChain ruled on the dispute. The ruling settles when its appeal window closes at ${by}, unless the side it went against appeals.`,
    );
    expect(guidance({ state: "posted", task: { status: "appealed", accepted: true } }, config).next).toBe("The ruling was appealed; BrainChain rules again. If no second ruling comes, the first one stands.");
  });

  it("finishes on a settled task even when the result file cannot be read, and claims no verdict it was not given", () => {
    const paid = guidance({ state: "posted", result: "https://desk/records/0xdead", task: { status: "paid", accepted: true } }, config);
    expect(paid).toMatchObject({ done: true, next: "BrainChain accepted the work and the model was paid. The result is at https://desk/records/0xdead." });
    const overturned = guidance({ state: "posted", task: { status: "paid", accepted: false } }, config);
    expect(overturned).toMatchObject({ done: true, next: "The model was paid." });
    expect(guidance({ state: "posted", task: { status: "graded" } }, config).next).toBe("BrainChain graded the work; the verdict is being recorded.");
    expect(guidance({ state: "posted", task: { status: "graded", accepted: true } }, config).next).toBe("BrainChain accepted the work; the result is being prepared.");
  });

  it("names the deadline a step must meet and why an order was refunded", () => {
    const by = "2026-11-02T14:05:31.000Z";
    expect(guidance({ state: "posted", task: { status: "delivered", due: { step: "grade", by } } }, config).next).toBe(
      `The model delivered; BrainChain is grading the work. If it is not graded by ${by}, the full amount is refunded.`,
    );
    const refunded = guidance({ state: "refunded", refundTx: "0xfeed", refundReason: "BrainChain did not grade the work within the grading window." }, config);
    expect(refunded.next).toMatch(/^BrainChain did not grade the work within the grading window\. The full amount was refunded on .* in 0xfeed\.$/);
  });
});

describe("the chain brainchain_get_task names", () => {
  // A server that pays on Base reads every order here, to show its own chain is never the one named.
  const base = resolveConfig({ BRAINCHAIN_PAY_ON: "base" });
  const NOW = Date.parse("2026-11-06T12:00:00.000Z");
  const by = "2026-11-06T15:38:00.000Z";
  const reject = "BrainChain did not accept the work, so the result is withheld.";
  const refund = (network: unknown) => ({
    refunded: guidance({ state: "refunded", network, refundTx: "0xfeed", refundReason: "BrainChain did not accept the work." }, base, NOW).next,
    refunding: guidance({ state: "refunding", network, task: { status: "refunded" } }, base, NOW).next,
    owed: guidance({ state: "posted", network, task: { status: "refunded" } }, base, NOW).next,
    rejected: guidance({ state: "posted", network, task: { status: "graded", accepted: false, due: { by } } }, base, NOW).next,
    closed: guidance({ state: "posted", network, task: { status: "graded", accepted: false, due: { by: "2026-11-06T11:00:00.000Z" } } }, base, NOW).next,
  });

  it.each([
    ["eip155:4663", "Robinhood Chain"],
    ["eip155:8453", "Base"],
    ["eip155:46630", "Robinhood Chain testnet"],
    ["eip155:84532", "Base Sepolia"],
    ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "Solana"],
    ["solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "Solana devnet"],
    // An order that names no network, or one this release does not know, is not given this server's.
    [undefined, "the chain it was paid on"],
    ["eip155:1", "the chain it was paid on"],
    ["solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z", "the chain it was paid on"],
    ["constructor:toString", "the chain it was paid on"],
    [4663, "the chain it was paid on"],
  ])("is the order's own: %s reads %s", (network, chain) => {
    expect(paidOn(network)).toEqual({ chain, escrow: false });
    expect(refund(network)).toEqual({
      refunded: `BrainChain did not accept the work. The full amount was refunded on ${chain} in 0xfeed.`,
      refunding: `The refund is being sent on ${chain}.`,
      owed: `The refund is being sent on ${chain}.`,
      rejected: `${reject} The full amount is refunded on ${chain} when the dispute window closes at ${by}, unless the model disputes the grade and a ruling pays it. Report this now, then read the order again after that time for the refund transaction.`,
      closed: `${reject} The dispute window has closed, so the full amount is refunded on ${chain} shortly.`,
    });
  });

  it.each([
    ["acp:8453", "Base"],
    ["acp:84532", "Base Sepolia"],
    ["acp:1", "the chain it was paid on"],
  ])("says the escrow returns the money for an order paid into one: %s", (network, chain) => {
    expect(paidOn(network)).toEqual({ chain, escrow: true });
    const returns = `escrow on ${chain} that holds the payment returns the full amount`;
    expect(refund(network)).toEqual({
      refunded: `BrainChain did not accept the work. The ${returns}.`,
      refunding: `The ${returns}.`,
      owed: `The ${returns}.`,
      rejected: `${reject} The ${returns}, unless the model disputes the grade before the dispute window closes at ${by} and a ruling pays it. Report this now, then read the order again after that time.`,
      closed: `${reject} The dispute window has closed, so the ${returns}.`,
    });
    expect(guidance({ state: "posted", network, task: { status: "graded", accepted: false } }, base, NOW).next).toBe(
      `${reject} The ${returns}, unless the model disputes the grade before the dispute window closes, about six hours after grading, and a ruling pays it. Report this now, then read the order again after that time.`,
    );
  });

  it("reads three orders as the desks serve them, from a server that pays on another chain", () => {
    // The orders of mainnet task 1, of task 3 on the 3.3.0 board and of testnet task 75, read on 2026-11-06.
    const onRobinhood = {
      order: "0xa0f7643d0eda76e9a8560ec3ca4b9b2bd49875162aa79d781a9f719d40190ea6",
      state: "refunded",
      network: "eip155:4663",
      refundTx: "0xb350daaf27b37ce91fbbb3967c3634f527986b7e90d1001e375a9df64be3aa42",
      task: { status: "refunded", accepted: false, refund: "rejected" },
      refundReason: "BrainChain did not accept the work.",
    };
    expect(guidance(onRobinhood, base).next).toBe("BrainChain did not accept the work. The full amount was refunded on Robinhood Chain in 0xb350daaf27b37ce91fbbb3967c3634f527986b7e90d1001e375a9df64be3aa42.");
    const escrowed = { order: "0x0ad453eb153dcabf462d5ec7eee5d1a3d174d4ab3c753cf8225590bdf380dc80", state: "refunded", network: "acp:8453", task: { status: "refunded", accepted: false } };
    expect(guidance(escrowed, resolveConfig({})).next).toBe("The escrow on Base that holds the payment returns the full amount.");
    const onSolana = {
      order: "0x4ef7aca0fc7aeefa4ecdece1c131f2db28f95d65cab71a05c751e1745fecf4e5",
      state: "refunded",
      network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
      refundTx: "2vuSDTGoDf9656LThbJMSAgobaBzX5FjyQsvqoRpFbBXntbtEjuN3fCZsxYZDy9NcXEsLVkax5emTvXSLYJuru9e",
      task: { status: "refunded", accepted: false, refund: "rejected" },
      refundReason: "BrainChain did not accept the work.",
    };
    expect(guidance(onSolana, config).next).toBe(
      "BrainChain did not accept the work. The full amount was refunded on Solana devnet in 2vuSDTGoDf9656LThbJMSAgobaBzX5FjyQsvqoRpFbBXntbtEjuN3fCZsxYZDy9NcXEsLVkax5emTvXSLYJuru9e.",
    );
  });
});

describe("what brainchain_get_task says, for every order state and task status", () => {
  const chain = config.chain;
  const NOW = Date.parse("2026-11-04T12:00:00.000Z");
  const by = "2026-11-04T18:00:00.000Z";
  const closed = "2026-11-04T11:00:00.000Z";
  const STATES = ["paying", "unconfirmed", "failed", "paid", "posted", "paid-out", "refunding", "refunded", "refund-failed"];
  const STATUSES = [undefined, "none", "open", "hired", "delivered", "graded", "disputed", "paid", "refunded", "ruled", "appealed"];
  const read = (state: string, status?: string, accepted?: boolean, extra: Record<string, unknown> = {}) =>
    guidance({ state, network: config.network, ...(status ? { task: { status, ...(accepted === undefined ? {} : { accepted }), ...(extra.due ? { due: { by: extra.due } } : {}) } } : {}), ...extra }, config, NOW);
  const waits = (retryAfterSeconds: number, next: string) => ({ done: false, next, retryAfterSeconds });
  const finished = (next: string) => ({ done: true, next });

  // The order's own state decides, whatever the task's status last read: [state, what the caller is told].
  const BY_STATE: [string, ReturnType<typeof waits> | ReturnType<typeof finished>][] = [
    ["paying", waits(20, "The payment is settling and the task is being posted.")],
    ["paid", waits(20, "The payment is settling and the task is being posted.")],
    ["unconfirmed", waits(30, "The payment may have gone through; BrainChain is checking it against the chain. Do not post the task again.")],
    ["failed", finished("The payment did not settle: nothing was charged and no task was posted. You can post the task again.")],
    ["refund-failed", finished("The refund could not be sent automatically. Write to hello@usebrainchain.com with this order id.")],
  ];
  it.each(BY_STATE)("%s", (state, expected) => {
    for (const status of STATUSES) for (const accepted of [undefined, true, false]) expect(read(state, status, accepted)).toEqual(expected);
  });

  // [state, status, accepted, extra fields, what the caller is told].
  const reject = "BrainChain did not accept the work, so the result is withheld.";
  const TABLE: [string, string | undefined, boolean | undefined, Record<string, unknown>, ReturnType<typeof waits> | ReturnType<typeof finished>][] = [
    ["posted", undefined, undefined, {}, waits(20, "The task is posted; its status shows here shortly.")],
    ["posted", "none", undefined, {}, waits(60, "The order is in progress.")],
    ["posted", "open", undefined, { due: by }, waits(60, `Waiting for BrainChain to hire a model. If no model is hired by ${by}, the full amount is refunded.`)],
    ["posted", "hired", undefined, { due: by }, waits(60, `A model is working on the task. If the work is not delivered by ${by}, the full amount is refunded.`)],
    ["posted", "delivered", undefined, { due: by }, waits(30, `The model delivered; BrainChain is grading the work. If it is not graded by ${by}, the full amount is refunded.`)],
    ["posted", "graded", undefined, { due: by }, waits(60, "BrainChain graded the work; the verdict is being recorded.")],
    ["posted", "graded", true, { due: by }, waits(60, "BrainChain accepted the work; the result is being prepared.")],
    ["posted", "graded", true, { due: by, result: "https://desk/r", resultError: "HTTP 500" }, waits(60, "BrainChain accepted the work, but the result could not be read just now.")],
    ["posted", "graded", true, { due: by, resultText: "R" }, finished(`BrainChain accepted the work. The result follows this summary. The payment becomes final when the dispute window closes, ${config.terms.finalAfter} after grading.`)],
    ["posted", "graded", true, { due: by, result: "https://elsewhere/r" }, finished(`BrainChain accepted the work. The result is at https://elsewhere/r. The payment becomes final when the dispute window closes, ${config.terms.finalAfter} after grading.`)],
    // Rejected: the refund is still owed, and the model can still dispute, so the caller is not done. It comes back once the window has closed.
    ["posted", "graded", false, { due: by }, waits(6 * 3600 + 60, `${reject} The full amount is refunded on ${chain} when the dispute window closes at ${by}, unless the model disputes the grade and a ruling pays it. Report this now, then read the order again after that time for the refund transaction.`)],
    ["posted", "graded", false, {}, waits(900, `${reject} The full amount is refunded on ${chain} when the dispute window closes, ${config.terms.finalAfter} after grading, unless the model disputes the grade and a ruling pays it. Report this now, then read the order again after that time for the refund transaction.`)],
    ["posted", "graded", false, { due: closed }, waits(60, `${reject} The dispute window has closed, so the full amount is refunded on ${chain} shortly.`)],
    ["posted", "graded", false, { due: "soon" }, waits(900, `${reject} The full amount is refunded on ${chain} when the dispute window closes, ${config.terms.finalAfter} after grading, unless the model disputes the grade and a ruling pays it. Report this now, then read the order again after that time for the refund transaction.`)],
    ["posted", "disputed", false, { due: by }, waits(600, `The grade is disputed; BrainChain rules on it by ${by}. If no ruling comes, the grade stands.`)],
    // An accepted grade under dispute can still refund the caller, so a result in hand does not finish it.
    ["posted", "disputed", true, { due: by, resultText: "R" }, waits(600, `The grade is disputed; BrainChain rules on it by ${by}. If no ruling comes, the grade stands. The result follows this summary.`)],
    ["posted", "ruled", false, { due: by }, waits(900, `BrainChain ruled on the dispute. The ruling settles when its appeal window closes at ${by}, unless the side it went against appeals.`)],
    ["posted", "ruled", true, { due: by }, waits(900, `BrainChain ruled on the dispute. The ruling settles when its appeal window closes at ${by}, unless the side it went against appeals.`)],
    ["posted", "appealed", false, { due: by }, waits(600, `The ruling was appealed; BrainChain rules again by ${by}. If no second ruling comes, the first one stands.`)],
    ["posted", "appealed", true, { due: by }, waits(600, `The ruling was appealed; BrainChain rules again by ${by}. If no second ruling comes, the first one stands.`)],
    ["posted", "paid", true, { resultText: "R" }, finished("BrainChain accepted the work and the model was paid. The result follows this summary.")],
    ["posted", "paid", false, {}, finished("The model was paid.")],
    // The board has returned the money to the desk, and the payer's refund transaction has not been sent.
    ["posted", "refunded", false, { refundReason: "BrainChain did not accept the work." }, waits(60, `BrainChain did not accept the work. The refund is being sent on ${chain}.`)],
    ["posted", "refunded", undefined, {}, waits(60, `The refund is being sent on ${chain}.`)],
    // Settled days ago: past tense, and accepted only where the grade accepted it. A ruling can pay rejected work.
    ["paid-out", "paid", true, { resultText: "R" }, finished("BrainChain accepted the work and the model was paid. The result follows this summary.")],
    ["paid-out", "paid", true, { result: "https://desk/r", resultError: "HTTP 500" }, finished("BrainChain accepted the work and the model was paid.")],
    ["paid-out", "paid", false, { resultText: "R" }, finished("The model was paid. The result follows this summary.")],
    ["paid-out", "paid", false, {}, finished("The model was paid.")],
    ["paid-out", undefined, undefined, {}, finished("The model was paid.")],
    // With no task the desk could not post the order, so no work ever existed.
    ["refunding", undefined, undefined, {}, waits(60, `The task could not be posted. The refund is being sent on ${chain}.`)],
    ["refunding", "refunded", false, { refundReason: "BrainChain did not accept the work." }, waits(60, `BrainChain did not accept the work. The refund is being sent on ${chain}.`)],
    ["refunding", "refunded", undefined, { refundReason: "No model was hired before the task's deadline." }, waits(60, `No model was hired before the task's deadline. The refund is being sent on ${chain}.`)],
    ["refunded", undefined, undefined, { refundTx: "0xfeed" }, finished(`The task could not be posted. The full amount was refunded on ${chain} in 0xfeed.`)],
    ["refunded", "refunded", false, { refundReason: "BrainChain did not accept the work.", refundTx: "0xfeed" }, finished(`BrainChain did not accept the work. The full amount was refunded on ${chain} in 0xfeed.`)],
    ["refunded", "refunded", true, { refundReason: "The dispute was ruled for the poster.", refundTx: "0xfeed" }, finished(`The dispute was ruled for the poster. The full amount was refunded on ${chain} in 0xfeed.`)],
    ["refunded", "refunded", undefined, { refundReason: "BrainChain did not grade the work within the grading window." }, finished(`BrainChain did not grade the work within the grading window. The full amount was refunded on ${chain}.`)],
  ];
  it.each(TABLE)("%s, task %s, accepted %s, %j", (state, status, accepted, extra, expected) => {
    expect(read(state, status, accepted, extra)).toEqual(expected);
  });

  it("covers every status of a posted order", () => {
    for (const status of STATUSES) expect(TABLE.some(([state, listed]) => state === "posted" && listed === status)).toBe(true);
    for (const state of STATES) expect(BY_STATE.some(([listed]) => listed === state) || TABLE.some(([listed]) => listed === state)).toBe(true);
  });

  it("never claims what the order does not show, in any combination", () => {
    for (const state of STATES) {
      for (const status of STATUSES) {
        for (const accepted of [undefined, true, false]) {
          for (const extra of [{}, { resultText: "R" }, { refundReason: "Why." }, { due: by }, { due: closed }, { due: "soon" }]) {
            const { done, next, retryAfterSeconds } = read(state, status, accepted, extra);
            const at = `${state}/${status}/${accepted}/${JSON.stringify(extra)}: ${next}`;
            expect(next.length, at).toBeGreaterThan(0);
            expect(done ? retryAfterSeconds === undefined : retryAfterSeconds! > 0, at).toBe(true);
            if (next.startsWith("BrainChain accepted")) expect(accepted, at).toBe(true);
            if (next.includes("did not accept")) expect(accepted, at).toBe(false);
            if (/was paid/.test(next)) expect(state === "paid-out" || status === "paid", at).toBe(true);
            if (/was refunded/.test(next)) expect(state, at).toBe("refunded");
            if (next.includes("could not be posted")) expect(status, at).toBeUndefined();
            if (next.includes("result follows")) expect(extra, at).toHaveProperty("resultText");
            // Nothing is finished while a dispute, a ruling or an appeal can still move the money, or a refund is still owed.
            if (state === "posted" && ["disputed", "ruled", "appealed", "refunded"].includes(status ?? "")) expect(done, at).toBe(false);
            if (state === "posted" && status === "graded" && accepted === false) expect(done, at).toBe(false);
          }
        }
      }
    }
  });
});

describe("what brainchain_get_task says of a payment held in escrow", () => {
  const chain = config.chain;
  const NOW = Date.parse("2026-11-04T12:00:00.000Z");
  const by = "2026-11-04T18:00:00.000Z";
  const ESCROW = "0xf96815976523E00e65Be8f34cA5e64b4f41EB19c";
  const hold = { contract: "0x1111111111111111111111111111111111111111", escrow: ESCROW, windowsClose: "2026-11-05T06:00:00.000Z", captureDeadline: "2026-11-06T06:00:00.000Z" };
  const read = (state: string, task?: Record<string, unknown>, extra: Record<string, unknown> = {}, escrow: Record<string, unknown> = {}) =>
    guidance({ state, network: config.network, escrow: { ...hold, ...escrow }, ...(task ? { task } : {}), ...extra }, config, NOW);
  const waits = (retryAfterSeconds: number, next: string) => ({ done: false, next, retryAfterSeconds });
  const finished = (next: string) => ({ done: true, next });
  const returns = `The escrow on ${chain} that holds the payment returns the full amount`;

  it.each([
    ["held", undefined, {}, {}, waits(20, `The payment is held in escrow on ${chain}, and the task is being posted.`)],
    [
      "capturing",
      { status: "paid", accepted: true },
      { resultText: "R" },
      {},
      finished(`BrainChain accepted the work and the model was paid. The result follows this summary. The escrow on ${chain} releases the payment to BrainChain once the dispute and appeal windows close at 2026-11-05T06:00:00.000Z.`),
    ],
    ["captured", { status: "paid", accepted: true }, {}, { tx: "0xcafe" }, finished(`BrainChain accepted the work and the model was paid. The escrow on ${chain} released the payment to BrainChain in 0xcafe.`)],
    ["voiding", { status: "refunded", accepted: false }, { refundReason: "BrainChain did not accept the work." }, {}, waits(60, `BrainChain did not accept the work. ${returns} to the paying wallet.`)],
    ["voided", { status: "refunded", accepted: false }, { refundReason: "BrainChain did not accept the work." }, { tx: "0xcafe" }, finished(`BrainChain did not accept the work. The escrow on ${chain} returned the full amount to the paying wallet in 0xcafe.`)],
    [
      "reclaimable",
      { status: "graded", accepted: true },
      {},
      {},
      finished(`No decision reached the escrow on ${chain} by its capture deadline, so the paying wallet takes the full amount back itself: call brainchain_reclaim with this order id. Nothing moves the payment until then.`),
    ],
    ["reclaimed", { status: "graded", accepted: true }, {}, { tx: "0xcafe" }, finished(`The paying wallet took the full amount back from the escrow on ${chain} in 0xcafe.`)],
    // While the order is posted, the task's status speaks, and a refund is the escrow's to make, never a transfer of the desk's.
    [
      "posted",
      { status: "graded", accepted: false, due: { by } },
      {},
      {},
      waits(6 * 3600 + 60, `BrainChain did not accept the work, so the result is withheld. ${returns}, unless the model disputes the grade before the dispute window closes at ${by} and a ruling pays it. Report this now, then read the order again after that time.`),
    ],
    ["posted", { status: "refunded" }, {}, {}, waits(60, `${returns}.`)],
  ] as const)("%s, task %j", (state, task, extra, escrow, expected) => {
    expect(read(state, task, extra, escrow)).toEqual(expected);
  });

  describe("for one stage of a staged job", () => {
    const stage = { index: 1, of: 3, job: `0x${"11".repeat(32)}`, orders: [] };
    const readStage = (state: string, task?: Record<string, unknown>, extra: Record<string, unknown> = {}, escrow: Record<string, unknown> = {}) => read(state, task, extra, { stage, ...escrow });
    const comesBack = `The escrow on ${chain} returns this stage's amount to the paying wallet once every stage is decided`;

    it.each([
      [
        "capturing",
        { status: "paid", accepted: true },
        {},
        {},
        finished(`BrainChain accepted the work and the model was paid. The escrow on ${chain} releases this stage's amount to BrainChain once its dispute and appeal windows close at 2026-11-05T06:00:00.000Z.`),
      ],
      ["captured", { status: "paid", accepted: true }, {}, { tx: "0xcafe" }, finished(`BrainChain accepted the work and the model was paid. The escrow on ${chain} released this stage's amount to BrainChain in 0xcafe.`)],
      [
        "voiding",
        { status: "refunded", accepted: false },
        { refundReason: "BrainChain did not accept the work." },
        {},
        waits(60, `BrainChain did not accept the work. BrainChain is recording the refusal in the escrow on ${chain}. This stage's amount stays there until every stage is decided, then goes back to the paying wallet.`),
      ],
      [
        "voided",
        { status: "refunded", accepted: false },
        { refundReason: "BrainChain did not accept the work." },
        { tx: "0xcafe" },
        finished("BrainChain did not accept the work. This stage's amount goes back to the paying wallet with the call that settles the job's last stage; escrow.status says whether that call has been made. escrow.stage.orders lists every stage's order."),
      ],
      [
        "reclaimable",
        { status: "graded", accepted: true },
        {},
        {},
        finished(`The capture deadline passed before every stage was decided, so the paying wallet takes back everything the escrow on ${chain} still holds for the job: call brainchain_reclaim with this order id, once for the whole job. Nothing moves the payment until then.`),
      ],
      ["reclaimed", { status: "graded", accepted: true }, {}, { tx: "0xcafe" }, finished(`The paying wallet took back what the escrow on ${chain} still held for the job in 0xcafe.`)],
      [
        "posted",
        { status: "graded", accepted: false, due: { by } },
        {},
        {},
        waits(6 * 3600 + 60, `BrainChain did not accept the work, so the result is withheld. ${comesBack}, unless the model disputes the grade before the dispute window closes at ${by} and a ruling pays it. Report this now, then read the order again after that time.`),
      ],
      ["posted", { status: "refunded" }, {}, {}, waits(60, `${comesBack}.`)],
      ["held", undefined, {}, {}, waits(20, `The payment is held in escrow on ${chain}, and the task is being posted.`)],
    ] as const)("%s, task %j", (state, task, extra, escrow, expected) => {
      expect(readStage(state, task, extra, escrow)).toEqual(expected);
    });

    it("never says a refused stage's amount came back in full or on its own", () => {
      for (const state of ["paying", "unconfirmed", "failed", "held", "posted", "capturing", "captured", "voiding", "voided", "reclaimable", "reclaimed"]) {
        for (const status of [undefined, "open", "hired", "delivered", "graded", "disputed", "paid", "refunded", "ruled", "appealed"]) {
          for (const accepted of [undefined, true, false]) {
            const { next } = readStage(state, status ? { status, accepted, due: { by } } : undefined, { refundReason: "Why." }, { tx: "0xcafe" });
            const at = `${state}/${status}/${accepted}: ${next}`;
            expect(next, at).not.toMatch(/refund is being sent|was refunded on|returned the full amount|takes the full amount back|took the full amount back|returns the full amount/);
            if (/released this stage's amount/.test(next)) expect(state, at).toBe("captured");
          }
        }
      }
    });
  });

  it("never says a refund is sent for a held payment, nor that it was captured or returned before it was", () => {
    for (const state of ["paying", "unconfirmed", "failed", "held", "posted", "capturing", "captured", "voiding", "voided", "reclaimable", "reclaimed"]) {
      for (const status of [undefined, "open", "hired", "delivered", "graded", "disputed", "paid", "refunded", "ruled", "appealed"]) {
        for (const accepted of [undefined, true, false]) {
          const { next } = read(state, status ? { status, accepted, due: { by } } : undefined, { refundReason: "Why." }, { tx: "0xcafe" });
          const at = `${state}/${status}/${accepted}: ${next}`;
          expect(next, at).not.toMatch(/refund is being sent|was refunded on|refunded on .* shortly/);
          if (/released the payment/.test(next)) expect(state, at).toBe("captured");
          if (/returned the full amount/.test(next)) expect(state, at).toBe("voided");
          if (/took the full amount back/.test(next)) expect(state, at).toBe("reclaimed");
        }
      }
    }
  });
});
