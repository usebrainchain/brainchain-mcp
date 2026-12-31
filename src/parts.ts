// The parts of a task as the tools take and report them. The list itself and how a result is read for it: brief-parts.ts.
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import { MAX_PART_NAME, MAX_PARTS, MIN_PARTS, partsProblem, partsReport, readParts, type PartsReport } from "./brief-parts.js";
import { printable } from "./orders.js";

export const partsInput = (description: string): NonNullable<Tool["inputSchema"]["properties"]>[string] => ({
  type: "array",
  items: { type: "string", minLength: 1, maxLength: MAX_PART_NAME },
  minItems: MIN_PARTS,
  maxItems: MAX_PARTS,
  uniqueItems: true,
  description,
});

/** How the worker is told to mark each part, so that it can be found in what it delivers. */
const HOW = 'Deliver every part listed below, each under a heading line that is its name, such as "## Summary". If the result has to be one JSON object, give each part as a field of that name.';

export function partList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((name) => typeof name === "string")) throw new Error("parts must be an array of names, each a string.");
  const names = value.map((name: string) => name.trim());
  const problem = partsProblem(names);
  if (problem) throw new Error(`parts: ${problem}.`);
  return names;
}

/** A brief with its list of parts written in. One that carries a list already has it checked, so a list nobody could read is not paid for. */
export function withParts(brief: string, value: unknown): string {
  const listed = readParts(brief);
  if (value === undefined) {
    if (listed && "problem" in listed) throw new Error(`brief: ${listed.problem}.`);
    return brief;
  }
  const names = partList(value);
  if (listed) throw new Error("The brief has a parts block already. Leave parts out, or take the block out of the brief.");
  return `${brief}\n\n${HOW}\n\n\`\`\`parts\n${names.join("\n")}\n\`\`\``;
}

const quoted = (names: string[]) => names.map((name) => `"${printable(name)}"`).join(", ");
const noPart = (names: string[]) => `no part named ${names.length > 1 ? "any of " : ""}${quoted(names)}`;

/** Stops a result that lacks a part before a grade of it is paid for. */
export function refuseMissing(value: unknown, result: string): void {
  const { arrived, missing } = partsReport(partList(value), result);
  if (missing.length === 0) return;
  throw new Error(
    `The result has ${noPart(missing)}, so it was not sent for a grade and nothing was charged. ${arrived.length ? `It has ${quoted(arrived)}. ` : ""}` +
      "A part counts when a heading of its name has something under it or, in a result that is one JSON object, when the field of its name holds a value. Ask the worker for what is missing, or leave parts out to have the result graded as it is.",
  );
}

/** The report on an order: BrainChain's own, or one made here from the accepted work; undefined when neither can be had. */
export function reportOf(view: Record<string, unknown>): PartsReport | undefined {
  const { parts } = (view.task ?? {}) as { parts?: Partial<Record<keyof PartsReport, unknown>> };
  const names = (value: unknown): value is string[] => Array.isArray(value) && value.every((name) => typeof name === "string");
  return parts && names(parts.arrived) && names(parts.missing) ? { arrived: parts.arrived, missing: parts.missing } : undefined;
}

/** What the report adds to an order's `next`. */
export function partsNote(view: Record<string, unknown>): string {
  const report = reportOf(view);
  if (!report) return "";
  const { status, accepted } = view.task as { status?: unknown; accepted?: unknown };
  const waiting = status === "delivered" || status === "submitted";
  if (report.missing.length === 0) return waiting ? " Every part the brief lists arrived." : "";
  const lacks = ` The delivery has ${noPart(report.missing)}.`;
  if (waiting) return `${lacks} BrainChain grades it as it is.`;
  return accepted === true ? `${lacks} Tell your owner, since the work was accepted without ${report.missing.length > 1 ? "them" : "it"}.` : lacks;
}

/** The report as a line of the owner's statement. */
export function partsLine(view: Record<string, unknown>): string | undefined {
  const report = reportOf(view);
  if (!report) return undefined;
  const { arrived, missing } = report;
  return `Parts: ${arrived.length} of ${arrived.length + missing.length} arrived${missing.length ? `. Missing: ${missing.map(printable).join(", ")}` : ""}`;
}
