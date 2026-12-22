import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { keccak256, toBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import { resolveConfig } from "./config.js";
import { hashOf, infoOf, nonceOf, saltOf } from "./escrow.js";
import { createLimits } from "./limits.js";
import { orderIdOf } from "./payments.js";
import { createHolds } from "./reclaim.js";
import { createSellers, type SellerRequest } from "./sellers.js";
import { callTool, PAY_SELLER_NAME, sellerPurchase, type Desk } from "./tools.js";
import { publicTarget } from "./watch/net.js";

// Anvil's second default account: a public test key that holds nothing anywhere.
const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const CONTRACT = "0x1111111111111111111111111111111111111111";
const SELLER = "0x2222222222222222222222222222222222222222";
const TASK: Hex = `0x${"ab".repeat(24)}`;
const DAY = 86_400;
const terms = { brief: "Explain in two paragraphs what a Merkle proof shows." };
const request: SellerRequest = { url: "https://seller.example/work", request: { topic: "merkle" }, terms, maxPrice: 1_000_000n };

/** The fixed fields BrainChain's terms route gives for Base. */
const judged = {
  name: "USD Coin",
  version: "2",
  authCaptureEscrow: "0xf96815976523E00e65Be8f34cA5e64b4f41EB19c",
  captureAuthorizer: CONTRACT,
  operatorType: "custom",
  paymentFlow: "escrow",
  captureMode: "deferred",
  feeRecipient: "0x0000000000000000000000000000000000000000",
  minFeeBps: 0,
  maxFeeBps: 0,
  assetTransferMethod: "eip3009",
  barBps: 7_000,
  task: TASK,
};

interface Signed {
  accepted: Parameters<typeof infoOf>[0]["accepted"];
  payload: { salt: Hex; authorization: { value: string; from: string; nonce: Hex } };
}

function setup({ offer = {}, extra = {}, desk, paid = () => new Response("A Merkle proof shows membership."), env = {}, unsaved = false, asked, reachable = async () => {} }: {
  offer?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  desk?: () => Response;
  paid?: (signed: Signed) => Response | Promise<Response>;
  env?: Record<string, string>;
  unsaved?: boolean;
  asked?: () => Response;
  reachable?: (host: string) => Promise<unknown>;
} = {}) {
  const folder = mkdtempSync(join(tmpdir(), "brainchain-sellers-"));
  if (unsaved) writeFileSync(join(folder, "file"), "");
  const config = resolveConfig({ BRAINCHAIN_ESCROW_CONTRACT: CONTRACT, BRAINCHAIN_STATE_DIR: unsaved ? join(folder, "file") : folder, ...env });
  const close = Math.floor(Date.now() / 1000) + 8 * 3_600;
  const calls: { url: string; method: string; body: unknown }[] = [];
  const signed: Signed[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const sent = new Request(input, init);
    const body = sent.method === "POST" ? await sent.json() : undefined;
    calls.push({ url: sent.url, method: sent.method, body });
    expect(init?.redirect).toBe("error");
    if (sent.url === `${config.desk}/x402/grades/terms`) return desk?.() ?? Response.json({ task: TASK, accepts: [{ scheme: "auth-capture", network: "eip155:4663", extra: {} }, { scheme: "auth-capture", network: config.network, asset: config.asset, extra: judged }] });
    const header = sent.headers.get("payment-signature");
    if (header) {
      signed.push(JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Signed);
      return paid(signed.at(-1)!);
    }
    if (asked) return asked();
    const accept = { scheme: "auth-capture", network: config.network, asset: config.asset, amount: "500000", payTo: SELLER, maxTimeoutSeconds: 300, ...offer, extra: { ...judged, windowsClose: close, captureDeadline: close + DAY, refundDeadline: close + DAY, ...extra } };
    const challenge = { x402Version: 2, resource: { url: sent.url }, accepts: [{ ...accept, scheme: "exact" }, accept] };
    return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(challenge)).toString("base64") } });
  });
  const limits = createLimits(config, () => signer);
  const holds = createHolds(config, () => signer);
  const { pay } = createSellers({ config, signer: () => signer, limits, holds, fetch: fetchImpl as typeof fetch, reachable, timeoutMs: 5_000 });
  return { pay, calls, signed, limits, config, close, holds };
}

describe("paying another seller", () => {
  it("signs BrainChain's task for the buyer's own terms into the payment, and returns what the seller delivered", async () => {
    const { pay, calls, signed, limits, config, close, holds } = setup();
    const reply = (await pay(request)) as Record<string, unknown>;
    expect(calls).toEqual([
      { url: `${config.desk}/x402/grades/terms`, method: "POST", body: terms },
      { url: request.url, method: "POST", body: { topic: "merkle" } },
      { url: request.url, method: "POST", body: { topic: "merkle" } },
    ]);
    const [payment] = signed as [Signed];
    expect(BigInt(payment.payload.salt)).toBe(saltOf({ task: TASK, barBps: 7_000, windowsClose: close }));
    expect(payment.payload.authorization).toMatchObject({ value: "500000", from: signer.address });
    const info = infoOf(payment)!;
    expect(info).toMatchObject({ operator: CONTRACT, receiver: SELLER, maxAmount: 500_000n, authorizationExpiry: close + DAY, minFeeBps: 0, maxFeeBps: 0 });
    const order = orderIdOf(payment);
    expect(reply).toMatchObject({
      order,
      seller: SELLER,
      price: "0.5 USDC",
      escrow: { contract: CONTRACT, barBps: 7_000, captureDeadline: new Date((close + DAY) * 1000).toISOString(), paymentInfoHash: hashOf(info, 8453) },
      deliveryText: "A Merkle proof shows membership.",
      deliveryHash: keccak256(toBytes("A Merkle proof shows membership.")),
    });
    expect(reply).not.toHaveProperty("possiblyCharged");
    expect(limits.spent()).toBe(500_000n);
    // What brainchain_reclaim needs is on disk before the seller could act on the payment.
    expect((await createHolds(config, () => signer).find(order))?.info).toEqual(info);
    expect((await holds.find(order))?.network).toBe(config.network);
  });

  it("asks with a GET when there is nothing to send", async () => {
    const { pay, calls } = setup();
    await pay({ url: request.url, terms, maxPrice: 1_000_000n });
    expect(calls.slice(1).map(({ method }) => method)).toEqual(["GET", "GET"]);
  });

  it("signs a refund deadline later than the capture deadline as the seller gave it", async () => {
    const later = Math.floor(Date.now() / 1000) + 30 * DAY;
    const { pay, signed } = setup({ extra: { refundDeadline: later } });
    const { escrow } = (await pay(request)) as { escrow: { paymentInfoHash: Hex } };
    expect(infoOf(signed[0]!)!.refundExpiry).toBe(later);
    // The escrow takes the payment only under the hash the buyer signed.
    expect(signed[0]!.payload.authorization.nonce).toBe(nonceOf(infoOf(signed[0]!)!, 8453));
    expect(escrow.paymentInfoHash).toBe(hashOf(infoOf(signed[0]!)!, 8453));
  });

  const now = Math.floor(Date.now() / 1000);
  const REFUSED: [string, Parameters<typeof setup>[0], string][] = [
    ["another task", { extra: { task: `0x${"cd".repeat(24)}` } }, "The seller's offer names another task than BrainChain gives for this brief"],
    ["another contract", { extra: { captureAuthorizer: SELLER } }, "The seller's offer has captureAuthorizer as"],
    ["a lower bar", { extra: { barBps: 1 } }, "The seller's offer has barBps as 1, and BrainChain's terms have 7000."],
    ["a fee", { extra: { maxFeeBps: 9_000 } }, "The seller's offer has maxFeeBps as 9000"],
    ["no close", { extra: { windowsClose: undefined } }, "did not state when its windows close"],
    ["closed windows", { extra: { windowsClose: now - 1 } }, "windows that have already closed"],
    ["an early capture deadline", { extra: { captureDeadline: now + 8 * 3_600 + 60 } }, "at least a day after its windows close"],
    ["a refund deadline before the capture deadline", { extra: { refundDeadline: now + DAY } }, "a refund deadline no earlier than that"],
    ["a hold of months", { extra: { captureDeadline: now + 60 * DAY, refundDeadline: now + 60 * DAY } }, "lets a payment wait at most 15 days"],
    ["a price above maxPrice", { offer: { amount: "1000001" } }, "The seller asks 1.000001 USDC, and this call pays at most 1"],
    ["no price", { offer: { amount: "0" } }, "names no price"],
    ["no payee", { offer: { payTo: "seller.eth" } }, "names no address to be paid at"],
    ["a long authorization", { offer: { maxTimeoutSeconds: 601 } }, "lasts longer than this server signs"],
    ["another token", { offer: { asset: SELLER } }, "offers no payment in USDC on Base that waits in escrow"],
    ["another chain", { offer: { network: "eip155:1" } }, "offers no payment in USDC on Base that waits in escrow"],
    ["a desk that names another contract", { desk: () => Response.json({ accepts: [{ scheme: "auth-capture", network: "eip155:8453", extra: { ...judged, captureAuthorizer: SELLER } }] }), extra: { captureAuthorizer: SELLER } }, `this server pays only into escrow held by ${CONTRACT}`],
    ["a desk that does not judge sellers", { desk: () => new Response("", { status: 404 }) }, "BrainChain does not judge payments to other sellers yet"],
    ["terms the desk refuses", { desk: () => Response.json({ error: "brief is too vague" }, { status: 400 }) }, "BrainChain gave no terms for this work: brief is too vague."],
    ["a desk on other chains only", { desk: () => Response.json({ accepts: [] }) }, "BrainChain does not judge payments on Base."],
    ["a seller that asks for nothing", { asked: () => new Response("free") }, "answered 200 without asking for a payment"],
    ["a payment request that cannot be read", { asked: () => new Response("{}", { status: 402 }) }, "could not be read"],
    ["a full budget", { env: { BRAINCHAIN_BUDGET_UNITS: "400000", BRAINCHAIN_MAX_PRICE_UNITS: "400000" }, offer: { amount: "400001" } }, "this call pays at most 0.4"],
    ["terms that cannot be saved", { unsaved: true }, "could not be saved"],
  ];
  it.each(REFUSED)("sends no payment for %s", async (_, given, why) => {
    const { pay, signed, limits } = setup(given);
    await expect(pay(request)).rejects.toThrow(why);
    await expect(pay(request)).rejects.toThrow("Nothing was charged.");
    expect(signed).toEqual([]);
    expect(limits.spent()).toBe(0n);
  });

  it("pays no more than maxPrice under a higher limit of the server's", async () => {
    const { pay, signed } = setup();
    await expect(pay({ ...request, maxPrice: 499_999n })).rejects.toThrow("The seller asks 0.5 USDC, and this call pays at most 0.499999");
    expect(signed).toEqual([]);
  });

  it("stops at the budget and the daily limit", async () => {
    const { pay, signed } = setup({ env: { BRAINCHAIN_BUDGET_UNITS: "700000", BRAINCHAIN_MAX_PRICE_UNITS: "700000" } });
    await pay(request);
    await expect(pay({ ...request, request: { topic: "other" } })).rejects.toThrow("budget (BRAINCHAIN_BUDGET_UNITS)");
    const daily = setup({ env: { BRAINCHAIN_DAILY_UNITS: "700000", BRAINCHAIN_MAX_PRICE_UNITS: "700000" } });
    await daily.pay(request);
    await expect(daily.pay({ ...request, request: { topic: "other" } })).rejects.toThrow("daily limit (BRAINCHAIN_DAILY_UNITS)");
    expect([signed.length, daily.signed.length]).toEqual([1, 1]);
  });

  it.each<[string, () => Response | Promise<Response>, string]>([
    ["refuses it", () => new Response("no", { status: 402 }), "The seller answered 402 to the payment."],
    ["fails", () => new Response("", { status: 500 }), "The seller answered 500 to the payment."],
    ["drops the line", () => Promise.reject(new Error("socket hang up")), "The seller did not finish answering the payment (socket hang up)."],
  ])("keeps a signed payment counted when the seller %s, since it can still be used", async (_, paid, why) => {
    const { pay, limits, holds } = setup({ paid });
    const reply = (await pay(request)) as { order: string; error: string };
    expect(reply).toMatchObject({ possiblyCharged: true, price: "0.5 USDC", error: expect.stringContaining(why) });
    expect(reply.error).toContain("brainchain_reclaim");
    expect(limits.spent()).toBe(500_000n);
    expect(await holds.find(reply.order)).toBeDefined();
  });

  it("pays once for the same purchase, and tries again after one that was not paid", async () => {
    const { pay, signed } = setup();
    const [first, second] = (await Promise.all([pay(request), pay(request)])) as { order: string }[];
    expect(second).toEqual({ ...first, duplicate: true });
    expect(signed).toHaveLength(1);
    let up = false;
    const flaky = setup({ desk: () => (up ? Response.json({ accepts: [{ scheme: "auth-capture", network: "eip155:8453", extra: judged }] }) : new Response("", { status: 503 })) });
    await expect(flaky.pay(request)).rejects.toThrow("it answered 503.");
    up = true;
    expect(await flaky.pay(request)).not.toHaveProperty("duplicate");
  });

  it("signs nothing once cancelled", async () => {
    const { pay, signed, limits } = setup();
    await expect(pay(request, AbortSignal.abort())).rejects.toThrow("Nothing was charged.");
    expect([signed.length, limits.spent()]).toEqual([0, 0n]);
    const cancel = new AbortController();
    const late = setup({ asked: () => { cancel.abort(); return new Response(JSON.stringify({}), { status: 402 }); } });
    await expect(late.pay(request, cancel.signal)).rejects.toThrow("Nothing was charged.");
    expect(late.signed).toEqual([]);
  });

  it("reaches public https hosts only", async () => {
    for (const url of ["http://seller.example/work", "https://localhost/work", "https://10.0.0.8/work", "https://user:pass@seller.example/work", "seller"]) {
      const { pay, calls } = setup();
      await expect(pay({ ...request, url })).rejects.toThrow("Nothing was charged.");
      expect(calls).toEqual([]);
    }
    const inside = setup({ reachable: (host) => publicTarget(host, async () => [{ address: "192.168.1.4", family: 4 }]) });
    await expect(inside.pay(request)).rejects.toThrow("seller.example resolves to a private, loopback or reserved address. Nothing was charged.");
    expect(inside.calls).toEqual([]);
  });

  it("cuts a delivery no tool reply can carry, and names no hash for one it did not read whole", async () => {
    const long = "a".repeat(30_000);
    expect(await setup({ paid: () => new Response(long) }).pay(request)).toMatchObject({ deliveryCut: true, deliveryHash: keccak256(toBytes(long)), deliveryText: long.slice(0, 20_000) });
    const whole = await setup({ paid: () => new Response("a".repeat((1 << 20) + 1)) }).pay(request);
    expect(whole).toMatchObject({ deliveryCut: true });
    expect(whole).not.toHaveProperty("deliveryHash");
  });

  it("asks and signs nothing where BrainChain has no escrow contract", async () => {
    const { pay, calls } = setup({ env: { BRAINCHAIN_ESCROW_CONTRACT: "" } });
    await expect(pay(request)).rejects.toThrow("BrainChain has no escrow contract on Base yet, so it cannot judge a payment to another seller there. Nothing was charged.");
    expect(calls).toEqual([]);
  });
});

describe("brainchain_pay_seller", () => {
  const given = { url: "https://seller.example/work", maxPrice: "0.5", brief: " Explain it. " };

  it("takes the seller's terms as they are and the price in the token", () => {
    expect(sellerPurchase(given)).toEqual({ url: given.url, terms: { brief: "Explain it." }, maxPrice: 500_000n });
    const all = { title: "Merkle", levels: ["Clear", "Usable", "Wrong"], pass: 1, checks: { language: "python", code: "assert True" }, schema: { type: "object" } };
    expect(sellerPurchase({ ...given, ...all, request: { a: 1 } })).toEqual({ url: given.url, request: { a: 1 }, terms: { brief: "Explain it.", ...all }, maxPrice: 500_000n });
  });

  it.each([
    [{ maxPrice: "0" }, "maxPrice is an amount above zero"],
    [{ maxPrice: "0.0000001" }, "maxPrice is an amount above zero"],
    [{ maxPrice: undefined }, "maxPrice is required."],
    [{ url: undefined }, "url is required."],
    [{ request: [1] }, "request must be an object, not an array."],
    [{ schema: "{}" }, "schema must be an object, not a string."],
    [{ pass: 0 }, "pass needs levels"],
    [{ price: "1" }, "Unknown field: price."],
    [{ brief: `use ghp_${"a".repeat(36)}` }, "brief contains a GitHub token"],
    [{ checks: { language: "python", code: `k = "ghp_${"a".repeat(36)}"` } }, "checks contains a GitHub token"],
  ])("refuses %o", (change, why) => {
    expect(() => sellerPurchase({ ...given, ...change })).toThrow(why);
  });

  it("returns the delivery as its own text, as written", async () => {
    const pay = vi.fn(async () => ({ order: TASK, next: "n", deliveryText: 'He said "yes"\n' }));
    const result = await callTool({} as Desk, PAY_SELLER_NAME, given, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { pay });
    expect(result.isError).toBe(false);
    expect(result.content.map((c) => (c as { text: string }).text)).toEqual([JSON.stringify({ order: TASK, next: "n" }, null, 2), 'He said "yes"\n']);
    expect(pay).toHaveBeenCalledExactlyOnceWith(sellerPurchase(given), undefined);
  });
});
