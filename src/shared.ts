// One budget for several agents: its owner runs the keeper (keeper.ts), and each agent's server asks it for room before
// a payment is signed. Without the keeper's answer nothing is signed.
import { randomUUID } from "node:crypto";

import type { Entry, Outcome } from "./budgets.js";
import { formatUnits, PRICE, type Config } from "./config.js";

/** What a held payment buys. A bond has no order to read, so it stays held. */
export type Buys = "task" | "grade" | "exam" | "bond";
export const BUYS: readonly Buys[] = ["task", "grade", "exam", "bond"];

export interface SharedTotals {
  limit: bigint;
  spent: bigint;
  held: bigint;
  returned: bigint;
  left: bigint;
}

export type SharedHold = Omit<Entry, "state" | "refundTx"> & { buys?: Buys };

export interface SharedBudget {
  /** Holds `amount` and returns its id, or undefined when it does not fit in what is left. */
  hold(amount: bigint): Promise<string | undefined>;
  /** Names what a held payment buys, before the payment is sent. */
  signed(id: string, order: string, buys: Buys): Promise<void>;
  /** Reports what a payment came to; false when the keeper no longer holds it or its refund is already counted. */
  settle(id: string, outcome: Outcome): Promise<boolean>;
  /** The budget's totals, and the payments held for this agent. */
  read(): Promise<SharedTotals & { holds: SharedHold[] }>;
}

const WAIT_MS = 5_000;

const units = (value: unknown): bigint => {
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw new Error("not an amount");
  return BigInt(value);
};

export function sharedBudget({ url, token }: NonNullable<Config["shared"]>, { name, network, desk }: Pick<Config, "name" | "network" | "desk">): SharedBudget {
  const unread = `The shared budget at ${url} sent an answer this server cannot read`;

  async function ask(method: string, path: string, body?: unknown): Promise<{ status: number; reply: Record<string, unknown> }> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${url}/${name}/${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // A redirect would carry the token to wherever it points.
        redirect: "error",
        signal: AbortSignal.timeout(WAIT_MS),
      });
      text = await response.text();
    } catch {
      throw new Error(`The shared budget at ${url} did not answer`);
    }
    let reply: Record<string, unknown>;
    try {
      reply = Object(JSON.parse(text)) as Record<string, unknown>;
    } catch {
      throw new Error(unread);
    }
    if (!response.ok && response.status !== 409) throw new Error(`The shared budget at ${url} refused this agent: ${typeof reply.error === "string" ? reply.error : `it answered ${response.status}`}`);
    return { status: response.status, reply };
  }

  /** Nothing is signed on an answer that is missing, wrong or late. */
  const orSignNothing = async <T>(work: Promise<T>): Promise<T> =>
    work.catch((error: Error) => {
      throw new Error(`${error.message.replace(/\.$/, "")}, so nothing was signed.`);
    });

  return {
    hold: (amount) => {
      const id = randomUUID();
      const send = () => ask("PUT", `holds/${id}`, { amount: amount.toString(), network, desk });
      return orSignNothing(
        // The same id asked twice holds once, so an answer lost on the way is asked for again.
        send()
          .catch(send)
          .then(({ status, reply }) => {
            if (status === 409 && reply.refused === true) return undefined;
            if (status !== 200 || reply.held !== id) throw new Error(unread);
            return id;
          }),
      );
    },
    signed: (id, order, buys) =>
      orSignNothing(
        ask("POST", `holds/${id}/order`, { order, buys }).then(({ status, reply }) => {
          if (status !== 200 || reply.order !== order) throw new Error(`The shared budget at ${url} no longer holds this payment`);
        }),
      ),
    settle: async (id, outcome) => {
      const { reply } = await ask("POST", `holds/${id}/outcome`, "received" in outcome ? { ...outcome, received: outcome.received.toString() } : outcome);
      return reply.settled === true;
    },
    read: async () => {
      const { reply } = await ask("GET", "budget");
      try {
        const holds = (reply.holds as Record<string, unknown>[]).map(({ amount, age, ...hold }) => {
          if (typeof hold.id !== "string" || !Number.isFinite(age)) throw new Error("not a hold");
          // The keeper sends an age, so a clock that differs from its own cannot make a payment look lapsed.
          return { ...hold, amount: units(amount), at: Date.now() - (age as number) } as SharedHold;
        });
        return { limit: units(reply.limit), spent: units(reply.spent), held: units(reply.held), returned: units(reply.returned), left: units(reply.left), holds };
      } catch {
        throw new Error(unread);
      }
    },
  };
}

/** What `wallet` says about the shared budget, and whether a task still fits in it. */
export async function sharedLine(config: Config): Promise<{ line: string; room: boolean }> {
  const { url } = config.shared!;
  try {
    const { left, limit } = await sharedBudget(config.shared!, config).read();
    const room = left >= PRICE.task;
    return { line: `The budget it shares with other agents, at ${url}, has ${formatUnits(left)} left of ${formatUnits(limit)}${room ? "" : ", under what a task costs"}.`, room };
  } catch (error) {
    return { line: `${(error as Error).message.replace(/\.$/, "")}. No payment is signed until it answers.`, room: false };
  }
}
