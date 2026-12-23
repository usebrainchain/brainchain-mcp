import { decodeAbiParameters, recoverTypedDataAddress, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import type { Call, Chain, Job, Terms } from "../src/chain.ts";
import { DECISION_DOMAIN, DECISION_TYPES, EVALUATOR, GRACE, HOOK, JOBS, USDC } from "../src/contracts.ts";
import { gradeId, type Signed } from "../src/judge.ts";

export const brain = privateKeyToAccount(generatePrivateKey());
export const clientKey = generatePrivateKey();
export const client = privateKeyToAccount(clientKey);
export const providerKey = generatePrivateKey();
export const provider = privateKeyToAccount(providerKey);
export const stranger = privateKeyToAccount(generatePrivateKey());

const DAY = 86_400;
const LOG = "0x53e0137e45C8bAc1018802aD36060cDda3B159F0";

/** The job contract, the evaluator, the hook and USDC, with the refusals of the deployed contracts. */
export function fakeChain() {
  let now = 1_800_000_000;
  const terms: Terms = { brain: brain.address, minConfidenceBps: 8000, open: true, bond: 1_000_000n, cap: 25_000_000n, window: DAY, rulingPeriod: 2 * DAY };
  const jobs = new Map<bigint, Job>();
  const balances = new Map<string, bigint>();
  const allowances = new Map<string, bigint>();
  const sent: string[] = [];
  const held = (who: Address) => balances.get(who.toLowerCase()) ?? 0n;
  const move = (from: Address, to: Address, units: bigint) => {
    if (held(from) < units) throw new Error("ERC20: transfer amount exceeds balance");
    balances.set(from.toLowerCase(), held(from) - units);
    balances.set(to.toLowerCase(), held(to) + units);
  };
  const pull = (from: Address, spender: Address, units: bigint) => {
    const key = `${from}/${spender}`.toLowerCase();
    if ((allowances.get(key) ?? 0n) < units) throw new Error("ERC20: transfer amount exceeds allowance");
    allowances.set(key, allowances.get(key)! - units);
    move(from, spender, units);
  };
  const need = (ok: boolean, name: string) => {
    if (!ok) throw new Error(name);
  };
  const settle = (job: Job, completes: boolean) => {
    job.status = completes ? "completed" : "rejected";
    move(JOBS, completes ? job.provider : job.client, job.budget);
  };

  async function execute(from: Address, { address, functionName, args }: Call): Promise<bigint | undefined> {
    const job = jobs.get((functionName === "finalize" ? args[1] : functionName === "decide" ? (args[0] as { jobId: bigint }).jobId : args[0]) as bigint)!;
    switch (`${address}.${functionName}`) {
      case `${USDC}.approve`:
        allowances.set(`${from}/${args[0] as string}`.toLowerCase(), args[1] as bigint);
        return;
      case `${JOBS}.createJob`: {
        const id = BigInt(jobs.size + 1);
        const hold = { stage: "none", completes: false, window: 0, rulingPeriod: 0, bond: 0n, deliverable: zeroHash, decidedAt: 0, appealedAt: 0, appellant: zeroAddress } as const;
        jobs.set(id, { id, client: from, provider: args[0] as Address, evaluator: args[1] as Address, expiredAt: args[2] as number, description: args[3] as string, hook: args[4] as Address, status: "open", token: zeroAddress, budget: 0n, hold: { ...hold } });
        return id;
      }
      case `${JOBS}.setBudget`:
        need(from === job.provider && job.status === "open", "Unauthorized");
        job.token = args[1] as Address;
        job.budget = args[2] as bigint;
        return;
      case `${JOBS}.fund`: {
        const [bond, window, rulingPeriod] = decodeAbiParameters([{ type: "uint256" }, { type: "uint32" }, { type: "uint32" }], args[3] as Hex);
        need(from === job.client && job.status === "open", "Unauthorized");
        need(job.token === args[1] && job.budget === args[2], "BudgetMismatch");
        need(bond === terms.bond && window === terms.window && rulingPeriod === terms.rulingPeriod, "TermsChanged");
        need(job.budget <= terms.cap, "OverCap");
        need(now + window + rulingPeriod <= job.expiredAt, "NoTimeToAppeal");
        pull(from, JOBS, job.budget);
        job.status = "funded";
        Object.assign(job.hold, { stage: "funded", bond, window, rulingPeriod });
        return;
      }
      case `${JOBS}.submit`:
        need(from === job.provider && job.status === "funded", "Unauthorized");
        job.status = "submitted";
        Object.assign(job.hold, { stage: "submitted", deliverable: args[1] });
        return;
      case `${JOBS}.claimRefund`:
        need(now >= job.expiredAt + (job.status === "submitted" ? GRACE : 0), "GracePeriodActive");
        if (job.status !== "open") move(JOBS, job.client, job.budget);
        job.status = "expired";
        return;
      case `${HOOK}.appeal`:
        need(job.hold.stage === "decided", "NotDecided");
        need(now <= job.hold.decidedAt + job.hold.window, "AppealClosed");
        need(from === (job.hold.completes ? job.client : job.provider), "NotLosingSide");
        pull(from, HOOK, job.hold.bond);
        Object.assign(job.hold, { stage: "appealed", appealedAt: now, appellant: from });
        return;
      case `${HOOK}.releaseBond`:
        need(job.hold.stage === "appealed" && job.status === "expired", "NotReleasable");
        move(HOOK, job.hold.appellant, job.hold.bond);
        job.hold.stage = "settled";
        return;
      case `${EVALUATOR}.finalize`: {
        const { stage, decidedAt, appealedAt, window, rulingPeriod } = job.hold;
        need(now > (stage === "decided" ? decidedAt + window : appealedAt + rulingPeriod), stage === "decided" ? "WindowOpen" : "RulingOpen");
        settle(job, job.hold.completes);
        if (stage === "appealed") move(HOOK, job.hold.appellant, job.hold.bond);
        job.hold.stage = "settled";
        return;
      }
      case `${EVALUATOR}.decide`: {
        const message = args[0] as { jobContract: Address; jobId: bigint; deliverable: Hex; appeal: boolean; accept: boolean; confidenceBps: number; logChainId: bigint; decisionLog: Address; decisionId: bigint };
        const signer = await recoverTypedDataAddress({ domain: DECISION_DOMAIN, types: DECISION_TYPES, primaryType: "Decision", message, signature: args[1] as Hex });
        need(signer === terms.brain, "NotBrain");
        need(message.deliverable === job.hold.deliverable, "WrongDeliverable");
        need(job.hold.stage === (message.appeal ? "appealed" : "submitted"), "AlreadyDecided");
        const confident = message.confidenceBps >= terms.minConfidenceBps;
        if (!message.appeal) {
          need(now + job.hold.window + job.hold.rulingPeriod <= job.expiredAt, "NoTimeToAppeal");
          Object.assign(job.hold, { stage: "decided", completes: message.accept && confident, decidedAt: now });
          return;
        }
        const first = job.hold.completes;
        const confirmed = confident && message.accept === first;
        settle(job, confident ? message.accept : first);
        const other = job.hold.appellant === job.client ? job.provider : job.client;
        move(HOOK, confirmed ? other : job.hold.appellant, job.hold.bond);
        job.hold.stage = "settled";
        return;
      }
      default:
        throw new Error(`unexpected call ${functionName}`);
    }
  }

  const as = (from?: Address): Chain => ({
    time: async () => now,
    terms: async () => ({ ...terms }),
    job: async (id) => structuredClone(jobs.get(id)),
    balance: async (owner) => held(owner),
    allowance: async (owner, spender) => allowances.get(`${owner}/${spender}`.toLowerCase()) ?? 0n,
    async simulate(who, call) {
      const before = [structuredClone([...jobs]), [...balances], [...allowances]] as const;
      try {
        await execute(who, call);
      } finally {
        jobs.clear();
        before[0].forEach(([k, v]) => jobs.set(k, v));
        balances.clear();
        before[1].forEach(([k, v]) => balances.set(k, v));
        allowances.clear();
        before[2].forEach(([k, v]) => allowances.set(k, v));
      }
    },
    async send(call) {
      const job = await execute(from!, call);
      sent.push(call.functionName);
      return { hash: zeroHash, ...(job ? { job } : {}) };
    },
  });
  return { as, terms, jobs, sent, held, give: (who: Address, units: bigint) => balances.set(who.toLowerCase(), units), pass: (seconds: number) => (now += seconds), now: () => now };
}

const TRANSFER = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

export interface Answer {
  accept: boolean;
  confidenceBps: number;
}

/** BrainChain's grade route for ERC-8183 jobs: one grade for each decision and ruling, whoever pays, and every payment's signature checked. */
export function fakeDesk(chain: ReturnType<typeof fakeChain>, answer: Answer = { accept: true, confidenceBps: 9300 }) {
  const grades = new Map<Hex, { ref: string; view: Record<string, unknown> }>();
  const charged: { payer: Address; units: string }[] = [];
  const state = {
    answer,
    serving: true,
    /** Changes the offer the desk makes. */
    offer: {} as Record<string, unknown>,
    /** Answers the next paid request in the desk's place. `taken` says whether the desk had taken the payment first. */
    paid: undefined as undefined | { taken: boolean; reply: () => Response },
    /** Changes the decision the desk signs. */
    forge: {} as Partial<Signed["decision"]>,
    signer: brain,
    pending: 0,
    voided: undefined as string | undefined,
    posts: 0,
    paidPosts: 0,
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers });

  async function take(request: { result: string; agreement: { id: string; appeal?: true } }, id: Hex) {
    const job = chain.jobs.get(BigInt(request.agreement.id))!;
    const decision: Signed["decision"] = {
      jobContract: JOBS,
      jobId: request.agreement.id,
      deliverable: job.hold.deliverable,
      appeal: request.agreement.appeal ?? false,
      ...state.answer,
      logChainId: "274663",
      decisionLog: LOG,
      decisionId: String(4000 + grades.size),
      ...state.forge,
    };
    const message = { ...decision, jobId: BigInt(decision.jobId), logChainId: BigInt(decision.logChainId), decisionId: BigInt(decision.decisionId) };
    const signature = await state.signer.signTypedData({ domain: DECISION_DOMAIN, types: DECISION_TYPES, primaryType: "Decision", message });
    const view = state.voided ? { state: "void", reason: state.voided } : { state: "signed", decision, signature, completes: decision.accept && decision.confidenceBps >= 8000 };
    grades.set(id, { ref: `${request.agreement.id}/${decision.appeal}`, view });
  }

  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (init?.method !== "POST") {
      const id = url.split("/").pop() as Hex;
      const grade = grades.get(id);
      if (!grade) return json({ error: "No grade with that id." }, 404);
      if (state.pending > 0) {
        state.pending -= 1;
        return json({ grade: id, state: "graded", agreement: { state: "grading" } });
      }
      return json({ grade: id, state: "graded", agreement: grade.view });
    }
    state.posts += 1;
    const request = JSON.parse(String(init.body)) as { brief: string; result: string; agreement: { id: string; appeal?: true } };
    if (!state.serving) return json({ error: "agreement takes chain and id and no other member." }, 400);
    if (request.brief.includes("```lean check")) return json({ error: "The brief carries a lean check block." }, 400);
    const header = (init.headers as Record<string, string>)["PAYMENT-SIGNATURE"];
    const payment = header && (JSON.parse(Buffer.from(header, "base64").toString()) as { payload: { authorization: Record<string, string>; signature: Hex } });
    const id = payment ? gradeId(payment.payload) : undefined;
    if (id && grades.has(id)) return json({ grade: id, state: "graded", agreement: grades.get(id)!.view });
    const job = chain.jobs.get(BigInt(request.agreement.id));
    if (!job || job.status !== "submitted") return json({ error: "The job has no deliverable yet. Nothing was charged." }, 409);
    const standing = [...grades].find(([, g]) => g.ref === `${request.agreement.id}/${request.agreement.appeal ?? false}` && g.view.state !== "void");
    if (standing) return json({ error: "A grade already decides this job. Nothing was charged.", grade: standing[0] }, 409);
    if (!payment || !id) {
      const accept = { scheme: "exact", network: "eip155:8453", amount: "250000", asset: USDC, payTo: "0x97D558417c3D61f1074422AD843e1Db1E565b952", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" }, ...state.offer };
      return json({}, 402, { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, resource: { url }, accepts: [accept] })).toString("base64") });
    }
    state.paidPosts += 1;
    const a = payment.payload.authorization as { from: Address; to: Address; value: string; validAfter: string; validBefore: string; nonce: Hex };
    const signer = await recoverTypedDataAddress({
      domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC },
      types: TRANSFER,
      primaryType: "TransferWithAuthorization",
      message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) },
      signature: payment.payload.signature,
    });
    if (signer !== a.from) return json({ error: "The signature is not the payer's." }, 402);
    const instead = state.paid;
    state.paid = undefined;
    if (!instead || instead.taken) {
      await take(request, id);
      charged.push({ payer: a.from, units: a.value });
    }
    return instead ? instead.reply() : json({ grade: id, state: "paid" }, 202);
  };
  return { state, grades, charged, fetch: handler as typeof fetch };
}
