import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { keccak256, recoverTypedDataAddress, toBytes, zeroAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { paymentId, saltOf, type Escrow, type Payment, type PaymentInfo } from "../src/escrow.ts";
import { expressApp } from "../src/express.ts";
import { honoApp } from "../src/hono.ts";
import { parseOrder, terms, type OrderRequest } from "../src/job.ts";
import { createJudge, type JudgeConfig } from "../src/judge.ts";
import { createSeller } from "../src/seller.ts";
import { createShop } from "../src/shop.ts";
import { mockBrainChain, taskOf, type MockOptions } from "./mock-brainchain.ts";

// Anvil's default accounts: public test keys that hold nothing anywhere.
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const SELLER = privateKeyToAccount(KEY).address;
const buyer = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const ORIGIN = "https://brainchain.test";
const LANE = { payTo: "0xf848984c8A0D9E49Cc9C97380C62b34C6f3b97D1", network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" } as const;
const CONTRACT = "0x00000000000000000000000000000000000c0de1";
const COLLECTOR = "0x8612dfdc421f80336cd14E8EF9cb1E765dB5ab88";
const DOMAIN = { name: "USD Coin", version: "2", chainId: 84532, verifyingContract: LANE.asset };
const RECEIVE = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

const ORDER = { brief: "Write add(a, b) that returns the sum of two integers.", tests: "assert add(2, 3) == 5" };
const FUNCTION = "def add(a, b):\n    return a + b";
const DELIVERY = `\`\`\`python\n${FUNCTION}\n\`\`\``;

const seconds = () => Math.floor(Date.now() / 1000);
const nonceOf = (info: PaymentInfo) => paymentId({ ...info, payer: zeroAddress }, 84532);

/** An escrow in memory that takes a payment only when the payer's signature covers every field of it, once. */
function mockEscrow() {
  const held = new Map<Hex, Payment>();
  const gone = new Set<Hex>();
  const escrow = {
    chain: LANE.network,
    contract: CONTRACT,
    state: vi.fn(async (payment: Payment) => (gone.has(payment.id) ? "gone" : held.has(payment.id) ? "held" : "none")),
    check: vi.fn(async ({ id, info, signature }: Payment) => {
      const message = { from: info.payer, to: COLLECTOR, value: BigInt(info.maxAmount), validAfter: 0n, validBefore: BigInt(info.preApprovalExpiry), nonce: nonceOf(info) } as const;
      const signer = await recoverTypedDataAddress({ domain: DOMAIN, types: RECEIVE, primaryType: "ReceiveWithAuthorization", message, signature });
      if (signer !== info.payer) throw new Error("the signature is not the payer's");
      if (held.has(id) || gone.has(id)) throw new Error("the payment is already collected");
    }),
    hold: vi.fn(async (payment: Payment) => {
      await escrow.check(payment);
      held.set(payment.id, payment);
      return keccak256(payment.id);
    }),
  } satisfies Escrow;
  return { escrow, held, gone };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Given {
  dir?: string;
  chain?: ReturnType<typeof mockEscrow>;
  brainchain?: ReturnType<typeof mockBrainChain>;
  mock?: Partial<MockOptions>;
  judge?: Partial<JudgeConfig>;
  work?: () => Promise<string>;
  framework?: "express" | "hono";
  holdMs?: number;
}

async function setup(given: Given = {}) {
  const dir = given.dir ?? (await mkdtemp(join(tmpdir(), "reference-shop-")));
  const chain = given.chain ?? mockEscrow();
  const brainchain = given.brainchain ?? mockBrainChain({ origin: ORIGIN, ...LANE, price: 250_000n, contract: CONTRACT, ...given.mock });
  const logged: string[] = [];
  const log = (line: string) => void logged.push(line);
  const judge = createJudge({ url: ORIGIN, ...LANE, token: "test USDC", maxUnits: 250_000n, dailyUnits: 2_500_000n, dir, key: KEY, ...given.judge }, { fetch: brainchain.fetch, pollMs: 5, log });
  const redo = vi.fn(async () => FUNCTION);
  const seller = await createSeller({ dir, judge, escrow: chain.escrow, work: redo, retryMs: 5, log });
  const work = vi.fn(given.work ?? (async () => FUNCTION));
  const shop = createShop({ seller, judge, escrow: chain.escrow, work, payTo: SELLER, asset: LANE.asset, price: 1_000_000n, holdMs: given.holdMs ?? 500, log });

  let request: (path: string, init?: RequestInit) => Promise<Response>;
  let close = async () => {};
  if (given.framework === "express") {
    const server = expressApp(seller, shop).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as { port: number };
    request = (path, init) => fetch(`http://127.0.0.1:${port}${path}`, init);
    close = () => new Promise((resolve) => server.close(() => resolve()));
  } else {
    const app = honoApp(seller, shop);
    request = async (path, init) => app.request(`https://seller.test${path}`, init);
  }
  cleanups.push(async () => {
    await close();
    await seller.flush();
    if (!given.dir) await rm(dir, { recursive: true, force: true });
  });

  const buy = (header?: string, body: unknown = ORDER) =>
    request("/buy", { method: "POST", headers: { "content-type": "application/json", ...(header ? { "payment-signature": header } : {}) }, body: JSON.stringify(body) });
  const offer = async (body: unknown = ORDER) => {
    const response = await buy(undefined, body);
    expect(response.status).toBe(402);
    return JSON.parse(Buffer.from(response.headers.get("payment-required")!, "base64").toString()).accepts[0];
  };
  const view = async (response: Response) => (await request(response.headers.get("location")!)).json();
  const settled = (response: Response) =>
    vi.waitFor(async () => {
      const order = await view(response);
      if (["holding", "working", "grading"].includes(order.state)) throw new Error(`the order is still ${order.state}`);
      return order;
    }, 3_000);
  const stored = async () => {
    const names = (await readdir(join(dir, "orders"))).filter((name) => name.endsWith(".json"));
    return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(dir, "orders", name), "utf8"))));
  };
  const spent = async () => JSON.parse(await readFile(join(dir, "spend.json"), "utf8").catch(() => '{"units":"0"}')).units;
  return { dir, ...chain, brainchain, logged, redo, work, buy, offer, view, settled, stored, spent };
}

/** Signs an offer as brainchain-mcp does. `change` alters what is signed, and `after` what is sent. */
async function pay(accept: any, change: Partial<PaymentInfo> = {}, after: { salt?: Hex; windowsClose?: number } = {}, lasts = accept.maxTimeoutSeconds): Promise<string> {
  const { extra } = accept;
  const info: PaymentInfo = {
    operator: extra.captureAuthorizer,
    payer: buyer.address,
    receiver: accept.payTo,
    token: accept.asset,
    maxAmount: accept.amount,
    preApprovalExpiry: seconds() + lasts,
    authorizationExpiry: extra.captureDeadline,
    refundExpiry: extra.refundDeadline,
    minFeeBps: extra.minFeeBps,
    maxFeeBps: extra.maxFeeBps,
    feeReceiver: extra.feeRecipient,
    salt: saltOf(extra.task, extra.barBps, extra.windowsClose),
    ...change,
  };
  const authorization = { from: info.payer, to: COLLECTOR, value: info.maxAmount, validAfter: "0", validBefore: String(info.preApprovalExpiry), nonce: nonceOf(info) } as const;
  const signature = await buyer.signTypedData({
    domain: DOMAIN,
    types: RECEIVE,
    primaryType: "ReceiveWithAuthorization",
    message: { ...authorization, value: BigInt(info.maxAmount), validAfter: 0n, validBefore: BigInt(info.preApprovalExpiry) },
  });
  const accepted = { ...accept, extra: { ...extra, ...(after.windowsClose ? { windowsClose: after.windowsClose } : {}) } };
  return Buffer.from(JSON.stringify({ x402Version: 2, accepted, payload: { authorization, signature, salt: after.salt ?? info.salt } })).toString("base64");
}

describe("the escrow's id for a payment", () => {
  it("matches the escrow contract's getHash on Base", () => {
    const info: PaymentInfo = {
      operator: "0x1111111111111111111111111111111111111111",
      payer: "0x2222222222222222222222222222222222222222",
      receiver: "0x3333333333333333333333333333333333333333",
      token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      maxAmount: "1000000",
      preApprovalExpiry: 1_800_000_000,
      authorizationExpiry: 1_800_100_000,
      refundExpiry: 1_800_200_000,
      minFeeBps: 0,
      maxFeeBps: 0,
      feeReceiver: zeroAddress,
      salt: saltOf(`0x${"ab".repeat(24)}`, 7_000, 1_800_010_000),
    };
    expect(paymentId(info, 8453)).toBe("0x4ae0535209929d96459e04240378818df25473a1c4fd1b8fbcedf9d6810805e2");
  });
});

describe.each(["express", "hono"] as const)("buying up front on %s", (framework) => {
  it("offers its price on BrainChain's terms, then hands over the work and has it judged for the payment", async () => {
    const { brainchain, buy, held, offer, settled, stored, spent } = await setup({ framework });
    const accept = await offer();
    expect(accept).toMatchObject({ scheme: "auth-capture", network: LANE.network, asset: LANE.asset, amount: "1000000", payTo: SELLER, maxTimeoutSeconds: 300 });
    expect(accept.extra).toMatchObject({ captureAuthorizer: CONTRACT, barBps: 7_000, task: taskOf(terms(parseOrder(ORDER) as OrderRequest)) });
    expect(accept.extra.captureDeadline - accept.extra.windowsClose).toBe(86_400);
    expect(await stored()).toEqual([]);

    const bought = await buy(await pay(accept));
    expect(bought.status).toBe(200);
    expect(bought.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await bought.text()).toBe(DELIVERY);
    const [payment] = [...held.values()];
    expect(JSON.parse(Buffer.from(bought.headers.get("payment-response")!, "base64").toString())).toEqual({ success: true, transaction: keccak256(payment!.id), network: LANE.network, payer: buyer.address });

    const order = await settled(bought);
    const [graded] = brainchain.paid;
    expect(graded).toMatchObject({ payer: SELLER, request: { ...terms(parseOrder(ORDER) as OrderRequest), result: DELIVERY, agreement: { chain: LANE.network, contract: CONTRACT, payment: payment!.info } } });
    expect(order).toMatchObject({ state: "accepted", payment: { id: payment!.id, contract: CONTRACT, grade: `${ORIGIN}/x402/grades/${[...brainchain.grades.keys()][0]}` } });
    expect(JSON.stringify(order)).not.toContain(payment!.signature);
    expect(await spent()).toBe("250000");
  });

  it("states the terms the buyer has to sign, and refuses an order or a payment it cannot read", async () => {
    const { buy, work } = await setup({ framework });
    expect(await (await buy()).json()).toEqual({ error: "Payment required", terms: terms(parseOrder(ORDER) as OrderRequest) });
    expect((await buy(undefined, { brief: "x" })).status).toBe(400);
    expect((await buy(undefined, { ...ORDER, brief: "add \ud800" })).status).toBe(400);
    expect((await buy(undefined, { ...ORDER, brief: "add 😀 \\ud800" })).status).toBe(402);
    expect((await buy("not a payment")).status).toBe(400);
    expect(work).not.toHaveBeenCalled();
  });
});

describe("a payment the seller does not take", () => {
  const cases: [string, (accept: any) => Promise<string>][] = [
    ["for less than the price", (a) => pay(a, { maxAmount: "1" })],
    ["to another wallet", (a) => pay(a, { receiver: buyer.address })],
    ["under another operator", (a) => pay(a, { operator: buyer.address })],
    ["with a shorter capture deadline", (a) => pay(a, { authorizationExpiry: a.extra.captureDeadline - 1 })],
    ["from a wallet that did not sign it", (a) => pay(a, { payer: SELLER })],
    ["at a bar no work reaches", (a) => pay(a, { salt: saltOf(a.extra.task, 10_000, a.extra.windowsClose) })],
    ["at another bar, sent with the offer's salt", (a) => pay(a, { salt: saltOf(a.extra.task, 10_000, a.extra.windowsClose) }, { salt: saltOf(a.extra.task, a.extra.barBps, a.extra.windowsClose) })],
    ["for another task", (a) => pay(a, { salt: saltOf(`0x${"cd".repeat(24)}`, a.extra.barBps, a.extra.windowsClose) })],
    ["that is about to expire", (a) => pay(a, {}, {}, 60)],
    ["that outlasts the offer", (a) => pay(a, {}, {}, 3_600)],
    ["whose windows close too soon", (a) => pay({ ...a, extra: { ...a.extra, windowsClose: seconds() + 60, captureDeadline: seconds() + 86_460, refundDeadline: seconds() + 86_460 } })],
    ["whose windows close too late", (a) => pay({ ...a, extra: { ...a.extra, windowsClose: seconds() + 90_000, captureDeadline: seconds() + 176_400, refundDeadline: seconds() + 176_400 } })],
  ];
  it.each(cases)("one %s gets the offer again, with no work done", async (_, sign) => {
    const { buy, escrow, offer, stored, work } = await setup();
    const response = await buy(await sign(await offer()));
    expect(response.status).toBe(402);
    expect(response.headers.has("payment-required")).toBe(true);
    expect(work).not.toHaveBeenCalled();
    expect(escrow.hold).not.toHaveBeenCalled();
    expect(await stored()).toEqual([]);
  });

  it("one signed for another order's terms is refused, saying so", async () => {
    const { buy, offer, work } = await setup();
    const response = await buy(await pay(await offer()), { ...ORDER, tests: "assert add(1, 1) == 3" });
    expect(response.status).toBe(402);
    expect((await response.json()).error).toMatch(/signed for other terms/);
    expect(work).not.toHaveBeenCalled();
  });
});

describe("work and payment", () => {
  it.each([
    ["the worker fails", async () => Promise.reject(new Error("no model"))],
    ["the delivery holds the seller's key", async () => `${FUNCTION}\n# ${KEY.slice(2).toUpperCase()}`],
    ["the delivery is longer than BrainChain runs", async () => `${FUNCTION}\n${"#".repeat(64_000)}`],
  ])("holds nothing when %s", async (_, work) => {
    const { buy, escrow, offer, spent } = await setup({ work });
    const response = await buy(await pay(await offer()));
    expect(response.status).toBe(502);
    expect((await response.text()).toLowerCase()).not.toContain(KEY.slice(2));
    expect(escrow.hold).not.toHaveBeenCalled();
    expect(await spent()).toBe("0");
  });

  it("does the work once for one payment, sent again while it runs or after the day's grades are spent", async () => {
    let finish = () => {};
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const { brainchain, buy, escrow, offer, settled, work } = await setup({ judge: { dailyUnits: 250_000n }, work: async () => gate.then(() => FUNCTION) });
    const header = await pay(await offer());
    const first = buy(header);
    await vi.waitFor(() => expect(work).toHaveBeenCalledOnce());
    const second = buy(header);
    await vi.waitFor(() => expect(escrow.check).toHaveBeenCalledTimes(2));
    // The repeat's check has to resolve before the work does.
    await escrow.check.mock.results[1]!.value;
    finish();
    const replies = await Promise.all([first, second]);
    expect(replies.map((r) => r.status)).toEqual([200, 200]);
    await settled(replies[0]!);
    const later = await buy(header);
    expect(await later.text()).toBe(DELIVERY);
    expect(later.headers.get("location")).toBe(replies[0]!.headers.get("location"));
    expect(work).toHaveBeenCalledOnce();
    expect(escrow.hold).toHaveBeenCalledOnce();
    expect(brainchain.paid).toHaveLength(1);
  });

  it("hands the work over to a repeat that was being checked while the first one was paid for", async () => {
    const chain = mockEscrow();
    const { buy, escrow, offer, settled, work } = await setup({ chain });
    const header = await pay(await offer());
    const check = escrow.check.getMockImplementation()!;
    let resume = () => {};
    const paused = new Promise<void>((resolve) => (resume = resolve));
    escrow.check.mockImplementationOnce(async (payment) => paused.then(() => check(payment)));
    const slow = buy(header);
    await vi.waitFor(() => expect(escrow.check).toHaveBeenCalledOnce());
    await settled(await buy(header));
    resume();
    const repeat = await slow;
    expect(repeat.status).toBe(200);
    expect(await repeat.text()).toBe(DELIVERY);
    expect(work).toHaveBeenCalledOnce();
  });

  it("works on one purchase for a wallet at a time, and takes the next when it is done", async () => {
    let finish = () => {};
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const { buy, offer, settled, work } = await setup({ work: async () => gate.then(() => FUNCTION) });
    const accept = await offer();
    const second = { ...ORDER, title: "Another" };
    const first = buy(await pay(accept));
    await vi.waitFor(() => expect(work).toHaveBeenCalledOnce());
    const header = await pay(await offer(second));
    expect((await buy(header, second)).status).toBe(409);
    finish();
    for (const bought of [await first, await buy(header, second)]) {
      expect(bought.status).toBe(200);
      await settled(bought);
    }
  });

  it("does not grade work twice when it is refused: BrainChain returns the payment", async () => {
    const { brainchain, buy, offer, redo, settled } = await setup({ mock: { decide: () => ({ passProbability: 0.2, checks: "passed" }) } });
    const order = await settled(await buy(await pay(await offer())));
    expect(order).toMatchObject({ state: "not accepted", refund: "BrainChain returns it from escrow", judged: [{ accepted: false }] });
    expect(order).not.toHaveProperty("delivery");
    expect(brainchain.paid).toHaveLength(1);
    expect(redo).not.toHaveBeenCalled();
  });

  it("sells nothing once the day's grades are spent", async () => {
    const { buy, offer, settled, work } = await setup({ judge: { dailyUnits: 250_000n } });
    await settled(await buy(await pay(await offer())));
    const response = await buy();
    expect(response.status).toBe(503);
    expect(work).toHaveBeenCalledOnce();
  });

  it("answers 503 when BrainChain gives no terms, or gives them for another contract", async () => {
    expect((await (await setup({ mock: { contract: undefined } })).buy()).status).toBe(503);
    const { buy, logged } = await setup({ mock: { contract: "0x000000000000000000000000000000000000dEaD" } });
    expect((await buy()).status).toBe(503);
    expect(logged[0]).toMatch(/does not judge payments held under/);
  });
});

describe("a payment on its way into escrow", () => {
  it("withholds the work while the payment is not held, and hands it over to the same payment later", async () => {
    const chain = mockEscrow();
    const hold = chain.escrow.hold.getMockImplementation()!;
    let answer = () => {};
    const gate = new Promise<void>((resolve) => (answer = resolve));
    chain.escrow.hold.mockImplementation(async (payment) => gate.then(() => hold(payment)));
    chain.escrow.hold.mockRejectedValueOnce(new Error("the node did not answer"));
    const { brainchain, buy, offer, settled } = await setup({ chain, holdMs: 40 });
    const header = await pay(await offer());
    const early = await buy(header);
    expect(early.status).toBe(504);
    expect(await early.text()).not.toContain(FUNCTION);
    expect(brainchain.paid).toHaveLength(0);
    answer();
    await vi.waitFor(async () => expect((await buy(header)).status).toBe(200));
    await settled(early);
  });

  it("counts a payment as held when its transaction landed and the answer was lost", async () => {
    const chain = mockEscrow();
    const hold = chain.escrow.hold.getMockImplementation()!;
    chain.escrow.hold.mockImplementationOnce(async (payment) => {
      await hold(payment);
      throw new Error("timed out");
    });
    const { buy, escrow, offer, settled } = await setup({ chain });
    const bought = await buy(await pay(await offer()));
    expect(bought.status).toBe(200);
    await settled(bought);
    expect(escrow.hold).toHaveBeenCalledOnce();
  });

  it("fails the order, with no grade and no delivery, once the payment can no longer be held", async () => {
    const chain = mockEscrow();
    chain.escrow.hold.mockImplementation(async (payment) => {
      chain.gone.add(payment.id);
      throw new Error("reverted");
    });
    // The buyer hears at once: a reply that waited for holdMs would outlast this test.
    const { brainchain, buy, offer } = await setup({ chain, holdMs: 30_000 });
    const header = await pay(await offer());
    const response = await buy(header);
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain(FUNCTION);
    expect((await buy(header)).status).toBe(409);
    expect(brainchain.paid).toHaveLength(0);
  });

  it("stops trying once the authorization has expired", async () => {
    const chain = mockEscrow();
    chain.escrow.hold.mockRejectedValue(new Error("no gas"));
    const { buy, offer, stored } = await setup({ chain, holdMs: 20 });
    const header = await pay(await offer());
    expect((await buy(header)).status).toBe(504);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 361_000 });
    await vi.waitFor(async () => expect((await stored())[0]).toMatchObject({ state: "failed", reason: expect.stringMatching(/expired before it reached the escrow/) }));
  });

  it("puts the payment into escrow and has it graded after a restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "reference-shop-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const stuck = mockEscrow();
    stuck.escrow.hold.mockImplementation(() => new Promise(() => {}));
    const first = await setup({ dir, chain: stuck, holdMs: 20 });
    const header = await pay(await first.offer());
    expect((await first.buy(header)).status).toBe(504);

    const second = await setup({ dir });
    await vi.waitFor(() => expect(second.brainchain.paid).toHaveLength(1));
    const response = await second.buy(header);
    expect(await response.text()).toBe(DELIVERY);
    await second.settled(response);
    expect(second.brainchain.paid[0]!.request).toHaveProperty("agreement");
  });
});

describe("the grade that decides a held payment", () => {
  it("is asked for again while BrainChain does not see the payment yet", async () => {
    let blind = 2;
    const { buy, logged, offer, settled, spent } = await setup({ mock: { unjudged: () => (blind-- > 0 ? { status: 409, body: { error: "The escrow holds no such payment." } } : undefined) } });
    expect(await settled(await buy(await pay(await offer())))).toMatchObject({ state: "accepted" });
    expect(logged.filter((line) => line.includes("Asking for the grade again"))).toHaveLength(2);
    expect(await spent()).toBe("250000");
  });

  it("is paid for with a new payment when BrainChain refused the first", async () => {
    const options: MockOptions = { origin: ORIGIN, ...LANE, price: 250_000n, contract: CONTRACT, refuse: "The balance is below the price." };
    const brainchain = mockBrainChain(options);
    const { buy, offer, settled, spent } = await setup({ brainchain });
    const bought = await buy(await pay(await offer()));
    await vi.waitFor(() => expect(brainchain.payments.length).toBeGreaterThan(1));
    delete options.refuse;
    expect(await settled(bought)).toMatchObject({ state: "accepted" });
    expect(brainchain.paid).toHaveLength(1);
    expect(await spent()).toBe("250000");
  });

  it("is given up once the windows have closed", async () => {
    const { buy, offer, settled } = await setup({ mock: { unjudged: () => ({ status: 503, body: { error: "The agreement could not be read just now." } }) } });
    const bought = await buy(await pay(await offer()));
    expect(bought.status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 9 * 3_600_000 });
    expect(await settled(bought)).toMatchObject({ state: "failed", reason: expect.stringMatching(/could not be read just now/) });
  });

  it("is read for nothing when the buyer's own grade already decided the payment", async () => {
    const brainchain = mockBrainChain({ origin: ORIGIN, ...LANE, price: 250_000n, contract: CONTRACT, unjudged: () => ({ status: 409, body: { error: "A grade already settles this payment.", grade: `0x${"ab".repeat(32)}`, status: `${ORIGIN}/x402/grades/0x${"ab".repeat(32)}` } }) });
    brainchain.grades.set(`0x${"ab".repeat(32)}`, { n: 4_700, polls: 0, grade: { passProbability: 0.9 }, payer: buyer.address });
    const { buy, offer, settled, spent } = await setup({ brainchain });
    expect(await settled(await buy(await pay(await offer())))).toMatchObject({ state: "accepted", judged: [{ decision: `${ORIGIN}/decision?id=4700` }] });
    expect(brainchain.paid).toHaveLength(0);
    expect(await spent()).toBe("0");
  });
});
