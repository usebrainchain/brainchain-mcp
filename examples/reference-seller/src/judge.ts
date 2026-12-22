import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { ExactEvmScheme } from "@x402/evm/exact/client";
import { x402Client, x402HTTPClient } from "@x402/fetch";
import { formatUnits, keccak256, toBytes, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import type { PaymentInfo } from "./escrow.ts";
import { createSpend } from "./spend.ts";

/** What a delivery is judged against. */
export interface Terms {
  title?: string;
  brief: string;
  /** Quality levels, best first. */
  levels: string[];
  /** The index of the lowest level that passes. */
  pass: number;
  checks?: { language: "python" | "javascript"; code: string };
}

/** The body of BrainChain's grade route, as docs.usebrainchain.com/other-networks describes it. */
export interface GradeRequest extends Terms {
  result: string;
  /** The buyer's payment in escrow, which BrainChain pays out or returns on this grade. */
  agreement?: { chain: string; contract: Address; payment: PaymentInfo };
}

/** A grade BrainChain took payment for, and where to read it. */
export interface Paid {
  grade: string;
  status: string;
  units: string;
}

export interface Verdict {
  grade: string;
  accepted: boolean;
  passProbability: number;
  bar: number;
  /** `error` and `output` come only in the reply to the paid request, and can quote the delivery. */
  checks?: { outcome: "passed" | "failed" | "timed out"; error?: string; output?: string };
  /** The public decision page. */
  decision: string;
  paymentTx?: string;
}

export interface JudgeConfig {
  url: string;
  /** Pays at /x402/grades/for/<partner>, at the price BrainChain set for that partner's wallets. */
  partner?: string;
  /** BrainChain's address. The judge pays nobody else. */
  payTo: Address;
  network: `eip155:${number}`;
  asset: Address;
  token: string;
  maxUnits: bigint;
  dailyUnits: bigint;
  /** Where the day's spending is kept. */
  dir: string;
  /** The seller's wallet key. Without one the judge prints each request and pays nothing. */
  key?: Hex;
}

/**
 * A payment signed for one grade, kept with the order before it is sent. The header pays that grade and nothing else:
 * BrainChain answers a header that already paid from its grade, however late it comes again, and never settles it twice.
 */
export interface Signed {
  url: string;
  body: string;
  headers: Record<string, string>;
  /** BrainChain's id for the grade this payment pays. */
  grade: string;
  units: string;
  /** When the authorization expires, in Unix seconds. */
  validBefore: string;
}

export interface Judge {
  url: string;
  /**
   * Signs a payment for a grade within the caps. Undefined when the judge has no key and only printed the request. A
   * payment in escrow that a grade already decided needs no other: that grade comes back, to be read for nothing.
   */
  sign(request: GradeRequest): Promise<Signed | Paid | undefined>;
  /** Sends a signed grade and waits for the verdict. */
  send(signed: Signed, paid: (grade: Paid) => Promise<void>): Promise<Verdict>;
  /** Waits for the verdict of a grade already paid for. Reading it is free; a 4xx other than 408, 425 and 429 ends the wait. */
  read(grade: Paid): Promise<Verdict>;
  /** Whether a signed payment expired without ever reaching BrainChain, so it can never be charged. Its units go back to the day. */
  lapsed(signed: Signed): Promise<boolean>;
  /** The fixed fields BrainChain gives a seller's offer for these terms, held under its `contract`. Free. */
  terms(terms: Terms, contract: Address): Promise<Record<string, unknown> & { task: Hex; barBps: number }>;
  /** Whether the day's cap leaves room for one more grade at the most one may cost. */
  room(): Promise<boolean>;
  /** Whether a text holds the seller's wallet key. */
  leaks(text: string): boolean;
}

/** BrainChain did not answer, so the same payment can be sent again later. */
export class Unanswered extends Error {}

/** The grade was not paid for, so it can be asked for again with a new payment. */
export class Uncharged extends Error {}

const JSON_HEADERS = { "content-type": "application/json", accept: "application/json" };
/** Statuses that say "not now" rather than "no", alongside every 5xx. */
const RETRY_LATER = new Set([408, 425, 429]);
/** BrainChain waits 90 seconds for a verdict before it answers 202. */
const PAID_TIMEOUT_MS = 120_000;
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** BrainChain's id for a grade: the hash of the signed payment with its keys sorted. */
function gradeId(payload: unknown): Hex {
  const canonical = (value: unknown): string => {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    const source = value as Record<string, unknown>;
    const keys = Object.keys(source).filter((key) => source[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(source[key])}`).join(",")}}`;
  };
  return keccak256(toBytes(canonical(payload)));
}

async function json(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json().catch(() => undefined);
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function verdictOf(view: Record<string, unknown>): Verdict {
  const { grade, accepted, passProbability, bar, checks, decision, paymentTx } = view as {
    grade: string;
    accepted?: unknown;
    passProbability?: unknown;
    bar: number;
    checks?: Verdict["checks"];
    decision?: { page?: string; record?: string };
    paymentTx?: string;
  };
  const page = decision?.page ?? decision?.record;
  if (typeof accepted !== "boolean" || typeof passProbability !== "number" || !page) throw new Error(`BrainChain's verdict on grade ${grade} could not be read.`);
  return {
    grade,
    accepted,
    passProbability,
    bar,
    ...(checks ? { checks: { outcome: checks.outcome, ...(checks.error ? { error: checks.error } : {}), ...(checks.output ? { output: checks.output } : {}) } } : {}),
    decision: page,
    ...(paymentTx ? { paymentTx } : {}),
  };
}

export function createJudge(config: JudgeConfig, options: { fetch?: typeof fetch; pollMs?: number; log?: (line: string) => void } = {}): Judge {
  const fetchImpl = options.fetch ?? fetch;
  const pollMs = options.pollMs ?? 10_000;
  const log = options.log ?? console.log;
  const url = config.partner ? `${config.url}/x402/grades/for/${config.partner}` : `${config.url}/x402/grades`;
  const spend = createSpend(join(config.dir, "spend.json"), config.dailyUnits);
  // USDC and USDG, and their test versions, all have 6 decimals.
  const price = (units: bigint) => `${formatUnits(units, 6)} ${config.token}`;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const payer =
    config.key &&
    new x402HTTPClient(
      x402Client.fromConfig({
        schemes: [{ network: config.network, client: new ExactEvmScheme(privateKeyToAccount(config.key)) }],
        spendControls: { allowedAssets: [{ network: config.network, asset: config.asset, maxAmountPerPayment: config.maxUnits.toString() }] },
      }),
    );

  const leaks = (text: string) => config.key !== undefined && text.toLowerCase().includes(config.key.slice(2).toLowerCase());

  async function sign(request: GradeRequest): Promise<Signed | Paid | undefined> {
    if (!payer) {
      log(`dry run, nothing paid: POST ${url}\n${JSON.stringify(request, null, 2)}`);
      return undefined;
    }
    const body = JSON.stringify(request);
    // A grade request is published with its decision, and an accepted delivery goes back to the buyer.
    if (leaks(body)) {
      throw new Error("The grade request holds the seller's wallet key, so it was not sent. Nothing was paid.");
    }
    const offer = await fetchImpl(url, { method: "POST", headers: JSON_HEADERS, body, signal: AbortSignal.timeout(30_000) });
    if (offer.status !== 402) {
      const { error, grade, status } = await json(offer);
      if (request.agreement && offer.status === 409 && typeof grade === "string" && typeof status === "string") return { grade, status, units: "0" };
      throw new Error(`BrainChain answered ${offer.status} before payment${typeof error === "string" ? `: ${sentence(error)}` : "."} Nothing was paid.`);
    }
    const required = payer.getPaymentRequiredResponse((name) => offer.headers.get(name));
    // A transfer authorization is a signature: no approval transaction, and nothing moves until BrainChain settles it.
    const accept = required.accepts.find(
      (a) =>
        a.scheme === "exact" &&
        a.network === config.network &&
        same(a.asset, config.asset) &&
        same(a.payTo, config.payTo) &&
        a.extra?.assetTransferMethod === undefined &&
        typeof a.extra?.name === "string" &&
        a.maxTimeoutSeconds <= 600,
    );
    if (!accept) throw new Error(`BrainChain offers no ${config.token} transfer authorization to ${config.payTo} on ${config.network}. Nothing was paid.`);
    const units = BigInt(accept.amount);
    if (units > config.maxUnits) throw new Error(`A grade costs ${price(units)}, above the per-grade cap of ${price(config.maxUnits)}. Nothing was paid.`);
    const today = await spend.take(units);
    if (today !== undefined) throw new Error(`Grades cost ${price(today)} today, and ${price(units)} more would pass the daily cap of ${price(config.dailyUnits)}. Nothing was paid.`);
    const payment = await payer.createPaymentPayload({ ...required, accepts: [accept] }).catch(async (error: unknown) => {
      await spend.give(units);
      throw error;
    });
    const { authorization } = payment.payload as { authorization: { validBefore: string } };
    return { url, body, headers: payer.encodePaymentSignatureHeader(payment), grade: gradeId(payment.payload), units: units.toString(), validBefore: authorization.validBefore };
  }

  async function send(signed: Signed, paid: (grade: Paid) => Promise<void>): Promise<Verdict> {
    const response = await fetchImpl(signed.url, {
      method: "POST",
      headers: { ...JSON_HEADERS, ...signed.headers },
      body: signed.body,
      signal: AbortSignal.timeout(PAID_TIMEOUT_MS),
    }).catch((error: Error) => error);
    if (!(response instanceof Response)) throw new Unanswered(`BrainChain did not answer the paid request (${response.message}).`);
    const reply = await json(response);
    const reason = sentence(typeof reply.error === "string" ? reply.error : typeof reply.reason === "string" ? reply.reason : `no reason given (${response.status})`);
    const units = BigInt(signed.units);
    if (typeof reply.grade === "string" && typeof reply.status === "string") {
      // The same request from the same wallet is answered from the first grade, and this payment is never settled.
      const charged = same(reply.grade, signed.grade) && reply.state !== "failed";
      if (!charged) await spend.give(units);
      if (reply.state === "failed") throw new Uncharged(`The payment did not go through: ${reason} Nothing was charged.`);
      const taken = { grade: reply.grade, status: reply.status, units: charged ? signed.units : "0" };
      await paid(taken);
      return response.ok && reply.state === "graded" ? verdictOf(reply) : read(taken);
    }
    // 400 is a request BrainChain refused before settling, 403 a wallet that is not the partner's. A 402 is a refused
    // payment unless BrainChain holds the grade: it answers 402 too for a settlement it could not confirm yet.
    if (response.status === 400 || response.status === 403 || (response.status === 402 && !(await holds(signed)))) {
      await spend.give(units);
      throw new Uncharged(`BrainChain refused the payment: ${reason} Nothing was charged.`);
    }
    if (response.status === 402) {
      const taken = { grade: signed.grade, status: `${config.url}/x402/grades/${signed.grade}`, units: signed.units };
      await paid(taken);
      return read(taken);
    }
    if (response.status >= 500) throw new Unanswered(`BrainChain answered ${response.status} to the paid request: ${reason}`);
    throw new Error(`BrainChain answered ${response.status} to the paid request: ${reason} The payment may have gone through.`);
  }

  /** Whether BrainChain holds the grade a payment pays for and has not given it up. */
  async function holds(signed: Signed): Promise<boolean> {
    const response = await fetchImpl(`${config.url}/x402/grades/${signed.grade}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) }).catch(
      (error: Error) => error,
    );
    if (!(response instanceof Response) || (!response.ok && response.status !== 404)) {
      throw new Unanswered(`BrainChain refused the paid request and could not say whether it holds grade ${signed.grade}.`);
    }
    return response.ok && (await json(response)).state !== "failed";
  }

  async function lapsed(signed: Signed): Promise<boolean> {
    if (Number(signed.validBefore) > Date.now() / 1000) return false;
    const response = await fetchImpl(`${config.url}/x402/grades/${signed.grade}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) }).catch(
      (error: Error) => error,
    );
    if (!(response instanceof Response) || (!response.ok && response.status !== 404)) {
      throw new Unanswered(`BrainChain could not say whether it holds grade ${signed.grade}.`);
    }
    if (response.ok) return false;
    await spend.give(BigInt(signed.units));
    return true;
  }

  async function read(taken: Paid): Promise<Verdict> {
    for (;;) {
      const response = await fetchImpl(taken.status, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) }).catch((error: Error) => error);
      if (response instanceof Response && response.status === 404) throw new Error(`BrainChain has no grade ${taken.grade}.`);
      // Any other 4xx is an answer, and asking again would only get it again.
      if (response instanceof Response && response.status >= 400 && response.status < 500 && !RETRY_LATER.has(response.status)) {
        const { error } = await json(response);
        throw new Error(`BrainChain answered ${response.status} when grade ${taken.grade} was read${typeof error === "string" ? `: ${sentence(error)}` : "."}`);
      }
      // BrainChain keeps grading a paid request until it decides, so a read that fails for now is tried again.
      if (!(response instanceof Response) || !response.ok) {
        log(`grade ${taken.grade}: the read failed (${response instanceof Response ? `BrainChain answered ${response.status}` : response.message}); reading it again in ${pollMs / 1000} s.`);
        await sleep(pollMs);
        continue;
      }
      const view = await json(response);
      if (view.state === "graded") return verdictOf(view);
      if (view.state === "failed") {
        await spend.give(BigInt(taken.units));
        throw new Uncharged(`The payment for grade ${taken.grade} did not go through${typeof view.reason === "string" ? `: ${view.reason}` : "."} Nothing was charged.`);
      }
      await sleep(pollMs);
    }
  }

  async function terms(asked: Terms, contract: Address) {
    const response = await fetchImpl(`${config.url}/x402/grades/terms`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(asked), signal: AbortSignal.timeout(10_000) });
    const reply = await json(response);
    if (!response.ok) throw new Error(`BrainChain answered ${response.status} for the terms of an order${typeof reply.error === "string" ? `: ${sentence(reply.error)}` : "."}`);
    const accepts = (Array.isArray(reply.accepts) ? reply.accepts : []) as { network?: string; asset?: string; extra?: Record<string, unknown> }[];
    const extra = accepts.find((a) => a.network === config.network && typeof a.asset === "string" && same(a.asset, config.asset))?.extra;
    const { task, barBps, captureAuthorizer, minFeeBps, maxFeeBps } = extra ?? {};
    if (typeof captureAuthorizer !== "string" || !same(captureAuthorizer, contract)) throw new Error(`BrainChain does not judge payments held under ${contract} on ${config.network}.`);
    if (typeof task !== "string" || !/^0x[0-9a-f]{48}$/i.test(task) || typeof barBps !== "number" || !Number.isInteger(barBps) || barBps < 1 || barBps > 10_000 || minFeeBps !== 0 || maxFeeBps !== 0) {
      throw new Error("BrainChain's terms for an order could not be read.");
    }
    return { ...extra, task: task as Hex, barBps };
  }

  return { url, sign, send, read, lapsed, terms, leaks, room: () => spend.room(config.maxUnits) };
}
