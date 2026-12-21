import { AUTH_CAPTURE_ESCROW_V1_1_ADDRESS, EIP3009_TOKEN_COLLECTOR_ADDRESS, type ClientEvmSigner } from "@x402/evm";
import type { PaymentRequirements, SchemeNetworkClient } from "@x402/fetch";
import { encodeAbiParameters, getAddress, isAddress, keccak256, parseAbiParameters, toHex, zeroAddress, type Hex } from "viem";

/**
 * Tasks paid into escrow. The payment goes into the commerce-payments escrow on the paying chain, with BrainChain's
 * JudgedCapture as its operator, and only BrainChain's final decision moves it: to the desk when the work is accepted
 * at or above the bar, back to the paying wallet in full otherwise. With no decision by the capture deadline, the
 * paying wallet takes it back itself.
 *
 * JudgedCapture reads the desk's terms from the payment's salt: the task, the bar and when the task's dispute and
 * appeal windows close. x402's own auth-capture client signs a random salt, which the desk refuses, so the terms are
 * signed here, after every one has been checked.
 */
export const AUTH_CAPTURE = "auth-capture";

/** JudgedCapture's capture deadline comes this long after the windows close, and the refund deadline with it. */
const CAPTURE_MARGIN = 86_400;
/** The longest this server lets a payment wait in escrow for the task's windows to close. */
export const MAX_HOLD_DAYS = 14;

/** What the payer signs into the salt. */
export interface Terms {
  /** bytes24. */
  task: Hex;
  barBps: number;
  windowsClose: number;
}

export interface PaymentInfo {
  operator: `0x${string}`;
  payer: `0x${string}`;
  receiver: `0x${string}`;
  token: `0x${string}`;
  maxAmount: bigint;
  preApprovalExpiry: number;
  authorizationExpiry: number;
  refundExpiry: number;
  minFeeBps: number;
  maxFeeBps: number;
  feeReceiver: `0x${string}`;
  salt: bigint;
}

export const saltOf = ({ task, barBps, windowsClose }: Terms): bigint => (BigInt(task) << 64n) | (BigInt(barBps) << 48n) | BigInt(windowsClose);

const PAYMENT_INFO_TYPEHASH = keccak256(
  toHex("PaymentInfo(address operator,address payer,address receiver,address token,uint120 maxAmount,uint48 preApprovalExpiry,uint48 authorizationExpiry,uint48 refundExpiry,uint16 minFeeBps,uint16 maxFeeBps,address feeReceiver,uint256 salt)"),
);
const [paymentInfoTuple] = parseAbiParameters(
  "(address operator, address payer, address receiver, address token, uint120 maxAmount, uint48 preApprovalExpiry, uint48 authorizationExpiry, uint48 refundExpiry, uint16 minFeeBps, uint16 maxFeeBps, address feeReceiver, uint256 salt)",
);

/** The nonce the payer's authorization carries: the escrow's hash of the payment with the payer left out. */
export function nonceOf(info: PaymentInfo, chainId: number): Hex {
  const inner = keccak256(encodeAbiParameters([{ type: "bytes32" }, paymentInfoTuple], [PAYMENT_INFO_TYPEHASH, { ...info, payer: zeroAddress }]));
  return keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "bytes32" }], [BigInt(chainId), AUTH_CAPTURE_ESCROW_V1_1_ADDRESS, inner]));
}

const RECEIVE_WITH_AUTHORIZATION = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
const whole = (value: unknown, low: number, high: number): value is number => Number.isSafeInteger(value) && (value as number) >= low && (value as number) <= high;

export interface Hold {
  terms: Terms;
  captureDeadline: number;
  name: string;
  version: string;
  feeReceiver: `0x${string}`;
  feeBps: { min: number; max: number };
}

/**
 * The escrow terms in a desk's offer, or why this server will not sign them. The escrow and JudgedCapture enforce
 * what follows from these terms, so the checks here are on what they cannot see: that the payment goes into the
 * escrow BrainChain uses, under BrainChain's own contract, and that it cannot be held past a reasonable time.
 */
export function holdOf(requirements: PaymentRequirements, operator: `0x${string}`, nowMs: number): Hold | string {
  const extra = requirements.extra ?? {};
  const { captureAuthorizer, authCaptureEscrow, assetTransferMethod, name, version, feeRecipient, minFeeBps, maxFeeBps, task, barBps, windowsClose, captureDeadline, refundDeadline } = extra;
  if (!same(captureAuthorizer, operator)) return `The desk named ${String(captureAuthorizer)} to hold the payment, and this server pays only into escrow held by ${operator}.`;
  if (!same(authCaptureEscrow, AUTH_CAPTURE_ESCROW_V1_1_ADDRESS)) return `The desk named ${String(authCaptureEscrow)} as the escrow, not ${AUTH_CAPTURE_ESCROW_V1_1_ADDRESS}.`;
  if ((assetTransferMethod ?? "eip3009") !== "eip3009") return `The desk asked for the escrow payment by ${String(assetTransferMethod)}, and this server signs escrow payments by transfer authorization only.`;
  if (typeof name !== "string" || !name || typeof version !== "string" || !version) return "The desk's escrow offer did not name the token's signing domain.";
  if (typeof feeRecipient !== "string" || !isAddress(feeRecipient) || !whole(minFeeBps, 0, 10_000) || !whole(maxFeeBps, minFeeBps, 10_000)) return "The desk's escrow offer did not state its fee terms.";
  if (typeof task !== "string" || !/^0x[0-9a-fA-F]{48}$/.test(task) || !whole(barBps, 1, 10_000) || !whole(windowsClose, 1, 2 ** 48 - 1)) return "The desk's escrow offer did not state the task, the bar and when its windows close.";
  const now = Math.floor(nowMs / 1000);
  if (windowsClose <= now) return "The desk's escrow offer has windows that have already closed.";
  if (windowsClose > now + MAX_HOLD_DAYS * 86_400) {
    return `The desk's escrow offer would hold the payment until ${new Date(windowsClose * 1000).toISOString()}, and this server lets a payment wait at most ${MAX_HOLD_DAYS} days for a task's windows to close.`;
  }
  if (captureDeadline !== windowsClose + CAPTURE_MARGIN || refundDeadline !== captureDeadline) return "The desk's escrow offer has a capture deadline that does not follow from when the task's windows close.";
  return { terms: { task: task as Hex, barBps, windowsClose }, captureDeadline, name, version, feeReceiver: getAddress(feeRecipient), feeBps: { min: minFeeBps, max: maxFeeBps } };
}

/** An x402 client for tasks paid into escrow under `operator`, BrainChain's JudgedCapture on the paying chain. */
export function escrowScheme(signer: ClientEvmSigner, operator: `0x${string}`, now = () => Date.now()): SchemeNetworkClient {
  return {
    scheme: AUTH_CAPTURE,
    async createPaymentPayload(x402Version, requirements) {
      if (x402Version !== 2) throw new Error(`The desk offered escrow under x402 version ${x402Version}, and this server pays into escrow under version 2 only.`);
      const hold = holdOf(requirements, operator, now());
      if (typeof hold === "string") throw new Error(hold);
      const chainId = Number(requirements.network.split(":")[1]);
      const validBefore = Math.floor(now() / 1000) + requirements.maxTimeoutSeconds;
      const salt = saltOf(hold.terms);
      const info: PaymentInfo = {
        operator: getAddress(operator),
        payer: signer.address,
        receiver: getAddress(requirements.payTo),
        token: getAddress(requirements.asset),
        maxAmount: BigInt(requirements.amount),
        preApprovalExpiry: validBefore,
        authorizationExpiry: hold.captureDeadline,
        refundExpiry: hold.captureDeadline,
        minFeeBps: hold.feeBps.min,
        maxFeeBps: hold.feeBps.max,
        feeReceiver: hold.feeReceiver,
        salt,
      };
      const authorization = { from: signer.address, to: EIP3009_TOKEN_COLLECTOR_ADDRESS, value: requirements.amount, validAfter: "0", validBefore: String(validBefore), nonce: nonceOf(info, chainId) };
      const signature = await signer.signTypedData({
        domain: { name: hold.name, version: hold.version, chainId, verifyingContract: info.token },
        types: RECEIVE_WITH_AUTHORIZATION,
        primaryType: "ReceiveWithAuthorization",
        message: { ...authorization, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(validBefore) },
      });
      return { x402Version, payload: { authorization, signature, salt: toHex(salt, { size: 32 }) } };
    },
  };
}

/** What a task's reply says of a payment signed into escrow, read back from the offer it was signed for. */
export function heldIn(signed: { accepted?: PaymentRequirements } | undefined): Record<string, unknown> | undefined {
  const extra = signed?.accepted?.scheme === AUTH_CAPTURE ? signed.accepted.extra : undefined;
  if (!extra || typeof extra.windowsClose !== "number" || typeof extra.captureDeadline !== "number") return undefined;
  const at = (seconds: number) => new Date(seconds * 1000).toISOString();
  return { contract: extra.captureAuthorizer, barBps: extra.barBps, windowsClose: at(extra.windowsClose), captureDeadline: at(extra.captureDeadline) };
}
