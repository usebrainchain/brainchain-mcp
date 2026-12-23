import { encodeAbiParameters, formatUnits, isAddressEqual, keccak256, toBytes, zeroAddress, type Abi, type Address } from "viem";

import type { Call, Chain, Job, Terms } from "./chain.ts";
import { EVALUATOR, evaluatorAbi, GRACE, HOOK, hookAbi, JOBS, jobsAbi, USDC, usdcAbi } from "./contracts.ts";
import type { Judge, Signed } from "./judge.ts";

/** BrainChain takes a job, or an appeal, with at least this long left to decide it. */
const MARGIN = 3600;
const MAX_BRIEF = 32_000;
const MAX_RESULT = 100_000;

export const usdc = (units: bigint) => `${formatUnits(units, 6)} USDC`;
export const at = (seconds: number) => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
export const span = (seconds: number) => (seconds % 86_400 === 0 && seconds >= 172_800 ? `${seconds / 86_400} days` : `${Math.round((seconds / 3600) * 10) / 10} hours`);

const jobs = (functionName: string, ...args: unknown[]): Call => ({ address: JOBS, abi: jobsAbi as Abi, functionName, args });
const hook = (functionName: string, ...args: unknown[]): Call => ({ address: HOOK, abi: hookAbi as Abi, functionName, args });
const evaluator = (functionName: string, ...args: unknown[]): Call => ({ address: EVALUATOR, abi: evaluatorAbi as Abi, functionName, args });

/** The last moment a first decision can be recorded: the appeal window and the ruling period must both end before the job expires. */
export const decideBy = (job: Job, terms: Pick<Terms, "window" | "rulingPeriod">) =>
  job.hold.stage === "none" ? job.expiredAt - terms.window - terms.rulingPeriod : job.expiredAt - job.hold.window - job.hold.rulingPeriod;

/** Where a job stands and who moves next. */
export function next(job: Job, terms: Terms, now: number): string {
  const { hold } = job;
  const run = (command: string) => `npm run job -- ${command} ${job.id}`;
  const last = decideBy(job, terms) - MARGIN;
  const refund = job.expiredAt + (job.status === "submitted" ? GRACE : 0);
  const expired = now >= refund ? `Anyone can refund the client: ${run("refund")}` : `It is too late for a decision. Anyone can refund the client from ${at(refund)}: ${run("refund")}`;
  switch (job.status) {
    case "open":
      if (now >= last) return "It expires too soon to be decided. Open a new job.";
      if (job.budget === 0n) return `The provider names a price: ${run("price")} --budget <USDC>`;
      return `The client funds it by ${at(last)}: ${run("fund")} --max ${formatUnits(job.budget, 6)}`;
    case "funded":
      return now < last ? `The provider delivers by ${at(last)}: ${run("submit")} --result <file>` : expired;
    case "submitted":
      if (hold.stage === "submitted") return now < last ? `The client or the provider has it judged by ${at(last)}: ${run("judge")} --result <file>` : expired;
      if (hold.stage === "decided") {
        const closes = hold.decidedAt + hold.window;
        const loser = hold.completes ? "client" : "provider";
        return now <= closes ? `The ${loser} can appeal until ${at(closes)}: ${run("appeal")}. After that anyone settles it: ${run("finalize")}` : `Anyone settles it: ${run("finalize")}`;
      }
      if (hold.stage === "appealed") {
        const closes = hold.appealedAt + hold.rulingPeriod;
        return now <= closes ? `The client or the provider asks for the ruling by ${at(closes - MARGIN)}: ${run("judge")} --ruling --result <file>` : `No ruling came in time, so the first decision stands. Anyone settles it: ${run("finalize")}`;
      }
      return expired;
    case "expired":
      return hold.stage === "appealed" ? `Anyone returns the appeal bond: ${run("refund")}` : "Nothing: the client was refunded.";
    case "completed":
      return "Nothing: the provider was paid.";
    case "rejected":
      return "Nothing: the client was refunded.";
  }
}

export interface Context {
  chain: Chain;
  judge: Judge;
  /** The wallet acting, when a key is set. */
  wallet?: Address;
  /** False simulates and says what would be sent. */
  live: boolean;
  log(line: string): void;
}

function me({ wallet }: Context): Address {
  if (!wallet) throw new Error("Set JOB_KEY_FILE to a file that holds this wallet's private key.");
  return wallet;
}

async function load({ chain }: Context, id: bigint): Promise<Job> {
  const job = await chain.job(id);
  if (!job) throw new Error(`The job contract holds no job ${id}.`);
  if (!isAddressEqual(job.evaluator, EVALUATOR) || !isAddressEqual(job.hook, HOOK)) throw new Error(`Job ${id} does not name BrainChain's evaluator and its appeal hook, so BrainChain would never decide it.`);
  return job;
}

function party(job: Job, wallet: Address): "client" | "provider" {
  if (isAddressEqual(wallet, job.client)) return "client";
  if (isAddressEqual(wallet, job.provider)) return "provider";
  throw new Error(`This wallet, ${wallet}, is neither the client nor the provider of job ${job.id}.`);
}

function only(side: "client" | "provider", job: Job, wallet: Address): void {
  if (!isAddressEqual(wallet, job[side])) throw new Error(`Only the ${side} of job ${job.id}, ${job[side]}, can do this. This wallet is ${wallet}.`);
}

function stage(job: Job, wanted: Job["status"]): void {
  if (job.status !== wanted) throw new Error(`Job ${job.id} is ${job.status}, not ${wanted}.`);
}

async function send(context: Context, call: Call, what: string) {
  if (!context.live) {
    await context.chain.simulate(me(context), call);
    context.log(`Would ${what}. Add --send to do it.`);
    return undefined;
  }
  const sent = await context.chain.send(call);
  context.log(`Done: ${what}. https://basescan.org/tx/${sent.hash}`);
  return sent;
}

/** Lets `spender` take exactly `units` of the wallet's USDC. Returns false in a dry run that still needs the approval. */
async function approve(context: Context, spender: Address, units: bigint): Promise<boolean> {
  const wallet = me(context);
  const [balance, allowance] = await Promise.all([context.chain.balance(wallet), context.chain.allowance(wallet, spender)]);
  if (balance < units) throw new Error(`This wallet holds ${usdc(balance)} on Base and needs ${usdc(units)}.`);
  if (allowance >= units) return true;
  await send(context, { address: USDC, abi: usdcAbi as Abi, functionName: "approve", args: [spender, units] }, `approve ${usdc(units)} to ${spender}`);
  return context.live;
}

export async function show(context: Context, id: bigint): Promise<void> {
  const [job, terms, now] = await Promise.all([load(context, id), context.chain.terms(), context.chain.time()]);
  const { hold } = job;
  context.log(`Job ${id} is ${job.status}${hold.stage === "decided" || hold.stage === "appealed" ? ` and ${hold.stage}: BrainChain decided to ${hold.completes ? "complete" : "reject"} it` : ""}.`);
  context.log(`Client ${job.client}, provider ${job.provider}, budget ${usdc(job.budget)}, expires ${at(job.expiredAt)}.`);
  context.log(`Brief: ${job.description}`);
  context.log(`Next: ${next(job, terms, now)}`);
}

export async function terms({ chain, judge, log }: Context): Promise<void> {
  const t = await chain.terms();
  log(`A job can be paid up to ${usdc(t.cap)}. An appeal costs a bond of ${usdc(t.bond)}, posted within ${span(t.window)} of the decision, and is ruled on within ${span(t.rulingPeriod)}.`);
  log(`BrainChain's decision completes a job at a confidence of ${t.minConfidenceBps / 100}% or more.`);
  log(t.open ? "The contracts take new jobs." : "The contracts take no new jobs at the moment.");
  await judge.takes(0n, "Say hello.").then(
    () => log("BrainChain is judging jobs."),
    (error: Error) => log(error.message),
  );
}

export async function open(context: Context, input: { provider: Address; brief: string; hours: number }): Promise<bigint | undefined> {
  const wallet = me(context);
  const brief = input.brief.trim();
  if (!brief || brief.length > MAX_BRIEF) throw new Error(`The brief must be 1 to ${MAX_BRIEF.toLocaleString("en-US")} characters.`);
  if (isAddressEqual(input.provider, wallet)) throw new Error("The client cannot be its own provider.");
  if (isAddressEqual(input.provider, zeroAddress)) throw new Error("Name the provider's wallet.");
  const [t, now] = await Promise.all([context.chain.terms(), context.chain.time()]);
  if (!t.open) throw new Error("The contracts take no new jobs at the moment. Nothing was sent.");
  await context.judge.takes(0n, brief);
  const deliver = now + Math.round(input.hours * 3600);
  const expiredAt = deliver + MARGIN + t.window + t.rulingPeriod;
  const sent = await send(
    context,
    jobs("createJob", input.provider, EVALUATOR, expiredAt, brief, HOOK, 0n),
    `open a job for ${input.provider}, to be delivered by ${at(deliver)}. It expires ${at(expiredAt)}, which leaves ${span(t.window)} to appeal and ${span(t.rulingPeriod)} for the ruling`,
  );
  if (sent?.job !== undefined) context.log(`This is job ${sent.job}. The brief is public. Next, the provider names a price: npm run job -- price ${sent.job} --budget <USDC>`);
  return sent?.job;
}

export async function price(context: Context, id: bigint, budget: bigint): Promise<void> {
  const [job, t] = await Promise.all([load(context, id), context.chain.terms()]);
  only("provider", job, me(context));
  stage(job, "open");
  if (budget <= 0n) throw new Error("The budget must be more than 0.");
  if (budget > t.cap) throw new Error(`A job can be paid up to ${usdc(t.cap)}, and this budget is ${usdc(budget)}.`);
  await send(context, jobs("setBudget", id, USDC, budget, "0x"), `price job ${id} at ${usdc(budget)}`);
}

export async function fund(context: Context, id: bigint, max: bigint): Promise<void> {
  const [job, t, now] = await Promise.all([load(context, id), context.chain.terms(), context.chain.time()]);
  only("client", job, me(context));
  stage(job, "open");
  if (job.budget === 0n) throw new Error(`The provider has not priced job ${id} yet.`);
  if (!isAddressEqual(job.token, USDC)) throw new Error(`The provider priced job ${id} in another token, ${job.token}. BrainChain judges jobs paid in USDC.`);
  if (job.budget > max) throw new Error(`The provider asks ${usdc(job.budget)}, above your --max of ${usdc(max)}.`);
  if (now >= decideBy(job, t) - MARGIN) throw new Error(`Job ${id} expires too soon to be decided. Open a new one.`);
  await context.judge.takes(id, job.description.trim());
  // The hook refuses the money unless these are still its terms when the transaction lands.
  const pinned = encodeAbiParameters([{ type: "uint256" }, { type: "uint32" }, { type: "uint32" }], [t.bond, t.window, t.rulingPeriod]);
  const what = `put ${usdc(job.budget)} in escrow for job ${id}, with a ${usdc(t.bond)} bond, ${span(t.window)} to appeal and ${span(t.rulingPeriod)} for a ruling`;
  if (!(await approve(context, JOBS, job.budget))) return context.log(`Would then ${what}.`);
  await send(context, jobs("fund", id, USDC, job.budget, pinned), what);
}

function deliverable(result: string) {
  if (!result.trim()) throw new Error("The result is empty.");
  if (Buffer.byteLength(result) > MAX_RESULT) throw new Error(`BrainChain grades at most ${MAX_RESULT.toLocaleString("en-US")} bytes, and this result is longer.`);
  return keccak256(toBytes(result));
}

export async function submit(context: Context, id: bigint, result: string): Promise<void> {
  const [job, t, now] = await Promise.all([load(context, id), context.chain.terms(), context.chain.time()]);
  only("provider", job, me(context));
  stage(job, "funded");
  const hash = deliverable(result);
  if (now >= decideBy(job, t) - MARGIN) throw new Error(`Job ${id} can no longer be decided before it expires, so a delivery would not be paid.`);
  await send(context, jobs("submit", id, hash, "0x"), `submit ${hash}, the hash of your result, for job ${id}`);
  if (context.live) context.log("Keep the file as it is and send the client a copy: BrainChain judges exactly these bytes.");
}

/** Has the job judged, or its appeal ruled on, and submits the signed decision to the evaluator. */
export async function judge(context: Context, id: bigint, result: string, ruling: boolean): Promise<Signed | undefined> {
  const wallet = me(context);
  const [job, t, now] = await Promise.all([load(context, id), context.chain.terms(), context.chain.time()]);
  party(job, wallet);
  stage(job, "submitted");
  const { hold } = job;
  if (deliverable(result) !== hold.deliverable) throw new Error(`This file is not what the provider submitted for job ${id}: its hash is ${deliverable(result)}, and the job holds ${hold.deliverable}. Nothing was paid.`);
  if (ruling && hold.stage !== "appealed") throw new Error(`Nobody has appealed job ${id}. Leave out --ruling for a first decision.`);
  if (!ruling && hold.stage !== "submitted") throw new Error(`Job ${id} is already decided. ${next(job, t, now)}`);
  const closes = ruling ? hold.appealedAt + hold.rulingPeriod : decideBy(job, t);
  if (now >= closes) throw new Error(`It is too late to ${ruling ? "rule on" : "decide"} job ${id}. ${next(job, t, now)}`);

  const signed = await context.judge.decision(job, result, ruling, t.brain, context.live);
  if (!signed) {
    context.log("Would pay BrainChain for a grade, at most 0.25 USDC, and submit its signed decision. Add --send to do it.");
    return undefined;
  }
  const d = signed.decision;
  context.log(`BrainChain's answer: ${d.accept ? "accept" : "reject"} at ${d.confidenceBps / 100}% confidence. https://usebrainchain.com/decision?id=${d.decisionId}`);
  const decision = { ...d, jobId: BigInt(d.jobId), logChainId: BigInt(d.logChainId), decisionId: BigInt(d.decisionId) };
  await send(context, evaluator("decide", decision, signed.signature), `submit the ${ruling ? "ruling, which settles" : "decision on"} job ${id}`);
  if (context.live) await show(context, id);
  return signed;
}

export async function appeal(context: Context, id: bigint): Promise<void> {
  const [job, now] = await Promise.all([load(context, id), context.chain.time()]);
  const { hold } = job;
  stage(job, "submitted");
  if (hold.stage !== "decided") throw new Error(hold.stage === "appealed" ? `Job ${id} is already under appeal.` : `BrainChain has not decided job ${id} yet.`);
  only(hold.completes ? "client" : "provider", job, me(context));
  if (now > hold.decidedAt + hold.window) throw new Error(`The appeal window for job ${id} closed ${at(hold.decidedAt + hold.window)}.`);
  const what = `appeal job ${id} with a bond of ${usdc(hold.bond)}. The bond goes to the other side if the ruling confirms the decision, and comes back to you otherwise`;
  if (!(await approve(context, HOOK, hold.bond))) return context.log(`Would then ${what}.`);
  await send(context, hook("appeal", id), what);
  if (context.live) context.log(`Next, ask for the ruling: npm run job -- judge ${id} --ruling --result <file>`);
}

export async function finalize(context: Context, id: bigint): Promise<void> {
  const [job, now] = await Promise.all([load(context, id), context.chain.time()]);
  const { hold } = job;
  stage(job, "submitted");
  if (hold.stage !== "decided" && hold.stage !== "appealed") throw new Error(`BrainChain has not decided job ${id} yet.`);
  const closes = hold.stage === "decided" ? hold.decidedAt + hold.window : hold.appealedAt + hold.rulingPeriod;
  if (now <= closes) throw new Error(`Job ${id} can be settled after ${at(closes)}, when ${hold.stage === "decided" ? "the appeal window" : "the ruling period"} closes.`);
  await send(context, evaluator("finalize", JOBS, id), `settle job ${id}: ${hold.completes ? "the provider is paid" : "the client is refunded"}`);
}

export async function refund(context: Context, id: bigint): Promise<void> {
  const [job, now] = await Promise.all([load(context, id), context.chain.time()]);
  if (job.status === "completed" || job.status === "rejected") throw new Error(`Job ${id} is already settled: it was ${job.status}.`);
  if (job.status !== "expired") {
    const from = job.expiredAt + (job.status === "submitted" ? GRACE : 0);
    if (now < from) throw new Error(`Job ${id} can be refunded from ${at(from)}.`);
    await send(context, jobs("claimRefund", id), job.status === "open" ? `close job ${id}, which was never funded` : `refund ${usdc(job.budget)} to the client of job ${id}`);
    if (!context.live) return;
  } else if (job.hold.stage !== "appealed") {
    throw new Error(`Job ${id} has already expired and been refunded.`);
  }
  if (job.hold.stage === "appealed") await send(context, hook("releaseBond", id), `return the ${usdc(job.hold.bond)} appeal bond to ${job.hold.appellant}`);
}
