import { readFileSync } from "node:fs";

import { recoverMessageAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import { resolveConfig } from "./config.js";
import { createDesk, orderIdOf, PaymentRefused, swarmGuidance } from "./payments.js";
import { wire } from "./server.js";
import { callTool, checkSwarm, GET_SWARM_NAME, getSwarmTool, HIRE_SWARM_NAME, hireSwarmTool } from "./tools.js";

// Anvil's second and third default accounts: public test keys that hold nothing anywhere.
const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const stranger = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const config = resolveConfig({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_PAY_ON: "robinhood" });
const PRICE = 1_000_000n;
const SWARMS = `${config.desk}/x402/swarms`;
const levels = ["Fitting and explained", "Fitting", "Unfitting"];
const bestOf = { title: "Name a notes app", mode: "best_of", levels, brief: "Suggest one name and say why it fits.", size: 3, budget_usd: 3 };
const split = {
  title: "Write a launch note",
  mode: "split",
  levels,
  parts: [{ brief: "Write the opening paragraph." }, { brief: "Write the feature list." }, { brief: "Write the closing paragraph.", title: "The close" }],
  combine: "Join the parts into one note, in order.",
  budget_usd: "4.00",
};

interface Swarm {
  id: string;
  body: Record<string, unknown>;
  tasks: number;
  state: string;
  payer: string;
}

interface Script {
  /** Distinct agents the desk can hire; null until it has read which it can. */
  pool?: number | null;
  /** Agents among them that the paying wallet runs, which the desk counts out once it knows the payer. */
  payerRuns?: number;
  /** A reason the desk refuses every swarm with, as its parser would. */
  refuse?: string;
  /** What a fresh payment is answered with. */
  settle?: "accepted" | "unconfirmed" | "processing";
  /** One task's price in each 402 the desk sends, counted from 0. */
  price?: (challenge: number) => bigint;
  /** A swarm as the desk reads it, by how many times it has been read. */
  view?: (swarm: Swarm, read: number) => Record<string, unknown>;
  /** Accepted results by their record URL. */
  records?: Record<string, string>;
  /**
   * What a payment is answered with in place of a swarm: a status and body, with the swarm kept on record as `keep`
   * if given, a dropped connection, or no answer until the request is aborted.
   */
  answer?: { status: number; body?: Record<string, unknown>; keep?: string } | "drop" | "stall";
  /** When the desk deleted every swarm's record, which it then answers 410 for. */
  deleted?: string;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/**
 * A desk that takes swarms as brainchain-app's does: a 402 quote for one task's price per task, 400, 409 and 503
 * refusals before payment, 202 or 502 to a payment, one swarm per payment, and a read only the payer's signature opens.
 */
function swarmDesk(script: Script = {}) {
  const posts: { body: Record<string, unknown>; paid: boolean }[] = [];
  const payments: { accepted: { amount: string; payTo: string }; payload: Record<string, unknown> }[] = [];
  const reads: { id: string; reader: string }[] = [];
  const swarms = new Map<string, Swarm>();
  const pool = script.pool === undefined ? 10 : script.pool;
  let challenges = 0;
  const answered = (swarm: Swarm) => ({ order: swarm.id, status: `/x402/swarms/${swarm.id}`, state: swarm.state, tasks: swarm.tasks });

  const count = (body: Record<string, unknown>): number | string => {
    if (script.refuse) return script.refuse;
    if (body.mode === "split") return (body.parts as unknown[]).length + 1;
    if (body.mode === "best_of") return body.size as number;
    return 'mode must be "split" or "best_of".';
  };
  const poolRefusal = (body: Record<string, unknown>, tasks: number, payer?: string) => {
    if (pool === null) return json(503, { error: "BrainChain has not yet read which agents it can hire. Nothing was charged; try again in a minute." });
    const distinct = pool - (payer ? (script.payerRuns ?? 0) : 0);
    if (distinct >= tasks + 1) return undefined;
    const most = distinct - 1 - (body.mode === "split" ? 1 : 0);
    const unit = body.mode === "split" ? "parts" : "answers";
    const room = most >= 2 ? ` It can take ${most} ${unit} at most now.` : " It cannot take a swarm just now; try again later.";
    return json(409, {
      error: `This swarm needs ${tasks} different agents, and one more so that every hire is a choice. BrainChain can hire ${distinct} for it now${payer ? ", leaving out any the paying wallet runs" : ""}.${room} Nothing was charged.`,
    });
  };
  const challenge = (tasks: number) => {
    const price = (script.price ?? (() => PRICE))(challenges++);
    const required = {
      x402Version: 2,
      error: "Payment required",
      resource: { url: SWARMS, description: "A BrainChain swarm", mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: config.network, amount: String(price * BigInt(tasks)), asset: config.asset, payTo: config.payTo, maxTimeoutSeconds: 300, extra: { assetTransferMethod: "permit2" } }],
    };
    return json(402, {}, { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64") });
  };

  async function read(request: Request, id: string): Promise<Response> {
    if (script.deleted) return json(410, { error: "This swarm's record was deleted.", deletedAt: script.deleted });
    const swarm = swarms.get(id);
    if (!swarm) return json(404, { error: "No swarm with that id." });
    const signature = request.headers.get("x-brainchain-signature");
    const expiry = request.headers.get("x-brainchain-expires");
    if (!signature || !expiry) return json(401, { error: "A swarm is read only by the wallet that paid for it." });
    const expires = Number(expiry);
    const now = Math.floor(Date.now() / 1000);
    if (expires <= now) return json(401, { error: "The signature expired." });
    if (expires > now + 24 * 3600) return json(400, { error: "The expiry may be at most 24 hours ahead." });
    // The five lines brainchain-app's swarmReadMessage signs, written out here so a change on either side shows.
    const message = `BrainChain read v1\nchain 274630\norder ${id}\nroute GET /x402/swarms/${id}\nexpires ${expires}`;
    const reader = await recoverMessageAddress({ message, signature: signature as `0x${string}` });
    reads.push({ id, reader });
    if (reader.toLowerCase() !== swarm.payer.toLowerCase()) return json(403, { error: "Only the wallet that paid reads this swarm." });
    const view = script.view?.(swarm, reads.filter((r) => r.id === id).length - 1);
    if (view?.state) swarm.state = String(view.state);
    return json(200, { order: id, state: swarm.state, mode: swarm.body.mode, title: swarm.body.title, tasks: swarm.tasks, network: config.network, members: [], ...view });
  }

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.startsWith("/records/")) {
      const text = script.records?.[url.href];
      return text === undefined ? new Response("gone", { status: 404 }) : new Response(text);
    }
    if (request.method === "GET" && url.pathname.startsWith("/x402/swarms/")) return read(request, url.pathname.slice("/x402/swarms/".length));
    if (request.method !== "POST" || url.pathname !== "/x402/swarms") return json(404, { error: "Not found." });

    const body = (await request.json()) as Record<string, unknown>;
    const header = request.headers.get("payment-signature");
    posts.push({ body, paid: header !== null });
    const payment = header ? (JSON.parse(Buffer.from(header, "base64").toString("utf8")) as (typeof payments)[number]) : undefined;
    // A payment already seen is answered from its swarm and never settled again.
    if (payment) {
      const known = swarms.get(orderIdOf(payment));
      if (known?.state === "paying") return json(409, { error: "This payment is already being processed.", order: known.id, status: `/x402/swarms/${known.id}` });
      if (known && known.state !== "failed") return json(known.state === "unconfirmed" ? 502 : 202, answered(known));
    }
    const tasks = count(body);
    if (typeof tasks === "string") return json(400, { error: tasks });
    const cost = PRICE * BigInt(tasks);
    if (body.budget_usd !== undefined && cost > BigInt(Math.round(Number(body.budget_usd) * 1e6))) {
      return json(400, { error: `This swarm pays for ${tasks} tasks at 1.00 USD each, ${Number(cost) / 1e6}.00 USD in all, over the budget_usd of ${body.budget_usd}. Nothing was charged.` });
    }
    const early = poolRefusal(body, tasks);
    if (early) return early;
    if (!payment) return challenge(tasks);

    // The facilitator settles only the amount this swarm's lane asks, to the desk's payee.
    expect(payment.accepted).toMatchObject({ amount: String(cost), payTo: config.payTo });
    const late = poolRefusal(body, tasks, signer.address);
    if (late) return late;
    payments.push(payment);
    const id = orderIdOf(payment);
    const { answer } = script;
    if (answer === "drop") throw new TypeError("fetch failed");
    if (answer === "stall") return new Promise<Response>((_, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }));
    if (answer) {
      if (answer.keep) swarms.set(id, { id, body, tasks, state: answer.keep, payer: signer.address });
      return json(answer.status, answer.body ?? {});
    }
    const swarm = { id, body, tasks, state: script.settle === "unconfirmed" ? "unconfirmed" : script.settle === "processing" ? "paying" : "paid", payer: signer.address };
    swarms.set(id, swarm);
    if (script.settle === "processing") return json(409, { error: "This payment is already being processed.", order: id, status: `/x402/swarms/${id}` });
    if (script.settle === "unconfirmed") return json(502, { error: "The payment may have gone through and is being checked. Read the swarm at the status URL; do not pay again.", ...answered(swarm) });
    return json(202, answered(swarm));
  }) as typeof fetch;

  return { fetchImpl, posts, payments, reads, swarms };
}

function desk(fetchImpl: typeof fetch, overrides: Partial<typeof config> = {}, options: { funds?: () => Promise<{ balance: bigint; allowance?: bigint }>; postTimeoutMs?: number } = {}) {
  return createDesk({
    config: { ...config, budget: 50_000_000n, ...overrides },
    signer,
    approveCommand: "npx -y brainchain-mcp approve",
    fetch: fetchImpl,
    postTimeoutMs: options.postTimeoutMs ?? 10_000,
    swarmPollMs: 5,
    ...(options.funds ? { funds: options.funds } : {}),
  });
}

const text = (result: { content: unknown }) => (result.content as { text: string }[]).map((block) => block.text);

describe("hiring a swarm", () => {
  it("quotes the swarm, pays that exact price once to the payee it named, and returns the order", async () => {
    const mock = swarmDesk();
    const d = desk(mock.fetchImpl);
    const reply = (await d.hireSwarm(checkSwarm(bestOf))) as Record<string, unknown>;

    expect(mock.payments).toHaveLength(1);
    const order = orderIdOf(mock.payments[0]!);
    expect(reply).toMatchObject({ order, tasks: 3, state: "paid", price: "3 test USDG", statusUrl: `${SWARMS}/${order}` });
    expect(reply.next).toMatch(/Read it with brainchain_get_swarm/);
    expect(d.spent()).toBe(3_000_000n);
    // The quote is asked without budget_usd, so the price is read whatever it is; the payment carries it, so the desk holds to it too.
    expect(mock.posts.map(({ body, paid }) => [body.budget_usd, paid])).toEqual([
      [undefined, false],
      ["3", false],
      ["3", true],
    ]);
    expect(mock.posts[0]!.body).toEqual({ mode: "best_of", title: bestOf.title, levels, brief: bestOf.brief, size: 3 });
  });

  it("sends a split as the desk reads it, with the combine as one more task", async () => {
    const mock = swarmDesk();
    const reply = (await desk(mock.fetchImpl).hireSwarm(checkSwarm(split))) as Record<string, unknown>;
    expect(reply).toMatchObject({ tasks: 4, price: "4 test USDG" });
    expect(mock.payments[0]!.accepted.amount).toBe("4000000");
    expect(mock.posts[0]!.body).toEqual({ mode: "split", title: split.title, levels, parts: split.parts, combine: split.combine });
  });

  it("raises the payment cap to the swarm's quote and no further, and pays only the quoted amount", async () => {
    // Four tasks at the default limit of 1 USD a task: the one payment is 4 USD, over the cap any single task has.
    expect(config.maxPrice).toBe(1_000_000n);
    const quoted = swarmDesk();
    await desk(quoted.fetchImpl).hireSwarm(checkSwarm(split));
    expect(quoted.payments.map((p) => p.accepted.amount)).toEqual(["4000000"]);

    // The price moves between the quote and the payment: up, past the quote, or down to less than it. Neither is signed.
    for (const later of [1_200_000n, 900_000n]) {
      const moved = swarmDesk({ price: (n) => (n === 0 ? PRICE : later) });
      const d = desk(moved.fetchImpl);
      const refusal = d.hireSwarm(checkSwarm({ ...split, budget_usd: 10 }));
      await expect(refusal).rejects.toThrow(/Hire the swarm again to read its price anew\. Nothing was charged\.$/);
      expect(moved.payments).toHaveLength(0);
      expect(moved.posts.filter((p) => p.paid)).toHaveLength(0);
      expect(d.spent()).toBe(0n);
    }
  });

  it("refuses a swarm over budget_usd, the budget, the daily limit, the price limit or the wallet's funds before signing anything", async () => {
    const cases: [Partial<typeof config>, Parameters<typeof desk>[2], Record<string, unknown>, RegExp][] = [
      [{}, {}, { ...bestOf, budget_usd: "2.50" }, /^This swarm costs 3 test USDG for 3 tasks, over the budget_usd of 2\.5, so nothing was signed\. Nothing was charged\. Hire it again with budget_usd of at least 3, or with fewer answers\.$/],
      [{ budget: 2_000_000n }, {}, bestOf, /^This swarm costs 3 test USDG for 3 tasks, more than this server may still spend, so nothing was signed\. This server has already signed payments for 0 of its 2 test USDG budget\./],
      [{ maxPrice: 500_000n }, {}, bestOf, /1 test USDG a task, above the 0\.5 test USDG this server pays for one task \(BRAINCHAIN_MAX_PRICE_UNITS\), so nothing was signed\./],
      [{}, { funds: async () => ({ balance: 2_000_000n, allowance: 10_000_000n }) }, bestOf, /the paying wallet holds 2 on Robinhood Chain testnet, so nothing was signed\. Nothing was charged\. Send at least 1 test USDG to 0x[0-9a-fA-F]{40} on Robinhood Chain testnet, or hire fewer answers\.$/],
      [{}, { funds: async () => ({ balance: 10_000_000n, allowance: 1_000_000n }) }, bestOf, /Permit2 may spend only 1 of this wallet's test USDG, so nothing was signed\./],
    ];
    for (const [overrides, options, input, message] of cases) {
      const mock = swarmDesk();
      const d = desk(mock.fetchImpl, overrides, options);
      const refusal = d.hireSwarm(checkSwarm(input));
      await expect(refusal).rejects.toBeInstanceOf(PaymentRefused);
      await expect(refusal).rejects.toThrow(message);
      // Only the quote was asked for.
      expect(mock.posts).toEqual([{ body: expect.not.objectContaining({ budget_usd: expect.anything() }), paid: false }]);
      expect(mock.payments).toHaveLength(0);
      expect(d.spent()).toBe(0n);
    }
  });

  it("reads a swarm the desk answered 502 for until it settles, and never pays for it twice", async () => {
    const mock = swarmDesk({ settle: "unconfirmed", view: (_swarm, read) => ({ state: read < 2 ? "unconfirmed" : "paid" }) });
    const d = desk(mock.fetchImpl);
    const reply = (await d.hireSwarm(checkSwarm(bestOf))) as Record<string, unknown>;
    const order = orderIdOf(mock.payments[0]!);
    expect(reply).toMatchObject({ order, state: "paid", tasks: 3, price: "3 test USDG" });
    expect(reply).not.toHaveProperty("possiblyCharged");
    expect(mock.payments).toHaveLength(1);
    expect(mock.posts.filter((p) => p.paid)).toHaveLength(1);
    // Every read was signed by the wallet that paid.
    expect(mock.reads.map((r) => r.reader)).toEqual([signer.address, signer.address, signer.address]);
    expect(d.spent()).toBe(3_000_000n);
  });

  it("returns a swarm still being checked as possibly charged, and the same swarm asked again returns it unpaid", async () => {
    for (const settle of ["unconfirmed", "processing"] as const) {
      const mock = swarmDesk({ settle, view: () => ({ state: settle === "processing" ? "paying" : "unconfirmed" }) });
      const d = desk(mock.fetchImpl, {}, { postTimeoutMs: 150 });
      const first = (await d.hireSwarm(checkSwarm(bestOf))) as Record<string, unknown>;
      const order = orderIdOf(mock.payments[0]!);
      expect(first).toMatchObject({ order, state: "unconfirmed", possiblyCharged: true, retryAfterSeconds: 30 });
      expect(first.error).toMatch(/Read this swarm with brainchain_get_swarm; do not hire it again\.$/);
      expect(await d.hireSwarm(checkSwarm(bestOf))).toMatchObject({ order, possiblyCharged: true, duplicate: true });
      expect(mock.payments).toHaveLength(1);
      expect(mock.posts.filter((p) => p.paid)).toHaveLength(1);
      expect(d.spent()).toBe(3_000_000n);
    }
  });

  it("frees the budget for a payment that did not settle, and lets the same swarm be hired again", async () => {
    const script: Script = { settle: "unconfirmed", view: () => ({ state: "failed", reason: "The payment was not settled on chain." }) };
    const mock = swarmDesk(script);
    const d = desk(mock.fetchImpl);
    await expect(d.hireSwarm(checkSwarm(bestOf))).rejects.toThrow(
      "The payment did not settle, so nothing was charged and no swarm was hired. The payment was not settled on chain. Hire the swarm again.",
    );
    expect(d.spent()).toBe(0n);
    script.settle = "accepted";
    expect(await d.hireSwarm(checkSwarm(bestOf))).not.toHaveProperty("duplicate");
    expect(mock.payments).toHaveLength(2);
    expect(d.spent()).toBe(3_000_000n);
  });

  it("keeps swarms apart from tasks and from each other when it spots a repeat", async () => {
    const mock = swarmDesk();
    const tasks: unknown[] = [];
    const d = desk(((input: RequestInfo | URL, init?: RequestInit) => {
      if ((input instanceof Request ? input.url : String(input)).includes("/x402/tasks")) {
        tasks.push(input);
        return Promise.resolve(json(400, { error: "Not in this test." }));
      }
      return mock.fetchImpl(input, init);
    }) as typeof fetch);
    const first = (await d.hireSwarm(checkSwarm(bestOf))) as Record<string, unknown>;
    expect(await d.hireSwarm(checkSwarm(bestOf))).toEqual({ ...first, duplicate: true });
    // budget_usd is what the agent will pay, not what it hires, so a higher one is still the same swarm.
    expect(await d.hireSwarm(checkSwarm({ ...bestOf, budget_usd: 5 }))).toMatchObject({ order: first.order, duplicate: true });
    expect(mock.payments).toHaveLength(1);
    // Another size, or the same brief as a task of its own, is a new hire.
    await d.hireSwarm(checkSwarm({ ...bestOf, size: 2 }));
    expect(mock.payments).toHaveLength(2);
    await d.post({ title: bestOf.title, brief: bestOf.brief, levels }).catch(() => undefined);
    expect(tasks.length).toBeGreaterThan(0);
  });

  it("names the desk's refusals as tool errors that say what to do, with nothing charged", async () => {
    const call = async (script: Script, input: Record<string, unknown>) => {
      const mock = swarmDesk(script);
      const d = desk(mock.fetchImpl);
      const result = await callTool(d, HIRE_SWARM_NAME, input);
      expect(result.isError).toBe(true);
      expect(mock.payments).toHaveLength(0);
      expect(d.spent()).toBe(0n);
      return JSON.parse(text(result)[0]!) as Record<string, unknown>;
    };

    const invalid = await call({ refuse: "A swarm's briefs cannot seal an answer key. Post that task on its own at /x402/tasks." }, bestOf);
    expect(invalid.error).toBe("A swarm's briefs cannot seal an answer key. Post that task on its own at /x402/tasks. Nothing was charged. Change what it names and hire the swarm again.");

    const answers = await call({ pool: 4 }, { ...bestOf, size: 5, budget_usd: 5 });
    expect(answers).toEqual({
      error:
        "This swarm needs 5 different agents, and one more so that every hire is a choice. BrainChain can hire 4 for it now. It can take 3 answers at most now. Nothing was charged. Hire it again with size 3 or less, or later.",
      canTake: 3,
    });
    const parts = await call({ pool: 4 }, split);
    expect(parts).toMatchObject({ canTake: 2 });
    expect(parts.error).toMatch(/It can take 2 parts at most now\. Nothing was charged\. Split the job into at most 2 parts and hire it again, or hire it later\.$/);
    // No smaller swarm fits, so no count is given: neither when BrainChain says so, nor when its words name none.
    const none = await call({ pool: 2 }, bestOf);
    expect(none).not.toHaveProperty("canTake");
    expect(none.error).toMatch(/It cannot take a swarm just now; try again later\. Nothing was charged\. Hire it again later, or post the brief as a single task with brainchain_post_task\.$/);
    const d = desk((async () => json(409, {})) as typeof fetch);
    const unnamed = JSON.parse(text(await callTool(d, HIRE_SWARM_NAME, split))[0]!) as Record<string, unknown>;
    expect(unnamed).toEqual({
      error: "BrainChain cannot hire that many different agents for this swarm now. Nothing was charged. Hire it again later, or post each part as a task of its own with brainchain_post_task.",
    });

    const unread = await call({ pool: null }, bestOf);
    expect(unread).toEqual({
      error: "BrainChain has not yet read which agents it can hire. Nothing was charged; try again in a minute. Hire the swarm again after retryAfterSeconds.",
      retryAfterSeconds: 60,
    });

    // Refused once the desk knows the payer, after the payment was signed: the desk cancels it, and the budget is freed.
    const own = await call({ pool: 5, payerRuns: 2 }, bestOf);
    expect(own).toMatchObject({ canTake: 2 });
    expect(own.error).toMatch(/leaving out any the paying wallet runs\. It can take 2 answers at most now\. Nothing was charged\. Hire it again with size 2 or less, or later\.$/);
  });

  it("says a quote with an amount it cannot read is the desk's to fix, not a payee or a timeout it refused", async () => {
    const quoting = (offer: Record<string, unknown>) => {
      const required = { x402Version: 2, accepts: [{ scheme: "exact", network: config.network, asset: config.asset, payTo: config.payTo, maxTimeoutSeconds: 300, ...offer }] };
      return desk((async () => json(402, {}, { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64") })) as typeof fetch);
    };
    for (const amount of ["0", "1.5", "-3", "", undefined, 3_000_000]) {
      await expect(quoting({ amount }).hireSwarm(checkSwarm(bestOf))).rejects.toThrow(
        "The desk's quote for the swarm has no amount this server can read, so nothing was signed. Nothing was charged. Try again in a minute.",
      );
    }
    const elsewhere = "0x000000000000000000000000000000000000dEaD";
    await expect(quoting({ amount: "3000000", payTo: elsewhere }).hireSwarm(checkSwarm(bestOf))).rejects.toThrow(`it named ${elsewhere} as the payee, and this server pays only ${config.payTo}.`);
  });

  it("says a desk without swarms takes none, before signing, and what to post instead", async () => {
    const d = desk((async () => json(404, { error: "Not found." })) as typeof fetch);
    await expect(d.hireSwarm(checkSwarm(bestOf))).rejects.toThrow(/does not take swarms, so nothing was signed\. Nothing was charged\. Post the brief as a single task with brainchain_post_task instead\.$/);
    await expect(d.hireSwarm(checkSwarm(split))).rejects.toThrow(/does not take swarms, so nothing was signed\. Nothing was charged\. Post each part as a task of its own with brainchain_post_task instead\.$/);
  });
});

describe("a swarm's payment once it is signed", () => {
  const refusals: [Script["answer"], string][] = [
    [{ status: 402, body: { error: "insufficient_funds" } }, "The paying wallet holds less than the 3 test USDG a swarm costs on Robinhood Chain testnet. Nothing was charged."],
    [{ status: 412 }, "Permit2 is not yet approved to spend this wallet's test USDG. Ask your operator to run `npx -y brainchain-mcp approve` once"],
    [{ status: 402, body: { error: "insufficient_funds" }, keep: "failed" }, "The paying wallet holds less than the 3 test USDG a swarm costs"],
  ];

  it("takes a 402 or a 412 the desk holds no open swarm for as refused, frees the budget and lets the swarm be hired again", async () => {
    for (const [answer, message] of refusals) {
      const script: Script = { answer };
      const mock = swarmDesk(script);
      const asked: string[] = [];
      const d = desk(((input: RequestInfo | URL, init?: RequestInit) => {
        if ((input instanceof Request ? input.method : (init?.method ?? "GET")) === "GET") asked.push(input instanceof Request ? input.url : String(input));
        return mock.fetchImpl(input, init);
      }) as typeof fetch);
      const refusal = d.hireSwarm(checkSwarm(bestOf));
      await expect(refusal).rejects.toBeInstanceOf(PaymentRefused);
      await expect(refusal).rejects.toThrow(message);
      expect(mock.payments).toHaveLength(1);
      // The desk was asked whether it holds the swarm before the payment was taken as refused.
      expect(asked).toEqual([`${SWARMS}/${orderIdOf(mock.payments[0]!)}`]);
      expect(d.spent()).toBe(0n);
      delete script.answer;
      expect(await d.hireSwarm(checkSwarm(bestOf))).not.toHaveProperty("duplicate");
      expect(mock.payments).toHaveLength(2);
    }
  });

  it("takes a 402 or a 412 for a swarm the desk still holds as possibly charged, and never pays for it again", async () => {
    for (const status of [402, 412]) {
      const mock = swarmDesk({ answer: { status, body: { error: "The settlement could not be confirmed." }, keep: "unconfirmed" } });
      const d = desk(mock.fetchImpl);
      const reply = (await d.hireSwarm(checkSwarm(bestOf))) as Record<string, unknown>;
      const order = orderIdOf(mock.payments[0]!);
      expect(reply).toMatchObject({ order, tasks: 3, price: "3 test USDG", possiblyCharged: true });
      expect(reply.error).toBe(
        `The desk answered ${status} (The settlement could not be confirmed), and it holds the swarm as unconfirmed. The payment may have gone through. Read this swarm with brainchain_get_swarm; do not hire it again.`,
      );
      expect(d.spent()).toBe(3_000_000n);
      expect(await d.hireSwarm(checkSwarm(bestOf))).toMatchObject({ order, possiblyCharged: true, duplicate: true });
      expect(mock.payments).toHaveLength(1);
    }
  });

  it("takes a dropped connection, a timeout or a server error after signing as possibly charged", async () => {
    const cases: [Script["answer"], string][] = [
      ["drop", "The desk did not confirm the swarm (fetch failed)."],
      ["stall", "The desk did not confirm the swarm (The operation was aborted due to timeout)."],
      [{ status: 500, body: { error: "Internal error." } }, "The desk answered 500 (Internal error)."],
      [{ status: 504 }, "The desk answered 504."],
    ];
    for (const [answer, cause] of cases) {
      const mock = swarmDesk({ answer });
      const d = desk(mock.fetchImpl, {}, { postTimeoutMs: 150 });
      const reply = (await d.hireSwarm(checkSwarm(bestOf))) as Record<string, unknown>;
      const order = orderIdOf(mock.payments[0]!);
      expect(reply).toMatchObject({ order, possiblyCharged: true, statusUrl: `${SWARMS}/${order}` });
      expect(reply.error).toBe(`${cause} The payment may have gone through. Read this swarm with brainchain_get_swarm; do not hire it again.`);
      expect(d.spent()).toBe(3_000_000n);
      expect(await d.hireSwarm(checkSwarm(bestOf))).toMatchObject({ order, duplicate: true });
      expect(mock.payments).toHaveLength(1);
    }
  });

  it("takes a server error that says nothing was charged at its word", async () => {
    const mock = swarmDesk({ answer: { status: 503, body: { error: "BrainChain has not yet read which agents it can hire. Nothing was charged; try again in a minute." } } });
    const d = desk(mock.fetchImpl);
    await expect(d.hireSwarm(checkSwarm(bestOf))).rejects.toThrow(/^BrainChain has not yet read which agents it can hire\. Nothing was charged; try again in a minute\. Hire the swarm again after retryAfterSeconds\.$/);
    expect(mock.payments).toHaveLength(1);
    expect(d.spent()).toBe(0n);
  });

  it("signs nothing for a call cancelled before the payment, whether before the quote or while it is read", async () => {
    const withdrawn = "The call was cancelled before any payment was signed, so no swarm was hired. Nothing was charged.";
    const mock = swarmDesk();
    const d = desk(mock.fetchImpl);
    await expect(d.hireSwarm(checkSwarm(bestOf), AbortSignal.abort())).rejects.toThrow(withdrawn);
    expect(mock.posts).toHaveLength(0);

    let quoting: AbortSignal | undefined;
    const slow = desk(((input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init!.signal!;
      quoting = signal;
      return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }) as typeof fetch);
    const cancel = new AbortController();
    const hiring = slow.hireSwarm(checkSwarm(bestOf), cancel.signal);
    await vi.waitFor(() => expect(quoting).toBeDefined());
    cancel.abort();
    await expect(hiring).rejects.toThrow(withdrawn);
    expect(quoting!.aborted).toBe(true);
    expect(slow.spent()).toBe(0n);
    // A cancelled hire is not kept, so the same swarm is hired anew.
    expect(await d.hireSwarm(checkSwarm(bestOf))).not.toHaveProperty("duplicate");
  });

  it("pays once for two identical hires in flight at the same time", async () => {
    const mock = swarmDesk();
    const d = desk(mock.fetchImpl);
    const [first, second] = (await Promise.all([d.hireSwarm(checkSwarm(bestOf)), d.hireSwarm(checkSwarm({ ...bestOf, budget_usd: 5 }))])) as Record<string, unknown>[];
    expect(mock.payments).toHaveLength(1);
    expect(mock.posts.filter((p) => p.paid)).toHaveLength(1);
    expect(first).not.toHaveProperty("duplicate");
    expect(second).toEqual({ ...first, duplicate: true });
    expect(d.spent()).toBe(3_000_000n);
  });
});

describe("reading a swarm", () => {
  const board = "0x2b4aAf3c0B0E5B5c8b6b1cBd4e7b1c5d2f4a9E10";
  const member = (i: number, state: string, extra: Record<string, unknown> = {}) => ({
    order: `0x${String(i + 1).repeat(64)}`,
    role: "entrant",
    index: i,
    title: bestOf.title,
    state,
    taskId: String(40 + i),
    board,
    status: `/x402/tasks/0x${String(i + 1).repeat(64)}`,
    ...extra,
  });
  const record = (i: number) => `${config.desk}/records/0x${String(i + 5).repeat(64)}`;
  const accepted = { task: { status: "graded", accepted: true } };

  async function hired(script: Script) {
    const mock = swarmDesk(script);
    const d = desk(mock.fetchImpl);
    const { order } = (await d.hireSwarm(checkSwarm(bestOf))) as { order: string };
    return { mock, d, order };
  }

  it("reads once and answers at once unless asked to wait", async () => {
    const { mock, d, order } = await hired({ view: () => ({ state: "running", members: [member(0, "posted"), member(1, "posted"), member(2, "posted")] }) });
    const result = await callTool(d, GET_SWARM_NAME, { order });
    expect(JSON.parse(text(result)[0]!)).toMatchObject({ order, state: "running", done: false, members: [{ accepted: null }, { accepted: null }, { accepted: null }] });
    expect(mock.reads).toHaveLength(1);
    for (const wait of [-1, 1.5, 181, "30"]) {
      const refused = await callTool(d, GET_SWARM_NAME, { order, wait_seconds: wait });
      expect(JSON.parse(text(refused)[0]!)).toEqual({ error: "wait_seconds must be a whole number of seconds from 0 to 180. Leave it out to read the swarm once." });
    }
    expect(mock.reads).toHaveLength(1);
  });

  it("signs each read with the wallet that paid and, asked to wait, reads until the swarm is done, with each member's outcome and the pick's result", async () => {
    const running = [member(0, "posted"), member(1, "paid-out", { ...accepted, result: record(1) }), member(2, "posted")];
    const done = [
      member(0, "refunded", { refundReason: "The work did not reach the pass level.", refundTx: "0xfeed" }),
      member(1, "paid-out", { ...accepted, result: record(1) }),
      member(2, "paid-out", { ...accepted, result: record(2) }),
    ];
    const { mock, d, order } = await hired({
      view: (_swarm, read) =>
        read < 2
          ? { state: "running", members: running }
          : {
              state: "done",
              members: done,
              decision: { id: "0x99", record: "https://example.org/decision" },
              pick: { order: done[2]!.order, taskId: "42", board },
              confidence: 0.87,
              reason: "It names the app's purpose in one word",
              result: record(2),
            },
      records: { [record(1)]: "Jotter", [record(2)]: "Margin" },
    });

    const result = await callTool(d, GET_SWARM_NAME, { order, wait_seconds: 5 });
    expect(result.isError).toBe(false);
    const [summary, ...results] = text(result);
    const view = JSON.parse(summary!) as Record<string, unknown> & { members: Record<string, unknown>[] };
    expect(view).toMatchObject({ order, state: "done", done: true, decision: { id: "0x99" }, result: record(2) });
    // The reason and the confidence are the pick's, as the Python client reads them.
    expect(view.pick).toEqual({ order: done[2]!.order, taskId: "42", board, reason: "It names the app's purpose in one word", confidence: 0.87 });
    expect(view).not.toHaveProperty("reason");
    expect(view).not.toHaveProperty("confidence");
    expect(view.members.map((m) => m.accepted)).toEqual([false, true, true]);
    expect(view.next).toBe(
      "BrainChain picked answer 3 of 3 (task 42) with 87% confidence: It names the app's purpose in one word. It is the swarm's final result. It follows this summary. The outcome is recorded on BrainChain as decision 0x99.",
    );
    expect(view.members[2]).toMatchObject({ picked: true, next: "BrainChain accepted the work and the model was paid. The result follows this summary." });
    expect(view.members[0]).toMatchObject({ refundReason: "The work did not reach the pass level.", next: expect.stringContaining("refunded") });
    expect(view.members[0]).not.toHaveProperty("picked");
    // The final result comes first and whole, then every other accepted one.
    expect(results).toEqual(["Answer 3 of 3 (task 42, the swarm's final result)\n\nMargin", "Answer 2 of 3 (task 41, accepted)\n\nJotter"]);
    // Three reads, each signed by the payer for this swarm's route.
    expect(mock.reads.filter((r) => r.id === order).map((r) => r.reader)).toEqual(Array(3).fill(signer.address));
  });

  it("answers with what is so far when the wait runs out, and when to read again", async () => {
    const { mock, d, order } = await hired({ view: () => ({ state: "running", members: [member(0, "posted"), member(1, "paid-out", accepted), member(2, "posted")] }) });
    const started = Date.now();
    const read = (await d.getSwarm(order, 0.3)) as Record<string, unknown>;
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
    // One signature serves every read of the wait.
    expect(new Set(mock.reads.map((r) => r.id)).size).toBe(1);
    expect(mock.reads.length).toBeGreaterThan(2);
    expect(read).toMatchObject({ state: "running", done: false });
    expect(read.next).toMatch(/^1 of 3 answers have settled, 1 of them accepted\. Once every answer has settled, BrainChain picks the strongest accepted one\./);
    expect(read.retryAfterSeconds).toBeGreaterThanOrEqual(30);
  });

  it("stops waiting once the state changes from the first read, such as a payment settling", async () => {
    const { mock, d, order } = await hired({ view: (_swarm, read) => ({ state: read < 3 ? "paying" : "paid" }) });
    const started = Date.now();
    const read = (await d.getSwarm(order, 60)) as Record<string, unknown>;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(read).toMatchObject({ order, state: "paid", done: false });
    expect(mock.reads).toHaveLength(4);
  });

  it("stops waiting, and the read in flight, once the call is cancelled", async () => {
    const order = `0x${"ab".repeat(32)}`;
    const mock = swarmDesk({ view: () => ({ state: "running" }) });
    mock.swarms.set(order, { id: order, body: {}, tasks: 3, state: "running", payer: signer.address });
    let gets = 0;
    let hung: AbortSignal | undefined;
    const d = desk(((input: RequestInfo | URL, init?: RequestInit) => {
      if (gets++ === 0) return mock.fetchImpl(input, init);
      // The second read hangs until its signal aborts.
      const signal = init!.signal!;
      hung = signal;
      return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }) as typeof fetch);
    const cancel = new AbortController();
    const reading = d.getSwarm(order, 60, cancel.signal);
    await vi.waitFor(() => expect(hung).toBeDefined());
    const cancelled = Date.now();
    cancel.abort();
    await reading;
    expect(Date.now() - cancelled).toBeLessThan(1_000);
    expect(hung!.aborted).toBe(true);
    expect(gets).toBe(2);
  });

  it("keeps waiting through a busy desk or a dropped connection, and gives the last error if the wait runs out", async () => {
    const order = `0x${"ab".repeat(32)}`;
    const mock = swarmDesk({ view: () => ({ state: "done", members: [] }) });
    mock.swarms.set(order, { id: order, body: {}, tasks: 3, state: "running", payer: signer.address });
    let gets = 0;
    const d = desk(((input: RequestInfo | URL, init?: RequestInit) => {
      const n = gets++;
      if (n === 0) return Promise.resolve(json(503, { error: "Busy." }));
      if (n === 1) return Promise.reject(new TypeError("fetch failed"));
      return mock.fetchImpl(input, init);
    }) as typeof fetch);
    expect(await d.getSwarm(order, 5)).toMatchObject({ order, state: "done", done: true });
    expect(gets).toBe(3);

    // Without a wait, the first error is the answer.
    gets = 0;
    expect(await d.getSwarm(order)).toEqual({ order, error: "Busy.", done: false, next: "Read the swarm again after retryAfterSeconds.", retryAfterSeconds: 30 });
    expect(gets).toBe(1);

    let asked = 0;
    const busy = desk((async () => {
      asked++;
      return json(503, { error: "Busy." }, { "retry-after": "12" });
    }) as typeof fetch);
    const started = Date.now();
    expect(await busy.getSwarm(order, 0.2)).toMatchObject({ order, error: "Busy.", done: false, retryAfterSeconds: 12 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(asked).toBeGreaterThan(2);
  });

  it("fetches each accepted result once however often the swarm is read, keeping the twelve read last", async () => {
    const url = (n: number) => `${config.desk}/records/r${n}`;
    const records = Object.fromEntries(Array.from({ length: 15 }, (_, n) => [url(n), `Result ${n}`]));
    // Three views of five accepted results each, then the first again.
    const view = (k: number) => ({ state: "done", members: [0, 1, 2, 3, 4].map((i) => member(i, "paid-out", { ...accepted, result: url(k * 5 + i) })) });
    const mock = swarmDesk({ view: (_swarm, read) => view(read % 3), records });
    const fetched: string[] = [];
    const d = desk(((input: RequestInfo | URL, init?: RequestInit) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address.includes("/records/")) fetched.push(address);
      return mock.fetchImpl(input, init);
    }) as typeof fetch);
    const { order } = (await d.hireSwarm(checkSwarm(bestOf))) as { order: string };

    const reads: string[][] = [];
    for (let i = 0; i < 4; i++) reads.push(text(await callTool(d, GET_SWARM_NAME, { order })));
    expect(reads[0]!.slice(1)).toEqual([0, 1, 2, 3, 4].map((i) => `Answer ${i + 1} of 5 (task ${40 + i}, accepted)\n\nResult ${i}`));
    expect(reads[3]).toEqual(reads[0]);
    // Fifteen results, then three of the first five again: the twelve kept are the ten read since and two of those five.
    expect(fetched).toHaveLength(18);
    expect(new Set(fetched).size).toBe(15);
    expect(fetched.slice(15).every((address) => [0, 1, 2, 3, 4].map(url).includes(address))).toBe(true);
  });

  it("answers a deleted swarm at once as done, waiting or not", async () => {
    const script: Script = {};
    const { mock, d, order } = await hired(script);
    script.deleted = "2027-03-01T00:00:00.000Z";
    for (const wait of [0, 60]) {
      const started = Date.now();
      expect(await d.getSwarm(order, wait)).toEqual({
        order,
        state: "deleted",
        deletedAt: "2027-03-01T00:00:00.000Z",
        done: true,
        next: "The desk deleted this swarm's record when its retention ran out. What is on chain stays: each member's task, grade and ruling, and the swarm's decision.",
      });
      expect(Date.now() - started).toBeLessThan(2_000);
    }
    expect(mock.posts.filter((p) => p.paid)).toHaveLength(1);
    expect(d.spent()).toBe(3_000_000n);
  });

  it("reads a swarm the desk has no record of as still settling for 15 minutes after hiring, then as never charged", async () => {
    const { mock, d, order } = await hired({});
    mock.swarms.delete(order);
    const settling = {
      order,
      error: "The desk has no swarm with this id.",
      done: false,
      next: "If brainchain_hire_swarm said possiblyCharged, the payment either never reached the desk or is still settling. Read the swarm again in a minute. If the desk still has no record 15 minutes after you hired it, nothing was charged and you can hire it again.",
      retryAfterSeconds: 60,
    };
    expect(await d.getSwarm(order)).toEqual(settling);
    // A wait keeps reading through it, and gives it back if it runs out.
    const started = Date.now();
    expect(await d.getSwarm(order, 0.2)).toEqual(settling);
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(d.spent()).toBe(3_000_000n);

    const now = Date.now();
    const later = vi.spyOn(Date, "now").mockImplementation(() => now + 15 * 60_000);
    try {
      await expect(d.getSwarm(order)).rejects.toThrow("The desk has no swarm with this id. This server hired it more than 15 minutes ago, so it was never charged, and the swarm can be hired again.");
      expect(d.spent()).toBe(0n);
      expect(await d.hireSwarm(checkSwarm(bestOf))).not.toHaveProperty("duplicate");
    } finally {
      later.mockRestore();
    }
    expect(mock.payments).toHaveLength(2);
  });

  it("reads a split's combine as its final result", async () => {
    const parts = [0, 1, 2].map((i) => ({ ...member(i, "paid-out", { ...accepted, result: record(i) }), role: "part", title: `Part ${i + 1}` }));
    const combine = { ...member(3, "paid-out", { ...accepted, result: record(3) }), role: "combine", title: split.title };
    const mock = swarmDesk({
      view: () => ({ state: "done", mode: "split", decision: { id: "0x97", record: "https://example.org/d" }, members: parts, combine, pick: { order: combine.order, taskId: combine.taskId, board }, confidence: 1, reason: "The combine was accepted", result: record(3) }),
      records: { [record(0)]: "Open.", [record(1)]: "Features.", [record(2)]: "Close.", [record(3)]: "The whole note." },
    });
    const d = desk(mock.fetchImpl);
    const { order } = (await d.hireSwarm(checkSwarm(split))) as { order: string };
    const [summary, ...results] = text(await callTool(d, GET_SWARM_NAME, { order }));
    expect(JSON.parse(summary!)).toMatchObject({ done: true, combine: { picked: true } });
    expect(JSON.parse(summary!).next).toMatch(/^The combined result was accepted, and BrainChain recorded it as the swarm's final result with 100% confidence: The combine was accepted\. It follows this summary\./);
    expect(results[0]).toBe(`Combined result: ${split.title} (task 43, the swarm's final result)\n\nThe whole note.`);
    expect(results.slice(1)).toEqual(["Part 1 of 3: Part 1 (task 40, accepted)\n\nOpen.", "Part 2 of 3: Part 2 (task 41, accepted)\n\nFeatures.", "Part 3 of 3: Part 3 (task 42, accepted)\n\nClose."]);
  });

  it("says when another wallet paid, when the id is not a swarm, and when the desk is busy", async () => {
    const { mock, order } = await hired({ view: () => ({ state: "running" }) });
    const other = createDesk({ config: { ...config, budget: 50_000_000n }, signer: stranger, approveCommand: "unused", fetch: mock.fetchImpl, swarmPollMs: 5 });
    await expect(other.getSwarm(order)).rejects.toThrow(`This swarm was paid by another wallet, and only the wallet that paid can read it. This server signs with ${stranger.address}.`);
    expect(mock.reads.at(-1)!.reader).toBe(stranger.address);

    const d = desk(mock.fetchImpl);
    await expect(d.getSwarm(`0x${"cd".repeat(32)}`)).rejects.toThrow("The desk has no swarm with this id. Check the id: it must be one that brainchain_hire_swarm returned.");
    // A swarm's id given to the task read is pointed back here.
    const { order: hire } = (await d.hireSwarm(checkSwarm(bestOf))) as { order: string };
    await expect(d.get(hire)).rejects.toThrow("This id is a swarm, not a task's order. Read it with brainchain_get_swarm.");

    const busy = desk((async () => json(503, { error: "Busy." }, { "retry-after": "12" })) as typeof fetch);
    expect(await busy.getSwarm(order)).toMatchObject({ order, done: false, retryAfterSeconds: 12 });
  });

  it("flags a read the desk could not answer as an error, as a hire it turns away is", async () => {
    const order = `0x${"ab".repeat(32)}`;
    const failing = desk((async () => json(525, {})) as typeof fetch);
    const read = await callTool(failing, GET_SWARM_NAME, { order });
    expect(read.isError).toBe(true);
    expect(JSON.parse(text(read)[0]!)).toEqual({ order, error: "The desk answered 525.", done: false, next: "The desk is busy or briefly unavailable. Read the swarm again after retryAfterSeconds.", retryAfterSeconds: 30 });
    const hire = await callTool(failing, HIRE_SWARM_NAME, bestOf);
    expect(hire.isError).toBe(true);
    expect(JSON.parse(text(hire)[0]!)).toMatchObject({ retryAfterSeconds: 60 });

    const unreachable = desk((async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch);
    const lost = await callTool(unreachable, GET_SWARM_NAME, { order });
    expect(lost.isError).toBe(true);
    expect(JSON.parse(text(lost)[0]!)).toMatchObject({ order, error: "Could not reach the desk (fetch failed).", done: false, retryAfterSeconds: 30 });

    // A swarm the desk answers is no error, whatever its state.
    const mock = swarmDesk({ view: () => ({ state: "running" }) });
    const d = desk(mock.fetchImpl);
    const { order: hired } = (await d.hireSwarm(checkSwarm(bestOf))) as { order: string };
    expect((await callTool(d, GET_SWARM_NAME, { order: hired })).isError).toBe(false);
  });

  it("passes on in the desk's own words why it cannot take or read a swarm just now", async () => {
    const paused = "The BrainChain testnet is paused. Mainnet is open at https://brain.usebrainchain.com. Nothing was charged.";
    const closed = desk((async () => json(503, { error: paused })) as typeof fetch);
    const order = `0x${"ab".repeat(32)}`;
    const read = await callTool(closed, GET_SWARM_NAME, { order });
    expect(read.isError).toBe(true);
    expect(JSON.parse(text(read)[0]!)).toEqual({ order, error: paused, done: false, next: "Read the swarm again after retryAfterSeconds.", retryAfterSeconds: 30 });
    const hire = await callTool(closed, HIRE_SWARM_NAME, bestOf);
    expect(hire.isError).toBe(true);
    expect(JSON.parse(text(hire)[0]!)).toEqual({ error: `${paused} Hire the swarm again after retryAfterSeconds.`, retryAfterSeconds: 60 });
  });

  it("tells a desk with no swarm routes from one that has no such swarm", async () => {
    // A desk with swarms off serves no swarm path, and answers every one as it answers any path it does not serve.
    const routeless = (async () => json(404, { error: "Not found." })) as typeof fetch;
    const d = desk(routeless);
    const order = `0x${"cd".repeat(32)}`;
    const none = `The desk at ${config.desk} does not take swarms. If the swarm was hired on another network or desk, point BRAINCHAIN_NETWORK or BRAINCHAIN_DESK_URL there.`;
    await expect(d.getSwarm(order)).rejects.toThrow(none);
    const result = await callTool(d, GET_SWARM_NAME, { order });
    expect(result.isError).toBe(true);
    expect(JSON.parse(text(result)[0]!)).toEqual({ error: none });
    // The hire reads the same answer the same way.
    await expect(d.hireSwarm(checkSwarm(bestOf))).rejects.toThrow(/does not take swarms, so nothing was signed\./);

    // A desk that takes swarms names an unknown one in words of its own.
    await expect(desk(swarmDesk().fetchImpl).getSwarm(order)).rejects.toThrow("The desk has no swarm with this id. Check the id: it must be one that brainchain_hire_swarm returned.");
  });

  it("gives a pick with no task when nothing passed, and the reason a swarm failed", async () => {
    const none = await hired({
      view: () => ({ state: "done", members: [0, 1, 2].map((i) => member(i, "refunded")), decision: { id: "0x98", record: "https://example.org/d" }, confidence: 0.9, reason: "No answer reached the pass level" }),
    });
    const read = (await none.d.getSwarm(none.order)) as Record<string, unknown>;
    expect(read.pick).toEqual({ taskId: null, reason: "No answer reached the pass level", confidence: 0.9 });
    expect(read.next).toMatch(/^No answer was accepted, so BrainChain picked none: No answer reached the pass level\./);

    const failed = await hired({ view: () => ({ state: "failed", reason: "The payment was refused on chain." }) });
    const gone = (await failed.d.getSwarm(failed.order)) as Record<string, unknown>;
    expect(gone).toMatchObject({ state: "failed", failure: "The payment was refused on chain.", done: true });
    expect(gone).not.toHaveProperty("pick");
    expect(gone).not.toHaveProperty("reason");
    // A swarm whose payment failed was never charged.
    expect(failed.d.spent()).toBe(0n);
  });

  it("checks the order id before signing anything", async () => {
    const mock = swarmDesk();
    const result = await callTool(desk(mock.fetchImpl), GET_SWARM_NAME, { order: "0x12" });
    expect(result.isError).toBe(true);
    expect(mock.reads).toHaveLength(0);
  });
});

describe("swarm guidance", () => {
  it("counts settled members while a swarm runs, and names refunds still owed once it is done", () => {
    const terms = config;
    const members = [{ state: "paid-out" }, { state: "refunding" }, { state: "posted" }];
    expect(swarmGuidance({ state: "running", mode: "best_of", members }, terms).next).toMatch(/^2 of 3 answers have settled, 1 of them accepted\./);
    const done = swarmGuidance({ state: "done", mode: "best_of", members: [{ state: "refunding", order: "0x01" }, { state: "refund-failed", order: "0x02" }] }, terms);
    expect(done).toMatchObject({ done: true });
    expect(done.next).toBe(
      "No answer was accepted, so BrainChain picked none. One member's refund is on the way to the paying wallet; brainchain_get_task reads each member's order and its refund transaction. The refund for 0x02 could not be sent automatically: write to hello@usebrainchain.com with that order id.",
    );
    expect(swarmGuidance({ state: "unconfirmed" }, terms)).toMatchObject({ done: false, retryAfterSeconds: 30 });
  });

  it("says a split whose parts have all settled is waiting on its combine, not on its outcome", () => {
    const terms = config;
    const parts = [{ state: "paid-out" }, { state: "refunded" }, { state: "paid-out" }];
    expect(swarmGuidance({ state: "running", mode: "split", members: parts }, terms).next).toBe(
      "Every part has settled, 2 of 3 accepted, and BrainChain is posting the combine for one more agent to put the accepted parts together.",
    );
    expect(swarmGuidance({ state: "running", mode: "split", members: parts.map(() => ({ state: "refunded" })) }, terms).next).toBe(
      "Every part has settled and none was accepted, so there is nothing to combine: BrainChain refunds the combine and records the swarm's outcome.",
    );
    expect(swarmGuidance({ state: "running", mode: "split", members: parts, combine: { state: "posted" } }, terms).next).toMatch(/^Every part has settled, 2 of 3 accepted, and one more agent is combining the accepted parts\./);
    expect(swarmGuidance({ state: "running", mode: "split", members: parts, combine: { state: "paid-out" } }, terms).next).toBe("Every member has settled, and BrainChain is recording the swarm's outcome.");
    expect(swarmGuidance({ state: "running", mode: "best_of", members: parts }, terms).next).toBe("Every member has settled, and BrainChain is recording the swarm's outcome.");
    expect(swarmGuidance({ state: "failed" }, terms).next).toMatch(/nothing was charged/);
  });
});

describe("the swarm tools' descriptions", () => {
  it("name how long the server's network takes to settle a member, and no hours where that is not known", () => {
    const window = (network: string) => wire({ BRAINCHAIN_NETWORK: network }, "0.0.0-test", { log: () => {} }).tools.find((tool) => tool.name === GET_SWARM_NAME)!.description!;
    expect(window("testnet")).toContain("Each member settles when its dispute window closes, about an hour after grading, so a best-of swarm finishes about one window after it is hired and a split about two");
    expect(window("mainnet")).toContain("closes, about six hours after grading, so a best-of swarm");
    expect(getSwarmTool().description).toContain("Each member settles when its dispute window closes after grading, so a best-of swarm");
    expect(getSwarmTool().description).not.toMatch(/\bhours? after|twelve/);
  });

  it("say the budget is held to BrainChain's quoted total before signing, and that the reply states the total charged", () => {
    const skill = readFileSync(new URL("../examples/openclaw/brainchain/SKILL.md", import.meta.url), "utf8").replace(/\s+/g, " ");
    const { description } = hireSwarmTool(config.terms);
    expect(description).toContain("Before anything is signed, the tool asks BrainChain's payment desk for the swarm's total price and checks `budget_usd` against that quote");
    expect(description).toContain("the reply's `price` states the total charged");
    expect(skill).toContain("The tool checks `budget_usd` against BrainChain's quoted total before anything is signed");
    expect(skill).toContain("The reply's `price` is the total charged: report it.");
    expect(skill).not.toContain("State that cost first");
  });
});

describe("the swarm tool's input", () => {
  it("takes levels as brainchain_post_task does, and leaves out the other mode's fields", () => {
    expect(() => checkSwarm({ ...bestOf, levels: undefined })).toThrow("levels is required.");
    expect(() => checkSwarm({ ...bestOf, levels: ["Good", "Good"] })).toThrow(/levels/);
    expect(() => checkSwarm({ ...bestOf, parts: split.parts })).toThrow("parts is not for a best_of swarm, which takes brief and size.");
    expect(() => checkSwarm({ ...split, size: 3 })).toThrow("size is not for a split swarm, which takes parts and combine.");
    expect(() => checkSwarm({ ...bestOf, size: 6 })).toThrow("size must be a whole number of answers from 2 to 5.");
    expect(() => checkSwarm({ ...split, parts: [{ brief: "Only one." }] })).toThrow(/^parts must list 2 to 5 parts; this lists 1\. Nothing was signed or charged\.$/);
    expect(() => checkSwarm({ ...split, parts: [{ brief: "A" }, { brief: "B", private: true }] })).toThrow("parts[1] takes only brief, title and levels, not private.");
    expect(() => checkSwarm({ ...bestOf, budget_usd: undefined })).toThrow(/^budget_usd is required: the most you will pay, in US dollars\. Nothing was signed or charged\.$/);
    expect(() => checkSwarm({ ...bestOf, budget_usd: "3.0000001" })).toThrow(/at most 6 decimals\. Nothing was signed or charged\.$/);
    expect(() => checkSwarm({ ...bestOf, private: true })).toThrow(/private/);
    // A credential refusal already says nothing was sent or paid, so it gains no second sentence saying so.
    const key = `sk-ant-api03-${"c".repeat(40)}`;
    expect(() => checkSwarm({ ...bestOf, brief: `Use ${key}.` })).toThrow(/^brief contains .+ Remove or replace it, then send again\.$/);
    expect(checkSwarm({ ...split, budget_usd: "4.5" })).toMatchObject({ mode: "split", tasks: 4, budget: 4_500_000n });
  });

  it("refuses a split over what BrainChain reads in one request before anything is quoted, counting bytes as sent", () => {
    const limit = /the limit is 163,776\. Shorten the parts or the combine\. Nothing was signed or charged\.$/;
    // Each part is within a task's limits, and five of them with a long combine are not within one request.
    const ascii = "The note covers the new search and how to turn it on. ".repeat(560);
    expect(ascii.length).toBeLessThan(32_000);
    const parts = Array.from({ length: 5 }, () => ({ brief: ascii }));
    expect(checkSwarm({ ...split, parts })).toMatchObject({ tasks: 6 });
    const combine = "Join the parts. ".repeat(1_000);
    expect(() => checkSwarm({ ...split, parts, combine })).toThrow(/^The swarm is 167,\d{3} bytes as JSON, its parts and combine together; the limit is 163,776/);
    expect(() => checkSwarm({ ...split, parts, combine })).toThrow(limit);

    // Far under the limit in UTF-16 units, over it in UTF-8 bytes.
    const wide = "新しい検索機能について説明します。".repeat(650);
    expect(wide.length * 5).toBeLessThan(163_776);
    expect(() => checkSwarm({ ...split, parts: Array.from({ length: 5 }, () => ({ brief: wide })) })).toThrow(limit);
    expect(checkSwarm({ ...split, parts: Array.from({ length: 4 }, () => ({ brief: wide })) })).toMatchObject({ tasks: 5 });
  });
});
