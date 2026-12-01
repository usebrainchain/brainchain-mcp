// Bounties on units of the P = NP fleet (pequalnp.com). A unit is one statement in Lean 4. The fleet's checker, the
// authoritative workflow in open-goat/pequalnp-proofs, judges a proof sent there as a pull request, and their hub then
// records the unit as checked in its public export at data.pequalnp.com. A bounty pins one unit: its id, the SHA-256 of
// its statement as the hub hashes it, and its proof file. This module finds the unit's current record and says what it
// shows, and reads the line the checker's run prints about what it judged; claims.ts confirms the rest on GitHub.
import { createHash } from "node:crypto";

export const PEQUALNP = "pequalnp";
/** The workflow whose run decides a proof, unless the board names another. */
export const AUTHORITATIVE = ".github/workflows/authoritative.yml";

/** A unit a bounty is pinned to: its id, `sha256:<hex>` of its statement, and the file a proof of it adds. */
export interface PinnedUnit {
  id: string;
  statementHash: string;
  proofFile: string;
}

const UNIT = /^L-([a-z]+)-(\d{1,9})$/;
const HASH = /^sha256:[0-9a-f]{64}$/;
const PROOF_FILE = /^lean\/PEqualNP\/Outside\/[A-Za-z0-9_]{1,120}\.lean$/;
const WORKFLOW = /^\.github\/workflows\/[\w.-]{1,100}\.ya?ml$/;
const REF = /^[0-9a-f]{6,64}$/;
const DATA_PATH = /^data\/[\w./-]{1,300}\.json$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const RUN = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d{1,20})(?:\/attempts\/\d{1,4})?\/?$/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const iso = (value: unknown): string | undefined => (typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value)) ? value : undefined);

/** `sha256:<hex>` of a statement's text, byte for byte, the form their hub and their checker hash. */
export const statementHash = (text: string): string => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

export const isUnitId = (value: unknown): value is string => typeof value === "string" && UNIT.test(value) && Number(UNIT.exec(value)![2]) > 0;
export const isWorkflow = (value: unknown): value is string => typeof value === "string" && WORKFLOW.test(value);

/** A pinned unit as problems.json gives one, or undefined when any part of it is not in the shape a pin takes. */
export function pinnedUnit(value: unknown): PinnedUnit | undefined {
  if (!isRecord(value)) return undefined;
  const { id, statementHash: hash, proofFile } = value;
  if (!isUnitId(id) || typeof hash !== "string" || !HASH.test(hash) || typeof proofFile !== "string" || !PROOF_FILE.test(proofFile)) return undefined;
  return { id, statementHash: hash, proofFile };
}

/** A read of their export: the status and JSON body, or why it could not be read. `max` caps the body in bytes. */
export type ReadData = (url: string, max: number) => Promise<{ status: number; body: unknown } | { failed: string }>;

export type Found = { record: unknown; url: string } | { unavailable: string } | { missing: string };

/** The program files' indexes kept, newest last. Their names carry their content's hash, so a kept one never changes. */
const KEPT_FILES = 4;

/**
 * Finds a unit's current record. head.json names the map, the map names the program's file, and the file holds each
 * unit's current ref, which names the record: data/lemma/<id>.<ref>.json. Every path stays on the export's own host.
 */
export function createRecords(read: ReadData): (api: string, id: string) => Promise<Found> {
  const files = new Map<string, Map<number, string>>();

  async function json(url: URL, max: number, what: string): Promise<{ body: Record<string, unknown> } | { unavailable: string }> {
    const got = await read(url.href, max);
    if ("failed" in got) return { unavailable: `${what}: ${got.failed}` };
    if (got.status !== 200) return { unavailable: `${what} answered ${got.status}` };
    if (!isRecord(got.body)) return { unavailable: `${what} is not in the format this version knows` };
    return { body: got.body };
  }

  return async function find(api, id) {
    const unit = UNIT.exec(id);
    if (!unit) return { missing: `${id} is not a unit id` };
    const [, key, digits] = unit;
    const n = Number(digits);
    const head = new URL(api);
    const base = new URL("./", head);
    const at = (path: unknown): URL | undefined => {
      if (typeof path !== "string" || !DATA_PATH.test(path)) return undefined;
      const url = new URL(path, base);
      return url.origin === base.origin ? url : undefined;
    };

    const headRead = await json(head, 1_000_000, "head.json");
    if ("unavailable" in headRead) return headRead;
    const mapUrl = at(isRecord(headRead.body.files) ? headRead.body.files.map : undefined);
    if (!mapUrl) return { unavailable: "head.json names no map" };
    const mapRead = await json(mapUrl, 16_000_000, "the map");
    if ("unavailable" in mapRead) return mapRead;
    const programs = Array.isArray(mapRead.body.programs) ? mapRead.body.programs : [];
    const program = programs.find((p): p is Record<string, unknown> => isRecord(p) && p.key === key);
    if (!program) return { missing: `the map lists no program ${key}` };
    const fileUrl = at(program.file);
    if (!fileUrl) return { unavailable: `the map names no file for program ${key}` };

    let refs = files.get(fileUrl.href);
    if (!refs) {
      const fileRead = await json(fileUrl, 64_000_000, `program ${key}`);
      if ("unavailable" in fileRead) return fileRead;
      const nodes = Array.isArray(fileRead.body.nodes) ? fileRead.body.nodes : [];
      refs = new Map();
      for (const node of nodes) if (Array.isArray(node) && typeof node[0] === "number" && typeof node[3] === "string" && REF.test(node[3])) refs.set(node[0], node[3]);
      files.set(fileUrl.href, refs);
      for (const old of [...files.keys()].slice(0, -KEPT_FILES)) files.delete(old);
    }
    const ref = refs.get(n);
    if (!ref) return { missing: `program ${key} lists no unit ${n}` };

    const recordUrl = new URL(`data/lemma/${id}.${ref}.json`, base);
    const recordRead = await json(recordUrl, 2_000_000, `the record of ${id}`);
    if ("unavailable" in recordRead) return recordRead;
    return { record: recordRead.body, url: recordUrl.href };
  };
}

/** What a unit's record shows, measured against the pin. */
export type Judged =
  | { state: "checked"; github: string; pr: string; mergedAt: string; file: string; contentHash?: string; runner: string }
  /** Checked with no outside pull request: closed by the fleet itself or through reduction steps. */
  | { state: "fleet" }
  | { state: "open"; status: string }
  | { state: "refuted"; by?: string }
  | { state: "retired"; at?: string; replacedBy?: string }
  | { state: "reworded"; hash: string }
  | { state: "unreadable"; detail: string };

/**
 * A record read against its pin. A retired unit says so first, then a statement other than the pinned one, then the
 * status. A checked unit names who sent the accepted proof, its pull request and merge time, the file and the run.
 */
export function judge(record: unknown, unit: PinnedUnit): Judged {
  if (!isRecord(record) || record.id !== unit.id) return { state: "unreadable", detail: `the record is not the record of ${unit.id}` };
  const status = typeof record.status === "string" ? record.status.slice(0, 40) : "";
  if (status === "retired") {
    const retired = isRecord(record.retired) ? record.retired : {};
    const at = iso(retired.at);
    return { state: "retired", ...(at ? { at } : {}), ...(isUnitId(retired.replaced_by) ? { replacedBy: retired.replaced_by } : {}) };
  }
  if (record.statement_hash !== unit.statementHash) {
    return { state: "reworded", hash: typeof record.statement_hash === "string" ? record.statement_hash.slice(0, 80) : "none" };
  }
  if (status === "refuted") {
    const counter = isRecord(record.counterexample) && typeof record.counterexample.description === "string" ? record.counterexample.description : "";
    const named = isUnitId(record.refuted_by) ? record.refuted_by : [...counter.matchAll(/\bL-[a-z]+-\d{1,9}\b/g)].map(([found]) => found).find((found) => found !== unit.id);
    return { state: "refuted", ...(named ? { by: named } : {}) };
  }
  if (status !== "checked") return { state: "open", status: status || "unknown" };
  const { contributor, artifact } = record;
  if (contributor === null || contributor === undefined) return { state: "fleet" };
  if (!isRecord(contributor) || !isRecord(artifact)) return { state: "unreadable", detail: `the record of ${unit.id} names no contributor and file` };
  const mergedAt = iso(contributor.merged_at);
  const { github, pr_url: pr } = contributor;
  const { lean_file: file, runner_url: runner, content_hash: hash } = artifact;
  if (typeof github !== "string" || !LOGIN.test(github) || !isText(pr) || !mergedAt || !isText(file) || !isText(runner)) {
    return { state: "unreadable", detail: `the record of ${unit.id} does not name the account, pull request, merge time, file and run of its proof` };
  }
  return { state: "checked", github, pr, mergedAt, file, ...(typeof hash === "string" && HASH.test(hash) ? { contentHash: hash } : {}), runner };
}

/** The repository and id of a GitHub Actions run, from its address. */
export function runOf(url: string): { repo: string; id: string } | undefined {
  const run = RUN.exec(url);
  return run ? { repo: `${run[1]}/${run[2]}`, id: run[3]! } : undefined;
}

/** The line the checker's run prints about what it judged. */
export interface Outside {
  lemma: string;
  pr: number;
  file: string;
  fileSha256: string;
  statementSha256: string;
}

/**
 * The OUTSIDE lines in a job's log, and whether the job wrote its ACCEPTED verdict. The workflow prints both itself,
 * unquoted, after a timestamp; everything a pull request can influence is printed quoted, behind "  | ", so it cannot
 * pass for either.
 */
export function readLog(log: string): { outside: Outside[]; accepted: boolean } {
  const outside: Outside[] = [];
  let accepted = false;
  for (const raw of log.split("\n")) {
    const line = raw.replace(/^\ufeff/, "").replace(/\r$/, "");
    const stamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z (.*)$/.exec(line);
    if (!stamp) continue;
    const text = stamp[1]!;
    if (/^VERDICT: ACCEPTED\b/.test(text)) accepted = true;
    if (!text.startsWith("OUTSIDE {")) continue;
    let value: unknown;
    try {
      value = JSON.parse(text.slice("OUTSIDE ".length));
    } catch {
      continue;
    }
    if (!isRecord(value)) continue;
    const { lemma, pr, file, file_sha256: fileSha256, statement_sha256: statementSha256 } = value;
    if (!isText(lemma) || typeof pr !== "number" || !isText(file) || typeof fileSha256 !== "string" || typeof statementSha256 !== "string") continue;
    outside.push({ lemma, pr, file, fileSha256, statementSha256 });
  }
  return { outside, accepted };
}

/** What a unit's status is called in a refusal. */
export const statusWords = (status: string): string => (status === "conjecture" || status === "in_work" ? "still open" : `marked ${status}`);
