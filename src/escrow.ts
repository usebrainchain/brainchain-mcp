import { AUTH_CAPTURE_ESCROW_V1_1_ADDRESS, EIP3009_TOKEN_COLLECTOR_ADDRESS, type ClientEvmSigner } from "@x402/evm";
import type { PaymentRequirements, SchemeNetworkClient } from "@x402/fetch";
import { concat, encodeAbiParameters, getAddress, isAddress, keccak256, parseAbiParameters, toHex, zeroAddress, type Hex } from "viem";

/**
 * Tasks paid into escrow. The payment goes into the commerce-payments escrow on the paying chain, with BrainChain's
 * JudgedCapture as its operator, and only BrainChain's final decision moves it: to the desk when the work is accepted
 * at or above the bar, back to the paying wallet in full otherwise. With no decision by the capture deadline, the
 * paying wallet takes it back itself.
 *
 * JudgedCapture reads the desk's terms from the payment's salt: the task, the bar and when the task's dispute and
 * appeal windows close. x402's own auth-capture client signs a random salt, which the desk refuses, so the terms are
 * signed here, after every one has been checked.
 *
 * A staged job is one payment for several tasks, held under BrainChain's StagedCapture on Base: each stage's amount
 * goes to the desk when that stage's work is accepted, and the amounts of refused stages go back to the paying wallet
 * once every stage is decided. Its salt is the hash of the plan, every stage's task, close and amount.
 *
 * Another seller's payment is held under JudgedCapture too, when its 402 carries the terms BrainChain gives for the
 * work. The task in its salt is then a hash of what the work is judged against, which the desk computes.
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

/** The escrow's getHash: the id it keeps a payment under. */
export function hashOf(info: PaymentInfo, chainId: number): Hex {
  const inner = keccak256(encodeAbiParameters([{ type: "bytes32" }, paymentInfoTuple], [PAYMENT_INFO_TYPEHASH, info]));
  return keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "bytes32" }], [BigInt(chainId), AUTH_CAPTURE_ESCROW_V1_1_ADDRESS, inner]));
}

/** The nonce the payer's authorization carries: the escrow's hash of the payment with the payer left out. */
export const nonceOf = (info: PaymentInfo, chainId: number): Hex => hashOf({ ...info, payer: zeroAddress }, chainId);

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

/** What every escrow offer of the desk's names besides its terms: the token's signing domain and the fee. */
interface Offered {
  name: string;
  version: string;
  feeReceiver: `0x${string}`;
  feeBps: { min: number; max: number };
}

export interface Hold extends Offered {
  terms: Terms;
  captureDeadline: number;
}

/**
 * Why this server will not sign into the escrow an offer names, or what it names besides its terms. The checks are on
 * what the escrow and BrainChain's contract cannot see: that the payment goes into the escrow BrainChain uses, under
 * BrainChain's own contract, by transfer authorization.
 */
function offered(extra: Record<string, unknown>, operator: `0x${string}`): Offered | string {
  const { captureAuthorizer, authCaptureEscrow, assetTransferMethod, name, version, feeRecipient, minFeeBps, maxFeeBps } = extra;
  if (!same(captureAuthorizer, operator)) return `The desk named ${String(captureAuthorizer)} to hold the payment, and this server pays only into escrow held by ${operator}.`;
  if (!same(authCaptureEscrow, AUTH_CAPTURE_ESCROW_V1_1_ADDRESS)) return `The desk named ${String(authCaptureEscrow)} as the escrow, not ${AUTH_CAPTURE_ESCROW_V1_1_ADDRESS}.`;
  if ((assetTransferMethod ?? "eip3009") !== "eip3009") return `The desk asked for the escrow payment by ${String(assetTransferMethod)}, and this server signs escrow payments by transfer authorization only.`;
  if (typeof name !== "string" || !name || typeof version !== "string" || !version) return "The desk's escrow offer did not name the token's signing domain.";
  if (typeof feeRecipient !== "string" || !isAddress(feeRecipient) || !whole(minFeeBps, 0, 10_000) || !whole(maxFeeBps, minFeeBps, 10_000)) return "The desk's escrow offer did not state its fee terms.";
  return { name, version, feeReceiver: getAddress(feeRecipient), feeBps: { min: minFeeBps, max: maxFeeBps } };
}

/** Why a payment would wait too long for windows that close at `close`, or undefined when it would not. */
function tooLong(close: number, now: number): string | undefined {
  if (close <= now) return "The desk's escrow offer has windows that have already closed.";
  if (close <= now + MAX_HOLD_DAYS * 86_400) return undefined;
  return `The desk's escrow offer would hold the payment until ${new Date(close * 1000).toISOString()}, and this server lets a payment wait at most ${MAX_HOLD_DAYS} days for a task's windows to close.`;
}

/** Why a capture deadline does not follow from the last close, or undefined when it does. */
const offDeadline = (extra: Record<string, unknown>, lastClose: number) =>
  extra.captureDeadline !== lastClose + CAPTURE_MARGIN || extra.refundDeadline !== extra.captureDeadline ? "The desk's escrow offer has a capture deadline that does not follow from when the task's windows close." : undefined;

/**
 * The escrow terms in a desk's offer, or why this server will not sign them. The escrow and JudgedCapture enforce
 * what follows from these terms, so the checks here are on what they cannot see, and that the payment cannot be held
 * past a reasonable time.
 */
export function holdOf(requirements: PaymentRequirements, operator: `0x${string}`, nowMs: number): Hold | string {
  const extra = requirements.extra ?? {};
  const named = offered(extra, operator);
  if (typeof named === "string") return named;
  const { task, barBps, windowsClose, captureDeadline } = extra;
  if (typeof task !== "string" || !/^0x[0-9a-fA-F]{48}$/.test(task) || !whole(barBps, 1, 10_000) || !whole(windowsClose, 1, 2 ** 48 - 1)) return "The desk's escrow offer did not state the task, the bar and when its windows close.";
  const problem = tooLong(windowsClose, Math.floor(nowMs / 1000)) ?? offDeadline(extra, windowsClose);
  if (problem) return problem;
  return { ...named, terms: { task: task as Hex, barBps, windowsClose }, captureDeadline: captureDeadline as number };
}

/** Signs the payer's transfer authorization to the escrow's collector, for exactly the amount offered, under `salt`. */
async function authorize(signer: ClientEvmSigner, requirements: PaymentRequirements, operator: `0x${string}`, named: Offered, salt: bigint, captureDeadline: number, nowMs: number, refundDeadline = captureDeadline) {
  const chainId = Number(requirements.network.split(":")[1]);
  const validBefore = Math.floor(nowMs / 1000) + requirements.maxTimeoutSeconds;
  const info: PaymentInfo = {
    operator: getAddress(operator),
    payer: signer.address,
    receiver: getAddress(requirements.payTo),
    token: getAddress(requirements.asset),
    maxAmount: BigInt(requirements.amount),
    preApprovalExpiry: validBefore,
    authorizationExpiry: captureDeadline,
    refundExpiry: refundDeadline,
    minFeeBps: named.feeBps.min,
    maxFeeBps: named.feeBps.max,
    feeReceiver: named.feeReceiver,
    salt,
  };
  const authorization = { from: signer.address, to: EIP3009_TOKEN_COLLECTOR_ADDRESS, value: requirements.amount, validAfter: "0", validBefore: String(validBefore), nonce: nonceOf(info, chainId) };
  const signature = await signer.signTypedData({
    domain: { name: named.name, version: named.version, chainId, verifyingContract: info.token },
    types: RECEIVE_WITH_AUTHORIZATION,
    primaryType: "ReceiveWithAuthorization",
    message: { ...authorization, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(validBefore) },
  });
  return { authorization, signature, salt: toHex(salt, { size: 32 }) };
}

/** An x402 client for tasks paid into escrow under `operator`, BrainChain's JudgedCapture on the paying chain. */
export function escrowScheme(signer: ClientEvmSigner, operator: `0x${string}`, now = () => Date.now()): SchemeNetworkClient {
  return {
    scheme: AUTH_CAPTURE,
    async createPaymentPayload(x402Version, requirements) {
      if (x402Version !== 2) throw new Error(`The desk offered escrow under x402 version ${x402Version}, and this server pays into escrow under version 2 only.`);
      const at = now();
      const hold = holdOf(requirements, operator, at);
      if (typeof hold === "string") throw new Error(hold);
      return { x402Version, payload: await authorize(signer, requirements, operator, hold, saltOf(hold.terms), hold.captureDeadline, at) };
    },
  };
}

export interface SellerHold extends Hold {
  refundDeadline: number;
}

/**
 * The escrow terms in another seller's offer, or why this server will not sign them. `judged` is the accept BrainChain
 * gives for what the work is judged against: the offer must carry each of its fields unchanged, the task among them, so
 * the payment moves on a grade against the buyer's own terms and no others. The seller sets only its price and times.
 */
export function sellerHoldOf(requirements: PaymentRequirements, judged: Record<string, unknown>, operator: `0x${string}`, nowMs: number): SellerHold | string {
  const named = offered(judged, operator);
  if (typeof named === "string") return named;
  const { task, barBps } = judged;
  if (typeof task !== "string" || !/^0x[0-9a-fA-F]{48}$/.test(task) || !whole(barBps, 1, 10_000)) return "BrainChain's terms did not state the task and the bar.";
  const extra = requirements.extra ?? {};
  if (!same(extra.task, task)) return "The seller's offer names another task than BrainChain gives for this brief, so its payment would be judged on other terms. Send the title, brief, levels, pass, checks and schema exactly as the seller states them.";
  for (const [field, value] of Object.entries(judged)) {
    if (!(typeof value === "string" ? same(extra[field], value) : extra[field] === value)) return `The seller's offer has ${field} as ${JSON.stringify(extra[field])}, and BrainChain's terms have ${JSON.stringify(value)}.`;
  }
  const { windowsClose, captureDeadline, refundDeadline } = extra;
  const last = 2 ** 48 - 1;
  if (!whole(windowsClose, 1, last) || !whole(captureDeadline, 1, last) || !whole(refundDeadline, 1, last)) return "The seller's offer did not state when its windows close, its capture deadline and its refund deadline.";
  const now = Math.floor(nowMs / 1000);
  if (windowsClose <= now) return "The seller's offer has windows that have already closed.";
  if (captureDeadline < windowsClose + CAPTURE_MARGIN || refundDeadline < captureDeadline) return "The seller's offer needs a capture deadline at least a day after its windows close, and a refund deadline no earlier than that.";
  if (captureDeadline > now + MAX_HOLD_DAYS * 86_400 + CAPTURE_MARGIN) return `The seller's offer could hold the payment until ${new Date(captureDeadline * 1000).toISOString()}, and this server lets a payment wait at most ${MAX_HOLD_DAYS + 1} days.`;
  return { ...named, terms: { task: task as Hex, barBps, windowsClose }, captureDeadline, refundDeadline };
}

/** An x402 client for another seller's payment, held under `operator` on the terms BrainChain gave as `judged`. */
export function sellerScheme(signer: ClientEvmSigner, operator: `0x${string}`, judged: Record<string, unknown>, now = () => Date.now()): SchemeNetworkClient {
  return {
    scheme: AUTH_CAPTURE,
    async createPaymentPayload(x402Version, requirements) {
      const at = now();
      const hold = sellerHoldOf(requirements, judged, operator, at);
      if (typeof hold === "string") throw new Error(hold);
      return { x402Version, payload: await authorize(signer, requirements, operator, hold, saltOf(hold.terms), hold.captureDeadline, at, hold.refundDeadline) };
    },
  };
}

/** StagedCapture's MAX_STAGES. A staged job has at least two: a single task is posted on its own. */
export const MAX_STAGES = 16;

/** One stage of a staged job, as StagedCapture keeps it: its task, when its windows close, and what it pays. */
export interface Stage {
  /** bytes24. */
  task: Hex;
  windowsClose: number;
  amount: bigint;
}

/** What the payer of a staged job signs: the bar every stage is held to, and the stages. Its hash is the salt. */
export interface Plan {
  barBps: number;
  stages: Stage[];
}

const [stagesParameter] = parseAbiParameters("(bytes24 task, uint48 windowsClose, uint120 amount)[]");

/** StagedCapture's saltOf: the plan's hash. */
export const planSalt = (plan: Plan): bigint => BigInt(keccak256(encodeAbiParameters([{ type: "uint16" }, stagesParameter], [plan.barBps, plan.stages])));

/** The desk's id for one stage's order: the job's id, the hash of the signed payment, then the stage's index, hashed. */
export const stageOrder = (job: Hex, index: number): Hex => keccak256(concat([job, toHex(index, { size: 1 })]));

export interface StagedHold extends Offered {
  plan: Plan;
  captureDeadline: number;
}

/**
 * The plan in a desk's staged offer for `count` stages, or why this server will not sign it. StagedCapture holds the
 * payment to the plan registered under its hash, so the checks here are what it cannot know: that the plan has one
 * stage for each brief sent, at no more than `perStage` each, adding up to the amount signed, and that no stage's
 * payment waits past a reasonable time.
 */
export function planOf(requirements: PaymentRequirements, operator: `0x${string}`, count: number, perStage: bigint, nowMs: number): StagedHold | string {
  const extra = requirements.extra ?? {};
  const named = offered(extra, operator);
  if (typeof named === "string") return named;
  const { barBps, stages, captureDeadline } = extra;
  if (!whole(barBps, 1, 10_000) || !Array.isArray(stages)) return "The desk's staged offer did not state the bar and the stages.";
  if (stages.length !== count) return `The desk's staged offer has ${stages.length} stages, and this job has ${count}.`;
  const now = Math.floor(nowMs / 1000);
  const plan: Plan = { barBps, stages: [] };
  for (const [i, stage] of (stages as unknown[]).entries()) {
    const { task, windowsClose, amount } = (stage ?? {}) as Record<string, unknown>;
    if (typeof task !== "string" || !/^0x[0-9a-fA-F]{48}$/.test(task) || !whole(windowsClose, 1, 2 ** 48 - 1) || typeof amount !== "string" || !/^[1-9]\d{0,35}$/.test(amount)) {
      return `The desk's staged offer did not state stage ${i + 1}'s task, when its windows close and what it pays.`;
    }
    if (BigInt(amount) > perStage) return `The desk's staged offer asks ${amount} for stage ${i + 1}, and this server pays at most ${perStage} a stage.`;
    const problem = tooLong(windowsClose, now);
    if (problem) return problem;
    plan.stages.push({ task: task as Hex, windowsClose, amount: BigInt(amount) });
  }
  if (new Set(plan.stages.map((s) => s.task.toLowerCase())).size !== count) return "The desk's staged offer names one task for two stages.";
  const total = plan.stages.reduce((sum, s) => sum + s.amount, 0n);
  if (total !== BigInt(requirements.amount)) return `The desk's staged offer asks ${requirements.amount} in all, and its stages add up to ${total}.`;
  const problem = offDeadline(extra, Math.max(...plan.stages.map((s) => s.windowsClose)));
  if (problem) return problem;
  return { ...named, plan, captureDeadline: captureDeadline as number };
}

/** An x402 client for a staged job of `count` stages, its one payment held under `operator`, BrainChain's StagedCapture. */
export function stagedScheme(signer: ClientEvmSigner, operator: `0x${string}`, count: number, perStage: bigint, now = () => Date.now()): SchemeNetworkClient {
  return {
    scheme: AUTH_CAPTURE,
    async createPaymentPayload(x402Version, requirements) {
      if (x402Version !== 2) throw new Error(`The desk offered escrow under x402 version ${x402Version}, and this server pays into escrow under version 2 only.`);
      const at = now();
      const hold = planOf(requirements, operator, count, perStage, at);
      if (typeof hold === "string") throw new Error(hold);
      return { x402Version, payload: await authorize(signer, requirements, operator, hold, planSalt(hold.plan), hold.captureDeadline, at) };
    },
  };
}

/** The terms the escrow keeps a signed payment under, read back from what was signed and the offer it was signed for. */
export function infoOf(signed: { accepted?: PaymentRequirements; payload: Record<string, unknown> }): PaymentInfo | undefined {
  const { accepted, payload } = signed;
  const extra = accepted?.extra;
  if (accepted?.scheme !== AUTH_CAPTURE || !extra) return undefined;
  const { from, validBefore } = payload.authorization as { from: `0x${string}`; validBefore: string };
  return {
    operator: getAddress(extra.captureAuthorizer as string),
    payer: from,
    receiver: getAddress(accepted.payTo),
    token: getAddress(accepted.asset),
    maxAmount: BigInt(accepted.amount),
    preApprovalExpiry: Number(validBefore),
    authorizationExpiry: extra.captureDeadline as number,
    refundExpiry: extra.refundDeadline as number,
    minFeeBps: extra.minFeeBps as number,
    maxFeeBps: extra.maxFeeBps as number,
    feeReceiver: getAddress(extra.feeRecipient as string),
    salt: BigInt(payload.salt as Hex),
  };
}

/** What a task's reply says of a payment signed into escrow, read back from the offer it was signed for. */
export function heldIn(signed: { accepted?: PaymentRequirements } | undefined): Record<string, unknown> | undefined {
  const extra = signed?.accepted?.scheme === AUTH_CAPTURE ? signed.accepted.extra : undefined;
  // A staged job's windows close stage by stage; the payment waits for the last.
  const closes = Array.isArray(extra?.stages) ? (extra.stages as { windowsClose?: unknown }[]).map((s) => s.windowsClose) : [extra?.windowsClose];
  if (!extra || !closes.every((close) => typeof close === "number") || typeof extra.captureDeadline !== "number") return undefined;
  const at = (seconds: number) => new Date(seconds * 1000).toISOString();
  return { contract: extra.captureAuthorizer, barBps: extra.barBps, windowsClose: at(Math.max(...(closes as number[]))), captureDeadline: at(extra.captureDeadline) };
}
