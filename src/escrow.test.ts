import { AuthCaptureEvmScheme } from "@x402/evm/auth-capture/client";
import type { PaymentRequirements } from "@x402/fetch";
import { toBytes, verifyTypedData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { escrowScheme, heldIn, holdOf, MAX_HOLD_DAYS, nonceOf, planOf, planSalt, saltOf, stagedScheme, stageOrder, type PaymentInfo, type Plan } from "./escrow.js";

// Anvil's second default account: a public test key that holds nothing anywhere.
const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const OPERATOR = "0x1111111111111111111111111111111111111111";
const FEES = "0x2222222222222222222222222222222222222222";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const DESK = "0x97D558417c3D61f1074422AD843e1Db1E565b952";
const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const CLOSE = NOW / 1000 + 86_400 + 21_600;
const TASK: Hex = `0x${"ab".repeat(24)}`;

/** The desk's auth-capture offer on Base, as its 402 carries it. */
function offer(extra: Record<string, unknown> = {}): PaymentRequirements {
  return {
    scheme: "auth-capture",
    network: "eip155:8453",
    amount: "1000000",
    asset: USDC,
    payTo: DESK,
    maxTimeoutSeconds: 300,
    extra: {
      name: "USD Coin",
      version: "2",
      authCaptureEscrow: "0xf96815976523E00e65Be8f34cA5e64b4f41EB19c",
      captureAuthorizer: OPERATOR,
      operatorType: "custom",
      paymentFlow: "escrow",
      captureMode: "deferred",
      feeRecipient: FEES,
      minFeeBps: 100,
      maxFeeBps: 100,
      assetTransferMethod: "eip3009",
      barBps: 8000,
      task: TASK,
      windowsClose: CLOSE,
      captureDeadline: CLOSE + 86_400,
      refundDeadline: CLOSE + 86_400,
      ...extra,
    },
  };
}

afterEach(() => vi.restoreAllMocks());

describe("the desk's terms", () => {
  it("are packed into the salt as JudgedCapture reads them: the task, then the bar, then when the windows close", () => {
    // Computed with the desk's own saltOf.
    expect(saltOf({ task: TASK, barBps: 8000, windowsClose: 1_798_086_400 })).toBe(0xabababababababababababababababababababababababab1f4000006b2c9f00n);
  });

  it("are signed under the payment's hash without its payer, as the escrow computes it", () => {
    const info: PaymentInfo = {
      operator: OPERATOR,
      payer: signer.address,
      receiver: DESK,
      token: USDC,
      maxAmount: 1_000_000n,
      preApprovalExpiry: 1_798_000_300,
      authorizationExpiry: 1_798_172_800,
      refundExpiry: 1_798_172_800,
      minFeeBps: 100,
      maxFeeBps: 100,
      feeReceiver: FEES,
      salt: saltOf({ task: TASK, barBps: 8000, windowsClose: 1_798_086_400 }),
    };
    // Computed with the desk's own signatureNonce.
    expect(nonceOf(info, 8453)).toBe("0x9bbe26213bdd74dec5531693abce72593b7fdddf5287a59d93ec5e50acb9a60e");
    expect(nonceOf({ ...info, payer: DESK }, 8453)).toBe(nonceOf(info, 8453));
    expect(nonceOf(info, 4663)).not.toBe(nonceOf(info, 8453));
  });
});

describe("a payment into escrow", () => {
  it("is what x402's own auth-capture client signs, with the desk's terms in place of a random salt", async () => {
    const ours = await escrowScheme(signer, OPERATOR, () => NOW).createPaymentPayload(2, offer());
    const salt = (ours.payload as { salt: Hex }).salt;
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementationOnce(<T extends ArrayBufferView | null>(bytes: T) => {
      (bytes as unknown as Uint8Array).set(toBytes(salt));
      return bytes;
    });
    const reference = await new AuthCaptureEvmScheme(signer).createPaymentPayload(2, offer());
    expect(ours).toEqual(reference);
    expect(BigInt(salt)).toBe(saltOf({ task: TASK, barBps: 8000, windowsClose: CLOSE }));
  });

  it("authorizes the escrow's collector to take exactly the price, signed by the paying wallet under the token's domain", async () => {
    const { payload } = await escrowScheme(signer, OPERATOR, () => NOW).createPaymentPayload(2, offer());
    const { authorization, signature } = payload as { authorization: { from: Hex; to: Hex; value: string; validAfter: string; validBefore: string; nonce: Hex }; signature: Hex };
    expect(authorization).toMatchObject({ from: signer.address, to: "0x8612dfdc421f80336cd14E8EF9cb1E765dB5ab88", value: "1000000", validAfter: "0", validBefore: String(NOW / 1000 + 300) });
    expect(payload).not.toHaveProperty("saltNonce");
    const valid = await verifyTypedData({
      address: signer.address,
      domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC },
      types: { ReceiveWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
      primaryType: "ReceiveWithAuthorization",
      message: { ...authorization, value: 1_000_000n, validAfter: 0n, validBefore: BigInt(authorization.validBefore) },
      signature,
    });
    expect(valid).toBe(true);
  });

  const day = 86_400;
  const REFUSED: [string, Record<string, unknown>, string][] = [
    ["another contract to hold it", { captureAuthorizer: "0x3333333333333333333333333333333333333333" }, `The desk named 0x3333333333333333333333333333333333333333 to hold the payment, and this server pays only into escrow held by ${OPERATOR}.`],
    ["another escrow", { authCaptureEscrow: "0x4444444444444444444444444444444444444444" }, "The desk named 0x4444444444444444444444444444444444444444 as the escrow, not 0xf96815976523E00e65Be8f34cA5e64b4f41EB19c."],
    ["a Permit2 transfer", { assetTransferMethod: "permit2" }, "The desk asked for the escrow payment by permit2, and this server signs escrow payments by transfer authorization only."],
    ["no signing domain", { name: undefined }, "The desk's escrow offer did not name the token's signing domain."],
    ["a fee range upside down", { minFeeBps: 200, maxFeeBps: 100 }, "The desk's escrow offer did not state its fee terms."],
    ["a fee above the whole", { maxFeeBps: 10_001 }, "The desk's escrow offer did not state its fee terms."],
    ["no task", { task: undefined }, "The desk's escrow offer did not state the task, the bar and when its windows close."],
    ["a short task", { task: "0xabab" }, "The desk's escrow offer did not state the task, the bar and when its windows close."],
    ["a bar of nothing", { barBps: 0 }, "The desk's escrow offer did not state the task, the bar and when its windows close."],
    ["a bar above the whole", { barBps: 10_001 }, "The desk's escrow offer did not state the task, the bar and when its windows close."],
    ["windows as text", { windowsClose: String(CLOSE) }, "The desk's escrow offer did not state the task, the bar and when its windows close."],
    ["windows already closed", { windowsClose: NOW / 1000, captureDeadline: NOW / 1000 + day, refundDeadline: NOW / 1000 + day }, "The desk's escrow offer has windows that have already closed."],
    [
      "windows too far off",
      { windowsClose: NOW / 1000 + MAX_HOLD_DAYS * day + 1, captureDeadline: NOW / 1000 + (MAX_HOLD_DAYS + 1) * day + 1, refundDeadline: NOW / 1000 + (MAX_HOLD_DAYS + 1) * day + 1 },
      "The desk's escrow offer would hold the payment until 2027-01-04T12:00:01.000Z, and this server lets a payment wait at most 14 days for a task's windows to close.",
    ],
    ["a capture deadline of its own", { captureDeadline: CLOSE + 2 * day, refundDeadline: CLOSE + 2 * day }, "The desk's escrow offer has a capture deadline that does not follow from when the task's windows close."],
    ["a refund deadline of its own", { refundDeadline: CLOSE + 2 * day }, "The desk's escrow offer has a capture deadline that does not follow from when the task's windows close."],
  ];
  it.each(REFUSED)("is not signed for an offer with %s", async (_, extra, why) => {
    expect(holdOf(offer(extra), OPERATOR, NOW)).toBe(why);
    const sign = vi.spyOn(signer, "signTypedData");
    await expect(escrowScheme(signer, OPERATOR, () => NOW).createPaymentPayload(2, offer(extra))).rejects.toThrow(why);
    expect(sign).not.toHaveBeenCalled();
  });

  it("is signed for the longest hold allowed, and the contract may be named in any case", () => {
    const longest = NOW / 1000 + MAX_HOLD_DAYS * day;
    expect(holdOf(offer({ windowsClose: longest, captureDeadline: longest + day, refundDeadline: longest + day }), OPERATOR, NOW)).toMatchObject({ terms: { windowsClose: longest } });
    expect(holdOf(offer({ captureAuthorizer: OPERATOR.toUpperCase().replace("0X", "0x") }), OPERATOR, NOW)).toMatchObject({ terms: { task: TASK, barBps: 8000 } });
  });

  it("is not signed under x402 version 1", async () => {
    await expect(escrowScheme(signer, OPERATOR, () => NOW).createPaymentPayload(1, offer())).rejects.toThrow("under version 2 only");
  });
});

describe("a task's reply", () => {
  it("names the contract holding the payment, the bar, when the windows close and the capture deadline", () => {
    expect(heldIn({ accepted: offer() })).toEqual({ contract: OPERATOR, barBps: 8000, windowsClose: "2026-12-22T18:00:00.000Z", captureDeadline: "2026-12-23T18:00:00.000Z" });
    expect(heldIn({ accepted: { ...offer(), scheme: "exact" } })).toBeUndefined();
    expect(heldIn(undefined)).toBeUndefined();
  });
});

describe("a staged job", () => {
  const STAGED = "0x5555555555555555555555555555555555555555";
  const PRICE = 1_000_000n;
  const day = 86_400;
  const stage = (byte: string, amount = "1000000", windowsClose = CLOSE) => ({ task: `0x${byte.repeat(24)}`, windowsClose, amount });

  /** The desk's staged offer on Base for three stages at the price, all closing together, as its 402 carries it. */
  function staged(extra: Record<string, unknown> = {}, amount = "3000000"): PaymentRequirements {
    const { task: _task, windowsClose: _close, ...rest } = offer().extra;
    return { ...offer(), amount, extra: { ...rest, captureAuthorizer: STAGED, stages: [stage("ab"), stage("cd"), stage("ef")], ...extra } };
  }

  it("hashes its plan into the salt as StagedCapture's saltOf does", () => {
    // The desk pinned this plan's salt to StagedCapture's own saltOf, read on a local chain.
    const vector: Plan = {
      barBps: 8_000,
      stages: [
        { task: `0x${"ab".repeat(24)}`, windowsClose: 1_800_100_000, amount: 1_000_000n },
        { task: `0x${"cd".repeat(24)}`, windowsClose: 1_800_100_000, amount: 2_500_000n },
        { task: "0x0102030405060708090a0b0c0d0e0f101112131415161718", windowsClose: 1_800_200_000, amount: 1n },
      ],
    };
    expect(planSalt(vector)).toBe(29019983846774364267169005594114047360192349550817472411090242292988016330571n);
  });

  it("finds each stage's order where the desk keeps it: the job's id and the stage's index, hashed", () => {
    const job: Hex = `0x${"11".repeat(32)}`;
    expect([0, 2, 15].map((index) => stageOrder(job, index))).toEqual([
      "0x8756c597fb7af9d1a06e4b5dad8686b45a189eb5a3fea39c58052a20d05d7e44",
      "0x60d1f02df0e25a926788c2acd06e7181ae957c729ad3247269a51834b36e0b7c",
      "0x3e818535cd9edb3ee57f7d92dd296950c1389869e411da5089f6c0ee070b2ac5",
    ]);
  });

  it("is paid with what x402's own auth-capture client signs, with the plan's hash in place of a random salt", async () => {
    const ours = await stagedScheme(signer, STAGED, 3, PRICE, () => NOW).createPaymentPayload(2, staged());
    const salt = (ours.payload as { salt: Hex }).salt;
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementationOnce(<T extends ArrayBufferView | null>(bytes: T) => {
      (bytes as unknown as Uint8Array).set(toBytes(salt));
      return bytes;
    });
    const reference = await new AuthCaptureEvmScheme(signer).createPaymentPayload(2, staged());
    expect(ours).toEqual(reference);
    const plan = { barBps: 8000, stages: ["ab", "cd", "ef"].map((byte) => ({ task: `0x${byte.repeat(24)}` as Hex, windowsClose: CLOSE, amount: PRICE })) };
    expect(BigInt(salt)).toBe(planSalt(plan));
    expect(ours.payload).toMatchObject({ authorization: { to: "0x8612dfdc421f80336cd14E8EF9cb1E765dB5ab88", value: "3000000" } });
  });

  const REFUSED: [string, Record<string, unknown>, string, string?][] = [
    ["another contract to hold it", { captureAuthorizer: OPERATOR }, `The desk named ${OPERATOR} to hold the payment, and this server pays only into escrow held by ${STAGED}.`],
    ["a Permit2 transfer", { assetTransferMethod: "permit2" }, "The desk asked for the escrow payment by permit2, and this server signs escrow payments by transfer authorization only."],
    ["no stages", { stages: undefined }, "The desk's staged offer did not state the bar and the stages."],
    ["no bar", { barBps: 0 }, "The desk's staged offer did not state the bar and the stages."],
    ["a stage more than the briefs", { stages: [stage("ab"), stage("cd"), stage("ef"), stage("12")] }, "The desk's staged offer has 4 stages, and this job has 3.", "4000000"],
    ["a stage fewer than the briefs", { stages: [stage("ab"), stage("cd")] }, "The desk's staged offer has 2 stages, and this job has 3.", "2000000"],
    ["a stage over the price", { stages: [stage("ab", "1500000"), stage("cd", "500000"), stage("ef")] }, "The desk's staged offer asks 1500000 for stage 1, and this server pays at most 1000000 a stage."],
    ["a stage that pays nothing", { stages: [stage("ab", "0"), stage("cd"), stage("ef")] }, "The desk's staged offer did not state stage 1's task, when its windows close and what it pays."],
    ["an amount as a number", { stages: [stage("ab"), { ...stage("cd"), amount: 1_000_000 }, stage("ef")] }, "The desk's staged offer did not state stage 2's task, when its windows close and what it pays."],
    ["a short task", { stages: [stage("ab"), stage("cd"), { ...stage("ef"), task: "0xabab" }] }, "The desk's staged offer did not state stage 3's task, when its windows close and what it pays."],
    ["one task for two stages", { stages: [stage("ab"), stage("AB"), stage("ef")] }, "The desk's staged offer names one task for two stages."],
    ["stages that add up to more than it asks", {}, "The desk's staged offer asks 2000000 in all, and its stages add up to 3000000.", "2000000"],
    [
      "a stage closing too far off",
      { stages: [stage("ab"), stage("cd"), stage("ef", "1000000", NOW / 1000 + MAX_HOLD_DAYS * day + 1)], captureDeadline: NOW / 1000 + (MAX_HOLD_DAYS + 1) * day + 1, refundDeadline: NOW / 1000 + (MAX_HOLD_DAYS + 1) * day + 1 },
      "The desk's escrow offer would hold the payment until 2027-01-04T12:00:01.000Z, and this server lets a payment wait at most 14 days for a task's windows to close.",
    ],
    ["a stage already closed", { stages: [stage("ab", "1000000", NOW / 1000), stage("cd"), stage("ef")] }, "The desk's escrow offer has windows that have already closed."],
    ["a capture deadline before the last close", { stages: [stage("ab"), stage("cd"), stage("ef", "1000000", CLOSE + 60)] }, "The desk's escrow offer has a capture deadline that does not follow from when the task's windows close."],
    ["a refund deadline of its own", { refundDeadline: CLOSE + 2 * day }, "The desk's escrow offer has a capture deadline that does not follow from when the task's windows close."],
  ];
  it.each(REFUSED)("is not signed for an offer with %s", async (_, extra, why, amount) => {
    expect(planOf(staged(extra, amount), STAGED, 3, PRICE, NOW)).toBe(why);
    const sign = vi.spyOn(signer, "signTypedData");
    await expect(stagedScheme(signer, STAGED, 3, PRICE, () => NOW).createPaymentPayload(2, staged(extra, amount))).rejects.toThrow(why);
    expect(sign).not.toHaveBeenCalled();
  });

  it("takes stages that close apart, held until a day after the last", () => {
    const later = stage("ef", "1000000", CLOSE + 3_600);
    expect(planOf(staged({ stages: [stage("ab"), stage("cd"), later], captureDeadline: CLOSE + 3_600 + day, refundDeadline: CLOSE + 3_600 + day }), STAGED, 3, PRICE, NOW)).toMatchObject({
      captureDeadline: CLOSE + 3_600 + day,
      plan: { barBps: 8000, stages: [{ windowsClose: CLOSE }, { windowsClose: CLOSE }, { windowsClose: CLOSE + 3_600 }] },
    });
    expect(heldIn({ accepted: staged({ stages: [stage("ab"), stage("cd"), later], captureDeadline: CLOSE + 3_600 + day }) })).toEqual({
      contract: STAGED,
      barBps: 8000,
      windowsClose: "2026-12-22T19:00:00.000Z",
      captureDeadline: "2026-12-23T19:00:00.000Z",
    });
  });

  it("is not signed under x402 version 1", async () => {
    await expect(stagedScheme(signer, STAGED, 3, PRICE, () => NOW).createPaymentPayload(1, staged())).rejects.toThrow("under version 2 only");
  });
});
