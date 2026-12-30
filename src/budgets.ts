// Named budgets: one limit over all the tasks of a piece of work. Each payment is held against its budget until its
// order settles, and the record is on disk, so it survives a restart and holds across servers that share a wallet.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import { formatUnits } from "./config.js";
import { locked, replaceFile } from "./daily.js";

export const BUDGET_NAME = "brainchain_budget";
export const BUDGET_LABEL = "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$";
const WHAT = "budget record";

/** One payment held against a budget, to name again once it is signed or never charged. */
export interface Share {
  budget: string;
  id: string;
}

export interface Entry {
  id: string;
  amount: bigint;
  /** When it was held, in Unix milliseconds. */
  at: number;
  network: string;
  desk: string;
  /** The order the payment buys; absent until it is signed. */
  order?: string;
  state: "held" | "spent" | "returned";
  refundTx?: string;
}

export interface Budget {
  name: string;
  limit: bigint;
  entries: Entry[];
}

/** What a held payment came to: `uncharged` leaves no trace, and `received` is all that `refundTx` moved to the wallet. */
export type Outcome = { state: "spent" } | { state: "uncharged" } | { state: "returned"; refundTx: string; received: bigint };

/** Moves a held entry to what its payment came to; false when its refund is already counted for others among `all`. */
export function closes(entry: Entry, outcome: Exclude<Outcome, { state: "uncharged" }>, all: Entry[]): boolean {
  if (outcome.state === "returned") {
    // One transfer gives back only what it moved, however many orders name it.
    const claimed = all.reduce((total, one) => (one.refundTx === outcome.refundTx ? total + one.amount : total), 0n);
    if (claimed + entry.amount > outcome.received) return false;
    entry.refundTx = outcome.refundTx;
  }
  entry.state = outcome.state;
  return true;
}

export interface Budgets {
  /** Creates the budget, or changes its limit and keeps what is counted. */
  set(name: string, limit: bigint): Promise<void>;
  /** Holds `amount`, or returns undefined when it would pass the limit. */
  hold(name: string, amount: bigint): Promise<Share | undefined>;
  /** Names the order a held payment buys, before the payment is sent. */
  signed(share: Share, order: string): Promise<void>;
  /** Applies what a payment came to, once; false when it no longer is held or its refund is already counted. */
  settle(share: Share, outcome: Outcome): Promise<boolean>;
  get(name: string): Promise<Budget>;
  all(): Promise<Budget[]>;
}

export const sum = (entries: Entry[], state: Entry["state"]) => entries.reduce((total, entry) => (entry.state === state ? total + entry.amount : total), 0n);

export function leftIn({ limit, entries }: Pick<Budget, "limit" | "entries">): bigint {
  const counted = sum(entries, "held") + sum(entries, "spent");
  return counted < limit ? limit - counted : 0n;
}

export function totals(budget: Budget): Record<string, string> {
  return {
    budget: budget.name,
    limit: formatUnits(budget.limit),
    spent: formatUnits(sum(budget.entries, "spent")),
    held: formatUnits(sum(budget.entries, "held")),
    returned: formatUnits(sum(budget.entries, "returned")),
    left: formatUnits(leftIn(budget)),
  };
}

function units(value: unknown): bigint {
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw new Error("not an amount");
  return BigInt(value);
}

/** An entry as it was saved, with its amount a string; throws when it is not one. */
export function readEntry<T extends Entry>(entry: T): T {
  if (!["held", "spent", "returned"].includes(entry.state) || typeof entry.id !== "string" || !Number.isFinite(entry.at)) throw new Error("not an entry");
  return { ...entry, amount: units(entry.amount) };
}

function parse(raw: string): Budget[] | undefined {
  try {
    const { budgets } = JSON.parse(raw) as { budgets: Budget[] };
    return budgets.map(({ name, limit, entries }) => {
      if (typeof name !== "string") throw new Error("no name");
      return {
        name,
        limit: units(limit),
        entries: entries.map(readEntry),
      };
    });
  } catch {
    return undefined;
  }
}

export function budgetFile(path: string, paying: { network: string; desk: string }, now: () => number = Date.now): Budgets {
  async function read(): Promise<Budget[]> {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    // An unreadable record must not read as money unspent.
    const budgets = parse(raw);
    if (!budgets) throw new Error(`The ${WHAT} at ${path} cannot be read; fix or delete it to use budgets again.`);
    return budgets;
  }

  const write = (budgets: Budget[]) => replaceFile(path, JSON.stringify({ budgets }, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)));
  const inFile = <T>(work: () => Promise<T>) => locked(path, WHAT, work);

  function find(budgets: Budget[], name: string): Budget {
    const budget = budgets.find((one) => one.name === name);
    if (!budget) throw new Error(`There is no budget named ${name}. Create it with ${BUDGET_NAME}, giving its name and a limit.`);
    return budget;
  }

  return {
    set: (name, limit) =>
      inFile(async () => {
        const budgets = await read();
        const known = budgets.find((one) => one.name === name);
        if (known) known.limit = limit;
        else budgets.push({ name, limit, entries: [] });
        await write(budgets);
      }),
    hold: (name, amount) =>
      inFile(async () => {
        const budgets = await read();
        const budget = find(budgets, name);
        if (amount > leftIn(budget)) return undefined;
        const id = randomUUID();
        budget.entries.push({ id, amount, at: now(), ...paying, state: "held" });
        await write(budgets);
        return { budget: name, id };
      }),
    signed: (share, order) =>
      inFile(async () => {
        const budgets = await read();
        const entry = find(budgets, share.budget).entries.find(({ id }) => id === share.id);
        if (!entry) throw new Error(`The budget ${share.budget} no longer holds this payment.`);
        entry.order = order;
        await write(budgets);
      }),
    settle: (share, outcome) =>
      inFile(async () => {
        const budgets = await read();
        const budget = find(budgets, share.budget);
        const entry = budget.entries.find(({ id }) => id === share.id);
        if (entry?.state !== "held") return false;
        if (outcome.state === "uncharged") budget.entries.splice(budget.entries.indexOf(entry), 1);
        else if (!closes(entry, outcome, budgets.flatMap(({ entries }) => entries))) return false;
        await write(budgets);
        return true;
      }),
    get: (name) => inFile(async () => find(await read(), name)),
    all: () => inFile(read),
  };
}

/** `problem` is the setting that stops this server paying, when there is one. */
export function budgetTool(lead = ""): Tool {
  return {
    name: BUDGET_NAME,
    title: "One budget for a set of tasks",
    description:
      lead +
      "Set one budget for a piece of work and post several tasks under it: pass its name as `budget` to brainchain_post_task or brainchain_post_lean_proof. With `name` and `limit` this creates the budget or changes its limit; with `name` alone it reads it; with neither it lists every budget as last recorded. " +
      "A payment is held against the budget from before it is signed until its order settles. It then counts as spent if the model was paid, or goes back to the budget once the refund is confirmed on the payment chain. A post that does not fit in what is left is refused before anything is signed. " +
      "Returns `limit`, `spent`, `held`, `returned` and `left`, and for one budget each task's order and where its money stands. The record is kept on this machine and survives a restart. When this server's operator has it draw on one budget with other agents, the list also gives that budget's totals as `shared`; every payment draws on it, and no tool changes it. " +
      "A budget only narrows what this server may spend: its limit per task, its budget per run and its daily limit still apply, and a refund does not raise those. This tool pays nothing.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", pattern: BUDGET_LABEL, description: 'The budget\'s name, such as "market-report": up to 64 letters, digits, dots, dashes and underscores, starting with a letter or digit.' },
        limit: { type: "string", pattern: "^[0-9]{1,9}(\\.[0-9]{1,6})?$", description: 'The most its tasks may cost in all, in USDC or USDG counted together, such as "5" or "2.5".' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  };
}
