import { randomUUID } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import type { Escrow, Payment } from "./escrow.ts";
import { readJson, writeJson } from "./files.ts";
import { deliverable, gradeRequest, JOB, prompt, type OrderRequest } from "./job.ts";
import { Unanswered, Uncharged, type Judge, type Paid, type Signed, type Verdict } from "./judge.ts";

export type OrderState = "holding" | "working" | "grading" | "accepted" | "not accepted" | "failed" | "dry";

export interface Attempt {
  delivery: string;
  /** The payment signed for this delivery's grade, written here before it is sent. */
  signed?: Signed;
  paid?: Paid;
  verdict?: Verdict;
}

export interface Order {
  id: string;
  createdAt: string;
  state: OrderState;
  request: OrderRequest;
  attempts: Attempt[];
  /** The buyer's payment in escrow, for an order it paid for up front. BrainChain's grade pays it out or returns it. */
  payment?: Payment;
  /** What became of the buyer's payment for work that was not accepted, as the refund hook records it. */
  refund?: string;
  reason?: string;
}

/** What the seller does with a delivery BrainChain did not accept. This is the seller's policy, not BrainChain's. */
export interface Policy {
  /** Whether to do the work again. Each redo is a new delivery and a new paid grade. */
  redo(order: Order): boolean;
  /** Settles with the buyer once no redo is left. */
  refund(order: Order): Promise<void>;
}

export const DEFAULT_POLICY: Policy = {
  redo: (order) => order.attempts.length < 2,
  // A live seller pays the buyer back here, from wherever it took the payment, and keeps the reference in
  // order.refund. This example moves no money.
  refund: async (order) => {
    order.refund = "owed";
  },
};

export interface Seller {
  order(request: OrderRequest): Promise<{ order: string } & Record<string, unknown>>;
  view(id: string): ({ order: string } & Record<string, unknown>) | undefined;
  /** Takes a finished order whose payment has been checked, puts the payment into escrow and has the work graded. Returns the order's id. */
  sell(request: OrderRequest, delivery: string, payment: Payment): Promise<string>;
  /** Resolves once the escrow holds an order's payment, or to false when the order failed first. */
  held(id: string): Promise<boolean>;
  /** The order a buyer's signed payment already bought. */
  sale(signature: string): { order: string; payment: Payment; delivery: string } | undefined;
  /** Resolves once every order record being written is on disk. Call it before the folder is removed or the process stops. */
  flush(): Promise<void>;
}

/** What the buyer sees: the delivery only once BrainChain accepted it, and the decision page of every grade. */
function view(order: Order) {
  const last = order.attempts.at(-1);
  const judged = order.attempts.flatMap(({ verdict }) =>
    verdict
      ? [{ accepted: verdict.accepted, passProbability: verdict.passProbability, bar: verdict.bar, ...(verdict.checks ? { tests: verdict.checks.outcome } : {}), decision: verdict.decision }]
      : [],
  );
  return {
    order: order.id,
    job: JOB.title,
    state: order.state,
    ...(order.state === "accepted" && last ? { delivery: last.delivery } : {}),
    ...(judged.length ? { judged } : {}),
    ...(order.payment ? { payment: { id: order.payment.id, contract: order.payment.info.operator, ...(last?.paid ? { grade: last.paid.status } : {}) } } : {}),
    ...(order.refund ? { refund: order.refund } : {}),
    ...(order.reason ? { reason: order.reason } : {}),
  };
}

/** The payment can no longer be held. */
class Gone extends Error {}

export async function createSeller(options: {
  dir: string;
  judge: Judge;
  /** The seller's worker: takes the job as text and returns the delivery. */
  work: (prompt: string) => Promise<string>;
  policy?: Policy;
  /** Where buyers' payments are held, for a seller that takes them. */
  escrow?: Escrow;
  log?: (line: string) => void;
  /** How long an order waits before it sends a payment BrainChain did not answer again. */
  retryMs?: number;
}): Promise<Seller> {
  const { judge, work, escrow, policy = DEFAULT_POLICY, log = console.error, retryMs = 60_000 } = options;
  const dir = join(options.dir, "orders");
  const orders = new Map<string, Order>();
  // An order's state changes in memory first, so a reader can see it settled while its record is still being written.
  const writing = new Set<Promise<void>>();
  const waiting = new Map<string, ((held: boolean) => void)[]>();
  const settle = (order: Order, held: boolean) => {
    for (const resolve of waiting.get(order.id) ?? []) resolve(held);
    waiting.delete(order.id);
  };
  const save = (order: Order) => {
    const write = writeJson(join(dir, `${order.id}.json`), order);
    writing.add(write);
    const done = () => void writing.delete(write);
    write.then(done, done);
    return write;
  };

  /** The authorization works once, so sending it again after a lost answer cannot charge the buyer twice. */
  async function hold(order: Order, payment: Payment): Promise<void> {
    if (!escrow) throw new Error("This seller no longer takes payments into escrow.");
    for (;;) {
      try {
        const state = await escrow.state(payment);
        if (state === "held") break;
        if (state === "gone") throw new Gone("The payment has already left the escrow.");
        if (Date.now() / 1000 > payment.info.preApprovalExpiry + 60) throw new Gone("The payment expired before it reached the escrow. Nothing was charged.");
        payment.tx = await escrow.hold(payment);
        break;
      } catch (error) {
        if (error instanceof Gone) throw error;
        log(`order ${order.id}: the payment is not in escrow yet (${error instanceof Error ? error.message : error}). Trying again in ${retryMs / 1000} s.`);
        await sleep(retryMs);
      }
    }
    payment.held = true;
    order.state = "grading";
    await save(order);
    settle(order, true);
  }

  async function deliver(order: Order, last?: Attempt): Promise<Attempt> {
    order.state = "working";
    await save(order);
    const attempt = { delivery: deliverable(await work(prompt(order.request, last))) };
    order.attempts.push(attempt);
    return attempt;
  }

  /**
   * A signed payment is on disk before it is sent, and only that payment is ever sent for the attempt, however often.
   * The one exception is a payment that expired before it reached BrainChain, which can never be charged.
   */
  async function grade(order: Order, attempt: Attempt): Promise<Verdict | undefined> {
    if (attempt.paid) return judge.read(attempt.paid);
    if (attempt.signed && (await judge.lapsed(attempt.signed))) {
      log(`order ${order.id}: the payment signed for grade ${attempt.signed.grade} expired before it reached BrainChain and can never be charged; signing a new one.`);
      delete attempt.signed;
    }
    if (!attempt.signed) {
      const { payment } = order;
      const agreement = payment && { chain: payment.chain, contract: payment.info.operator, payment: payment.info };
      const signed = await judge.sign(gradeRequest(order.request, attempt.delivery, agreement)).catch((error: unknown) => {
        throw payment && error instanceof Error ? new Uncharged(error.message) : error;
      });
      if (!signed) return undefined;
      if ("status" in signed) {
        attempt.paid = signed;
        await save(order);
        return judge.read(signed);
      }
      attempt.signed = signed;
      await save(order);
    }
    return judge.send(attempt.signed, (paid) => {
      attempt.paid = paid;
      return save(order);
    });
  }

  async function run(order: Order): Promise<void> {
    if (order.payment && order.state === "holding") await hold(order, order.payment);
    for (;;) {
      const last = order.attempts.at(-1);
      const attempt = last && !last.verdict ? last : await deliver(order, last);
      order.state = "grading";
      await save(order);
      const verdict = await grade(order, attempt);
      if (!verdict) {
        order.state = "dry";
        return save(order);
      }
      attempt.verdict = verdict;
      if (verdict.accepted) {
        order.state = "accepted";
        return save(order);
      }
      // BrainChain grades a payment's work once for each party, and returns the payment itself.
      if (order.payment) {
        order.state = "not accepted";
        order.refund = "BrainChain returns it from escrow";
        return save(order);
      }
      if (policy.redo(order)) continue;
      order.state = "not accepted";
      await policy.refund(order);
      return save(order);
    }
  }

  function start(order: Order): void {
    run(order).catch(async (error: unknown) => {
      if (error instanceof Unanswered) {
        log(`order ${order.id}: ${error.message} Sending the same payment again in ${retryMs / 1000} s.`);
        setTimeout(() => start(order), retryMs);
        return;
      }
      // Without a grade the seller is never paid, so a grade that was not charged for is asked for until it could no
      // longer decide the payment in time.
      const attempt = order.attempts.at(-1);
      if (error instanceof Uncharged && attempt && order.payment && Date.now() / 1000 < order.payment.windowsClose) {
        log(`order ${order.id}: ${error.message} Asking for the grade again in ${retryMs / 1000} s.`);
        delete attempt.signed;
        delete attempt.paid;
        setTimeout(() => start(order), retryMs);
        return;
      }
      order.state = "failed";
      order.reason = error instanceof Error ? error.message : String(error);
      log(`order ${order.id} failed: ${order.reason}`);
      await save(order);
      settle(order, false);
    });
  }

  await mkdir(dir, { recursive: true });
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".json")) continue;
    const order = await readJson<Order>(join(dir, name));
    if (order) orders.set(order.id, order);
  }
  // An order the last run left open picks up where it stopped: a grade it paid for is read, and a payment it signed is
  // sent again as it was.
  for (const order of orders.values()) if (order.state === "holding" || order.state === "working" || order.state === "grading") start(order);

  return {
    async order(request) {
      const order: Order = { id: randomUUID(), createdAt: new Date().toISOString(), state: "working", request, attempts: [] };
      orders.set(order.id, order);
      await save(order);
      start(order);
      return view(order);
    },
    async sell(request, delivery, payment) {
      const order: Order = { id: randomUUID(), createdAt: new Date().toISOString(), state: "holding", request, attempts: [{ delivery }], payment };
      orders.set(order.id, order);
      await save(order);
      start(order);
      return order.id;
    },
    held(id) {
      const order = orders.get(id);
      if (!order) return Promise.resolve(false);
      if (order.state === "holding") return new Promise((resolve) => waiting.set(id, [...(waiting.get(id) ?? []), resolve]));
      // A failed order's payment may be in escrow all the same: it is the grade that failed.
      return Promise.resolve(order.payment?.held === true);
    },
    sale(signature) {
      const order = [...orders.values()].find((o) => o.payment?.signature.toLowerCase() === signature.toLowerCase());
      return order?.payment && { order: order.id, payment: order.payment, delivery: order.attempts[0]!.delivery };
    },
    view(id) {
      const order = orders.get(id);
      return order && view(order);
    },
    async flush() {
      // A write that finishes can be followed at once by the next save of the same order.
      while (writing.size > 0) await Promise.allSettled([...writing]);
    },
  };
}
