import { appendFileSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import { resolveConfig } from "./config.js";
import { hashOf, type PaymentInfo } from "./escrow.js";
import { createHolds, createReclaims, readInfo, type EscrowChain, type Holds } from "./reclaim.js";

// Anvil's second default account: a public test key that holds nothing anywhere.
const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const config = resolveConfig({ BRAINCHAIN_PAY_ON: "base" });
const ORDER: Hex = `0x${"11".repeat(32)}`;
const STAGE: Hex = `0x${"22".repeat(32)}`;
const TX: Hex = `0x${"cc".repeat(32)}`;
const DEADLINE = Date.parse("2026-12-24T12:00:00.000Z") / 1000;
const info: PaymentInfo = {
  operator: "0x1111111111111111111111111111111111111111",
  payer: account.address,
  receiver: "0x97D558417c3D61f1074422AD843e1Db1E565b952",
  token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  maxAmount: 3_000_000n,
  preApprovalExpiry: DEADLINE - 200_000,
  authorizationExpiry: DEADLINE,
  refundExpiry: DEADLINE,
  minFeeBps: 100,
  maxFeeBps: 100,
  feeReceiver: "0x2222222222222222222222222222222222222222",
  salt: 2n ** 200n + 7n,
};
/** The terms as the desk's order view carries them. */
const sent = { ...info, maxAmount: "3000000", salt: toHex(info.salt, { size: 32 }) };
const folder = () => mkdtempSync(join(tmpdir(), "brainchain-escrow-"));

function setup({ state = { collected: true, held: 3_000_000n, refundable: 0n }, now = DEADLINE, kept = { network: config.network, orders: [ORDER], info }, view, unconfirmed }: {
  state?: { collected: boolean; held: bigint; refundable: bigint };
  now?: number;
  kept?: Awaited<ReturnType<Holds["find"]>> | null;
  view?: unknown;
  unconfirmed?: string;
} = {}) {
  let at = state;
  const chain = {
    now: vi.fn(async () => now),
    state: vi.fn(async (_hash: Hex) => at),
    reclaim: vi.fn(async (_info: PaymentInfo) => {
      if (unconfirmed) return { tx: TX, unconfirmed };
      at = { ...at, held: 0n };
      return { tx: TX };
    }),
  } satisfies EscrowChain;
  const desk = vi.fn(async () => {
    if (view instanceof Error) throw view;
    return view;
  });
  const { reclaim } = createReclaims({ config, signer: () => account, holds: { keep: async () => {}, find: async () => kept ?? undefined }, view: desk, connect: () => chain });
  return { reclaim, chain, desk };
}

describe("taking a payment back", () => {
  it("returns what the escrow holds once the deadline has come, from this machine's record, without asking the desk", async () => {
    const { reclaim, chain, desk } = setup();
    expect(await reclaim(ORDER)).toEqual({
      order: ORDER,
      escrow: "0xf96815976523E00e65Be8f34cA5e64b4f41EB19c",
      paymentInfoHash: hashOf(info, 8453),
      captureDeadline: "2026-12-24T12:00:00.000Z",
      state: "reclaimed",
      held: "0 USDC",
      reclaimed: "3 USDC",
      tx: TX,
      done: true,
      next: `The escrow on Base returned 3 USDC to this wallet in ${TX}.`,
    });
    expect(chain.state).toHaveBeenCalledWith(hashOf(info, 8453));
    expect(chain.reclaim).toHaveBeenCalledExactlyOnceWith(info);
    expect(desk).not.toHaveBeenCalled();
  });

  it("sends nothing a second before the deadline, and says when to call again", async () => {
    const { reclaim, chain } = setup({ now: DEADLINE - 1 });
    expect(await reclaim(ORDER)).toMatchObject({ state: "held", held: "3 USDC", done: false, retryAfterSeconds: 1, next: expect.stringContaining("until 2026-12-24T12:00:00.000Z") });
    expect(chain.reclaim).not.toHaveBeenCalled();
  });

  it("names the seller that was paid when it is not BrainChain", async () => {
    const seller = "0x3333333333333333333333333333333333333333";
    const captured = { collected: true, held: 0n, refundable: 3_000_000n };
    const paid = setup({ state: captured, kept: { network: config.network, orders: [ORDER], info: { ...info, receiver: seller } } });
    expect(await paid.reclaim(ORDER)).toMatchObject({ state: "captured", next: expect.stringContaining(`released 3 USDC to the seller ${seller},`) });
    expect(await setup({ state: captured }).reclaim(ORDER)).toMatchObject({ next: expect.stringContaining("released 3 USDC to it,") });
  });

  it("sends one transaction for two calls at once", async () => {
    const { reclaim, chain } = setup();
    const [first, second] = await Promise.all([reclaim(ORDER), reclaim(ORDER)]);
    expect(first).toMatchObject({ state: "reclaimed" });
    expect(second).toMatchObject({ state: "returned", done: true });
    expect(chain.reclaim).toHaveBeenCalledOnce();
  });

  it.each([
    ["captured", { collected: true, held: 0n, refundable: 2_000_000n }, DEADLINE, true, "the escrow released 2 USDC to it"],
    ["returned", { collected: true, held: 0n, refundable: 0n }, DEADLINE, true, "it already went back to this wallet"],
    ["not-held", { collected: false, held: 0n, refundable: 0n }, DEADLINE, true, "nothing was or will be charged"],
    ["not-held", { collected: false, held: 0n, refundable: 0n }, info.preApprovalExpiry, false, "can still be used until"],
  ] as const)("sends nothing for a payment that reads %s", async (state, at, now, done, next) => {
    const { reclaim, chain } = setup({ state: at, now });
    expect(await reclaim(ORDER)).toMatchObject({ state, done, held: "0 USDC", next: expect.stringContaining(next) });
    expect(chain.reclaim).not.toHaveBeenCalled();
  });

  it("covers a whole staged job, whichever of its ids it is given", async () => {
    const { reclaim } = setup({ kept: { network: config.network, orders: [ORDER, STAGE], info }, state: { collected: true, held: 1_000_000n, refundable: 2_000_000n } });
    expect(await reclaim(STAGE)).toMatchObject({ order: STAGE, reclaimed: "1 USDC", next: expect.stringContaining("One payment holds the whole job") });
  });

  it("does not say the payment came back while its transaction is unconfirmed", async () => {
    const { reclaim } = setup({ unconfirmed: "it has not confirmed yet" });
    const reply = (await reclaim(ORDER)) as Record<string, unknown>;
    expect(reply).toMatchObject({ state: "reclaiming", held: "3 USDC", tx: TX, done: false, retryAfterSeconds: 60 });
    expect(reply).not.toHaveProperty("reclaimed");
  });

  it("sends nothing once the call is cancelled, and takes the next call", async () => {
    const { reclaim, chain } = setup();
    await expect(reclaim(ORDER, AbortSignal.abort())).rejects.toThrow("cancelled before anything was sent");
    expect(chain.reclaim).not.toHaveBeenCalled();
    expect(await reclaim(ORDER)).toMatchObject({ state: "reclaimed" });
  });

  it("refuses a payment on another chain or by another wallet, before it reads the chain", async () => {
    const elsewhere = setup({ kept: { network: "eip155:4663", orders: [ORDER], info } });
    await expect(elsewhere.reclaim(ORDER)).rejects.toThrow("in escrow on Robinhood Chain, and this server pays on Base");
    const other = setup({ kept: { network: config.network, orders: [ORDER], info: { ...info, payer: info.receiver } } });
    await expect(other.reclaim(ORDER)).rejects.toThrow(`This order was paid by ${info.receiver}`);
    for (const { chain } of [elsewhere, other]) expect(chain.state).not.toHaveBeenCalled();
  });

  it("takes the terms from the desk for an order this machine has no record of", async () => {
    const { reclaim, chain } = setup({ kept: null, view: { network: config.network, state: "reclaimable", escrow: { paymentInfo: sent } } });
    expect(await reclaim(ORDER)).toMatchObject({ state: "reclaimed" });
    expect(chain.reclaim).toHaveBeenCalledExactlyOnceWith(info);
  });

  it.each([
    [{ order: ORDER, error: "Could not reach the desk (fetch failed)." }, "no record of this order's payment, and the desk did not give it: Could not reach the desk (fetch failed). Nothing was sent."],
    [{ order: ORDER, state: "deleted" }, "the desk has deleted the order's data. Nothing was sent."],
    [{ order: ORDER, state: "paid-out", network: config.network }, "This order was not paid into escrow"],
    [new Error("The desk has no order with this id."), "The desk has no order with this id."],
  ])("says why an order with no record cannot be taken back: %j", async (view, why) => {
    const { reclaim, chain } = setup({ kept: null, view });
    await expect(reclaim(ORDER)).rejects.toThrow(why);
    expect(chain.reclaim).not.toHaveBeenCalled();
  });
});

describe("the record of payments in escrow", () => {
  const held = { network: config.network, orders: [ORDER, STAGE], info };

  it("outlives the server that signed, in a file only this account can read, one per network and wallet", async () => {
    const stateDir = join(folder(), "new");
    const where = { name: "mainnet", stateDir } as const;
    await createHolds(where, () => account).keep(held);
    const file = join(stateDir, `escrow-mainnet-${account.address.toLowerCase()}.jsonl`);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
    const later = createHolds(where, () => account);
    expect(await later.find(ORDER)).toEqual(held);
    expect(await later.find(STAGE.toUpperCase().replace("0X", "0x"))).toEqual(held);
    expect(await later.find(TX)).toBeUndefined();
    expect(await createHolds({ name: "testnet", stateDir }, () => account).find(ORDER)).toBeUndefined();
  });

  it("keeps every payment, and reads past a line that a crash cut short", async () => {
    const where = { name: "mainnet", stateDir: folder() } as const;
    const file = join(where.stateDir, `escrow-mainnet-${account.address.toLowerCase()}.jsonl`);
    await createHolds(where, () => account).keep(held);
    appendFileSync(file, 'null\n{"network":"eip155:8453","orders":["0x33');
    await createHolds(where, () => account).keep({ ...held, orders: [TX] });
    const later = createHolds(where, () => account);
    expect(await later.find(ORDER)).toEqual(held);
    expect(await later.find(TX)).toMatchObject({ orders: [TX] });
  });

  it("still finds this run's payments when the folder cannot be written", async () => {
    const blocked = join(folder(), "file");
    writeFileSync(blocked, "");
    const holds = createHolds({ name: "mainnet", stateDir: blocked }, () => account);
    await expect(holds.keep(held)).rejects.toThrow();
    expect(await holds.find(STAGE)).toEqual(held);
  });

  it("reads terms only when every one is there and fits the escrow's own types", () => {
    expect(readInfo(sent)).toEqual(info);
    for (const bad of [undefined, null, {}, { ...sent, payer: "0x12" }, { ...sent, maxAmount: "-1" }, { ...sent, maxAmount: (2n ** 120n).toString() }, { ...sent, salt: undefined }, { ...sent, authorizationExpiry: 1.5 }, { ...sent, minFeeBps: 65_536 }]) {
      expect(readInfo(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });
});
