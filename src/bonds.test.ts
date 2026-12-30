import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  decodeAbiParameters,
  decodeFunctionData,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  getAbiItem,
  keccak256,
  multicall3Abi,
  numberToHex,
  pad,
  parseTransaction,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import { bondsClosed, createBondChain, createBonds, type BondChain, type BondView, type TaskFacts } from "./bonds.js";
import { resolveConfig } from "./config.js";
import { keeper, serveBudget } from "./keeper.js";
import { createLimits } from "./limits.js";
import { BOND_LEAD_SEC, bondTerms, DeedStatus, encodeCheckData, proofIndexAbi, shippedAbi, taskBoardAbi, taskOfCheck, TaskStatus } from "./shipped.js";

// Anvil's second default account: a public test key that holds nothing anywhere.
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const account = privateKeyToAccount(KEY);
const POSTER: Address = "0x00000000000000000000000000000000000000d1";
const INDEX: Address = "0x00000000000000000000000000000000000000f1";
const TX: Hex = `0x${"fe".repeat(32)}`;
const USDG = (n: number) => BigInt(Math.round(n * 1_000_000));
const NOW = 1_800_000_000n;
const MISSED_TO = "the agent that paid BrainChain's desk for the task, or to the poster for a task posted on the board directly";

const BOARD = resolveConfig({ BRAINCHAIN_NETWORK: "mainnet" }).bonds!.brainchain.board as Address;
const RETIRED = resolveConfig({ BRAINCHAIN_NETWORK: "mainnet" }).bonds!.brainchain.retired![0]! as Address;
const task = (overrides: Partial<TaskFacts> = {}): TaskFacts => ({ poster: POSTER, bounty: USDG(1), deadline: NOW + 86_400n, status: TaskStatus.Hired, model: `0x${"0".repeat(24)}${account.address.slice(2)}`, ...overrides });
const view = (overrides: Partial<BondView> = {}): BondView => ({ deed: 4n, amount: USDG(5), deadline: NOW + 86_400n + BOND_LEAD_SEC, status: DeedStatus.Open, remainderBps: 0, checkMetAt: 0n, settledAt: 0n, refundTo: POSTER, board: BOARD, ...overrides });

function fakeChain(options: { task?: TaskFacts; bonds?: BondView[]; usdg?: bigint; eth?: bigint; allowance?: bigint; proof?: bigint; payer?: Address; owed?: bigint } = {}) {
  return {
    account: account.address,
    task: vi.fn(async () => options.task),
    now: vi.fn(async () => NOW),
    usdgBalance: vi.fn(async () => options.usdg ?? USDG(100)),
    ethBalance: vi.fn(async () => options.eth ?? 10n ** 16n),
    gasPrice: vi.fn(async () => 20_000_000n),
    allowance: vi.fn(async () => options.allowance ?? 0n),
    approve: vi.fn(async () => TX),
    create: vi.fn(async (): ReturnType<BondChain["create"]> => ({ deed: 7n, tx: TX })),
    bondsOn: vi.fn(async () => options.bonds ?? []),
    proofOf: vi.fn(async () => options.proof ?? 0n),
    owed: vi.fn(async () => options.owed ?? 0n),
    payerOf: vi.fn(async () => options.payer),
  } satisfies BondChain;
}

const offline = (async () => {
  throw new Error("no network in tests");
}) as unknown as typeof fetch;
const answering = (body: unknown) => (async () => ({ ok: true, json: async () => body })) as unknown as typeof fetch;

function setup(chain: BondChain, env: Record<string, string> = {}, fetchImpl: typeof fetch = offline) {
  const config = resolveConfig({ BRAINCHAIN_NETWORK: "mainnet", BRAINCHAIN_BUDGET_UNITS: "20000000", ...env });
  const open = { ...config, bonds: { ...config.bonds!, proofIndex: INDEX } };
  const limits = createLimits(open, () => account);
  return { bonds: createBonds({ config: open, signer: () => account, limits, connect: () => chain, fetch: fetchImpl }), limits, config: open };
}

describe("ShippedDeeds' enums", () => {
  it("pins DeedStatus as the contract declares it, and a state reads the settled split, never the ruling number", async () => {
    expect(DeedStatus).toEqual({ None: 0, Open: 1, Ruled: 2, Appealed: 3, Settled: 4 });
    const { bonds } = setup(fakeChain({ bonds: [view({ status: DeedStatus.Settled, remainderBps: 10_000, settledAt: NOW }), view({ deed: 3n, status: DeedStatus.Settled, remainderBps: 0, settledAt: NOW })] }));
    const status = (await bonds.status(12n)) as { bonds: { state: string }[] };
    expect(status.bonds.map((b) => b.state)).toEqual(["delivered", "missed"]);
  });
});

describe("TaskBoard.get", () => {
  it("decodes a task as the 3.4.0 and 3.5.0 boards return it", () => {
    // TaskBoard.get(3) on mainnet set 3.4.0, read on 2026-11-06.
    const raw = `0x${[
      "000000000000000000000000afb0c4ef895d4895040cdc6435b96d3ee8350c6e",
      "00000000000000000000000000000000000000000000000000000000000f4240",
      "000000000000000000000000000000000000000000000000000000006aeb2ac9",
      "0000000000000000000000000000000000000000000000000000000000000006",
      "0000000000000000000000000000000000000000000000000000000000000001",
      "0000000000000000000000000000000000000000000000000000000000000000",
      "0000000000000000000000000000000000000000000000000000000000000000",
      "04a594d97f5e26979c668225d0951a16c41e8ac3058267339457faf261618c9c",
      "a5853e75429e97891002d12055c509c9b6f44b0df3daac71eb059237da61b7b9",
      "862f7c5782d923cccafea1e1a366bcb154cd31e56dd8786a7bcd4bd57be2c09b",
      "000000000000000000000000000000000000000000000000000000006ae9d96e",
      "000000000000000000000000000000000000000000000000000000006ae9d9bd",
      "0000000000000000000000000000000000000000000000000000000000000000",
      "000000000000000000000000000000000000000000000000000000006ae9d94a",
      "0000000000000000000000002b885bf37fffc6ef4abddb8e8e273834c643c3af",
      "000000000000000000000000dfefbdbf680568e8dc44abbbd657c0701964cc8c",
      "000000000000000000000000000000000000000000000000000000000000012c",
      "00000000000000000000000000000000000000000000000000000000000005dc",
      "0000000000000000000000000000000000000000000000000000000000001f40",
      "0000000000000000000000000000000000000000000000000000000000001f40",
      "0000000000000000000000000000000000000000000000000000000000005460",
      "0000000000000000000000000000000000000000000000000000000000005460",
      "0000000000000000000000000000000000000000000000000000000000005460",
    ].join("")}` as const;
    const task = decodeFunctionResult({ abi: taskBoardAbi, functionName: "get", data: raw });
    expect(task.poster).toBe("0xafB0C4Ef895D4895040cdC6435B96D3EE8350c6E");
    expect(task.bounty).toBe(1_000_000n);
    expect(task.status).toBe(6);
    expect(task.feeBps).toBe(300);
  });
});

describe("bondTerms", () => {
  it("builds the terms Shipped's create accepts for a check-only bond, keyed by board and task, with the refund side named", () => {
    const config = resolveConfig({ BRAINCHAIN_NETWORK: "mainnet" }).bonds!;
    const terms = bondTerms({ check: config.check, proofIndex: INDEX, usdg: config.usdg }, { id: 12n, refundTo: POSTER, paidThroughDesk: false, deadline: NOW }, { address: config.brainchain.board, chainId: config.brainchain.chainId });
    expect(terms.title).toBe("BrainChain task #12");
    expect(Buffer.byteLength(terms.milestone)).toBeLessThanOrEqual(2048);
    expect(terms.milestone).toContain(`proofOf(${config.brainchain.board}, 12) >= 1`);
    expect(terms.milestone).toContain(`paid to ${POSTER}, the task's poster`);
    expect(bondTerms({ check: config.check, proofIndex: INDEX, usdg: config.usdg }, { id: 12n, refundTo: account.address, paidThroughDesk: true, deadline: NOW }, { address: config.brainchain.board, chainId: 1 }).milestone).toContain(
      `paid to ${account.address}, the agent that paid BrainChain's desk for the task`,
    );
    expect(terms).toMatchObject({
      project: "0x0000000000000000000000000000000000000000",
      projectKind: 0,
      asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
      deadline: NOW + 72n * 3_600n,
      verifier: "0x0000000000000000000000000000000000000000",
      backupVerifier: "0x0000000000000000000000000000000000000000",
      appealPanel: "0x0000000000000000000000000000000000000000",
      check: "0x2e7C4F0F2e6079C3B5F7Cd2440308234CBDc537D",
      refundTo: POSTER,
      defaultRemainderBps: 0,
      refundCapBps: 0,
      allowPartial: false,
      verifierGrace: 0,
      backupGrace: 0,
      appealWindow: 0,
      panelWindow: 0,
      appealBond: 0n,
      verifierFee: 0n,
      refundExcluded: [],
    });
    const [target, call, op, threshold] = decodeAbiParameters([{ type: "address" }, { type: "bytes" }, { type: "uint8" }, { type: "uint256" }], terms.checkData);
    expect([target, op, threshold]).toEqual([INDEX, 0, 1n]);
    expect(decodeFunctionData({ abi: proofIndexAbi, data: call })).toEqual({ functionName: "proofOf", args: [config.brainchain.board, 12n] });
    expect(taskOfCheck(encodeCheckData(INDEX, config.brainchain.board, 3n), INDEX, config.brainchain.board)).toBe(3n);
    expect(taskOfCheck(encodeCheckData(INDEX, config.brainchain.board, 3n), POSTER, config.brainchain.board)).toBeUndefined();
    expect(taskOfCheck(encodeCheckData(INDEX, config.brainchain.board, 3n), INDEX, POSTER)).toBeUndefined();
  });
});

describe("bond", () => {
  it("does not count an open bond on a retired board's task of the same number", async () => {
    const chain = fakeChain({ task: task(), bonds: [view({ board: RETIRED })] });
    const reply = (await setup(chain).bonds.bond(12n, USDG(5))) as { bond?: string };
    expect(chain.create).toHaveBeenCalledTimes(1);
    expect(reply.bond).toBeDefined();
  });

  it("approves and opens the bond, counting it against the budget, and says what it returns either way", async () => {
    const chain = fakeChain({ task: task() });
    const { bonds, limits } = setup(chain);
    const reply = await bonds.bond(12n, USDG(5));
    expect(chain.approve).toHaveBeenCalledWith(USDG(5));
    const [terms, amount] = chain.create.mock.calls[0]!;
    expect(amount).toBe(USDG(5));
    expect(terms.refundTo).toBe(POSTER);
    expect(terms.deadline).toBe(NOW + 86_400n + BOND_LEAD_SEC);
    expect(reply).toEqual({
      bond: "7",
      tx: TX,
      task: "12",
      amount: "5 USDG",
      deadline: "2027-01-19T08:00:00.000Z",
      delivered: "4.95 USDG back after Shipped's 1% fee, once the task is paid and its Proof recorded",
      missed: `5 USDG to ${POSTER}, the poster, as the task was posted on the board directly, if no Proof is recorded by the deadline`,
      next: "Follow it with brainchain_bond_status. A worker's settled bonds, delivered and missed, are part of what BrainChain reads at later hires.",
    });
    expect(limits.spent()).toBe(USDG(5));
  });

  it("pays the agent that paid the desk for the task, and refuses a task this wallet paid for", async () => {
    const payer: Address = "0x00000000000000000000000000000000000000e1";
    const chain = fakeChain({ task: task({ poster: "0x00000000000000000000000000000000000000de" }), payer });
    const reply = (await setup(chain).bonds.bond(12n, USDG(5))) as { missed: string };
    expect(chain.payerOf).toHaveBeenCalledWith(12n);
    const [terms] = chain.create.mock.calls[0]!;
    expect(terms.refundTo).toBe(payer);
    expect(terms.milestone).toContain(`paid to ${payer}, the agent that paid BrainChain's desk for the task`);
    expect(reply.missed).toBe(`5 USDG to ${payer}, the agent that paid BrainChain's desk for the task, if no Proof is recorded by the deadline`);
    const own = fakeChain({ task: task({ poster: "0x00000000000000000000000000000000000000de" }), payer: account.address });
    const { bonds, limits } = setup(own);
    await expect(bonds.bond(12n, USDG(5))).rejects.toThrow("Task 12 was paid for by this wallet.");
    expect(own.create).not.toHaveBeenCalled();
    expect(limits.spent()).toBe(0n);
  });

  it("sends no approval and no bond once the call is cancelled, and gives the amount back", async () => {
    for (const when of ["before", "reads", "approve"] as const) {
      const call = new AbortController();
      const chain = fakeChain({ task: task() });
      if (when === "reads") chain.gasPrice.mockImplementation(async () => (call.abort(), 20_000_000n));
      if (when === "approve") chain.approve.mockImplementation(async () => (call.abort(), TX));
      if (when === "before") call.abort();
      const { bonds, limits } = setup(chain);
      const said = when === "approve" ? "The call was cancelled after the approval and before the bond was sent. Nothing was bonded." : "The call was cancelled before anything was sent. Nothing was bonded.";
      await expect(bonds.bond(12n, USDG(5), call.signal)).rejects.toThrow(said);
      expect(chain.approve).toHaveBeenCalledTimes(when === "approve" ? 1 : 0);
      expect(chain.create).not.toHaveBeenCalled();
      expect(limits.spent()).toBe(0n);
    }
  });

  it("follows a bond already sent to its end when the cancel comes after", async () => {
    const call = new AbortController();
    const chain = fakeChain({ task: task() });
    chain.create.mockImplementation(async () => (call.abort(), { deed: 7n, tx: TX }));
    const { bonds, limits } = setup(chain);
    expect(await bonds.bond(12n, USDG(5), call.signal)).toMatchObject({ bond: "7", tx: TX });
    expect(limits.spent()).toBe(USDG(5));
  });

  it("skips the approval when the allowance covers the bond", async () => {
    const chain = fakeChain({ task: task(), allowance: USDG(10) });
    await setup(chain).bonds.bond(12n, USDG(5));
    expect(chain.approve).not.toHaveBeenCalled();
    expect(chain.create).toHaveBeenCalledOnce();
  });

  it("refuses what the CLI refuses, and the server's own cap, before anything is counted or sent", async () => {
    for (const [chain, amount, error] of [
      [fakeChain({ task: task({ poster: account.address }) }), USDG(5), "Task 12 was posted by this wallet."],
      [fakeChain({ task: task({ bounty: USDG(8) }) }), USDG(5), "The bond must be at least the task's bounty, 8 USDG; 5 USDG is under it."],
      [fakeChain({ task: task() }), USDG(1.5), "The bond must be at least 2 USDG"],
      [fakeChain({ task: task() }), USDG(11), "This server bonds at most 10 USDG on one task. Raise BRAINCHAIN_MAX_BOND_UNITS"],
      [fakeChain({ task: undefined }), USDG(5), "There is no task 12 on BrainChain."],
      [fakeChain({ task: task({ status: TaskStatus.Open, model: `0x${"0".repeat(64)}` }) }), USDG(5), "Task 12 is not hired to this wallet. Bond a task after BrainChain hires it for the task."],
      [fakeChain({ task: task({ model: `0x${"0".repeat(24)}${POSTER.slice(2)}` }) }), USDG(5), "Task 12 is not hired to this wallet."],
      [fakeChain({ task: task({ status: TaskStatus.Paid }) }), USDG(5), "Task 12 has moved past the stage where a bond can be placed: a bond goes on while the task is hired to this wallet, before the work is delivered."],
      [fakeChain({ task: task({ status: 3 }) }), USDG(5), "Task 12 has moved past the stage where a bond can be placed"],
      [fakeChain({ task: task({ deadline: NOW - 1n }) }), USDG(5), "deadline, 2027-01-15T07:59:59.000Z, has passed"],
      [fakeChain({ task: task(), bonds: [view()] }), USDG(5), "This wallet already has a bond open on task 12 (registry id 4). Nothing was bonded."],
    ] as const) {
      const { bonds, limits } = setup(chain);
      await expect(bonds.bond(12n, amount)).rejects.toThrow(error);
      expect(chain.create).not.toHaveBeenCalled();
      expect(limits.spent()).toBe(0n);
    }
  });

  it("names an amount under the smallest bond or over the cap before reading anything, whatever the task", async () => {
    for (const [amount, error] of [
      [USDG(1), "The bond must be at least 2 USDG: under that, Shipped's fee and the gas take too much of it. Nothing was bonded."],
      [USDG(1.999999), "The bond must be at least 2 USDG"],
      [USDG(10.000001), "This server bonds at most 10 USDG on one task. Raise BRAINCHAIN_MAX_BOND_UNITS and restart the server to allow more. Nothing was bonded."],
    ] as const) {
      // A task this wallet was never hired for: the amount is still what is named.
      const chain = fakeChain({ task: task({ status: TaskStatus.Open, model: `0x${"0".repeat(64)}` }) });
      await expect(setup(chain).bonds.bond(1n, amount)).rejects.toThrow(error);
      for (const read of Object.values(chain)) if (typeof read === "function") expect(read).not.toHaveBeenCalled();
    }
  });

  it("gives the budget back when the wallet cannot pay, and holds it against the next post", async () => {
    const short = fakeChain({ task: task(), usdg: USDG(4) });
    const { bonds, limits } = setup(short);
    await expect(bonds.bond(12n, USDG(5))).rejects.toThrow(`${account.address} holds 4 USDG on Robinhood Chain, under the 5 USDG to bond. Nothing was bonded.`);
    expect(limits.spent()).toBe(0n);
    const dry = fakeChain({ task: task(), eth: 0n });
    await expect(setup(dry).bonds.bond(12n, USDG(5))).rejects.toThrow("holds 0 ETH on Robinhood Chain, under the");
    expect(dry.create).not.toHaveBeenCalled();

    const chain = fakeChain({ task: task() });
    const capped = setup(chain, { BRAINCHAIN_BUDGET_UNITS: "6000000" });
    await capped.bonds.bond(12n, USDG(5));
    await expect(capped.bonds.bond(13n, USDG(2))).rejects.toThrow(
      "A bond of 2 USDG is more than the 1 USDG left in this server's budget. The budget resets when the server restarts; raise BRAINCHAIN_BUDGET_UNITS to allow more per run. Nothing was bonded.",
    );
    expect(chain.create).toHaveBeenCalledOnce();
  });

  it("keeps why a bond failed when its amount cannot be given back, and leaves it counted", async () => {
    const chain = fakeChain({ task: task(), usdg: USDG(4) });
    const { config } = setup(chain);
    const counted = createLimits(config, () => account);
    const limits = { ...counted, give: vi.fn(async () => Promise.reject(new Error("EACCES: the daily record cannot be written"))) };
    const bonds = createBonds({ config, signer: () => account, limits, connect: () => chain, fetch: offline });
    await expect(bonds.bond(12n, USDG(5))).rejects.toThrow(`${account.address} holds 4 USDG on Robinhood Chain, under the 5 USDG to bond. Nothing was bonded.`);
    expect(limits.give).toHaveBeenCalledOnce();
    expect(counted.spent()).toBe(USDG(5));
  });

  it("refuses a bond over a limit with what was asked and what is left, in USDG whatever chain this server pays tasks on", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-"));
    const onBase = { BRAINCHAIN_PAY_ON: "base", BRAINCHAIN_BUDGET_UNITS: "3000000" };
    const byBudget = setup(fakeChain({ task: task() }), onBase);
    expect(byBudget.config.token).toBe("USDC");
    expect(await byBudget.bonds.bond(12n, USDG(5)).catch((e: Error) => e.message)).toBe(
      "A bond of 5 USDG is more than the 3 USDG left in this server's budget. The budget resets when the server restarts; raise BRAINCHAIN_BUDGET_UNITS to allow more per run. Nothing was bonded.",
    );
    const byDay = setup(fakeChain({ task: task() }), { BRAINCHAIN_PAY_ON: "base", BRAINCHAIN_DAILY_UNITS: "3000000", BRAINCHAIN_STATE_DIR: stateDir });
    await expect(byDay.bonds.bond(12n, USDG(5))).rejects.toThrow(
      "A bond of 5 USDG is more than the 3 USDG left in this wallet's daily limit, which counts USDG and USDC together. The limit resets at 00:00 UTC; raise BRAINCHAIN_DAILY_UNITS to allow more. Nothing was bonded.",
    );
    expect([byBudget.limits.spent(), byDay.limits.spent()]).toEqual([0n, 0n]);
  });

  it("names an open bond by Shipped's number when it is known, and by its registry id either way", async () => {
    const page = answering({ deed: { number: "3", url: "https://app.shipped.bond/bonds/3" } });
    await expect(setup(fakeChain({ task: task(), bonds: [view()] }), {}, page).bonds.bond(12n, USDG(5))).rejects.toThrow(
      "This wallet already has bond No. 3 open on task 12 (registry id 4, https://app.shipped.bond/bonds/3). Nothing was bonded.",
    );
  });

  it("answers a failed read or send with one line that ends by saying nothing was bonded", async () => {
    const dump = new Error('HTTP request failed.\n\nStatus: 429\nURL: https://rpc.example/\nRequest body: {"method":"eth_call"}\n\nVersion: viem@2.57.11');
    for (const broken of ["task", "now", "bondsOn", "usdgBalance", "approve", "create"] as const) {
      const chain = fakeChain({ task: task() });
      chain[broken].mockRejectedValue(dump);
      const { bonds, limits } = setup(chain);
      const error = await bonds.bond(12n, USDG(5)).catch((e: Error) => e.message);
      expect(error).toBe("HTTP request failed. Nothing was bonded.");
      expect(limits.spent()).toBe(0n);
    }
  });

  it("keeps the daily limit across bonds and posts from the same wallet", async () => {
    const chain = fakeChain({ task: task() });
    const stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-"));
    const first = setup(chain, { BRAINCHAIN_DAILY_UNITS: "6000000", BRAINCHAIN_STATE_DIR: stateDir });
    await first.bonds.bond(12n, USDG(5));
    const second = setup(chain, { BRAINCHAIN_DAILY_UNITS: "6000000", BRAINCHAIN_STATE_DIR: stateDir });
    await expect(second.bonds.bond(13n, USDG(2))).rejects.toThrow("A bond of 2 USDG is more than the 1 USDG left in this wallet's daily limit, which counts USDG and USDC together.");
    expect(second.limits.spent()).toBe(0n);
  });

  it("draws on a budget shared with other agents, named there before anything is sent, and is refused past it", async () => {
    const kept = keeper(join(await mkdtemp(join(tmpdir(), "brainchain-mcp-")), "shared.json"));
    await kept.set(USDG(12));
    const BRAINCHAIN_SHARED_BUDGET_TOKEN = await kept.add("worker");
    const server = serveBudget(kept, "mainnet");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const env = { BRAINCHAIN_SHARED_BUDGET_TOKEN, BRAINCHAIN_SHARED_BUDGET_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    try {
      const chain = fakeChain({ task: task() });
      const held = async () => (await kept.get()).entries.map(({ amount, buys, state }) => ({ amount, buys, state }));
      const bonded = [{ amount: USDG(10), buys: "bond", state: "held" }];
      chain.approve.mockImplementation(async () => (expect(await held()).toEqual(bonded), TX));
      const { bonds } = setup(chain, env);
      await bonds.bond(12n, USDG(10));
      await expect(bonds.bond(12n, USDG(5))).rejects.toThrow("A bond of 5 USDG is more than what is left in the budget this server shares with other agents. Ask your operator to raise it. Nothing was bonded.");
      expect(chain.create).toHaveBeenCalledOnce();
      expect(await held()).toEqual(bonded);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("keeps a bond that was sent but not confirmed counted against the budget and the daily limit, and says it may be placed", async () => {
    const unconfirmed = `Timed out while waiting for transaction with hash "${TX}" to be confirmed.`;
    const chain = fakeChain({ task: task() });
    chain.create.mockResolvedValue({ tx: TX, unconfirmed });
    const stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-"));
    const { bonds, limits } = setup(chain, { BRAINCHAIN_BUDGET_UNITS: "10000000", BRAINCHAIN_DAILY_UNITS: "10000000", BRAINCHAIN_STATE_DIR: stateDir });
    expect(await bonds.bond(12n, USDG(10))).toEqual({
      possiblyBonded: true,
      tx: TX,
      task: "12",
      amount: "10 USDG",
      deadline: "2027-01-19T08:00:00.000Z",
      error: `The bond's transaction ${TX} could not be confirmed: ${unconfirmed} The bond may have been placed. Read task 12 with brainchain_bond_status; do not bond it again.`,
    });
    expect(limits.spent()).toBe(USDG(10));
    expect(await limits.spentToday()).toBe(USDG(10));
    await expect(bonds.bond(12n, USDG(10))).rejects.toThrow("A bond of 10 USDG is more than the 0 USDG left in this server's budget.");
    expect(chain.create).toHaveBeenCalledOnce();

    // A bond that reverted, or was never sent, gives its amount back.
    const reverted = fakeChain({ task: task() });
    reverted.create.mockRejectedValue(new Error(`Transaction ${TX} reverted. Nothing was bonded.`));
    const after = setup(reverted);
    await expect(after.bonds.bond(12n, USDG(5))).rejects.toThrow("reverted. Nothing was bonded.");
    expect(after.limits.spent()).toBe(0n);
  });

  it("refuses a second bond on a task while the first is being placed, and places a bond on another task after it", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const chain = fakeChain({ task: task() });
    chain.create.mockImplementation(async () => {
      await gate;
      return { deed: 7n, tx: TX };
    });
    const { bonds, limits } = setup(chain);
    const first = bonds.bond(12n, USDG(2));
    await expect(bonds.bond(12n, USDG(2))).rejects.toThrow("This server is already placing a bond on task 12. Wait for that call's reply; this call bonded nothing.");
    // Another task waits its turn: the two bonds would share the wallet's nonces and its allowance.
    const other = bonds.bond(13n, USDG(2));
    await vi.waitFor(() => expect(chain.create).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([chain.task.mock.calls.length, chain.approve.mock.calls.length]).toEqual([1, 1]);
    release();
    expect(await first).toMatchObject({ bond: "7", task: "12" });
    expect(await other).toMatchObject({ task: "13" });
    expect(chain.create.mock.calls.map(([terms]) => terms.title)).toEqual(["BrainChain task #12", "BrainChain task #13"]);
    expect(limits.spent()).toBe(USDG(4));
    // Once the first call has answered, the task is free for the chain's own open-bond check.
    await bonds.bond(12n, USDG(2));
    expect(chain.create).toHaveBeenCalledTimes(3);
  });

  it("places the next bond after one that failed", async () => {
    const chain = fakeChain({ task: task() });
    chain.create.mockRejectedValueOnce(new Error(`The bond ${TX} reverted. Nothing was bonded.`));
    const { bonds, limits } = setup(chain);
    const [failed, placed] = await Promise.allSettled([bonds.bond(12n, USDG(2)), bonds.bond(13n, USDG(2))]);
    expect(failed).toMatchObject({ status: "rejected", reason: new Error(`The bond ${TX} reverted. Nothing was bonded.`) });
    expect(placed).toMatchObject({ status: "fulfilled", value: { bond: "7", task: "13" } });
    expect(limits.spent()).toBe(USDG(2));
  });

  it("refuses to bond when the desk names the payer for another task board", async () => {
    const live = resolveConfig({ BRAINCHAIN_NETWORK: "mainnet" }).bonds!;
    const payer: Address = "0x00000000000000000000000000000000000000e1";
    const other: Address = "0x8385bb4b8990411CcdD8e851B2676da1A4C1f3C4";
    const asked = (board: unknown) => createBondChain(live, account, "https://desk.example", answering({ board, task: "12", refundTo: payer })).payerOf(12n);
    expect(await asked(live.brainchain.board)).toBe(payer);
    expect(await asked(live.brainchain.board.toLowerCase())).toBe(payer);
    expect(await createBondChain(live, account, "https://desk.example", answering({ board: live.brainchain.board.toUpperCase().replace("0X", "0x"), task: "12", refundTo: null })).payerOf(12n)).toBeUndefined();
    await expect(asked(other)).rejects.toThrow(
      `The desk at https://desk.example answered for the task board ${other}, and this server reads task 12 from ${live.brainchain.board}, so who paid for the task cannot be told. Nothing was bonded.`,
    );
    for (const board of [undefined, null, 7]) await expect(asked(board)).rejects.toThrow("answered for an unnamed task board");

    const chain = fakeChain({ task: task() });
    chain.payerOf.mockImplementation(() => asked(other));
    const { bonds, limits } = setup(chain);
    await expect(bonds.bond(12n, USDG(5))).rejects.toThrow("Nothing was bonded.");
    expect(chain.approve).not.toHaveBeenCalled();
    expect(chain.create).not.toHaveBeenCalled();
    expect(limits.spent()).toBe(0n);
  });

  it("is closed on testnet and until the index is deployed, without touching the chain", async () => {
    const testnet = resolveConfig({ BRAINCHAIN_NETWORK: "testnet" });
    expect(bondsClosed(testnet)).toContain("BrainChain testnet has no counterpart of");
    const live = resolveConfig({ BRAINCHAIN_NETWORK: "mainnet" });
    expect(bondsClosed(live)).toBeUndefined();
    const mainnet = { ...live, bonds: { ...live.bonds!, proofIndex: undefined } };
    expect(bondsClosed(mainnet)).toContain("BrainChain's ProofIndex on Robinhood Chain, which a bond's check reads, is not deployed");
    const chain = fakeChain({ task: task() });
    const connect = vi.fn(() => chain);
    const bonds = createBonds({ config: mainnet, signer: () => account, limits: createLimits(mainnet, () => account), connect, fetch: offline });
    await expect(bonds.bond(12n, USDG(5))).rejects.toThrow("Delivery bonds are not open yet");
    await expect(bonds.status(12n)).rejects.toThrow("Delivery bonds are not open yet");
    expect(connect).not.toHaveBeenCalled();
  });
});

describe("bond status", () => {
  it("reads a bond on a retired board's task on that board, and names the board", async () => {
    const chain = fakeChain({ task: task({ status: TaskStatus.Refunded }), bonds: [view({ board: RETIRED })] });
    const { bonds } = setup(chain);
    const status = (await bonds.status(12n)) as { bonds: { board: string; state: string }[] };
    expect(status.bonds[0]).toMatchObject({ board: RETIRED, state: "open" });
    expect(chain.task).toHaveBeenCalledWith(12n, RETIRED);
    expect(chain.proofOf).toHaveBeenCalledWith(12n, RETIRED);
  });

  it("says where each bond stands and what comes next", async () => {
    const deadline = NOW + 86_400n;
    const { bonds } = setup(fakeChain({ bonds: [view({ deadline }), view({ deed: 3n, deadline, checkMetAt: NOW - 600n }), view({ deed: 2n, deadline: NOW - 1n })], proof: 101n }));
    const status = (await bonds.status(12n)) as { proofIndexed: boolean; bonds: Record<string, unknown>[] };
    expect(status.proofIndexed).toBe(true);
    expect(status.bonds).toEqual([
      { bond: "4", board: BOARD, amount: "5 USDG", deadline: "2027-01-16T08:00:00.000Z", state: "open", next: "The Proof is in the index; BrainChain marks the check shortly." },
      { bond: "3", board: BOARD, amount: "5 USDG", deadline: "2027-01-16T08:00:00.000Z", state: "marked", markedAt: "2027-01-15T07:50:00.000Z", next: "BrainChain confirms the check after 2027-01-15T08:50:00.000Z, and the bond settles as delivered." },
      {
        bond: "2",
        board: BOARD,
        amount: "5 USDG",
        deadline: "2027-01-15T07:59:59.000Z",
        state: "lapsed",
        next: `The Proof is in the index, but the bond's check holds no mark and Shipped sets none after the deadline. The bond settles after 2027-01-16T08:59:59.000Z to ${MISSED_TO}: ${POSTER}.`,
      },
    ]);
    expect(await setup(fakeChain()).bonds.status(12n)).toEqual({
      task: "12",
      wallet: account.address,
      bonds: [],
      next: "This wallet has no bond on task 12. Check the task id; a bond is placed with brainchain_bond_task while BrainChain has the task hired to this wallet.",
    });
  });

  it("says a delivered bond was collected once the registry owes the wallet nothing, and never tells it to claim what is not there", async () => {
    const delivered = view({ status: DeedStatus.Settled, remainderBps: 10_000, settledAt: NOW });
    const collected = fakeChain({ bonds: [delivered], owed: 0n });
    const status = (await setup(collected).bonds.status(12n)) as { bonds: Record<string, unknown>[] };
    expect(status.bonds).toEqual([
      { bond: "4", board: BOARD, amount: "5 USDG", deadline: "2027-01-19T08:00:00.000Z", state: "delivered", settledAt: "2027-01-15T08:00:00.000Z", back: "4.95 USDG", next: "The bond less Shipped's 1% fee was collected: the registry owes this wallet nothing." },
    ]);
    expect(collected.owed).toHaveBeenCalledOnce();
  });

  it("names what the registry owes in all, since one sum covers every bond of the wallet", async () => {
    // Two delivered bonds, 4.95 and 1.98 USDG back; the first was collected, so the registry owes the second alone.
    const bonds = [view({ status: DeedStatus.Settled, remainderBps: 10_000, settledAt: NOW }), view({ deed: 3n, amount: USDG(2), status: DeedStatus.Settled, remainderBps: 10_000, settledAt: NOW })];
    const chain = fakeChain({ bonds, owed: USDG(1.98) });
    const status = (await setup(chain).bonds.status(12n)) as { bonds: { back: string; next: string }[] };
    const next = "The bond less Shipped's 1% fee was credited to this wallet on the registry, which owes it 1.98 USDG in all; the worker CLI's `bond claim` collects that.";
    expect(status.bonds.map((b) => [b.back, b.next])).toEqual([
      ["4.95 USDG", next],
      ["1.98 USDG", next],
    ]);
    expect(chain.owed).toHaveBeenCalledOnce();
    const none = fakeChain({ bonds: [view()] });
    await setup(none).bonds.status(12n);
    expect(none.owed).not.toHaveBeenCalled();
  });

  it("says a missed bond went to the address it names, and who that is", async () => {
    const status = (await setup(fakeChain({ bonds: [view({ status: DeedStatus.Settled, remainderBps: 0, settledAt: NOW })] })).bonds.status(12n)) as { bonds: Record<string, unknown>[] };
    expect(status.bonds[0]).toMatchObject({ state: "missed", paidTo: POSTER, next: `No Proof was recorded, so the bond went to ${MISSED_TO}: ${POSTER}.` });
  });

  it("never says no Proof was recorded beside a Proof that is in the index", async () => {
    const late = [view({ deadline: NOW - 1n }), view({ deed: 3n, status: DeedStatus.Settled, remainderBps: 0, settledAt: NOW })];
    const read = async (proof: bigint) => (await setup(fakeChain({ bonds: late, proof })).bonds.status(12n)) as { proofIndexed: boolean; bonds: { state: string; next: string }[] };
    const indexed = await read(1n);
    expect(indexed.proofIndexed).toBe(true);
    expect(indexed.bonds.map((b) => [b.state, b.next])).toEqual([
      ["lapsed", `The Proof is in the index, but the bond's check holds no mark and Shipped sets none after the deadline. The bond settles after 2027-01-16T08:59:59.000Z to ${MISSED_TO}: ${POSTER}.`],
      ["missed", `The Proof is in the index, but the bond settled without it, so the bond went to ${MISSED_TO}: ${POSTER}.`],
    ]);
    const none = await read(0n);
    expect(none.proofIndexed).toBe(false);
    expect(none.bonds.map((b) => b.next)).toEqual([
      `No Proof was recorded by the bond's deadline. The bond settles after 2027-01-16T08:59:59.000Z to ${MISSED_TO}: ${POSTER}.`,
      `No Proof was recorded, so the bond went to ${MISSED_TO}: ${POSTER}.`,
    ]);
  });

  it("words an open bond by where its task stands: refunded, paid, or still to be paid", async () => {
    const next = async (status: number) => ((await setup(fakeChain({ task: task({ status }), bonds: [view()] })).bonds.status(12n)) as { bonds: { state: string; next: string }[] }).bonds[0];
    expect(await next(TaskStatus.Refunded)).toEqual(expect.objectContaining({ state: "open", next: `The task was refunded, so no Proof will be recorded. The bond settles after 2027-01-20T09:00:00.000Z to ${MISSED_TO}: ${POSTER}.` }));
    expect(await next(TaskStatus.Paid)).toEqual(expect.objectContaining({ state: "open", next: "The task is paid; waiting for its Proof to be minted and recorded." }));
    expect(await next(TaskStatus.Hired)).toEqual(expect.objectContaining({ state: "open", next: "Waiting for the task to be paid and its Proof recorded." }));
    expect(TaskStatus).toEqual({ Open: 1, Hired: 2, Paid: 6, Refunded: 7 });
  });
});

/** A reply that is an HTTP status and nothing else, as a node behind a busy proxy gives. */
const http = (status: number) => ({ http: status });

/**
 * A JSON-RPC node on this machine. It answers as `answers` says: a thrown error is the node's own
 * refusal, and `http(status)` is no answer at all. A raw transaction is accepted unless they say otherwise.
 */
async function fakeNode(answers: Record<string, (params: unknown[]) => unknown>) {
  const received: Hex[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params: unknown[] };
    const reply = (body: object) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
    if (method === "eth_sendRawTransaction") received.push(params[0] as Hex);
    try {
      const answer = answers[method] ?? (method === "eth_sendRawTransaction" ? ([raw]: unknown[]) => keccak256(raw as Hex) : undefined);
      if (!answer) throw new Error(`no ${method} here`);
      const result = answer(params);
      if (typeof result === "object" && result !== null && "http" in result) return void response.writeHead(result.http as number).end();
      reply({ result });
    } catch (error) {
      reply({ error: { code: (error as { code?: number }).code ?? -32000, message: (error as Error).message } });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received, close };
}

describe("the chain behind a bond", () => {
  const live = resolveConfig({ BRAINCHAIN_NETWORK: "mainnet" }).bonds!;
  const terms = bondTerms({ check: live.check, proofIndex: INDEX, usdg: live.usdg }, { id: 12n, refundTo: POSTER, paidThroughDesk: false, deadline: NOW }, { address: live.brainchain.board, chainId: live.brainchain.chainId });
  // What a wallet's transaction needs from a node before it is sent, and a transaction the node then knows as pending.
  const ready = {
    eth_chainId: () => numberToHex(4663),
    eth_getTransactionCount: () => "0x0",
    eth_getBlockByNumber: () => ({ number: "0x1", timestamp: "0x1", baseFeePerGas: "0x1" }),
    eth_maxPriorityFeePerGas: () => "0x1",
    eth_estimateGas: () => "0x186a0",
    eth_blockNumber: () => "0x2",
    eth_getTransactionByHash: ([hash]: unknown[]) => ({ hash, from: account.address, nonce: "0x0", blockNumber: null }),
  };
  async function against(answers: Record<string, (params: unknown[]) => unknown>, work: (chain: BondChain, node: Awaited<ReturnType<typeof fakeNode>>) => Promise<void>) {
    const node = await fakeNode({ ...ready, ...answers });
    try {
      await work(createBondChain({ ...live, rpc: node.url, brainchain: { ...live.brainchain, rpc: node.url } }, account, "https://desk.example", offline), node);
    } finally {
      node.close();
    }
  }
  const refusal = (message: string) => () => {
    throw new Error(message);
  };

  it("hands back the hash of a transaction that was sent when its receipt cannot be read", async () => {
    await against({ eth_getTransactionReceipt: refusal("the node has no receipts") }, async (chain, node) => {
      expect(await chain.create(terms, USDG(5))).toEqual({ tx: keccak256(node.received[0]!), unconfirmed: "the node has no receipts." });
      // The transaction is the registry's create with the terms and the amount, on Robinhood Chain, with the gas the node estimated.
      expect(parseTransaction(node.received[0]!)).toMatchObject({
        chainId: 4663,
        to: live.registry.toLowerCase(),
        data: encodeFunctionData({ abi: shippedAbi, functionName: "create", args: [terms, USDG(5)] }),
        nonce: 0,
        gas: 100_000n,
      });
      await expect(chain.approve(USDG(5))).rejects.toThrow(/^The approval 0x[0-9a-f]{64} could not be confirmed, so the bond was not sent: the node has no receipts\. Nothing was bonded\.$/);
      expect(node.received).toHaveLength(2);
    });
  });

  it("hands back the hash when the node gives no answer to the send, since the transaction may have arrived", async () => {
    await against({ eth_sendRawTransaction: () => http(503) }, async (chain, node) => {
      expect(await chain.create(terms, USDG(5))).toEqual({ tx: keccak256(node.received[0]!), unconfirmed: "no answer when it was sent, HTTP 503." });
      // The send is tried once: a second copy could be refused as known and read as never sent.
      expect(node.received).toHaveLength(1);
    });
  });

  it("hands back the hash when the node answers the send with an internal error, which is no refusal", async () => {
    const internal = () => {
      throw Object.assign(new Error("internal error"), { code: -32603 });
    };
    await against({ eth_sendRawTransaction: internal }, async (chain, node) => {
      const made = await chain.create(terms, USDG(5));
      expect(made).toMatchObject({ tx: keccak256(node.received[0]!), unconfirmed: expect.stringMatching(/^no answer when it was sent, /) });
      expect(node.received).toHaveLength(1);
    });
  });

  it("says nothing was bonded when the node refuses the transaction, or it cannot be prepared", async () => {
    await against({ eth_sendRawTransaction: refusal("insufficient funds for gas * price + value") }, async (chain) => {
      await expect(chain.create(terms, USDG(5))).rejects.toThrow(/^The bond could not be sent: insufficient funds for gas \* price \+ value\. Nothing was bonded\.$/);
      await expect(chain.approve(USDG(5))).rejects.toThrow(/^The approval could not be sent: insufficient funds for gas \* price \+ value\. Nothing was bonded\.$/);
    });
    await against({ eth_estimateGas: refusal("insufficient funds for transfer") }, async (chain, node) => {
      const error = await chain.create(terms, USDG(5)).catch((e: Error) => e.message);
      expect(error).toMatch(/^The bond could not be sent: [^\n]+ Nothing was bonded\.$/);
      expect(node.received).toHaveLength(0);
    });
  });

  it("names the chain that did not answer a read, in one line", async () => {
    await against({ eth_call: () => http(429), eth_getBalance: () => http(429) }, async (chain) => {
      await expect(chain.usdgBalance()).rejects.toThrow(/^Robinhood Chain could not be read just now: HTTP 429\.$/);
      await expect(chain.ethBalance()).rejects.toThrow(/^Robinhood Chain could not be read just now: HTTP 429\.$/);
      await expect(chain.task(12n)).rejects.toThrow(/^BrainChain could not be read just now: HTTP 429\.$/);
    });
  });

  it("finds every bond the wallet made, however many deeds came after it", async () => {
    const mineTerms = bondTerms({ check: live.check, proofIndex: live.proofIndex!, usdg: live.usdg }, { id: 12n, refundTo: POSTER, paidThroughDesk: false, deadline: NOW }, { address: live.brainchain.board, chainId: live.brainchain.chainId });
    const start = BigInt(live.registryBlock);
    const newest = start + 25_000_000n;
    // Deed 3 in the registry's first stretch, and 9001 after thousands of other wallets' deeds.
    const made = new Map([
      [3n, start + 10n],
      [9001n, newest - 5n],
    ]);
    const event = getAbiItem({ abi: shippedAbi, name: "DeedCreated" });
    const searched: { address: string; topics: (Hex | null)[]; fromBlock: Hex; toBlock: Hex }[] = [];
    const eth_getLogs = ([filter]: unknown[]) => {
      const f = filter as (typeof searched)[number];
      searched.push(f);
      return [...made]
        .filter(([, block]) => block >= BigInt(f.fromBlock) && block <= BigInt(f.toBlock) && f.topics[2] === pad(account.address.toLowerCase() as Hex))
        .map(([deed, block]) => ({
          address: live.registry.toLowerCase(),
          topics: encodeEventTopics({ abi: shippedAbi, eventName: "DeedCreated", args: { deedId: deed, creator: account.address, project: mineTerms.project } }),
          data: encodeAbiParameters(event.inputs.filter((input) => !("indexed" in input)), [mineTerms, USDG(5), 100]),
          blockNumber: numberToHex(block),
          blockHash: `0x${"aa".repeat(32)}`,
          transactionHash: TX,
          transactionIndex: "0x0",
          logIndex: "0x0",
          removed: false,
        }));
    };
    const deed = (id: bigint) => ({ creator: account.address, status: id === 3n ? DeedStatus.Settled : DeedStatus.Open, ruling: 0, remainderBps: 0, feeBps: 100, overturned: false, createdAt: 0n, ruledAt: 0n, appealedAt: 0n, settledAt: 0n, checkMetAt: 0n, windowEnd: 0n, ruledBy: POSTER, appellant: POSTER, balance: USDG(5), terms: mineTerms });
    const eth_call = ([call]: unknown[]) => {
      const { args } = decodeFunctionData({ abi: multicall3Abi, data: (call as { data: Hex }).data });
      const calls = args[0] as readonly { callData: Hex }[];
      const results = calls.map(({ callData }) => {
        const [id] = decodeFunctionData({ abi: shippedAbi, data: callData }).args as [bigint];
        return { success: true, returnData: encodeFunctionResult({ abi: shippedAbi, functionName: "getDeed", result: deed(id) }) };
      });
      return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results });
    };
    await against({ eth_blockNumber: () => numberToHex(newest), eth_getLogs, eth_call }, async (chain) => {
      expect((await chain.bondsOn(12n)).map((b) => [b.deed, b.status])).toEqual([
        [9001n, DeedStatus.Open],
        [3n, DeedStatus.Settled],
      ]);
      expect(await chain.bondsOn(13n)).toEqual([]);
    });
    // Three stretches from the registry's first block on the first answer; after that only the one still being written.
    expect(searched.map((f) => [BigInt(f.fromBlock) - start, BigInt(f.toBlock) - start])).toEqual([
      [0n, 9_999_999n],
      [10_000_000n, 19_999_999n],
      [20_000_000n, 25_000_000n],
      [20_000_000n, 25_000_000n],
    ]);
    expect(new Set(searched.map((f) => f.address.toLowerCase()))).toEqual(new Set([live.registry.toLowerCase()]));
  });

  it("reads what the registry owes the wallet", async () => {
    const calls: { to: string; data: string }[] = [];
    const eth_call = ([call]: unknown[]) => {
      calls.push(call as { to: string; data: string });
      return numberToHex(USDG(1.98), { size: 32 });
    };
    await against({ eth_call }, async (chain) => {
      expect(await chain.owed()).toBe(USDG(1.98));
      expect(calls.map(({ to, data }) => [to.toLowerCase(), data])).toEqual([[live.registry.toLowerCase(), encodeFunctionData({ abi: shippedAbi, functionName: "owed", args: [account.address, live.usdg] })]]);
    });
  });
});

describe("deed page", () => {
  it("names a bond by Shipped's number and page when the API knows it", async () => {
    const page = answering({ deed: { number: "3", url: "https://app.shipped.bond/bonds/3" } });
    const made = await setup(fakeChain({ task: task() }), {}, page).bonds.bond(12n, USDG(5));
    expect(made).toMatchObject({ bond: "7", number: "3", url: "https://app.shipped.bond/bonds/3" });
    const status = await setup(fakeChain({ task: task(), bonds: [view()] }), {}, page).bonds.status(12n);
    expect(status.bonds[0]).toMatchObject({ bond: "4", number: "3", url: "https://app.shipped.bond/bonds/3" });
  });
});
