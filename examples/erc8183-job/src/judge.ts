import { join } from "node:path";
import { rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { ExactEvmScheme } from "@x402/evm/exact/client";
import { x402Client, x402HTTPClient } from "@x402/fetch";
import { formatUnits, keccak256, recoverTypedDataAddress, toBytes, type Address, type Hex, type PrivateKeyAccount } from "viem";

import type { Job } from "./chain.ts";
import { DECISION_DOMAIN, DECISION_TYPES, JOBS, NETWORK, USDC } from "./contracts.ts";
import { readJson, writeJson } from "./files.ts";

const DESK = "https://brain.usebrainchain.com";
/** BrainChain's address on Base, and the most one grade may cost. Nothing else is paid from here. */
const PAY_TO = "0x97D558417c3D61f1074422AD843e1Db1E565b952";
const MAX_UNITS = 250_000n;

/** The evaluator's Decision as BrainChain returns it, integers in decimal, with its signature. */
export interface Signed {
  decision: {
    jobContract: Address;
    jobId: string;
    deliverable: Hex;
    appeal: boolean;
    accept: boolean;
    confidenceBps: number;
    logChainId: string;
    decisionLog: Address;
    decisionId: string;
  };
  signature: Hex;
  completes: boolean;
}

/** A payment kept on disk before it is sent. Its header pays for this one grade, however often it is sent. */
interface Payment {
  grade: Hex;
  body: string;
  headers: Record<string, string>;
  validBefore: number;
}

/** A grade to read: one this wallet paid for, or one the other party did. */
interface Taken {
  grade: Hex;
}

export interface Judge {
  /** Throws unless BrainChain judges ERC-8183 jobs now and can grade work against this brief. Free. */
  takes(id: bigint, brief: string): Promise<void>;
  /** BrainChain's signed decision on the job, or its ruling on the appeal. Without `pay`, undefined when it would have to be paid for. */
  decision(job: Job, result: string, ruling: boolean, brain: Address, pay: boolean): Promise<Signed | undefined>;
}

const HEADERS = { "content-type": "application/json", accept: "application/json" };
const usdc = (units: bigint) => `${formatUnits(units, 6)} USDC`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isGrade = (value: unknown): value is Hex => typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value);

/** BrainChain's id for a grade: the hash of the signed payment with its keys sorted. */
export function gradeId(payload: unknown): Hex {
  const canonical = (value: unknown): string => {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    const source = value as Record<string, unknown>;
    const keys = Object.keys(source).filter((key) => source[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(source[key])}`).join(",")}}`;
  };
  return keccak256(toBytes(canonical(payload)));
}

export function createJudge(options: { dir: string; account?: PrivateKeyAccount; fetch?: typeof fetch; log?: (line: string) => void; pollMs?: number; waitMs?: number }): Judge {
  const fetchImpl = options.fetch ?? fetch;
  const log = options.log ?? console.log;
  const pollMs = options.pollMs ?? 10_000;
  const waitMs = options.waitMs ?? 900_000;
  const url = `${DESK}/x402/grades`;

  async function ask(target: string, init: RequestInit, timeout = 30_000): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
    const response = await fetchImpl(target, { ...init, signal: AbortSignal.timeout(timeout) });
    const body: unknown = await response.json().catch(() => undefined);
    return { status: response.status, headers: response.headers, body: typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {} };
  }
  const post = (body: string, headers: Record<string, string> = {}, timeout?: number) => ask(url, { method: "POST", headers: { ...HEADERS, ...headers }, body }, timeout);
  const read = (grade: Hex) => ask(`${url}/${grade}`, { headers: { accept: "application/json" } });
  const why = (reply: { status: number; body: Record<string, unknown> }) => (typeof reply.body.error === "string" ? reply.body.error : `BrainChain answered ${reply.status}.`);

  async function takes(id: bigint, brief: string): Promise<void> {
    // A job with no delivery yet is answered 409 where BrainChain judges jobs, and 400 where it does not or cannot read the brief.
    const reply = await post(JSON.stringify({ brief, result: "Not delivered yet.", agreement: { chain: NETWORK, contract: JOBS, id: id.toString() } }));
    if (reply.status === 409) return;
    if (reply.status === 400 && /agreement/i.test(why(reply))) throw new Error("BrainChain is not judging ERC-8183 jobs at the moment, so a funded job would wait for its expiry. Nothing was sent.");
    if (reply.status === 400) throw new Error(`BrainChain cannot grade work against this brief: ${why(reply)}`);
    throw new Error(`BrainChain could not say whether it would judge this job (${reply.status}). Nothing was sent; try again.`);
  }

  async function sign(offer: Headers, body: string, account: PrivateKeyAccount): Promise<Payment> {
    const payer = new x402HTTPClient(
      x402Client.fromConfig({
        schemes: [{ network: NETWORK, client: new ExactEvmScheme(account) }],
        spendControls: { allowedAssets: [{ network: NETWORK, asset: USDC, maxAmountPerPayment: MAX_UNITS.toString() }] },
      }),
    );
    const required = payer.getPaymentRequiredResponse((name) => offer.get(name));
    // A transfer authorization is a signature: no approval, and nothing moves until BrainChain settles it.
    const accept = required.accepts.find(
      (a) =>
        a.scheme === "exact" &&
        a.network === NETWORK &&
        same(a.asset, USDC) &&
        same(a.payTo, PAY_TO) &&
        a.extra?.assetTransferMethod === undefined &&
        a.maxTimeoutSeconds <= 600 &&
        BigInt(a.amount) <= MAX_UNITS,
    );
    if (!accept) throw new Error(`BrainChain's offer is not a transfer of at most ${usdc(MAX_UNITS)} on Base to ${PAY_TO}. Nothing was paid.`);
    const payment = await payer.createPaymentPayload({ ...required, accepts: [accept] });
    const { authorization } = payment.payload as { authorization: { validBefore: string } };
    log(`Paying ${usdc(BigInt(accept.amount))} on Base for a grade.`);
    return { grade: gradeId(payment.payload), body, headers: payer.encodePaymentSignatureHeader(payment), validBefore: Number(authorization.validBefore) };
  }

  /** Sends a payment, once or again. Returns the grade that answers it, or throws whether it was charged. */
  async function pay(payment: Payment, file: string): Promise<Taken> {
    const again = "Run the same command again: it sends this payment again, never a second one.";
    const reply = await post(payment.body, payment.headers, 120_000).catch((error: Error) => error);
    if (reply instanceof Error) throw new Error(`BrainChain did not answer the paid request (${reply.message}). ${again}`);
    if (isGrade(reply.body.grade)) {
      if (reply.body.grade !== payment.grade) {
        // Another grade already stands for this job, so this payment is never settled.
        await writeJson(file, { grade: reply.body.grade });
        return { grade: reply.body.grade };
      }
      if (reply.body.state !== "failed") return { grade: payment.grade };
      await rm(file, { force: true });
      throw new Error("The payment did not go through. Nothing was charged.");
    }
    if (reply.status >= 500 || reply.status === 429) throw new Error(`BrainChain answered ${reply.status} to the paid request. ${again}`);
    // A 402 also answers a settlement BrainChain could not confirm in time. It then holds the grade.
    const held = await read(payment.grade).catch(() => undefined);
    if (held?.status === 200 && held.body.state !== "failed") return { grade: payment.grade };
    if (held?.status !== 404 && held?.status !== 200) throw new Error(`BrainChain refused the paid request, and whether it was charged could not be read. ${again}`);
    await rm(file, { force: true });
    throw new Error(`BrainChain refused the payment: ${why(reply)} Nothing was charged.`);
  }

  /** The grade a file already stands for. A payment that can no longer be charged is dropped. */
  async function resume(file: string): Promise<Taken | Payment | undefined> {
    const saved = await readJson<Payment | Taken>(file);
    if (!saved) return undefined;
    const held = await read(saved.grade);
    if (held.status === 200 && held.body.state !== "failed") return { grade: saved.grade };
    if (held.status !== 200 && held.status !== 404) throw new Error(`BrainChain could not say whether it holds grade ${saved.grade} (${held.status}). Run this again before paying for another.`);
    if (held.status === 404 && "headers" in saved && saved.validBefore > Date.now() / 1000) return saved;
    await rm(file, { force: true });
    return undefined;
  }

  async function wait({ grade }: Taken, file: string): Promise<Record<string, unknown>> {
    for (const started = Date.now(); ; ) {
      const reply = await read(grade).catch((error: Error) => error);
      if (!(reply instanceof Error) && reply.status === 200) {
        const view = reply.body.agreement as Record<string, unknown> | undefined;
        if (reply.body.state === "failed") {
          await rm(file, { force: true });
          throw new Error("The payment did not go through. Nothing was charged.");
        }
        if (view?.state === "signed") return view;
        if (view?.state === "void") {
          await rm(file, { force: true });
          throw new Error(`BrainChain graded the work and signed no decision: ${String(view.reason)}`);
        }
      }
      if (Date.now() - started + pollMs > waitMs) throw new Error(`BrainChain has not signed its decision yet. Run the same command again to keep waiting: grade ${grade} is not paid for twice.`);
      await sleep(pollMs);
    }
  }

  async function decision(job: Job, result: string, ruling: boolean, brain: Address, spend: boolean): Promise<Signed | undefined> {
    const file = join(options.dir, `job-${job.id}-${ruling ? "ruling" : "decision"}.json`);
    let taken = await resume(file);
    if (!taken) {
      const body = JSON.stringify({ brief: job.description.trim(), result, agreement: { chain: NETWORK, contract: JOBS, id: job.id.toString(), ...(ruling ? { appeal: true } : {}) } });
      const offer = await post(body);
      if (offer.status === 409 && isGrade(offer.body.grade)) {
        log("The other party has already paid for this grade. Reading it is free.");
        taken = { grade: offer.body.grade };
      } else if (offer.status !== 402) {
        throw new Error(`BrainChain would not judge this job: ${why(offer)}`);
      } else {
        if (!spend) return undefined;
        if (!options.account) throw new Error("No key to pay with.");
        taken = await sign(offer.headers, body, options.account);
        await writeJson(file, taken);
      }
    }
    if ("headers" in taken) {
      if (!spend) return undefined;
      taken = await pay(taken, file);
    }
    log(`Waiting for grade ${taken.grade}.`);
    const view = (await wait(taken, file)) as unknown as Signed;
    await check(view, job, ruling, brain);
    return { decision: view.decision, signature: view.signature, completes: view.completes };
  }

  return { takes, decision };
}

/** Holds a decision to the job it was asked about and to the key the evaluator takes decisions from. */
export async function check({ decision: d, signature }: Signed, job: Job, ruling: boolean, brain: Address): Promise<void> {
  if (!same(d.jobContract, JOBS) || d.jobId !== job.id.toString() || !same(d.deliverable, job.hold.deliverable) || d.appeal !== ruling) {
    throw new Error("BrainChain's answer is a decision about something other than this job, so it was not submitted.");
  }
  const message = { ...d, jobId: BigInt(d.jobId), logChainId: BigInt(d.logChainId), decisionId: BigInt(d.decisionId) };
  const signer = await recoverTypedDataAddress({ domain: DECISION_DOMAIN, types: DECISION_TYPES, primaryType: "Decision", message, signature });
  if (!same(signer, brain)) throw new Error(`The decision is signed by ${signer}, and the evaluator takes decisions from ${brain}, so it was not submitted.`);
}
