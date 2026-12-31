// A brief can list the parts its result must have: one fenced block whose info string is `parts`, a name on each line.
// Which of them a delivery has is read from its text alone, with no model: a part has arrived when a heading of its name
// has something under it, or, for a result that is one JSON object, when the field of its name holds a value. Whether a
// part is any good is the grade's to say. BrainChain's service and brainchain-mcp share this file: keep the two alike.
export const MIN_PARTS = 2;
export const MAX_PARTS = 20;
export const MAX_PART_NAME = 80;

export interface PartsReport {
  arrived: string[];
  missing: string[];
}

const OPENER = /^```parts[^\S\n]*$/gim;
const BLOCK = /^```parts[^\S\n]*\n([\s\S]*?)^```[^\S\n]*$/gim;
const HEADING = /^ {0,3}(#{1,6})[^\S\n]+(\S.*)$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const JSON_FENCE = /^```(?:json)?[^\S\n]*\n([\s\S]*?)\n?```$/i;
/** Room for a name with its emphasis and number. A longer heading names no part. */
const MAX_HEADING = 200;

const lined = (text: string) => text.replace(/\r\n?/g, "\n");

/** A name as it is compared: case, emphasis, a closing colon and the choice of space, dash or underscore do not count. */
const fold = (name: string) =>
  name
    .normalize("NFKC")
    .replace(/[*`]/g, "")
    .replace(/[\s_-]+/g, " ")
    .replace(/ ?: ?$/, "")
    .trim()
    .toLowerCase();

/** What keeps a list of parts from being used, or undefined when nothing does. */
export function partsProblem(names: readonly string[]): string | undefined {
  if (names.length < MIN_PARTS || names.length > MAX_PARTS) return `a list of parts has ${MIN_PARTS} to ${MAX_PARTS} names; this one has ${names.length}`;
  const seen = new Set<string>();
  for (const name of names) {
    const key = fold(name);
    if (!key) return "a part has no name";
    if (name.length > MAX_PART_NAME) return `a part's name is at most ${MAX_PART_NAME} characters; "${name.slice(0, 40)}…" has ${name.length}`;
    if (/[`\p{Cc}\p{Cf}\u2028\u2029]/u.test(name)) return "a part's name is one line of plain text, with no backticks";
    if (seen.has(key)) return `"${name}" is listed twice`;
    seen.add(key);
  }
  return undefined;
}

/** The parts a brief lists, or what is wrong with the list; undefined when it has none. */
export function readParts(brief: string): { parts: string[] } | { problem: string } | undefined {
  const text = lined(brief);
  const opened = text.match(OPENER)?.length ?? 0;
  if (opened === 0) return undefined;
  const blocks = [...text.matchAll(BLOCK)];
  if (opened > 1) return { problem: "a brief has one parts block at most" };
  if (blocks.length === 0) return { problem: "the parts block is not closed" };
  const parts = blocks[0]![1]!.split("\n").map((line) => line.trim()).filter(Boolean);
  const problem = partsProblem(parts);
  return problem ? { problem } : { parts };
}

/** The parts a brief lists; undefined when it has no list that can be used. */
export function partsIn(brief: string): string[] | undefined {
  const read = readParts(brief);
  return read && "parts" in read ? read.parts : undefined;
}

const holds = (value: unknown): boolean =>
  typeof value === "string" ? value.trim() !== "" : value !== null && value !== undefined && (typeof value !== "object" || Object.keys(value).length > 0);

/** The fields of a result that is one JSON object, bare or in one fence, that hold a value. */
function filledFields(result: string): Set<string> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(JSON_FENCE.exec(result)?.[1] ?? result);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return new Set(Object.entries(value).filter(([, held]) => holds(held)).map(([name]) => fold(name)));
}

/** A whole result put in one Markdown fence is read as what the fence holds. */
function unwrapped(lines: string[]): string[] {
  return lines.length > 2 && /^```(?:markdown|md)\s*$/i.test(lines[0]!) && /^```\s*$/.test(lines.at(-1)!) ? lines.slice(1, -1) : lines;
}

/** The names among `wanted` that head a section with something in it. A heading inside a code block is code. */
function filledSections(result: string, wanted: ReadonlySet<string>): Set<string> {
  const filled = new Set<string>();
  let part: { name: string; level: number } | undefined;
  let fence: string | undefined;
  for (const line of unwrapped(result.split("\n"))) {
    const mark = FENCE.exec(line);
    if (mark && (fence === undefined || (mark[1]!.startsWith(fence) && !mark[2]!.trim()))) {
      fence = fence === undefined ? mark[1] : undefined;
      continue;
    }
    const heading = fence === undefined && line.length <= MAX_HEADING ? HEADING.exec(line) : null;
    if (heading) {
      const level = heading[1]!.length;
      const title = fold(heading[2]!.replace(/\s+#+\s*$/, ""));
      const name = [title, title.replace(/^\d{1,2}[.)] /, "")].find((one) => wanted.has(one));
      if (name !== undefined) part = { name, level };
      else if (part && level <= part.level) part = undefined;
    } else if (part && /[\p{L}\p{N}\p{S}]/u.test(line)) filled.add(part.name);
  }
  return filled;
}

/** Which of a brief's parts a result has, by name, in the brief's order. */
export function partsReport(parts: readonly string[], result: string): PartsReport {
  const text = lined(result).replace(/^\uFEFF/, "").trim();
  const filled = filledFields(text) ?? filledSections(text, new Set(parts.map(fold)));
  const has = (part: string) => filled.has(fold(part));
  return { arrived: parts.filter(has), missing: parts.filter((part) => !has(part)) };
}
