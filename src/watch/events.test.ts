import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { EventLog, kindMatches, knownKind, type Found, type WatchEvent } from "./events.js";

const CASHCAT = "0x020bfC650A365f8BB26819deAAbF3E21291018b4";
const dir = () => mkdtempSync(join(tmpdir(), "brainchain-watch-"));
const found = (more: Partial<Found> = {}): Found => ({
  kind: "bitgo.merged",
  token: { address: CASHCAT, symbol: null, name: "Cash Cat" },
  source: "BitGo",
  ref: "https://github.com/BitGo/BitGoJS/commit/ebb4eb33fcb6621347375706770edfd435a6ec89",
  at: "2026-07-28T07:09:00.000Z",
  detail: { id: "hoodeth:cashcat" },
  ...more,
});
const at = (observedAt: string, row: Found) => ({ ...row, observedAt });
/** Appends rows and settles each new event's context at once, as a watcher with no context to read does. */
const settled = (log: EventLog, rows: (Found & { observedAt: string })[]) => {
  const { written } = log.append(rows);
  for (const event of written) log.settle(event.id, {});
  return written;
};

describe("the event log", () => {
  it("numbers events from 1, keeps one per kind, token and ref, and writes each as a line", () => {
    const where = dir();
    const log = new EventLog(where);
    const [first] = settled(log, [at("2026-11-19T10:00:00.000Z", found())]);
    expect(first).toMatchObject({ id: 1, kind: "bitgo.merged", context: {} });
    // Another case of the same address is the same token.
    expect(settled(log, [at("2026-11-19T10:01:00.000Z", found({ token: { address: CASHCAT.toLowerCase(), symbol: null, name: null } }))])).toEqual([]);
    const [second] = settled(log, [at("2026-11-19T10:02:00.000Z", found({ kind: "bitgo.pr_opened", ref: "https://github.com/BitGo/BitGoJS/pull/9357" }))]);
    expect(second!.id).toBe(2);
    // Two rows of one write that are the same event are one.
    expect(settled(log, [at("2026-11-19T10:03:00.000Z", found({ ref: "x" })), at("2026-11-19T10:03:00.000Z", found({ ref: "x" }))])).toHaveLength(1);
    log.close();
    const lines = readFileSync(join(where, "events.jsonl"), "utf8").trim().split("\n");
    expect(lines.map((line) => (JSON.parse(line) as { id: number }).id)).toEqual([1, 2, 3]);
  });

  it("publishes an event once its context is settled and every event before it is published, in order", () => {
    const where = dir();
    const log = new EventLog(where);
    const { written, published } = log.append([at("2026-11-19T10:00:00Z", found({ ref: "a" })), at("2026-11-19T10:00:00Z", found({ ref: "b" })), { ...at("2026-11-19T10:00:00Z", found({ ref: "c" })), baseline: true }]);
    expect([written.length, published, log.publishedThrough]).toEqual([3, [], 0]);
    // The second settles first, and waits for the first.
    expect(log.settle(2, { worth: null })).toEqual([]);
    expect(log.query().events).toEqual([]);
    expect(log.settle(1, { worth: { marketCapUsd: "1" } }).map(({ id }) => id)).toEqual([1, 2, 3]);
    expect(log.query().events.map(({ id, context }) => [id, context])).toEqual([[1, { worth: { marketCapUsd: "1" } }], [2, { worth: null }]]);
    // An event settled twice keeps its first context.
    expect(log.settle(1, {})).toEqual([]);
    log.close();
  });

  it("keeps contexts beside the log, and opens with the events still to read", () => {
    const where = dir();
    const log = new EventLog(where);
    log.append([at("2026-11-19T10:00:00Z", found({ ref: "a" })), at("2026-11-19T10:00:00Z", found({ ref: "b" }))]);
    log.settle(1, { priorEvents: [] });
    log.close();
    const again = new EventLog(where);
    expect(again.all()[0]!.context).toEqual({ priorEvents: [] });
    expect([again.publishedThrough, again.pending().map(({ id }) => id)]).toEqual([1, [2]]);
    expect(readFileSync(join(where, "context.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
    again.close();
  });

  it("tells tokens apart by address, then BitGo's id, then symbol", () => {
    const log = new EventLog(dir());
    const robinhood = (symbol: string) => found({ kind: "robinhood.pair_added", token: { address: null, symbol, name: null }, ref: "pairs", detail: {} });
    const noContract = (id: string) => found({ token: { address: null, symbol: null, name: "Same name" }, detail: { id } });
    expect(settled(log, [at("2026-11-19T10:00:00Z", robinhood("CASHCAT")), at("2026-11-19T10:00:00Z", robinhood("cashcat"))])).toHaveLength(1);
    expect(settled(log, [at("2026-11-19T10:00:00Z", noContract("hoodeth:a")), at("2026-11-19T10:00:00Z", noContract("hoodeth:b"))])).toHaveLength(2);
  });

  it("opens again where it left off, dropping a line a crash cut short", () => {
    const where = dir();
    const log = new EventLog(where);
    settled(log, [at("2026-11-19T10:00:00Z", found()), { ...at("2026-11-19T10:00:00Z", found({ ref: "b" })), baseline: true }]);
    log.close();
    appendFileSync(join(where, "events.jsonl"), '{"id":3,"kind":"bitgo.mer');
    const again = new EventLog(where);
    expect([again.size, again.lastId, again.baselineSize]).toEqual([2, 2, 1]);
    expect(again.has(found())).toBe(true);
    expect(settled(again, [at("2026-11-19T11:00:00Z", found({ ref: "c" }))])[0]!.id).toBe(3);
    again.close();
    expect(readFileSync(join(where, "events.jsonl"), "utf8").trim().split("\n")).toHaveLength(3);
  });

  describe("asked for events", () => {
    const filled = () => {
      const log = new EventLog(dir());
      settled(log, [{ ...at("2026-11-19T09:00:00.000Z", found({ ref: "old" })), baseline: true }]);
      settled(log, [at("2026-11-19T10:00:00.000Z", found({ kind: "bitgo.pr_opened", ref: "pr" }))]);
      settled(log, [at("2026-11-19T11:00:00.000Z", found({ kind: "pool.created", ref: "0xabc", source: "Uniswap v4", detail: {} }))]);
      settled(log, [at("2026-11-19T12:00:00.000Z", found({ kind: "robinhood.pair_added", token: { address: null, symbol: "PONS", name: "Pons" }, ref: "pairs#PONS", detail: {} }))]);
      return log;
    };

    it("leaves the baseline out unless asked, and gives the newest without a since", () => {
      const log = filled();
      expect(log.query().events.map(({ id }) => id)).toEqual([2, 3, 4]);
      expect(log.query({ baseline: true }).events.map(({ id }) => id)).toEqual([1, 2, 3, 4]);
      expect(log.query({ limit: 2 })).toMatchObject({ next: 4, more: true });
      expect(log.query({ limit: 2 }).events.map(({ id }) => id)).toEqual([3, 4]);
    });

    it("goes on from an id or a time, and hands back where to go on from", () => {
      const log = filled();
      expect(log.query({ since: { id: 2 }, limit: 1 })).toMatchObject({ next: 3, more: true });
      expect(log.query({ since: { id: 4 } })).toEqual({ events: [], next: 4, more: false });
      // A cursor past the end stays where it is, so a log that is reset is noticed rather than read twice.
      expect(log.query({ since: { id: 9 } }).next).toBe(9);
      expect(log.query({ since: { time: Date.parse("2026-11-19T11:00:00Z") } }).events.map(({ id }) => id)).toEqual([3, 4]);
    });

    it("keeps kinds by name or by source, and tokens by address, symbol or BitGo id", () => {
      const log = filled();
      expect(log.query({ kinds: ["bitgo"] }).events.map(({ id }) => id)).toEqual([2]);
      expect(log.query({ kinds: ["bitgo.*", "pool.created"] }).events.map(({ id }) => id)).toEqual([2, 3]);
      expect(log.query({ tokens: [CASHCAT.toLowerCase()] }).events.map(({ id }) => id)).toEqual([2, 3]);
      expect(log.query({ tokens: ["$pons"] }).events.map(({ id }) => id)).toEqual([4]);
      expect(log.query({ tokens: ["cashcat"] }).events.map(({ id }) => id)).toEqual([2]);
    });
  });

  it("knows its kinds and their sources", () => {
    expect(kindMatches("bitgo.merged", "bitgo")).toBe(true);
    expect(kindMatches("bitgo.merged", "bit")).toBe(false);
    expect([knownKind("robinhood"), knownKind("maker.receipt"), knownKind("binance")]).toEqual([true, true, false]);
  });
});

/** A pool of CASHCAT's, as the chain poller records one. */
const pool = (ref: string, more: Partial<Found> = {}): Found =>
  found({ kind: "pool.created", source: "Uniswap v4", ref, at: "2026-12-30T10:00:00.000Z", detail: { venue: "Uniswap v4", pool: ref.replace("0x", "0xp"), fee: 0, tickSpacing: 60, pairedWith: "ETH", block: 1, transaction: ref }, ...more });
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

/** The context the watcher reads for an event: its token's earlier events, listed as eventContext lists them, and more. */
const contextOf = (log: EventLog, event: WatchEvent, more: Record<string, unknown> = {}) => ({
  priorEvents: log
    .forToken(event)
    .filter(({ id }) => id < event.id)
    .map(({ id, kind, at, observedAt, baseline }) => ({ id, kind, at, observedAt, ...(baseline ? { baseline } : {}) })),
  worth: { marketCapUsd: `${event.id}.00` },
  ...more,
});

/** What the log served before 0.29.3: every event with its context file's last row for it, lists and all. */
function servedBefore(where: string): WatchEvent[] {
  const lines = (name: string) => (existsSync(join(where, name)) ? readFileSync(join(where, name), "utf8").split("\n").filter((line) => line.trim()) : []);
  const events = lines("events.jsonl").map((line) => JSON.parse(line) as WatchEvent);
  for (const line of lines("context.jsonl")) {
    const { id, context } = JSON.parse(line) as { id: number; context: Record<string, unknown> };
    if (events[id - 1]) events[id - 1]!.context = context;
  }
  return events;
}

/**
 * A state folder as 0.29.2 left it: `count` events, most of them pools of one token, each context listing every earlier
 * event of its token, and a first row with its worth pending before the update that finished it.
 */
function before(count: number): string {
  const where = dir();
  const events: WatchEvent[] = [];
  const contexts: string[] = [];
  const log = new EventLog(mkdtempSync(join(tmpdir(), "brainchain-watch-scratch-")));
  for (let i = 1; i <= count; i++) {
    const row = i === 1 ? { ...found(), observedAt: "2026-11-19T10:00:00.000Z", baseline: true as const } : i % 50 === 0 ? { ...found({ kind: "lifi.listed", ref: `lifi#${i}`, detail: {} }), observedAt: "2026-12-30T10:00:00.000Z" } : { ...pool(tx(i)), observedAt: `2026-12-30T10:${String(i % 60).padStart(2, "0")}:00.000Z` };
    const [event] = log.append([row]).written;
    events.push(event!);
    if (event!.baseline) continue;
    const { worth, ...first } = contextOf(log, event!);
    contexts.push(JSON.stringify({ id: event!.id, context: { ...first, pending: ["worth"] } }));
    if (i % 3 !== 0) contexts.push(JSON.stringify({ id: event!.id, update: true, context: { ...first, worth } }));
  }
  log.close();
  writeFileSync(join(where, "events.jsonl"), events.map((event) => `${JSON.stringify(event)}\n`).join(""));
  writeFileSync(join(where, "context.jsonl"), contexts.map((row) => `${row}\n`).join(""));
  return where;
}

const rowsOf = (where: string) => readFileSync(join(where, "context.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { id: number; update?: true; context: Record<string, unknown> });

describe("the log on disk", () => {
  it("keeps how many earlier events a context listed, and serves the list the log gives", () => {
    const where = dir();
    const log = new EventLog(where);
    settled(log, [{ ...at("2026-11-19T09:00:00.000Z", found()), baseline: true }]);
    for (let i = 1; i <= 5; i++) {
      const [event] = log.append([at(`2026-12-30T10:0${i}:00.000Z`, pool(tx(i)))]).written;
      log.settle(event!.id, contextOf(log, event!));
    }
    const served = log.query({ baseline: true, limit: 1000 }).events;
    expect(served.map(({ id, context }) => [id, (context.priorEvents as { id: number }[] | undefined)?.map(({ id }) => id)])).toEqual([[1, undefined], [2, [1]], [3, [1, 2]], [4, [1, 2, 3]], [5, [1, 2, 3, 4]], [6, [1, 2, 3, 4, 5]]]);
    expect(served[1]!.context.priorEvents).toEqual([{ id: 1, kind: "bitgo.merged", at: "2026-07-28T07:09:00.000Z", observedAt: "2026-11-19T09:00:00.000Z", baseline: true }]);
    expect(rowsOf(where).map(({ context }) => context.priorEvents)).toEqual([1, 2, 3, 4, 5]);
    log.close();
    const again = new EventLog(where);
    expect(again.query({ baseline: true, limit: 1000 }).events).toEqual(served);
    again.close();
  });

  it("keeps a list of earlier events the log does not give as it was written", () => {
    const where = dir();
    const log = new EventLog(where);
    settled(log, [at("2026-11-19T09:00:00.000Z", found())]);
    const [event] = log.append([at("2026-12-30T10:00:00.000Z", pool(tx(1)))]).written;
    // Fields in another order, or one missing, are not the list the log gives: the context says what it said.
    const listed = [{ kind: "bitgo.merged", id: 1, at: "2026-07-28T07:09:00.000Z", observedAt: "2026-11-19T09:00:00.000Z" }];
    log.settle(event!.id, { priorEvents: listed });
    expect(JSON.stringify(log.query().events.at(-1)!.context)).toBe(JSON.stringify({ priorEvents: listed }));
    log.close();
    expect(rowsOf(where).at(-1)!.context.priorEvents).toEqual(listed);
  });

  it("rewrites a context file from before 0.29.3 once, to one row an event, and serves every event as it was served", () => {
    const where = before(300);
    const expected = servedBefore(where);
    const legacy = statSync(join(where, "context.jsonl")).size;
    const log = new EventLog(where);
    const all = log.all();
    expect(all.map((event) => JSON.stringify(event))).toEqual(expected.map((event) => JSON.stringify(event)));
    const rows = rowsOf(where);
    expect(rows.map(({ id }) => id)).toEqual(expected.filter(({ baseline }) => !baseline).map(({ id }) => id));
    expect(rows.every(({ context }) => typeof context.priorEvents === "number")).toBe(true);
    const compacted = readFileSync(join(where, "context.jsonl"));
    expect(compacted.length).toBeLessThan(legacy / 20);
    log.close();
    // Opened again, there is nothing to rewrite.
    const again = new EventLog(where);
    expect(readFileSync(join(where, "context.jsonl")).equals(compacted)).toBe(true);
    expect(again.all().map((event) => JSON.stringify(event))).toEqual(expected.map((event) => JSON.stringify(event)));
    again.close();
  });

  it("finishes a rewrite that stopped before its rename from the file it left whole", () => {
    const where = before(120);
    const expected = servedBefore(where).map((event) => JSON.stringify(event));
    const legacy = readFileSync(join(where, "context.jsonl"));
    writeFileSync(join(where, "context.jsonl.next"), legacy.subarray(0, 1000));
    const log = new EventLog(where);
    expect(existsSync(join(where, "context.jsonl.next"))).toBe(false);
    expect(log.all().map((event) => JSON.stringify(event))).toEqual(expected);
    log.close();
  });

  it("rewrites the context file while running once its dead rows outgrow the live ones", () => {
    const where = dir();
    const log = new EventLog(where, { compactAt: 2_000 });
    for (let i = 1; i <= 40; i++) {
      const [event] = log.append([at("2026-12-30T10:00:00.000Z", pool(tx(i)))]).written;
      log.settle(event!.id, { ...contextOf(log, event!), pending: ["worth"] });
      log.update(event!.id, contextOf(log, event!));
    }
    const { context, live } = log.bytes;
    expect(context).toBeLessThan(2 * live + 2_000);
    expect(rowsOf(where).length).toBeLessThan(80);
    expect(log.unfinished()).toEqual([]);
    const served = log.all();
    expect(served.map(({ context }) => context.worth)).toEqual(Array.from({ length: 40 }, (_, i) => ({ marketCapUsd: `${i + 1}.00` })));
    log.close();
    expect(new EventLog(where).all()).toEqual(served);
  });

  it("grows by the events a token has, not by their square", () => {
    const where = dir();
    const log = new EventLog(where);
    const { written } = log.append(Array.from({ length: 1_000 }, (_, i) => at("2026-12-30T10:00:00.000Z", pool(tx(i + 1)))));
    for (const event of written) log.settle(event.id, contextOf(log, event));
    // Listed whole, as before, the contexts of one token's 1,000 pools would be some 50 MB.
    expect(statSync(join(where, "context.jsonl")).size).toBeLessThan(1_000 * 100);
    expect((log.query({ limit: 1 }).events[0]!.context.priorEvents as unknown[]).length).toBe(999);
    log.close();
  }, 60_000);

  it("tells apart two events whose keys share a hash, and still knows each", () => {
    const log = new EventLog(dir());
    // These two refs give dedupe keys with the same 31-bit hash.
    const [a, b] = ["0x000000000000000000000000000000000000000000000000000000000000a7a9", "0x0000000000000000000000000000000000000000000000000000000000020b9b"];
    expect(settled(log, [at("2026-12-30T10:00:00.000Z", pool(a))])).toHaveLength(1);
    expect(settled(log, [at("2026-12-30T10:00:00.000Z", pool(b))])).toHaveLength(1);
    expect(settled(log, [at("2026-12-30T10:01:00.000Z", pool(a)), at("2026-12-30T10:01:00.000Z", pool(b))])).toEqual([]);
    expect([log.has(pool(a)), log.has(pool(b)), log.has(pool(tx(3)))]).toEqual([true, true, false]);
    log.close();
  });
});

describe("a rewrite of the context file stopped at any point", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  let built: string;

  beforeAll(() => {
    built = mkdtempSync(join(root, "node_modules", ".events-test-"));
    execFileSync(join(root, "node_modules", ".bin", "tsc"), ["-p", join(root, "tsconfig.json"), "--outDir", built], { stdio: "pipe" });
    writeFileSync(join(built, "open.mjs"), 'const { EventLog } = await import("./watch/events.js");\nnew EventLog(process.argv[2]).close();\n');
  }, 120_000);

  afterAll(() => {
    if (built) rmSync(built, { recursive: true, force: true });
  });

  /** Opens the log in a process of its own and kills it once the rewrite's file has `bytes` in it, or it exits first. */
  const killedAt = (where: string, bytes: number) =>
    new Promise<boolean>((resolve) => {
      const child = spawn(process.execPath, [join(built, "open.mjs"), where], { stdio: "ignore" });
      const next = join(where, "context.jsonl.next");
      const watch = () => {
        if (child.exitCode !== null) return resolve(false);
        // The child may rename the file between two looks at it, so it is looked at once.
        if ((statSync(next, { throwIfNoEntry: false })?.size ?? -1) >= bytes) {
          child.kill("SIGKILL");
          return child.once("exit", () => resolve(true));
        }
        setImmediate(watch);
      };
      watch();
    });

  it("leaves the old file or the new one, and the next start finishes it", async () => {
    const where = before(500);
    const legacy = readFileSync(join(where, "context.jsonl"));
    const expected = servedBefore(where).map((event) => JSON.stringify(event));
    let killed = 0;
    for (const bytes of [0, 1, 4_096, 20_000, 60_000]) {
      if (await killedAt(where, bytes)) killed++;
      const now = readFileSync(join(where, "context.jsonl"));
      if (!now.equals(legacy)) break;
    }
    expect(killed).toBeGreaterThan(0);
    const log = new EventLog(where);
    expect(log.all().map((event) => JSON.stringify(event))).toEqual(expected);
    expect(rowsOf(where).every(({ context }) => typeof context.priorEvents === "number")).toBe(true);
    log.close();
  }, 120_000);
});
