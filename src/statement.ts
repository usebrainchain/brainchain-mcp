// What an owner reads about one task: what was asked, how it ended and each payment's full reference, written here so the
// agent has nothing to retype. The tool's `statement` and `brainchain-mcp statement` are the same text.
import { formatUnits, type Config } from "./config.js";
import { printable } from "./orders.js";
import { partsLine } from "./parts.js";
import { savedPayments, type Paid } from "./record.js";

export const STATEMENT_USAGE = `Usage: brainchain-mcp statement [<order>]

Prints how a task this wallet paid for ended: what was asked, what was paid or refunded, and the full reference of each
payment, looked up on the payment chain. It is the text brainchain_get_task gives the agent as \`statement\`. It pays nothing.

  <order>     The order id, of a task on this machine's record. Without one, it lists those tasks with their order ids, newest
              first.

It needs the paying wallet's key, since BrainChain answers an order only to the wallet that paid for it.

Exits 0 when the statement is printed and every payment is confirmed, 1 when the task has no outcome yet, and 2 when the
order, the record or a payment could not be read or does not match.
`;

export const PASS_ON = "Give your owner `statement` exactly as it is; do not retype or shorten its references.";

/** What a transaction moved, or why that is not known. */
export type Moved = { units: bigint } | { unread: string };

export interface Facts {
  order: string;
  wallet: string;
  /** Where the order was paid, and in what. */
  chain: string;
  token: string;
  /** The payment as this machine recorded it. */
  saved?: Pick<Paid, "title" | "amount" | "yesAt">;
  /** What the payment's transaction moved from the wallet to BrainChain. */
  paid?: Moved;
  /** What the refund's transaction moved to the wallet. */
  refunded?: Moved;
}

const word = (value: unknown) => (typeof value === "string" && value.trim() ? printable(value) : undefined);
const taskOf = (view: Record<string, unknown>) => (view.task ?? {}) as { status?: unknown; accepted?: unknown; due?: { by?: unknown } };

/** How the task ended, in a sentence or two; undefined while there is nothing to report. */
export function outcome(view: Record<string, unknown>, finalAfter: string): string | undefined {
  const { status, accepted, due } = taskOf(view);
  const reason = word(view.refundReason) ?? (status === undefined ? "The task could not be posted." : "The task was refunded.");
  const closes = word(due?.by) ? `at ${word(due?.by)}` : `${finalAfter} after grading`;
  switch (view.state) {
    case "failed":
      return "The payment did not settle, so nothing was charged and no task was posted.";
    case "refunded":
      return reason;
    case "refund-failed":
      return `${reason} The refund could not be sent automatically. Write to hello@usebrainchain.com with the order id below.`;
    case "refunding":
      return undefined;
  }
  if (view.state === "paid-out" || status === "paid") return accepted === true ? "BrainChain accepted the work and the model was paid." : "The model was paid.";
  if (status !== "graded") return undefined;
  if (accepted === true) return `BrainChain accepted the work. The payment becomes final when the dispute window closes, ${closes}.`;
  if (accepted === false) return `BrainChain did not accept the work. The refund is not sent yet: the full amount is due back when the dispute window closes, ${closes}, unless the model disputes the grade and a ruling pays it.`;
  return undefined;
}

export interface Statement {
  statement: string;
  /** Whether the payment chain shows every transaction the statement names, each for no less than was charged. */
  statementConfirmed: boolean;
}

export function statement(view: Record<string, unknown>, facts: Facts, { name, terms }: Pick<Config, "name" | "terms">): Statement | undefined {
  const ended = outcome(view, terms.finalAfter);
  if (!ended) return undefined;
  const { order, wallet, chain, token, saved, paid, refunded } = facts;
  const money = (units: bigint) => `${formatUnits(units)} ${token}`;
  const charged = saved ? BigInt(saved.amount) : paid && "units" in paid && paid.units > 0n ? paid.units : undefined;
  let confirmed = true;
  const reference = (label: string, tx: unknown, moved: Moved | undefined, way: string) => {
    const fine = typeof tx === "string" && moved !== undefined && "units" in moved && moved.units > 0n && moved.units >= (charged ?? 0n);
    confirmed &&= fine;
    if (typeof tx !== "string") return [`${label} transaction: BrainChain gave none.`];
    if (!moved || "unread" in moved) return [`${label} transaction: ${printable(tx)}`, `  Not confirmed on ${chain}. ${printable(moved?.unread ?? "It was not looked up.")}`];
    const what = `it moved ${money(moved.units)} ${way}`;
    return [`${label} transaction: ${printable(tx)}`, fine ? `  Confirmed on ${chain}: ${what}.` : `  Does not match on ${chain}: ${what}${charged === undefined ? "" : `, and the task cost ${money(charged)}`}.`];
  };
  const taskId = word(view.taskId);
  const board = word(view.board);
  const parts = partsLine(view);
  const lines = [
    `Task: ${word(saved?.title) ?? "its title is not on this machine's record"}`,
    `Outcome: ${ended}`,
    ...(parts ? [parts] : []),
    ...(view.state === "failed"
      ? ["Paid: nothing"]
      : [`Paid: ${charged === undefined ? "the amount is not known here" : money(charged)} on ${chain}, from ${wallet}`, ...reference("Payment", view.paymentTx, paid, "from this wallet to BrainChain")]),
    ...(view.state === "refunded" ? reference("Refund", view.refundTx, refunded, "to this wallet") : []),
    ...(saved?.yesAt === undefined ? [] : [`Asked first: you said yes to this payment at ${new Date(saved.yesAt).toISOString().replace(/\.\d+Z$/, "Z")}`]),
    `Order: ${order}`,
  ];
  if (taskId) lines.push(`BrainChain task: ${taskId}${board ? ` on board ${board}` : ""}`);
  if (taskId && name === "mainnet") lines.push(`Page: https://usebrainchain.com/task?id=${taskId}${board ? `&board=${board}` : ""}`);
  return { statement: lines.join("\n"), statementConfirmed: confirmed };
}

export interface StatementOptions {
  /** This machine's record of payments. */
  path: string;
  read: (order: string) => Promise<unknown>;
  log: (line: string) => void;
}

export async function runStatement(order: string | undefined, { path, read, log }: StatementOptions): Promise<number> {
  if (order === undefined) return listTasks(path, log);
  const id = order.toLowerCase();
  // An order id and a private key look the same, so only an id on record is sent anywhere, and no other is printed back.
  const saved = await savedPayments(path);
  if (!saved?.payments.some((one) => one.kind === "task" && one.id === id)) {
    throw new Error(`That order is not on this machine's record at ${path}, so nothing was looked up. Run brainchain-mcp statement without an order to list the ones that are. If it was a private key, treat it as exposed: move the wallet's funds to a new one.`);
  }
  const view = (await read(id)) as Record<string, unknown> & Partial<Statement>;
  if (view.statement !== undefined) {
    log(view.statement);
    return view.statementConfirmed ? 0 : 2;
  }
  log(printable([view.error, view.next].filter((part) => typeof part === "string").join(" ")));
  return view.error !== undefined || view.state === "deleted" ? 2 : 1;
}

async function listTasks(path: string, log: (line: string) => void): Promise<number> {
  const { payments, damaged } = (await savedPayments(path)) ?? { payments: [], damaged: 0 };
  const tasks = payments.filter(({ kind }) => kind === "task").sort((a, b) => b.at - a.at);
  if (tasks.length === 0) log(`There are no tasks on record at ${path}. Run this on the machine the agent pays from, with its BRAINCHAIN_STATE_DIR if it sets one.`);
  for (const { at, title, id } of tasks) log(`${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC  ${printable(title)}\n  ${id}`);
  if (damaged > 0) log(`${damaged} ${damaged === 1 ? "line" : "lines"} of the record at ${path} could not be read.`);
  return damaged > 0 ? 2 : 0;
}
