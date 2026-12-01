import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createClaims, leanProblems } from "./claims.js";
import { createRecords, judge, readLog, runOf, statementHash, type PinnedUnit } from "./pequalnp.js";
import { boardProblems, createProblemsLive } from "./watch/problems.js";
import { EventLog } from "./watch/events.js";
import { serveEvents } from "./watch/serve.js";

// Recorded on 1 Dec 2026 from data.pequalnp.com and GitHub's API, trimmed to the fields read: the export's head, map and
// program file (seven units kept), the records of a checked unit (L-meta-90639), its refuted twin (L-meta-90640), an open
// unit (L-meta-18723) and a retired one (L-meta-115507), the pull request that proved L-meta-90639, its files, the
// authoritative run that accepted it, the run's jobs, and the lines of the check job's log around its verdict.
const FIXTURES = join(import.meta.dirname, "fixtures", "pequalnp");
const fixture = <T = Record<string, unknown>>(name: string) => JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as T;
const LOG = readFileSync(join(FIXTURES, "github-job-142279473002.log"), "utf8");
const RECORDS: Record<string, string> = {
  "L-meta-90639": "L-meta-90639.ae62e2862aa2.json",
  "L-meta-90640": "L-meta-90640.2e1fcd752b5e.json",
  "L-meta-18723": "L-meta-18723.4678e7618437.json",
  "L-meta-115507": "L-meta-115507.9ad6dbe23632.json",
};
const record = (id: string) => fixture(RECORDS[id]!);

const CLIENT = "Ov23liAbCdEfGhIjKlMn";
const TOKEN = "gho_16C7e42F292c6912E7710c838347Ae178B4a";
const OTHER = "gho_otherotherotherotherotherother0000";
const WATCHER_TOKEN = "ghp_watcherwatcherwatcherwatcherwatch00";
const NOW = Date.parse("2026-12-01T09:00:00Z");
const WALLET = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
const CHECKSUMMED = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const BOARD = "https://usebrainchain.com/problems.json";
const DATA = "https://data.pequalnp.com/";
const REPO = "open-goat/pequalnp-proofs";
const REPO_ID = 1468025030;
const PR = `https://github.com/${REPO}/pull/89021`;
const RUN = `https://api.github.com/repos/${REPO}/actions/runs/46541041175`;
const BLOB = "https://results.blob.core.windows.net/actions-results/job-logs.txt?sig=signed";
const SOLVER = { id: 123509110, login: "Cryptokraken974" };

const unitOf = (id: string): PinnedUnit => ({ id, statementHash: record(id).statement_hash as string, proofFile: `lean/PEqualNP/Outside/L_${id.slice(2).replace("-", "_")}.lean` });
const pinned = (id: string, extra: Record<string, unknown> = {}) => {
  const unit = unitOf(id);
  return {
    problem: "monotone-table-two",
    kind: "lean",
    version: 1,
    name: "Monotone table two",
    bounty: 100,
    pool: "monthly",
    opened: "2026-11-30T00:00:00.000Z",
    source: { name: "pequalnp.com", kind: "pequalnp", id, page: `https://pequalnp.com/lemma#${id}`, brief: `https://pequalnp.com/desk/row?gap=${id}`, api: `${DATA}head.json`, repo: REPO, repoId: REPO_ID, proofFile: unit.proofFile, statementHash: unit.statementHash, workflow: ".github/workflows/authoritative.yml" },
    lean: { decl: id, statement: record(id).formal_statement },
    claim: null,
    ...extra,
  };
};
const lefttosolve = {
  problem: "erdos-142",
  kind: "lean",
  version: 1,
  name: "Erdős Problem 142",
  bounty: 100,
  opened: "2026-12-10T00:00:00.000Z",
  source: { name: "Left to Solve", id: "Erdos142.erdos_142", page: "https://lefttosolve.com/p/Erdos142.erdos_142", brief: "https://lefttosolve.com/p/Erdos142.erdos_142/agent.txt", api: "https://lefttosolve.com/api/problems/Erdos142.erdos_142", repo: "lefttosolve2/open-math-agents", repoId: 1471973920, proofFile: "proofs/Erdos142.erdos_142.lean" },
};

interface World {
  lean?: unknown[];
  records?: Record<string, unknown>;
  pull?: Record<string, unknown>;
  files?: unknown;
  run?: Record<string, unknown> | null;
  log?: string | null;
  down?: "data" | "github";
}

function upstream(world: World) {
  const asked: { url: string; authorization: string | null; agent: string | null }[] = [];
  const users: Record<string, Record<string, unknown>> = { [TOKEN]: { ...SOLVER, created_at: "2023-01-20T10:00:00Z" }, [OTHER]: { id: 7002, login: "late", created_at: "2015-03-01T10:00:00Z" } };
  const head = fixture<{ files: { map: string } }>("head.json");
  const map = fixture<{ programs: { key: string; file: string }[] }>("map.json");
  const program = map.programs.find((p) => p.key === "meta")!.file;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    asked.push({ url: req.url, authorization: req.headers.get("authorization"), agent: req.headers.get("user-agent") });
    if (req.url === "https://api.github.com/user") {
      const user = users[(req.headers.get("authorization") ?? "").slice("Bearer ".length)];
      return user ? Response.json(user, { headers: { "x-oauth-client-id": CLIENT } }) : Response.json({ message: "Bad credentials" }, { status: 401 });
    }
    if (req.url === BOARD) return Response.json({ board: "BrainChain", open: true, windowDays: 7, problems: [], lean: world.lean ?? [pinned("L-meta-90639")] });
    if (req.url.startsWith(DATA)) {
      if (world.down === "data") throw new TypeError("fetch failed");
      const path = req.url.slice(DATA.length);
      if (path === "head.json") return Response.json(head);
      if (path === head.files.map) return Response.json(map);
      if (path === program) return Response.json(fixture("program-meta.json"));
      const lemma = /^data\/lemma\/(L-[a-z]+-\d+)\.([0-9a-f]+)\.json$/.exec(path);
      const name = lemma ? RECORDS[lemma[1]!] : undefined;
      if (lemma && name?.includes(lemma[2]!)) return Response.json(world.records?.[lemma[1]!] ?? fixture(name));
      return new Response("Not Found", { status: 404 });
    }
    if (req.url.startsWith("https://api.github.com/") && world.down === "github") throw new TypeError("fetch failed");
    if (req.url === `https://api.github.com/repos/${REPO}/pulls/89021`) return Response.json({ ...fixture("github-pull-89021.json"), ...world.pull });
    if (req.url === `https://api.github.com/repos/${REPO}/pulls/89021/files?per_page=100`) return Response.json(world.files ?? fixture("github-pull-89021-files.json"));
    if (req.url === RUN) return world.run === null ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json({ ...fixture("github-run-46541041175.json"), ...world.run });
    if (req.url === `${RUN}/jobs?per_page=30`) return Response.json(fixture("github-run-46541041175-jobs.json"));
    if (req.url === `https://api.github.com/repos/${REPO}/actions/jobs/142279473002/logs`) {
      return world.log === null ? Response.json({ message: "Not Found" }, { status: 410 }) : new Response(null, { status: 302, headers: { location: BLOB } });
    }
    if (req.url === `https://api.github.com/repos/${REPO}/actions/jobs/142285154878/logs`) return new Response("2026-12-01T00:08:24.0000000Z read the decision\n");
    if (req.url === BLOB) return new Response(world.log ?? LOG);
    return Response.json({ message: "Not Found" }, { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, asked };
}

let close: (() => void) | undefined;
afterEach(() => close?.());

async function serving(world: World = {}, dir = mkdtempSync(join(tmpdir(), "brainchain-pnp-claims-"))) {
  const { fetchImpl, asked } = upstream(world);
  const logged: string[] = [];
  const claims = createClaims({ clientId: CLIENT, dir, fetch: fetchImpl, now: () => NOW, say: (line) => logged.push(line), gitHub: (url) => (new URL(url).host === "api.github.com" ? { Authorization: `Bearer ${WATCHER_TOKEN}` } : {}) });
  const served = serveEvents({ log: new EventLog(mkdtempSync(join(tmpdir(), "brainchain-pnp-log-"))), health: () => ({ ok: true, sources: {} }), claims });
  await new Promise<void>((resolve) => served.server.listen(0, "127.0.0.1", resolve));
  close = () => served.close();
  const base = `http://127.0.0.1:${(served.server.address() as AddressInfo).port}`;
  const post = async (body: unknown = { problem: "monotone-table-two", wallet: WALLET }, token: string = TOKEN) => {
    const response = await fetch(`${base}/claims`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { post, asked, logged, base, file: join(dir, "claims.json") };
}

const edit = (text: string, from: string, to: string) => {
  expect(text).toContain(from);
  return text.replace(from, to);
};
const OUTSIDE = '"statement_sha256":"e91eb61d0a34a107ca29b4642280dae0ed5bf19bfff16c893aeb81e66368b843"';

describe("a claim on a pequalnp.com unit", () => {
  it("is recorded for the account their checker credited, once GitHub confirms the pull request and the run", async () => {
    const { post, asked, logged, base, file } = await serving();
    const reply = await post();
    expect(reply).toEqual({
      status: 200,
      body: {
        claim: { problem: "monotone-table-two", version: 1, login: "Cryptokraken974", wallet: CHECKSUMMED, pr: PR, mergedAt: "2026-12-01T00:23:46Z", polarity: "proof", unit: "L-meta-90639", at: "2026-12-01T09:00:00.000Z", state: "recorded" },
        bounty: 100,
        next: `BrainChain re-checks the proof and pays 100 USDC on Base to ${CHECKSUMMED} after the seven-day window.`,
      },
    });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ claims: [{ ...(reply.body.claim as object), githubId: "123509110" }] });
    expect(logged).toContain("claim recorded: monotone-table-two by @Cryptokraken974, PR 89021");
    // Their export is read with BrainChain's own user agent and no credential; GitHub with the watcher's token; the signed
    // log storage with none; the claimant's token goes to /user alone.
    const data = asked.filter(({ url }) => url.startsWith(DATA));
    expect(data.map(({ url }) => url.slice(DATA.length))).toEqual(["head.json", "data/map/overview.0ae31e699c4e.json", "data/map/program/meta_complexity.d68125cc85cb.json", "data/lemma/L-meta-90639.ae62e2862aa2.json"]);
    for (const read of data) expect(read).toMatchObject({ authorization: null, agent: "BrainChainWatcher (+https://usebrainchain.com/problems)" });
    for (const read of asked.filter(({ url }) => url.startsWith("https://api.github.com/") && url !== "https://api.github.com/user")) expect(read.authorization).toBe(`Bearer ${WATCHER_TOKEN}`);
    expect(asked.find(({ url }) => url === BLOB)?.authorization).toBeNull();
    expect(asked.filter(({ authorization }) => authorization === `Bearer ${TOKEN}`).map(({ url }) => url)).toEqual(["https://api.github.com/user"]);
    // The check job's log says what was judged, so the other job's log is never read.
    expect(asked.some(({ url }) => url.includes("142285154878"))).toBe(false);
    expect(await (await fetch(`${base}/claims`)).json()).toEqual({ claims: [{ problem: "monotone-table-two", login: "Cryptokraken974", pr: PR, mergedAt: "2026-12-01T00:23:46Z", at: "2026-12-01T09:00:00.000Z", state: "recorded" }] });
  });

  it("reads a program file once: its name changes with its content", async () => {
    const { post, asked } = await serving();
    await post();
    await post();
    const read = (path: string) => asked.filter(({ url }) => url === `${DATA}${path}`).length;
    expect([read("head.json"), read("data/map/program/meta_complexity.d68125cc85cb.json")]).toEqual([2, 1]);
  });

  it("refuses with the reason, and records nothing", async () => {
    const real = record("L-meta-90639");
    const cases: [string, World, number, string, string, string?][] = [
      ["reworded", { records: { "L-meta-90639": { ...real, statement_hash: `sha256:${"0".repeat(64)}` } } }, 409, "reworded", `pequalnp.com now states unit L-meta-90639 differently: its statement hash is sha256:${"0".repeat(64)}, and the bounty for Monotone table two is pinned to ${real.statement_hash as string}. The bounty is on hold until BrainChain pins the unit again.`],
      ["retired", { lean: [pinned("L-meta-115507")] }, 409, "retired", "pequalnp.com retired unit L-meta-115507 on 2026-11-30, replaced by L-meta-115532. The bounty for Monotone table two is pinned to the retired statement, so it is on hold until BrainChain pins the unit again."],
      ["open", { lean: [pinned("L-meta-18723")] }, 409, "unproved", "pequalnp.com lists no accepted proof of Monotone table two yet: unit L-meta-18723 is still open. Once it lists your merged proof as checked, send the claim again."],
      ["twin not listed", { lean: [pinned("L-meta-90640")] }, 409, "twin", "pequalnp.com lists unit L-meta-90640 as false: its negation, L-meta-90639, is checked. The bounty for Monotone table two pays for a proof of L-meta-90640, so a proof of its negation does not earn it."],
      ["closed by the fleet", { records: { "L-meta-90639": { ...real, contributor: null, artifact: null } } }, 409, "fleet", "pequalnp.com closed unit L-meta-90639 without an outside pull request, through its own fleet or through reduction steps. The bounty for Monotone table two pays only for a proof sent as a pull request, so there is none to claim."],
      ["another file", { records: { "L-meta-90639": { ...real, artifact: { ...(real.artifact as object), lean_file: "lean/PEqualNP/Outside/V_meta_90639__k11.lean" } } } }, 409, "file", "pequalnp.com records the proof of unit L-meta-90639 in lean/PEqualNP/Outside/V_meta_90639__k11.lean, not in lean/PEqualNP/Outside/L_meta_90639.lean, the file the bounty for Monotone table two is pinned to, so it is not the proof the bounty is for."],
      ["merged before the bounty opened", { lean: [pinned("L-meta-90639", { opened: "2026-12-01T06:00:00.000Z" })] }, 409, "early", "The proof of Monotone table two was merged on 2026-12-01, before the bounty opened on 2026-12-01, so it does not win the bounty."],
      ["not the claimant", {}, 403, "author", "pequalnp.com credits the accepted proof of Monotone table two to @Cryptokraken974. Sign in as that account with brainchain-mcp login --again, then send the claim again.", OTHER],
      ["another author on GitHub", { pull: { user: { id: 999, login: "someone" } } }, 403, "author", "The merged proof of Monotone table two was sent by @someone. Sign in as that account with brainchain-mcp login --again, then send the claim again."],
      ["not merged", { pull: { merged: false, merged_at: null } }, 409, "unmerged", `Pull request 89021 of ${REPO} is not merged yet. Send the claim again once it is.`],
      ["other files", { files: [{ filename: "lean/PEqualNP/Outside/L_meta_90639.lean", status: "added" }, { filename: "tools/pnp.sh", status: "modified" }] }, 409, "files", `Pull request 89021 of ${REPO} changes lean/PEqualNP/Outside/L_meta_90639.lean, tools/pnp.sh. The bounty for Monotone table two takes a pull request that adds lean/PEqualNP/Outside/L_meta_90639.lean and changes nothing else.`],
      ["the file changed, not added", { files: [{ filename: "lean/PEqualNP/Outside/L_meta_90639.lean", status: "modified" }] }, 409, "files", `Pull request 89021 of ${REPO} changes lean/PEqualNP/Outside/L_meta_90639.lean. The bounty for Monotone table two takes a pull request that adds lean/PEqualNP/Outside/L_meta_90639.lean and changes nothing else.`],
      ["run missing", { run: null }, 409, "run", "The checker run pequalnp.com lists for the proof of Monotone table two, https://github.com/open-goat/pequalnp-proofs/actions/runs/46541041175, is not on GitHub, so the proof cannot be confirmed."],
      ["run failed", { run: { conclusion: "failure" } }, 409, "run", "The checker run for the proof of Monotone table two, https://github.com/open-goat/pequalnp-proofs/actions/runs/46541041175, ended as failure, not as a success, so the proof cannot be confirmed."],
      ["run unfinished", { run: { status: "in_progress", conclusion: null } }, 409, "run", "The checker run for the proof of Monotone table two, https://github.com/open-goat/pequalnp-proofs/actions/runs/46541041175, has not finished. Send the claim again once it has."],
      ["another workflow", { run: { path: ".github/workflows/check.yml" } }, 409, "run", "https://github.com/open-goat/pequalnp-proofs/actions/runs/46541041175, the run pequalnp.com lists for the proof of Monotone table two, is not a run of .github/workflows/authoritative.yml in open-goat/pequalnp-proofs, so the proof cannot be confirmed."],
      ["another repository's run", { run: { repository: { id: 1, full_name: REPO } } }, 409, "run", "https://github.com/open-goat/pequalnp-proofs/actions/runs/46541041175, the run pequalnp.com lists for the proof of Monotone table two, is not a run of .github/workflows/authoritative.yml in open-goat/pequalnp-proofs, so the proof cannot be confirmed."],
      ["the run judged another statement", { log: edit(LOG, OUTSIDE, `"statement_sha256":"${"1".repeat(64)}"`) }, 409, "run", `The checker run https://github.com/open-goat/pequalnp-proofs/actions/runs/46541041175 checked the proof against a statement whose hash is sha256:${"1".repeat(64)}, not the pinned sha256:e91eb61d0a34a107ca29b4642280dae0ed5bf19bfff16c893aeb81e66368b843, so it does not confirm a proof of the pinned statement.`],
      ["the run judged another pull request", { log: edit(LOG, '"pr":89021', '"pr":89022') }, 409, "run", "The checker run https://github.com/open-goat/pequalnp-proofs/actions/runs/46541041175 judged pull request 89022 for L-meta-90639, not pull request 89021 for unit L-meta-90639, so it does not confirm the proof of Monotone table two."],
      ["no accepted verdict", { log: edit(LOG, "Z VERDICT: ACCEPTED (checker exit 0)", "Z VERDICT: REJECTED (checker exit 1)") }, 409, "run", "The checker run https://github.com/open-goat/pequalnp-proofs/actions/runs/46541041175 did not write an ACCEPTED verdict, so the proof of Monotone table two cannot be confirmed."],
      ["a quoted line passing for the run's own", { log: edit(LOG, "Z OUTSIDE {", "Z   | OUTSIDE {") }, 502, "unreadable", "BrainChain could not read what the checker run https://github.com/open-goat/pequalnp-proofs/actions/runs/46541041175 decided. Nothing was recorded. Write to hello@usebrainchain.com with the problem's name."],
      ["the log gone", { log: null }, 502, "unreadable", "BrainChain could not read what the checker run https://github.com/open-goat/pequalnp-proofs/actions/runs/46541041175 decided. Nothing was recorded. Write to hello@usebrainchain.com with the problem's name."],
      ["the unit missing", { lean: [{ ...pinned("L-meta-90639"), source: { ...pinned("L-meta-90639").source, id: "L-meta-424242", proofFile: "lean/PEqualNP/Outside/L_meta_424242.lean" }, lean: { decl: "L-meta-424242" } }] }, 502, "unreadable", "BrainChain could not find unit L-meta-424242 in pequalnp.com's public record. Nothing was recorded. Write to hello@usebrainchain.com with the problem's name."],
      ["their export down", { down: "data" }, 503, "unavailable", "pequalnp.com could not be read just now. Nothing was recorded. Try again in a minute."],
      ["GitHub down", { down: "github" }, 503, "unavailable", "GitHub could not be read just now. Nothing was recorded. Try again in a minute."],
    ];
    for (const [label, world, status, reason, error, token] of cases) {
      const { post, file } = await serving(world);
      const reply = await post(undefined, token);
      expect([label, reply.status, reply.body]).toEqual([label, status, { reason, error }]);
      expect(existsSync(file)).toBe(false);
      close?.();
    }
  });

  it("pays on the twin's proof when the board lists the twin", async () => {
    const twin = unitOf("L-meta-90639");
    const entry = pinned("L-meta-90640");
    const { post } = await serving({ lean: [{ ...entry, source: { ...entry.source, twin } }] });
    expect((await post()).body.claim).toMatchObject({ login: "Cryptokraken974", pr: PR, polarity: "refutation", unit: "L-meta-90639" });
  });

  it("takes the first claim only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brainchain-pnp-claims-"));
    writeFileSync(join(dir, "claims.json"), JSON.stringify({ claims: [{ problem: "monotone-table-two", version: 1, githubId: "42", login: "first", wallet: CHECKSUMMED, pr: PR, mergedAt: "2026-12-01T00:23:46Z", polarity: "proof", at: "2026-12-01T08:00:00.000Z", state: "recorded" }] }));
    const { post } = await serving({}, dir);
    expect(await post()).toEqual({ status: 409, body: { reason: "taken", error: "A claim on Monotone table two is already recorded for @first. One claim is taken per problem." } });
  });

  it("is off while the board lists no problem of pequalnp.com: their export is never read", async () => {
    const { post, asked } = await serving({ lean: [lefttosolve] });
    expect(await post()).toEqual({ status: 404, body: { reason: "problem", error: "BrainChain's board has no Lean problem named monotone-table-two. The ones you can claim: erdos-142." } });
    expect(asked.some(({ url }) => url.startsWith(DATA) || url.includes("pequalnp"))).toBe(false);
  });
});

describe("the board's pequalnp.com entries", () => {
  const board = (entry: unknown) => ({ board: "BrainChain", open: true, problems: [], lean: [lefttosolve, entry] });
  const entry = pinned("L-meta-90639");

  it("are read with their pin, beside Left to Solve's", () => {
    const [lts, pnp] = leanProblems(board(entry));
    expect(lts!.source.kind).toBe("lefttosolve");
    expect(pnp!.source).toEqual({ ...entry.source, kind: "pequalnp" });
    const { workflow: _, ...rest } = entry.source;
    expect(leanProblems(board({ ...entry, source: rest }))[1]!.source).toMatchObject({ workflow: ".github/workflows/authoritative.yml" });
  });

  it("are left out when the pin is not one", () => {
    const off = [
      { ...entry, lean: { ...entry.lean, statement: `${entry.lean.statement} ` } },
      { ...entry, source: { ...entry.source, statementHash: "sha256:abc" } },
      { ...entry, source: { ...entry.source, repoId: undefined } },
      { ...entry, source: { ...entry.source, id: "L-meta" } },
      { ...entry, source: { ...entry.source, proofFile: "proofs/L_meta_90639.lean" } },
      { ...entry, source: { ...entry.source, workflow: "authoritative.yml" } },
      { ...entry, source: { ...entry.source, api: "http://data.pequalnp.com/head.json" } },
      { ...entry, source: { ...entry.source, kind: "elsewhere" } },
      { ...entry, source: { ...entry.source, twin: { id: "L-meta-90639", statementHash: entry.source.statementHash, proofFile: entry.source.proofFile } } },
      { ...entry, source: { ...entry.source, twin: { id: "L-meta-90640" } } },
    ];
    for (const bad of off) expect(leanProblems(board(bad)).map((p) => p.problem)).toEqual(["erdos-142"]);
  });

  it("are listed on the live feed without asking Left to Solve about them", async () => {
    expect(boardProblems({ problems: [], lean: [entry] })).toEqual([{ slug: "monotone-table-two", kind: "lean", claimed: false }]);
    const asked: string[] = [];
    const live = createProblemsLive({
      dir: mkdtempSync(join(tmpdir(), "brainchain-pnp-live-")),
      problemsUrl: BOARD,
      now: () => NOW,
      fetch: (async (input: RequestInfo | URL) => {
        asked.push(String(input));
        return Response.json({ problems: [], lean: [entry] });
      }) as typeof fetch,
    });
    await live.tick();
    await live.tick();
    expect(asked).toEqual([BOARD]);
    expect(live.live().body).toMatchObject({ problems: { "monotone-table-two": { kind: "lean", now: 0, steps: null, solved: false } }, sources: { lefttosolve: { ok: true } } });
  });
});

describe("their records, read against a pin", () => {
  it("say what each state shows", () => {
    expect(judge(record("L-meta-90639"), unitOf("L-meta-90639"))).toEqual({
      state: "checked",
      github: "Cryptokraken974",
      pr: PR,
      mergedAt: "2026-12-01T00:23:50.074Z",
      file: "lean/PEqualNP/Outside/L_meta_90639.lean",
      contentHash: "sha256:17b5467b1b96b9ff8ed222116eeb6d2739059b924dfb34b9a5b1a2f5f0ce12cb",
      runner: "https://github.com/open-goat/pequalnp-proofs/actions/runs/46541041175",
    });
    expect(judge(record("L-meta-18723"), unitOf("L-meta-18723"))).toEqual({ state: "open", status: "conjecture" });
    expect(judge(record("L-meta-90640"), unitOf("L-meta-90640"))).toEqual({ state: "refuted", by: "L-meta-90639" });
    expect(judge(record("L-meta-115507"), unitOf("L-meta-115507"))).toEqual({ state: "retired", at: "2026-11-30T23:07:58.879Z", replacedBy: "L-meta-115532" });
    expect(judge(record("L-meta-18723"), { ...unitOf("L-meta-18723"), statementHash: `sha256:${"0".repeat(64)}` })).toEqual({ state: "reworded", hash: record("L-meta-18723").statement_hash });
    expect(judge(record("L-meta-18723"), unitOf("L-meta-90639"))).toMatchObject({ state: "unreadable" });
    expect(judge({ ...record("L-meta-90639"), contributor: { github: "x y" } }, unitOf("L-meta-90639"))).toMatchObject({ state: "unreadable" });
  });

  it("hash each statement as their hub does", () => {
    for (const id of Object.keys(RECORDS)) expect(statementHash(record(id).formal_statement as string)).toBe(record(id).statement_hash);
  });

  it("are found through head.json, the map and the program file, on their host alone", async () => {
    const { fetchImpl, asked } = upstream({});
    const read = async (url: string) => {
      const response = await fetchImpl(url);
      return { status: response.status, body: (await response.json().catch(() => undefined)) as unknown };
    };
    const find = createRecords(read);
    expect(await find(`${DATA}head.json`, "L-meta-18723")).toEqual({ record: record("L-meta-18723"), url: `${DATA}data/lemma/L-meta-18723.4678e7618437.json` });
    expect(await find(`${DATA}head.json`, "L-meta-99")).toEqual({ missing: "program meta lists no unit 99" });
    expect(await find(`${DATA}head.json`, "L-pcx-071")).toEqual({ missing: "the map lists no program pcx" });
    const offHost = createRecords(async (url) => (url.endsWith("head.json") ? { status: 200, body: { files: { map: "https://elsewhere.example/data/map.json" } } } : read(url)));
    expect(await offHost(`${DATA}head.json`, "L-meta-18723")).toEqual({ unavailable: "head.json names no map" });
    expect(asked.some(({ url }) => !url.startsWith(DATA))).toBe(false);
  });
});

describe("the checker's log", () => {
  it("names what the run judged, from the run's own unquoted lines", () => {
    expect(readLog(LOG)).toEqual({
      outside: [{ lemma: "L-meta-90639", pr: 89021, file: "lean/PEqualNP/Outside/L_meta_90639.lean", fileSha256: "17b5467b1b96b9ff8ed222116eeb6d2739059b924dfb34b9a5b1a2f5f0ce12cb", statementSha256: "e91eb61d0a34a107ca29b4642280dae0ed5bf19bfff16c893aeb81e66368b843" }],
      accepted: true,
    });
    // The workflow's own script, echoed in colour, and lines a pull request can influence, quoted, are neither.
    expect(readLog(LOG.split("\n").filter((line) => !/Z (OUTSIDE|VERDICT)/.test(line)).join("\n"))).toEqual({ outside: [], accepted: false });
    expect(readLog("2026-12-01T00:08:19.7Z   | VERDICT: ACCEPTED\n2026-12-01T00:08:19.7Z   | OUTSIDE {\"lemma\":\"L-meta-1\",\"pr\":1,\"file\":\"f\",\"file_sha256\":\"a\",\"statement_sha256\":\"b\"}")).toEqual({ outside: [], accepted: false });
  });

  it("is reached from the run's address", () => {
    expect(runOf("https://github.com/open-goat/pequalnp-proofs/actions/runs/46541041175")).toEqual({ repo: REPO, id: "46541041175" });
    expect(runOf("https://github.com/open-goat/pequalnp-proofs/actions/runs/46541041175/attempts/2")).toEqual({ repo: REPO, id: "46541041175" });
    expect(runOf("https://example.com/open-goat/pequalnp-proofs/actions/runs/1")).toBeUndefined();
    expect(runOf("run-473903")).toBeUndefined();
  });
});
