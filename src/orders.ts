// Every task this wallet pays for from this machine, written down before the payment is sent, so that what is still
// open can be listed after a restart, or once the agent that posted it has been stopped.
import { readFile } from "node:fs/promises";

import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import { closes, type Entry, type Outcome } from "./budgets.js";
import { formatUnits } from "./config.js";
import { locked, replaceFile } from "./daily.js";

export const OPEN_NAME = "brainchain_open_tasks";
const WHAT = "record of posted tasks";
/** A settled order is kept this long, so one refund is not counted for two orders; the desk forgets an order sooner. */
const KEEP_SETTLED_MS = 45 * 24 * 60 * 60_000;

export interface Order extends Entry {
  order: string;
  title: string;
  token: string;
}

export interface Orders {
  add(order: Order): Promise<void>;
  /** Applies what an order came to; false when its refund is already counted for other orders. */
  settle(order: string, outcome: Outcome): Promise<boolean>;
  open(): Promise<Order[]>;
}

/** One open task as the tool returns it. */
export interface OpenTask {
  order: string;
  title: string;
  amount: string;
  token: string;
  chain: string;
  postedAt: string;
  state: string;
  status?: string;
  /** The step the task waits on, and when BrainChain stops waiting for it. */
  deadline?: { step: string; by: string };
  /** What the wallet that paid can do about it now. */
  action: "none" | "dispute" | "appeal" | "write";
  next: string;
  statusUrl: string;
}

export interface OpenTasks {
  wallet: string;
  open: number;
  /** The amounts of the open tasks, by token. */
  held: Record<string, string>;
  tasks: OpenTask[];
  /** Why the record on disk may be missing tasks. */
  problem?: string;
  note: string;
}

export const NOTE =
  "This lists the tasks this wallet paid for from this machine and state folder, since the server began keeping this record. Tasks posted elsewhere, grades, exam sittings and delivery bonds are not in it. A posted task cannot be cancelled: it runs until its work is graded, or is refunded when a step misses its deadline.";

function parse(raw: string): Order[] | undefined {
  try {
    const { orders } = JSON.parse(raw) as { orders: (Omit<Order, "amount"> & { amount: unknown })[] };
    return orders.map((one) => {
      const words = [one.order, one.title, one.token, one.network, one.desk];
      if (words.some((word) => typeof word !== "string") || !Number.isFinite(one.at) || !["held", "spent", "returned"].includes(one.state)) throw new Error("not an order");
      if (typeof one.amount !== "string" || !/^\d+$/.test(one.amount)) throw new Error("not an amount");
      return { ...one, amount: BigInt(one.amount) };
    });
  } catch {
    return undefined;
  }
}

export function orderFile(path: string, now: () => number = Date.now): Orders {
  async function read(): Promise<Order[]> {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    // Starting over would hide the tasks it lists.
    const orders = parse(raw);
    if (!orders) throw new Error(`The ${WHAT} at ${path} cannot be read; fix it, or move it away to start a new one.`);
    return orders;
  }

  const write = (orders: Order[]) => {
    const kept = orders.filter(({ state, at }) => state === "held" || now() - at < KEEP_SETTLED_MS);
    return replaceFile(path, JSON.stringify({ orders: kept }, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)));
  };
  const inFile = <T>(work: () => Promise<T>) => locked(path, WHAT, work);

  return {
    add: (order) =>
      inFile(async () => {
        const orders = await read();
        if (!orders.some((one) => one.order === order.order)) await write([...orders, order]);
      }),
    settle: (id, outcome) =>
      inFile(async () => {
        const orders = await read();
        const order = orders.find((one) => one.order === id);
        // Another server that shares the folder settled it first.
        if (order?.state !== "held") return true;
        if (outcome.state === "uncharged") orders.splice(orders.indexOf(order), 1);
        else if (!closes(order, outcome, orders)) return false;
        await write(orders);
        return true;
      }),
    open: () => inFile(async () => (await read()).filter(({ state }) => state === "held")),
  };
}

export function heldBy(orders: Order[]): Record<string, string> {
  const held = new Map<string, bigint>();
  for (const { token, amount } of orders) held.set(token, (held.get(token) ?? 0n) + amount);
  return Object.fromEntries([...held].map(([token, amount]) => [token, formatUnits(amount)]));
}

export function taskLines(task: OpenTask): string[] {
  const deadline = task.deadline ? `, ${task.deadline.step} by ${task.deadline.by}` : "";
  return [printable(task.title), `  ${task.order}`, `  ${task.amount} ${task.token} on ${task.chain}, posted ${task.postedAt}. ${task.status ?? task.state}${deadline}.`, `  ${printable(task.next)}`];
}

/** What `brainchain-mcp open` prints. */
export function openReport({ wallet, open, held, tasks, problem, note }: OpenTasks): string {
  const total = Object.entries(held).map(([token, amount]) => `${amount} ${token}`).join(" and ");
  const lines = [open === 0 ? `${wallet} has no open tasks on record here.` : `${wallet} has ${open} open ${open === 1 ? "task" : "tasks"}, worth ${total}.`];
  if (problem) lines.push(`The list may be incomplete. ${problem}`);
  for (const task of tasks) lines.push("", ...taskLines(task));
  return [...lines, "", note].join("\n");
}

/** A title and the desk's words go to a terminal, which would act on control characters in them. */
export const printable = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();

/** `lead` names the setting that stops this tool, when there is one. */
export function openTasksTool(lead = ""): Tool {
  return {
    name: OPEN_NAME,
    title: "Tasks still open",
    description:
      lead +
      "List every task this wallet has paid for from this machine that has not settled, oldest first: use it to see what is still running after a restart, or before or after an agent is stopped. " +
      "Each task has its `order`, `title`, `amount`, `state` and `status`, the `deadline` of the step it waits on, the `action` the paying wallet can still take (`none`, `dispute`, `appeal` or `write`) and what happens `next`. `held` adds up the amounts by token. " +
      "A task leaves the list once the model is paid, or once its refund is confirmed on the payment chain. Tasks posted from another machine are not in the list. This tool pays nothing and changes no task.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
  };
}
