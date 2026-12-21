import { AuthCaptureEvmScheme } from "@x402/evm/auth-capture/client";
import type { PaymentRequirements } from "@x402/fetch";
import { toBytes, verifyTypedData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { escrowScheme, heldIn, holdOf, MAX_HOLD_DAYS, nonceOf, saltOf, type PaymentInfo } from "./escrow.js";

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
