// Every payment this server signs to BrainChain, one line each, so an owner can hold the wallet's transfers against it.
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";

import type { Config } from "./config.js";
import { stateDirProblem } from "./daily.js";

export interface Paid {
  /** When it was signed, in Unix milliseconds. */
  at: number;
  kind: "task" | "grade" | "exam";
  /** The order, grade or sitting the payment buys. */
  id: string;
  title: string;
  /** For a task whose brief lists its parts, their names. */
  parts?: string[];
  amount: string;
  network: string;
  /** The payment's own nonce as 32 bytes of hex, which the transaction that takes the payment has to carry. */
  nonce: string;
  /** When the owner, asked about this payment, said yes. */
  yesAt?: number;
}

export interface Saved {
  payments: Paid[];
  /** Lines that could not be read. */
  damaged: number;
}

const WHAT = "record of payments";

export const recordPath = (config: Pick<Config, "stateDir" | "name">, wallet: string) => join(config.stateDir, `payments-${config.name}-${wallet.toLowerCase()}.jsonl`);

/** A signed payment's nonce: hex in a transfer authorization, a decimal in a Permit2 one. */
export function nonceOf({ payload }: { payload: unknown }): string {
  const { authorization, permit2Authorization } = payload as { authorization?: { nonce: string }; permit2Authorization?: { nonce: string } };
  return `0x${BigInt((authorization ?? permit2Authorization)!.nonce).toString(16).padStart(64, "0")}`;
}

/** Appends payments; those that could not be written are tried again with the next one. */
export function paymentRecord(config: Config, wallet: () => string): (paid: Paid) => Promise<void> {
  const waiting: Paid[] = [];
  return async (paid) => {
    waiting.push(paid);
    const problem = stateDirProblem(config.stateDir, WHAT);
    if (problem) throw new Error(problem);
    const lines = waiting.splice(0);
    // The leading newline keeps a line cut short by a crash from spoiling the one after it.
    await appendFile(recordPath(config, wallet()), `\n${lines.map((one) => JSON.stringify(one)).join("\n")}\n`, { mode: 0o600 }).catch((error: unknown) => {
      waiting.unshift(...lines);
      throw error;
    });
  };
}

function parse(line: string): Paid | undefined {
  try {
    const paid = JSON.parse(line) as Paid;
    const words = [paid.id, paid.title, paid.network].every((word) => typeof word === "string");
    const parts = paid.parts === undefined || (Array.isArray(paid.parts) && paid.parts.every((name) => typeof name === "string"));
    return words && parts && (paid.yesAt === undefined || Number.isFinite(paid.yesAt)) && ["task", "grade", "exam"].includes(paid.kind) && Number.isFinite(paid.at) && /^\d+$/.test(paid.amount) && /^0x[0-9a-f]{64}$/.test(paid.nonce) ? paid : undefined;
  } catch {
    return undefined;
  }
}

/** Undefined when there is no record. */
export async function savedPayments(path: string): Promise<Saved | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`The ${WHAT} at ${path} cannot be read (${(error as NodeJS.ErrnoException).code ?? String(error)}).`);
  }
  const lines = raw.split("\n").filter((line) => line.trim() !== "");
  const payments = lines.map(parse).filter((paid) => paid !== undefined);
  return { payments, damaged: lines.length - payments.length };
}
