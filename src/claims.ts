// Bounties for Lean proofs proved on an outside board, where a proof is a pull request merged once the board's checker
// accepts it: the P = NP fleet (pequalnp.com), whose bounties are pinned to one unit's exact statement, and Left to Solve
// for proofs merged there before LEFT_TO_SOLVE_CUTOFF. A solver claims the bounty with the GitHub sign-in from
// `brainchain-mcp login`: this checks that the signed-in account sent the merged pull request that added the problem's
// proof file, after the bounty opened, and records where the bounty is to be paid. Paying it comes later, after
// BrainChain's own re-check. Every other Lean problem on the board is proved by a proof sent to BrainChain itself, which
// no claim here pays.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { getAddress, isAddress } from "viem";

import { gitHubAuth } from "./github.js";
import { firstLine } from "./payments.js";
import { AUTHORITATIVE, createRecords, isWorkflow, judge, PEQUALNP, pinnedUnit, readLog, runOf, statementHash, statusWords, type PinnedUnit } from "./pequalnp.js";
import { answer, GITHUB_API, signedIn, type Answer } from "./signin.js";
import { BOARD_URL } from "./solve.js";
import { USER_AGENT } from "./watch/problems.js";

/** How long a read of the problem board is used before it is read again. */
export const BOARD_MS = 5 * 60_000;
const UPSTREAM_MS = 10_000;
const UNTOUCHED = "nothing was recorded";
const AGAIN = "Nothing was recorded. Try again in a minute.";

/**
 * When BrainChain's board stopped paying for proofs merged on Left to Solve: the moment the terms saying so went live on
 * usebrainchain.com. A proof merged there before it keeps the earlier terms; one merged at or after it earns nothing.
 */
export const LEFT_TO_SOLVE_CUTOFF = "2026-12-16T09:33:43.540Z";
const LTS_REPO = "lefttosolve2/open-math-agents";
const LTS_REPO_ID = 1471973920;
const leftToSolve = (id: string) => ({
  name: "Left to Solve",
  id,
  page: `https://lefttosolve.com/p/${id}`,
  brief: `https://lefttosolve.com/p/${id}/agent.txt`,
  api: `https://lefttosolve.com/api/problems/${id}`,
  repo: LTS_REPO,
  repoId: LTS_REPO_ID,
  proofFile: `proofs/${id}.lean`,
});
/**
 * The four problems whose proofs were merged on Left to Solve before the cutoff. The board no longer names Left to Solve
 * for them, so their sources are kept here, and a claim on them is checked as before.
 */
export const EARLIER_TERMS: Record<string, ReturnType<typeof leftToSolve>> = {
  "wichmann-conjecture-on-optimal-sparse-rulers": leftToSolve("SparseRuler.wichmann_conjecture"),
  "erdos-881": leftToSolve("Erdos881.erdos_881"),
  "erdos-588": leftToSolve("Erdos588.erdos_588"),
  "green-40": leftToSolve("Green40.green_40"),
};

interface SourceBase {
  name: string;
  id: string;
  page: string;
  brief: string;
  api: string;
  repo: string;
  proofFile: string;
}

/** A problem on Left to Solve. `repoId` is GitHub's id for `repo`, which stays the same when the repository is renamed. */
export interface LeftToSolveSource extends SourceBase {
  kind: "lefttosolve";
  repoId?: number;
}

/**
 * A unit of the P = NP fleet. `api` is their export's head.json; `statementHash` pins the unit's statement, and the
 * proof must be accepted by a successful run of `workflow`. A proof of `twin`, the unit's negation, wins the bounty only
 * when the board lists the twin.
 */
export interface PequalnpSource extends SourceBase {
  kind: "pequalnp";
  repoId: number;
  statementHash: string;
  workflow: string;
  twin?: PinnedUnit;
}

/** A Lean problem as the board lists it. */
export interface LeanProblem {
  problem: string;
  version: number;
  name: string;
  bounty: number;
  opened: string;
  source: LeftToSolveSource | PequalnpSource;
}

/** A recorded claim. `githubId` is kept to tell the claimant again and is never shown. */
interface Claim {
  problem: string;
  version: number;
  githubId: string;
  login: string;
  wallet: string;
  pr: string;
  mergedAt: string;
  polarity: string;
  /** The pequalnp.com unit whose proof won: the pinned one, or its listed twin. */
  unit?: string;
  at: string;
  /** "recorded" until BrainChain has re-checked the proof; the wallet can change only until then. */
  state: string;
}

export interface Claims {
  /** Every claim, as anyone may read it: no wallets and no account ids. */
  list(): Answer;
  claim(token: string | undefined, body: unknown): Promise<Answer>;
}

export interface ClaimsOptions {
  /** The client id of BrainChain's GitHub OAuth app, whose sign-ins alone are taken. */
  clientId: string;
  /** Where the claims are kept. */
  dir: string;
  problemsUrl?: string;
  fetch?: typeof fetch;
  now?: () => number;
  say?: (line: string) => void;
  /** The watcher's own GitHub token as a header, for GitHub's API only. The signed-in account's token is never sent there. */
  gitHub?: (url: string) => Record<string, string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

const listedLean = (body: Record<string, unknown>): unknown[] => [...(Array.isArray(body.lean) ? body.lean : []), ...(Array.isArray(body.problems) ? body.problems.filter((p) => isRecord(p) && p.kind === "lean") : [])];

/**
 * The Lean problems in problems.json: its top-level `lean` array, apart from `problems`, which versions before 0.26.0
 * read strictly; a `kind: "lean"` entry in `problems` counts too. An entry missing any field a claim reads is left out,
 * and so is a pequalnp.com entry whose pinned hash is not the hash of the statement it lists. `sources` gives the source
 * of an entry that lists none.
 */
export function leanProblems(body: unknown, sources: Record<string, object> = {}): LeanProblem[] {
  if (!isRecord(body) || !(Array.isArray(body.lean) || Array.isArray(body.problems))) throw new Error("the problem board is not in the format this version knows");
  return listedLean(body).flatMap((p): LeanProblem[] => {
    if (!isRecord(p) || !isText(p.problem) || !isText(p.name) || typeof p.version !== "number" || typeof p.bounty !== "number") return [];
    const s = p.source ?? (Object.hasOwn(sources, p.problem) ? sources[p.problem] : undefined);
    if (!isText(p.opened) || Number.isNaN(Date.parse(p.opened)) || !isRecord(s)) return [];
    if (![s.name, s.id, s.page, s.brief, s.api, s.repo, s.proofFile].every(isText)) return [];
    const text = s as Record<keyof SourceBase, string>;
    const base: SourceBase = { name: text.name, id: text.id, page: text.page, brief: text.brief, api: text.api, repo: text.repo, proofFile: text.proofFile };
    const entry = { problem: p.problem, version: p.version, name: p.name, bounty: p.bounty, opened: p.opened };
    const repoId = typeof s.repoId === "number" && Number.isSafeInteger(s.repoId) ? s.repoId : undefined;
    if (s.kind === undefined) return [{ ...entry, source: { kind: "lefttosolve", ...base, ...(repoId === undefined ? {} : { repoId }) } }];
    if (s.kind !== PEQUALNP || repoId === undefined || !URL.canParse(base.api) || new URL(base.api).protocol !== "https:") return [];
    const unit = pinnedUnit({ id: base.id, statementHash: s.statementHash, proofFile: base.proofFile });
    const workflow = s.workflow === undefined ? AUTHORITATIVE : s.workflow;
    const listsTwin = s.twin !== undefined && s.twin !== null;
    const twin = listsTwin ? pinnedUnit(s.twin) : undefined;
    if (!unit || !isWorkflow(workflow) || (listsTwin && (!twin || twin.id === unit.id))) return [];
    const statement = isRecord(p.lean) ? p.lean.statement : undefined;
    if (statement !== undefined && (typeof statement !== "string" || statementHash(statement) !== unit.statementHash)) return [];
    return [{ ...entry, source: { kind: PEQUALNP, ...base, repoId, statementHash: unit.statementHash, workflow, ...(twin ? { twin } : {}) } }];
  });
}

/**
 * A read of GitHub's API. It follows GitHub's redirects itself, such as the one for a renamed repository, and only to
 * api.github.com, so the watcher's token goes nowhere else. `url` is where the answer came from.
 */
async function readGitHub(fetchImpl: typeof fetch, url: string, gitHub: (url: string) => Record<string, string>): Promise<{ status: number; body: unknown; url: string } | { failed: string }> {
  let at = url;
  for (let hop = 0; hop <= 3; hop += 1) {
    let response: Response;
    try {
      response = await fetchImpl(at, {
        headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "brainchain-watch", ...gitHub(at) },
        redirect: "manual",
        signal: AbortSignal.timeout(UPSTREAM_MS),
      });
    } catch (error) {
      return { failed: firstLine(error) };
    }
    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (!location) return { status: response.status, body: (await response.json().catch(() => undefined)) as unknown, url: at };
    const next = new URL(location, at);
    if (next.origin !== GITHUB_API) return { failed: `GitHub redirected to ${next.host}` };
    at = next.href;
  }
  return { failed: "GitHub redirected more than three times" };
}

/** A JSON answer read within the time limit, or why it could not be read. */
async function read(fetchImpl: typeof fetch, url: string, headers: Record<string, string>): Promise<{ status: number; body: unknown } | { failed: string }> {
  try {
    const response = await fetchImpl(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(UPSTREAM_MS) });
    const body = (await response.json().catch(() => undefined)) as unknown;
    return { status: response.status, body };
  } catch (error) {
    return { failed: firstLine(error) };
  }
}

/** A body as text, refused once it runs past `max` bytes. */
async function capped(response: Response, max: number): Promise<string> {
  if (Number(response.headers.get("content-length") ?? 0) > max) {
    await response.body?.cancel().catch(() => {});
    throw new Error("answered more than a claim reads");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > max) throw new Error("answered more than a claim reads");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const day = (iso: string) => new Date(iso).toISOString().slice(0, 10);
const utc = (iso: string) => `${new Date(iso).toISOString().slice(0, 19).replace("T", " ")} UTC`;
const cutoffWords = utc(LEFT_TO_SOLVE_CUTOFF);
const PULL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/i;
/** pequalnp.com's export, the program files among it about 5 MB, read more slowly than an API answer. */
const DATA_MS = 30_000;
const LOG_MAX = 8_000_000;
/** The proof a source names: its pull request, whether it proves or refutes the statement, and the file it must add. */
interface Proof {
  named: string;
  number: string;
  polarity: string;
  proofFile: string;
  /** pequalnp.com: the unit whose proof it is, and the checker's run to confirm. The pull request must add the file alone. */
  pequalnp?: { unit: PinnedUnit; runner: { repo: string; id: string; url: string }; contentHash?: string };
}

export function createClaims({ clientId, dir, problemsUrl = BOARD_URL, fetch: fetchImpl = fetch, now = Date.now, say = () => {}, gitHub = gitHubAuth }: ClaimsOptions): Claims {
  const file = join(dir, "claims.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const kept: { claims: Claim[] } = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { claims: Claim[] }) : { claims: [] };
  /** `closed`: the Lean problems the board lists that no claim here pays, by slug, with their names. */
  let board: { at: number; problems: LeanProblem[]; closed: Map<string, string> } | undefined;

  function save(): void {
    writeFileSync(`${file}.next`, `${JSON.stringify(kept)}\n`);
    renameSync(`${file}.next`, file);
  }

  async function problems(): Promise<LeanProblem[] | Answer> {
    if (board && now() - board.at < BOARD_MS) return board.problems;
    const got = await read(fetchImpl, problemsUrl, {});
    if ("failed" in got || got.status !== 200) {
      say(`claims: the problem board could not be read (${"failed" in got ? got.failed : `answered ${got.status}`})`);
      return answer(503, "unavailable", `BrainChain's problem board could not be read just now. ${AGAIN}`);
    }
    try {
      const problems = leanProblems(got.body, EARLIER_TERMS);
      const claimable = new Set(problems.map((p) => p.problem));
      const closed = new Map(listedLean(got.body as Record<string, unknown>).flatMap((p): [string, string][] => (isRecord(p) && isText(p.problem) && isText(p.name) && !claimable.has(p.problem) ? [[p.problem, p.name]] : [])));
      board = { at: now(), problems, closed };
    } catch (error) {
      say(`claims: ${firstLine(error)}`);
      return answer(503, "unavailable", `BrainChain's problem board could not be read just now. ${AGAIN}`);
    }
    return board.problems;
  }

  /** The refusal for a Lean problem the board lists that no claim pays, before anyone signs in. */
  async function closed(body: unknown): Promise<Answer | undefined> {
    if (!isRecord(body) || !isText(body.problem)) return undefined;
    const listed = await problems();
    const name = "status" in listed ? undefined : board?.closed.get(body.problem);
    if (name === undefined) return undefined;
    return answer(409, "closed", `BrainChain pays the bounty for ${name} only for a proof sent to BrainChain itself, and Lean submissions are not open yet, so there is no claim to make. Proofs merged on Left to Solve from ${cutoffWords} on earn no bounty. Nothing was recorded.`);
  }

  async function leftToSolveProof({ problem: slug, name }: LeanProblem, source: LeftToSolveSource): Promise<Proof | Answer> {
    const theirs = await read(fetchImpl, source.api, {});
    if ("failed" in theirs || theirs.status !== 200 || !isRecord(theirs.body)) {
      say(`claims: ${source.name} could not be read for ${slug} (${"failed" in theirs ? theirs.failed : `answered ${theirs.status}`})`);
      return answer(503, "unavailable", `${source.name} could not be read just now. ${AGAIN}`);
    }
    const solution = theirs.body.solution;
    if (solution === null || solution === undefined) return answer(409, "unproved", `${source.name} lists no accepted proof of ${name} yet. Once it lists your merged proof, send the claim again.`);
    // Any owner and name: a renamed repository keeps its id, and GitHub redirects its old name to it.
    const pull = isRecord(solution) && isText(solution.pr_url) ? PULL.exec(solution.pr_url) : null;
    const polarity = isRecord(solution) && (solution.polarity === "proof" || solution.polarity === "refutation") ? solution.polarity : undefined;
    const named = pull ? `${pull[1]}/${pull[2]}` : undefined;
    if (!pull || !named || !polarity || (source.repoId === undefined && named.toLowerCase() !== source.repo.toLowerCase())) {
      say(`claims: ${source.name} lists a solution of ${slug} that does not name a pull request of ${source.repo}`);
      return answer(502, "unreadable", `BrainChain could not read the proof ${source.name} lists for ${name}: it does not name a pull request of ${source.repo}. Nothing was recorded. Write to hello@usebrainchain.com with the problem's name.`);
    }
    return { named, number: pull[3]!, polarity, proofFile: source.proofFile };
  }

  const records = createRecords(async (url, max) => {
    try {
      const response = await fetchImpl(url, { headers: { accept: "application/json", "user-agent": USER_AGENT }, redirect: "error", signal: AbortSignal.timeout(DATA_MS) });
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        return { status: response.status, body: undefined };
      }
      return { status: 200, body: JSON.parse(await capped(response, max)) as unknown };
    } catch (error) {
      return { failed: firstLine(error) };
    }
  });

  /**
   * The accepted proof of a pequalnp.com unit, from the unit's record: checked, with the pinned statement, the pinned
   * file, credited to the signed-in account and merged after the bounty opened. When the record says the unit is false
   * and the board lists its twin, the twin's record is read instead.
   */
  async function pequalnpProof({ problem: slug, name, opened }: LeanProblem, source: PequalnpSource, login: string): Promise<Proof | Answer> {
    const readUnit = async (unit: PinnedUnit) => {
      const found = await records(source.api, unit.id);
      if ("unavailable" in found) {
        say(`claims: ${source.name} could not be read for ${slug} (${found.unavailable})`);
        return answer(503, "unavailable", `${source.name} could not be read just now. ${AGAIN}`);
      }
      if ("missing" in found) {
        say(`claims: ${source.name} has no unit ${unit.id} for ${slug} (${found.missing})`);
        return answer(502, "unreadable", `BrainChain could not find unit ${unit.id} in ${source.name}'s public record. Nothing was recorded. Write to hello@usebrainchain.com with the problem's name.`);
      }
      return judge(found.record, unit);
    };
    let unit: PinnedUnit = { id: source.id, statementHash: source.statementHash, proofFile: source.proofFile };
    let judged = await readUnit(unit);
    if ("body" in judged) return judged;
    if (judged.state === "refuted" && source.twin) {
      unit = source.twin;
      judged = await readUnit(unit);
      if ("body" in judged) return judged;
    }
    const id = unit.id;
    switch (judged.state) {
      case "unreadable":
        say(`claims: ${source.name}: ${judged.detail}`);
        return answer(502, "unreadable", `BrainChain could not read the record ${source.name} keeps for unit ${id}. Nothing was recorded. Write to hello@usebrainchain.com with the problem's name.`);
      case "open":
        return answer(409, "unproved", `${source.name} lists no accepted proof of ${name} yet: unit ${id} is ${statusWords(judged.status)}. Once it lists your merged proof as checked, send the claim again.`);
      case "retired":
        return answer(409, "retired", `${source.name} retired unit ${id}${judged.at ? ` on ${day(judged.at)}` : ""}${judged.replacedBy ? `, replaced by ${judged.replacedBy}` : ""}. The bounty for ${name} is pinned to the retired statement, so it is on hold until BrainChain pins the unit again.`);
      case "reworded":
        return answer(409, "reworded", `${source.name} now states unit ${id} differently: its statement hash is ${judged.hash}, and the bounty for ${name} is pinned to ${unit.statementHash}. The bounty is on hold until BrainChain pins the unit again.`);
      case "refuted":
        return answer(409, "twin", `${source.name} lists unit ${id} as false${judged.by ? `: its negation, ${judged.by}, is checked` : ""}. The bounty for ${name} pays for a proof of ${id}, so a proof of its negation does not earn it.`);
      case "fleet":
        return answer(409, "fleet", `${source.name} closed unit ${id} without an outside pull request, through its own fleet or through reduction steps. The bounty for ${name} pays only for a proof sent as a pull request, so there is none to claim.`);
    }
    if (judged.file !== unit.proofFile) {
      return answer(409, "file", `${source.name} records the proof of unit ${id} in ${judged.file}, not in ${unit.proofFile}, the file the bounty for ${name} is pinned to, so it is not the proof the bounty is for.`);
    }
    if (judged.github.toLowerCase() !== login.toLowerCase()) {
      return answer(403, "author", `${source.name} credits the accepted proof of ${name} to @${judged.github}. Sign in as that account with brainchain-mcp login --again, then send the claim again.`);
    }
    if (Date.parse(judged.mergedAt) < Date.parse(opened)) {
      return answer(409, "early", `The proof of ${name} was merged on ${day(judged.mergedAt)}, before the bounty opened on ${day(opened)}, so it does not win the bounty.`);
    }
    const pull = PULL.exec(judged.pr);
    if (!pull) {
      say(`claims: ${source.name} lists ${judged.pr} for unit ${id}, which is not a pull request`);
      return answer(502, "unreadable", `BrainChain could not read the proof ${source.name} lists for ${name}: it does not name a pull request of ${source.repo}. Nothing was recorded. Write to hello@usebrainchain.com with the problem's name.`);
    }
    const run = runOf(judged.runner);
    if (!run) return answer(409, "run", `${source.name} names no run of its checker for the proof of ${name}, only ${judged.runner.slice(0, 200)}, so the proof cannot be confirmed.`);
    return {
      named: `${pull[1]}/${pull[2]}`,
      number: pull[3]!,
      polarity: unit.id === source.id ? "proof" : "refutation",
      proofFile: unit.proofFile,
      pequalnp: { unit, runner: { ...run, url: judged.runner }, ...(judged.contentHash ? { contentHash: judged.contentHash } : {}) },
    };
  }

  /** A job's log as text. GitHub answers with a redirect to signed storage, which is read without the watcher's token. */
  async function jobLog(repo: string, job: number): Promise<{ log: string } | { gone: true } | { failed: string }> {
    const url = `${GITHUB_API}/repos/${repo}/actions/jobs/${job}/logs`;
    try {
      let response = await fetchImpl(url, {
        headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "brainchain-watch", ...gitHub(url) },
        redirect: "manual",
        signal: AbortSignal.timeout(UPSTREAM_MS),
      });
      const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (location) {
        const next = new URL(location, url);
        if (next.protocol !== "https:") return { failed: `GitHub sent the log to ${next.protocol}` };
        response = await fetchImpl(next.href, { signal: AbortSignal.timeout(DATA_MS) });
      }
      if (response.status === 404 || response.status === 410) return { gone: true };
      if (response.status !== 200) return { failed: `answered ${response.status}` };
      return { log: await capped(response, LOG_MAX) };
    } catch (error) {
      return { failed: firstLine(error) };
    }
  }

  /**
   * The checker's run a pequalnp.com record names: a successful run of the board's workflow in the repository the bounty
   * is for, whose log says it accepted this pull request's proof of the pinned statement. Undefined when it holds.
   */
  async function confirmRun({ problem: slug, name }: LeanProblem, source: PequalnpSource, { unit, runner, contentHash }: NonNullable<Proof["pequalnp"]>, number: number): Promise<Answer | undefined> {
    const busy = (what: string, detail: string) => {
      say(`claims: GitHub could not be read for ${what} of ${slug} (${detail})`);
      return answer(503, "unavailable", `GitHub could not be read just now. ${AGAIN}`);
    };
    const unread = (detail: string) => {
      say(`claims: ${runner.url} for ${slug}: ${detail}`);
      return answer(502, "unreadable", `BrainChain could not read what the checker run ${runner.url} decided. Nothing was recorded. Write to hello@usebrainchain.com with the problem's name.`);
    };
    const got = await readGitHub(fetchImpl, `${GITHUB_API}/repos/${runner.repo}/actions/runs/${runner.id}`, gitHub);
    if ("failed" in got || got.status >= 500 || got.status === 403 || got.status === 429) return busy("the checker's run", "failed" in got ? got.failed : `answered ${got.status}`);
    if (got.status === 404) return answer(409, "run", `The checker run ${source.name} lists for the proof of ${name}, ${runner.url}, is not on GitHub, so the proof cannot be confirmed.`);
    const run = got.body;
    if (got.status !== 200 || !isRecord(run) || !isRecord(run.repository)) return unread(`GitHub answered ${got.status}`);
    if (run.repository.id !== source.repoId || run.path !== source.workflow) {
      return answer(409, "run", `${runner.url}, the run ${source.name} lists for the proof of ${name}, is not a run of ${source.workflow} in ${source.repo}, so the proof cannot be confirmed.`);
    }
    if (run.status !== "completed") return answer(409, "run", `The checker run for the proof of ${name}, ${runner.url}, has not finished. Send the claim again once it has.`);
    if (run.conclusion !== "success") {
      return answer(409, "run", `The checker run for the proof of ${name}, ${runner.url}, ended as ${typeof run.conclusion === "string" ? run.conclusion.slice(0, 40) : "nothing"}, not as a success, so the proof cannot be confirmed.`);
    }
    const full = isText(run.repository.full_name) ? run.repository.full_name : runner.repo;
    const jobs = await readGitHub(fetchImpl, `${GITHUB_API}/repos/${full}/actions/runs/${runner.id}/jobs?per_page=30`, gitHub);
    if ("failed" in jobs || jobs.status !== 200 || !isRecord(jobs.body) || !Array.isArray(jobs.body.jobs)) return busy("the checker's jobs", "failed" in jobs ? jobs.failed : `answered ${jobs.status}`);
    const done = jobs.body.jobs.filter((job): job is Record<string, unknown> => isRecord(job) && typeof job.id === "number" && job.conclusion === "success").slice(0, 4);
    let read: ReturnType<typeof readLog> | undefined;
    for (const job of done) {
      const log = await jobLog(full, job.id as number);
      if ("failed" in log) return busy("the checker's log", log.failed);
      if ("gone" in log) return unread("its log is no longer on GitHub");
      read = readLog(log.log);
      if (read.outside.length) break;
    }
    if (!read?.outside.length) return unread("no job of it says what it judged");
    if (read.outside.length > 1) return unread("its log says it judged more than one proof");
    const judged = read.outside[0]!;
    if (judged.lemma !== unit.id || judged.pr !== number || judged.file !== unit.proofFile) {
      return answer(409, "run", `The checker run ${runner.url} judged pull request ${judged.pr} for ${judged.lemma.slice(0, 40)}, not pull request ${number} for unit ${unit.id}, so it does not confirm the proof of ${name}.`);
    }
    if (`sha256:${judged.statementSha256}` !== unit.statementHash) {
      return answer(409, "run", `The checker run ${runner.url} checked the proof against a statement whose hash is sha256:${judged.statementSha256.slice(0, 64)}, not the pinned ${unit.statementHash}, so it does not confirm a proof of the pinned statement.`);
    }
    if (contentHash && `sha256:${judged.fileSha256}` !== contentHash) return unread(`its log names file sha256:${judged.fileSha256.slice(0, 64)}, and ${source.name} recorded ${contentHash}`);
    if (!read.accepted) return answer(409, "run", `The checker run ${runner.url} did not write an ACCEPTED verdict, so the proof of ${name} cannot be confirmed.`);
    return undefined;
  }

  return {
    list: () => ({ status: 200, body: { claims: kept.claims.map(({ problem, login, pr, mergedAt, at, state }) => ({ problem, login, pr, mergedAt, at, state })) } }),

    async claim(token, body) {
      const shut = await closed(body);
      if (shut) return shut;
      const user = await signedIn(token, { clientId, fetch: fetchImpl, untouched: UNTOUCHED, label: "claims", say });
      if ("status" in user) return user;
      if (!isRecord(body)) return answer(400, "request", "Send the claim as a JSON object: problem and wallet.");
      const { problem: slug, wallet: given, ...rest } = body;
      const extra = Object.keys(rest);
      if (extra.length) return answer(400, "request", `Unknown field${extra.length === 1 ? "" : "s"}: ${extra.slice(0, 5).join(", ")}. A claim takes problem and wallet.`);
      if (!isText(slug)) return answer(400, "request", "problem must be the slug of a Lean problem on BrainChain's board, such as brainchain-mcp claim lists.");
      if (typeof given !== "string" || !isAddress(given, { strict: false })) return answer(400, "wallet", "wallet must be the EVM address the bounty is paid to: 0x followed by 40 hex characters.");
      const wallet = getAddress(given);

      const listed = await problems();
      if ("status" in listed) return listed;
      const entry = listed.find((p) => p.problem === slug);
      if (!entry) {
        const open = listed.map((p) => p.problem);
        return answer(404, "problem", open.length ? `BrainChain's board has no Lean problem named ${slug}. The ones you can claim: ${open.join(", ")}.` : `BrainChain's board has no Lean problem named ${slug}, and none to claim right now.`);
      }
      const { name, source } = entry;
      const found = source.kind === PEQUALNP ? await pequalnpProof(entry, source, user.login) : await leftToSolveProof(entry, source);
      if ("status" in found) return found;
      const { named, number, polarity, proofFile } = found;

      const pr = await readGitHub(fetchImpl, `${GITHUB_API}/repos/${named}/pulls/${number}`, gitHub);
      if ("failed" in pr || pr.status >= 500 || pr.status === 403 || pr.status === 429) {
        say(`claims: GitHub could not be read for pull request ${number} (${"failed" in pr ? pr.failed : `answered ${pr.status}`})`);
        return answer(503, "unavailable", `GitHub could not be read just now. ${AGAIN}`);
      }
      const p = pr.body;
      if (pr.status !== 200 || !isRecord(p) || !isRecord(p.user) || typeof p.user.id !== "number" || !isText(p.user.login)) {
        return answer(502, "unreadable", `BrainChain could not read pull request ${number} of ${named} on GitHub. Nothing was recorded. Write to hello@usebrainchain.com with the problem's name.`);
      }
      const base = isRecord(p.base) && isRecord(p.base.repo) ? p.base.repo : {};
      const repo = isText(base.full_name) ? base.full_name : named;
      if (source.repoId !== undefined && base.id !== source.repoId) {
        say(`claims: ${source.name} lists pull request ${number} of ${repo} for ${slug}, not one of repository ${source.repoId}`);
        return answer(502, "unreadable", `BrainChain could not read the proof ${source.name} lists for ${name}: pull request ${number} is in ${repo}, not in the repository the bounty is for. Nothing was recorded. Write to hello@usebrainchain.com with the problem's name.`);
      }
      if (p.merged !== true || !isText(p.merged_at)) return answer(409, "unmerged", `Pull request ${number} of ${repo} is not merged yet. Send the claim again once it is.`);
      if (String(p.user.id) !== user.id) return answer(403, "author", `The merged proof of ${name} was sent by @${p.user.login}. Sign in as that account with brainchain-mcp login --again, then send the claim again.`);
      if (Date.parse(p.merged_at) < Date.parse(entry.opened)) {
        return answer(409, "early", `The proof of ${name} was merged on ${day(p.merged_at)}, before the bounty opened on ${day(entry.opened)}, so it does not win the bounty.`);
      }
      if (source.kind === "lefttosolve" && !(Date.parse(p.merged_at) < Date.parse(LEFT_TO_SOLVE_CUTOFF))) {
        return answer(409, "cutoff", `Pull request ${number} of ${repo} was merged on ${utc(p.merged_at)}. BrainChain stopped paying bounties for proofs merged on Left to Solve at ${cutoffWords}; a Lean bounty is now paid only for a proof sent to BrainChain itself. Nothing was recorded.`);
      }
      const files = await readGitHub(fetchImpl, `${pr.url}/files?per_page=100`, gitHub);
      if ("failed" in files || files.status !== 200 || !Array.isArray(files.body)) {
        say(`claims: GitHub could not be read for the files of pull request ${number} (${"failed" in files ? files.failed : `answered ${files.status}`})`);
        return answer(503, "unavailable", `GitHub could not be read just now. ${AGAIN}`);
      }
      if (source.kind === PEQUALNP && found.pequalnp) {
        const changed = files.body.map((f) => (isRecord(f) && isText(f.filename) ? f.filename : "?"));
        const only = files.body.length === 1 && isRecord(files.body[0]) && files.body[0].filename === proofFile && files.body[0].status === "added";
        if (!only) {
          const list = changed.length > 3 ? `${changed.slice(0, 3).join(", ")} and ${changed.length - 3} more files` : changed.join(", ") || "no file";
          return answer(409, "files", `Pull request ${number} of ${repo} changes ${list}. The bounty for ${name} takes a pull request that adds ${proofFile} and changes nothing else.`);
        }
        const run = await confirmRun(entry, source, found.pequalnp, Number(number));
        if (run) return run;
      } else if (!files.body.some((f) => isRecord(f) && f.filename === proofFile)) {
        return answer(409, "file", `Pull request ${number} of ${repo} does not add ${proofFile}, the proof file for ${name}, so it is not the proof the bounty is for.`);
      }

      // Checked and written in one turn, so two claims sent at once cannot both be recorded.
      const earlier = kept.claims.find((c) => c.problem === slug);
      if (earlier && earlier.githubId !== user.id) return answer(409, "taken", `A claim on ${name} is already recorded for @${earlier.login}. One claim is taken per problem.`);
      if (earlier && earlier.state !== "recorded") return answer(409, "settled", `Your claim on ${name} is already ${earlier.state}, so its wallet can no longer change.`);
      const claim: Claim = earlier
        ? { ...earlier, wallet }
        : { problem: slug, version: entry.version, githubId: user.id, login: user.login, wallet, pr: isText(p.html_url) && p.html_url.startsWith("https://github.com/") ? p.html_url : `https://github.com/${repo}/pull/${number}`, mergedAt: p.merged_at, polarity, ...(found.pequalnp ? { unit: found.pequalnp.unit.id } : {}), at: new Date(now()).toISOString(), state: "recorded" };
      const before = kept.claims;
      kept.claims = [...kept.claims.filter((c) => c !== earlier), claim];
      try {
        save();
      } catch (error) {
        kept.claims = before;
        say(`claims: the claims could not be written (${firstLine(error)})`);
        return answer(503, "unavailable", `The claim could not be saved just now. ${AGAIN}`);
      }
      say(`claim ${earlier ? "wallet changed" : "recorded"}: ${slug} by @${user.login}, PR ${number}`);
      const { githubId: _id, ...shown } = claim;
      return { status: 200, body: { claim: shown, bounty: entry.bounty, next: `BrainChain re-checks the proof and pays ${entry.bounty} USDC on Base to ${wallet} after the seven-day window.` } };
    },
  };
}

/** The board BRAINCHAIN_PROBLEMS_URL names, BrainChain's own by default; throws when it is not https, or http on loopback. */
export function boardUrlFrom(env: Record<string, string | undefined>): URL {
  const given = env.BRAINCHAIN_PROBLEMS_URL?.trim() || BOARD_URL;
  const url = URL.canParse(given) ? new URL(given) : undefined;
  const local = url !== undefined && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !(url.protocol === "http:" && local))) throw new Error("BRAINCHAIN_PROBLEMS_URL must be an https URL, or http on localhost or 127.0.0.1.");
  return url;
}

/**
 * The claims a watcher takes, on whenever GITHUB_CLIENT_ID is set, from the board BRAINCHAIN_PROBLEMS_URL names
 * (BrainChain's own by default). Neither needs the sponsor's key. Throws what is wrong with either setting.
 */
export function claimsFrom(env: Record<string, string | undefined>, dir: string, options: Pick<ClaimsOptions, "fetch" | "now" | "say" | "gitHub"> = {}): Claims | undefined {
  const clientId = env.GITHUB_CLIENT_ID?.trim();
  if (!clientId) return undefined;
  if (!/^[\w.-]{8,64}$/.test(clientId)) throw new Error("GITHUB_CLIENT_ID is not a GitHub client id.");
  const url = boardUrlFrom(env);
  options.say?.(`Claims are on: Lean bounties from ${url.href}, for sign-ins made through GitHub app ${clientId}.`);
  return createClaims({ clientId, dir, problemsUrl: url.href, ...options });
}
