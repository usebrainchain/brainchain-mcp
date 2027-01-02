import { closeSync, existsSync, fstatSync, fsyncSync, openSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { jsonSpans, readSpan, writeAll } from "./jsonl.js";

/** Every kind of change the watcher records, by the source that makes it public. */
export const KINDS = [
  "pool.created",
  "maker.approval",
  "maker.receipt",
  "maker.pool_queued",
  "bitgo.pr_opened",
  "bitgo.merged",
  "bitgo.released",
  "trustwallet.pr_opened",
  "trustwallet.merged",
  "metamask.pr_opened",
  "metamask.merged",
  "robinhood.pair_added",
  "robinhood.tradability_changed",
  "robinhood.page_added",
  "kucoin.listed",
  "gate.listed",
  "lifi.listed",
  "coingecko.listed",
  "venue.listed",
  "venue.status_changed",
  "venue.announced",
] as const;
export type Kind = (typeof KINDS)[number];

/** A token as the source names it. A source that knows a token by its symbol alone, such as Robinhood, gives no address. */
export interface EventToken {
  address: string | null;
  symbol: string | null;
  name: string | null;
}

export interface WatchEvent {
  /** Counts up from 1 in the order the watcher recorded the events. */
  id: number;
  kind: Kind;
  token: EventToken;
  /** The party that published the change, such as BitGo or Uniswap v4. */
  source: string;
  /** Where to check it: a link, a transaction hash or a commit. */
  ref: string;
  /** When the source dates the change, or null for a source that publishes no date. */
  at: string | null;
  /** When the watcher first saw it. */
  observedAt: string;
  detail: Record<string, unknown>;
  context: Record<string, unknown>;
  /** Set on what was already public when the watcher started reading the source, which it records and never reports as new. */
  baseline?: true;
}

/** A change as a poller finds it, before the log numbers it. `baseline` marks one that was public before the watcher began. */
export interface Found {
  kind: Kind;
  token: EventToken;
  source: string;
  ref: string;
  at: string | null;
  detail: Record<string, unknown>;
  baseline?: true;
}

/** How a token is told apart in the log: its address, else BitGo's id for it, else its symbol. */
export function tokenKey({ token, detail }: Pick<Found, "token" | "detail">): string {
  if (token.address) return token.address.toLowerCase();
  if (typeof detail.id === "string") return `bitgo:${detail.id}`;
  if (token.symbol) return `symbol:${token.symbol.toUpperCase()}`;
  return `name:${token.name ?? ""}`;
}

export const dedupeKey = (found: Pick<Found, "kind" | "token" | "detail" | "ref">) => `${found.kind}|${tokenKey(found)}|${found.ref}`;

export interface Query {
  /** An event id, for the events after it, or a time in milliseconds, for the events observed at or after it. */
  since?: { id: number } | { time: number };
  /** Kinds, or the part before the dot, such as `bitgo` for every BitGo kind. */
  kinds?: readonly string[];
  /** Addresses, symbols or BitGo ids, in any case. */
  tokens?: readonly string[];
  limit?: number;
  baseline?: boolean;
}

export interface Page {
  events: WatchEvent[];
  /** The id to pass as `since` next time. */
  next: number;
  /** Whether more events matched than `limit` let through. */
  more: boolean;
}

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 1000;
/** The most tokens or kinds one request can filter by. */
export const MAX_FILTERS = 50;

/** Whether `wanted`, a kind or the part of one before the dot, covers `kind`. */
export const kindMatches = (kind: Kind, wanted: string) => kind === wanted || kind.startsWith(`${wanted.replace(/\.\*?$/, "")}.`);

/** Whether a kind filter names only kinds the log can hold. */
export const knownKind = (wanted: string) => KINDS.some((kind) => kindMatches(kind, wanted));

/**
 * What the log keeps of an event in memory: what its filters, the token's earlier events and the universe of tokens read.
 * The rest of the event, and its context, stay on disk and are read when the event is served.
 */
export interface EventHead {
  id: number;
  kind: Kind;
  token: EventToken;
  source: string;
  /** Kept for every kind but `pool.created`, whose ref, its transaction, is read from the log when it is needed. */
  ref?: string;
  at: string | null;
  /** BitGo's id for the token and the name a venue's announcement gives it, when the event has them. */
  detail: Readonly<Record<string, unknown>>;
  observedAt: string;
  baseline?: true;
}

/** An event as far as a filter of kinds and tokens reads it. */
type Filtered = Pick<EventHead, "kind" | "token" | "detail">;

function tokenMatches(event: Filtered, wanted: string): boolean {
  const asked = wanted.trim().toLowerCase().replace(/^\$/, "");
  const { address, symbol } = event.token;
  if (address && address.toLowerCase() === asked) return true;
  if (symbol && symbol.toLowerCase() === asked) return true;
  const id = event.detail.id;
  return typeof id === "string" && (id.toLowerCase() === asked || id.toLowerCase() === `hoodeth:${asked}`);
}

/** Whether an event passes a filter of kinds and tokens; an empty filter passes everything. */
export const matches = (event: Filtered, { kinds, tokens }: Pick<Query, "kinds" | "tokens">) =>
  (!kinds?.length || kinds.some((kind) => kindMatches(event.kind, kind))) && (!tokens?.length || tokens.some((token) => tokenMatches(event, token)));

/** One of the token's earlier events, as a context lists it. */
export interface PriorEvent {
  id: number;
  kind: Kind;
  at: string | null;
  observedAt: string;
  baseline?: true;
}

const priorOf = ({ id, kind, at, observedAt, baseline }: EventHead): PriorEvent => ({ id, kind, at, observedAt, ...(baseline ? { baseline } : {}) });

interface ContextRow {
  id: number;
  update?: true;
  context: Record<string, unknown>;
}

/** Dead bytes in the context file past which it is rewritten while the watcher runs, when they are also more than the live ones. */
export const COMPACT_BYTES = 64 << 20;

const EMPTY: Readonly<Record<string, unknown>> = Object.freeze({});

/** A 31-bit FNV-1a hash, small enough for V8 to keep as a small integer. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 1;
}

/**
 * The watcher's record: one JSON line per event in `events.jsonl`, appended and never rewritten. An event is written the
 * moment it is found, and its context is read after and appended to `context.jsonl`. An event is published, which is when
 * it is served, streamed and sent, once its first context is settled and every event before it is published, so ids reach
 * readers in order and a cursor never skips one; what was not ready then follows as an update row for the same event.
 * Baseline rows are published as they are written.
 *
 * Memory holds a head per event and where its lines are, never its detail or context, so it grows by a few hundred bytes
 * an event. A context's `priorEvents` is the token's events before it, which the heads hold, so a context row keeps only
 * how many there were and the list is put back when the event is read. The context file keeps one row an event: it is
 * rewritten at start when it holds more, or a list the heads can give, and while running once its dead rows pass
 * `COMPACT_BYTES` and its live ones.
 */
export class EventLog {
  readonly path: string;
  private readonly contextPath: string;
  private readonly heads: EventHead[] = [];
  /** Where each event's line is in the log, and its latest context row in the context file; a length of 0 is no row. */
  private rowAt = new Float64Array(1024);
  private rowLen = new Uint32Array(1024);
  private ctxAt = new Float64Array(1024);
  private ctxLen = new Uint32Array(1024);
  /** Each event's dedupe key by its hash, checked against the event itself, so no key is held in memory. */
  private readonly keys = new Map<number, number | number[]>();
  private readonly byToken = new Map<string, EventHead[]>();
  private readonly tokens = new Map<string, EventToken>();
  private readonly sources = new Map<string, string>();
  private readonly unsettled = new Set<number>();
  /** Events whose latest context says it is still `pending`. */
  private readonly unfinishedIds = new Set<number>();
  private published = 0;
  private baselines = 0;
  private logBytes = 0;
  private contextBytes = 0;
  /** The bytes of each event's latest context row: the rest of the file is rows an update replaced. */
  private liveBytes = 0;
  private fd: number;
  private readFd: number;
  private contextFd: number;
  private contextReadFd: number;
  private readonly compactAt: number;
  private readonly say?: (line: string) => void;

  constructor(dir: string, { compactAt = COMPACT_BYTES, say }: { compactAt?: number; say?: (line: string) => void } = {}) {
    this.path = join(dir, "events.jsonl");
    this.contextPath = join(dir, "context.jsonl");
    this.compactAt = compactAt;
    this.say = say;
    // Read a line at a time, keeping only each event's head: whole, the files took the hosted watcher past its memory.
    for (const { value, offset, length } of jsonSpans(this.path, { truncate: true })) {
      const event = value as WatchEvent;
      this.index(event, offset, length);
      if (!event.baseline) this.unsettled.add(event.id);
    }
    // A rewrite that stopped before its rename left the old file whole: it is done again from that.
    if (existsSync(`${this.contextPath}.next`)) unlinkSync(`${this.contextPath}.next`);
    let rows = 0;
    let lists = 0;
    for (const { value, offset, length } of jsonSpans(this.contextPath, { truncate: true })) {
      const { id, context } = value as ContextRow;
      if (!this.heads[id - 1]) continue;
      rows++;
      this.place(id, offset, length, context);
      if (Array.isArray(context.priorEvents) && this.derivable(id, context.priorEvents)) lists++;
      this.unsettled.delete(id);
    }
    this.advance();
    this.fd = openSync(this.path, "a");
    this.readFd = openSync(this.path, "r");
    this.logBytes = fstatSync(this.readFd).size;
    this.contextFd = openSync(this.contextPath, "a");
    this.contextReadFd = openSync(this.contextPath, "r");
    this.contextBytes = fstatSync(this.contextReadFd).size;
    if (lists > 0 || rows > this.liveRows()) this.compact();
  }

  private liveRows(): number {
    let live = 0;
    for (let i = 0; i < this.heads.length; i++) if (this.ctxLen[i]! > 0) live++;
    return live;
  }

  private grow(): void {
    const size = this.rowAt.length * 2;
    const rowAt = new Float64Array(size);
    const rowLen = new Uint32Array(size);
    const ctxAt = new Float64Array(size);
    const ctxLen = new Uint32Array(size);
    rowAt.set(this.rowAt);
    rowLen.set(this.rowLen);
    ctxAt.set(this.ctxAt);
    ctxLen.set(this.ctxLen);
    [this.rowAt, this.rowLen, this.ctxAt, this.ctxLen] = [rowAt, rowLen, ctxAt, ctxLen];
  }

  private index(event: WatchEvent, offset: number, length: number): void {
    const i = this.heads.length;
    if (i === this.rowAt.length) this.grow();
    const { id, kind, token, source, ref, at, detail, observedAt, baseline } = event;
    const tokenId = JSON.stringify([token.address, token.symbol, token.name]);
    let shared = this.tokens.get(tokenId);
    if (!shared) this.tokens.set(tokenId, (shared = { address: token.address, symbol: token.symbol, name: token.name }));
    let from = this.sources.get(source);
    if (from === undefined) this.sources.set(source, (from = source));
    const kept = { ...(typeof detail.id === "string" ? { id: detail.id } : {}), ...(typeof detail.venueName === "string" ? { venueName: detail.venueName } : {}) };
    const head: EventHead = { id, kind, token: shared, source: from, ...(kind === "pool.created" ? {} : { ref }), at, detail: Object.keys(kept).length ? kept : EMPTY, observedAt, ...(baseline ? { baseline } : {}) };
    this.heads.push(head);
    this.rowAt[i] = offset;
    this.rowLen[i] = length;
    if (baseline) this.baselines++;
    const code = hash(dedupeKey(event));
    const slot = this.keys.get(code);
    this.keys.set(code, slot === undefined ? id : typeof slot === "number" ? [slot, id] : [...slot, id]);
    const key = tokenKey(event);
    const list = this.byToken.get(key);
    if (list) list.push(head);
    else this.byToken.set(key, [head]);
  }

  /** Whether the log holds an event with this dedupe key. */
  private holds(key: string): boolean {
    const slot = this.keys.get(hash(key));
    if (slot === undefined) return false;
    for (const id of typeof slot === "number" ? [slot] : slot) {
      const head = this.heads[id - 1]!;
      const ref = head.ref ?? (readSpan(this.readFd, this.rowAt[id - 1]!, this.rowLen[id - 1]!) as WatchEvent).ref;
      if (dedupeKey({ ...head, ref }) === key) return true;
    }
    return false;
  }

  /** The token's events before `id`, as the heads give them. */
  private priorHeads(id: number): EventHead[] {
    const list = this.byToken.get(tokenKey(this.heads[id - 1]!)) ?? [];
    let [low, high] = [0, list.length];
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (list[middle]!.id < id) low = middle + 1;
      else high = middle;
    }
    return list.slice(0, low);
  }

  /** Whether a context's list of earlier events is, field for field and in the same order, the one the heads give. */
  private derivable(id: number, listed: readonly unknown[]): boolean {
    const heads = this.priorHeads(id);
    if (heads.length !== listed.length) return false;
    return heads.every((head, i) => {
      const entry = listed[i] as Record<string, unknown> | null;
      if (!entry || typeof entry !== "object") return false;
      const expected = priorOf(head);
      const keys = Object.keys(entry);
      const wanted = Object.keys(expected);
      return keys.length === wanted.length && keys.every((key, k) => key === wanted[k] && entry[key] === expected[key as keyof PriorEvent]);
    });
  }

  /** A context as the file keeps it: a list of earlier events the heads can give becomes how many there are. */
  private stored(id: number, context: Record<string, unknown>): Record<string, unknown> {
    if (!Array.isArray(context.priorEvents) || !this.derivable(id, context.priorEvents)) return context;
    return Object.fromEntries(Object.entries(context).map(([key, value]) => [key, key === "priorEvents" ? (value as unknown[]).length : value]));
  }

  /** A context as the file keeps it, with its list of earlier events put back. */
  private expanded(id: number, context: Record<string, unknown>): Record<string, unknown> {
    if (typeof context.priorEvents === "number") context.priorEvents = this.priorHeads(id).map(priorOf);
    return context;
  }

  /** Records where an event's latest context row is, and whether it says it is pending. */
  private place(id: number, offset: number, length: number, context: Record<string, unknown>): void {
    this.liveBytes += length + 1 - (this.ctxLen[id - 1]! > 0 ? this.ctxLen[id - 1]! + 1 : 0);
    this.ctxAt[id - 1] = offset;
    this.ctxLen[id - 1] = length;
    if (Array.isArray(context.pending)) this.unfinishedIds.add(id);
    else this.unfinishedIds.delete(id);
  }

  private writeContext(row: ContextRow): void {
    const bytes = Buffer.from(`${JSON.stringify({ ...row, context: this.stored(row.id, row.context) })}\n`);
    writeAll(this.contextFd, bytes);
    fsyncSync(this.contextFd);
    this.place(row.id, this.contextBytes, bytes.length - 1, row.context);
    this.contextBytes += bytes.length;
    const dead = this.contextBytes - this.liveBytes;
    if (dead > this.compactAt && dead > this.liveBytes) this.compact();
  }

  /**
   * Rewrites the context file with each event's latest row alone, lists the heads can give as counts, into a file beside it
   * that is renamed over it once it is whole and on disk, so a stop at any point leaves the old file or the new one. Reads
   * and writes a row at a time. A rewrite that fails leaves the file as it was, and the watcher goes on with it.
   */
  private compact(): void {
    const next = `${this.contextPath}.next`;
    const at = new Float64Array(this.ctxAt.length);
    const len = new Uint32Array(this.ctxLen.length);
    let written = 0;
    let opened: { write: number; read: number } | undefined;
    try {
      const out = openSync(next, "w");
      try {
        let pending: Buffer[] = [];
        let size = 0;
        const flush = () => {
          writeAll(out, Buffer.concat(pending, size));
          pending = [];
          size = 0;
        };
        for (let i = 0; i < this.heads.length; i++) {
          if (this.ctxLen[i] === 0) continue;
          const row = readSpan(this.contextReadFd, this.ctxAt[i]!, this.ctxLen[i]!) as ContextRow;
          const bytes = Buffer.from(`${JSON.stringify({ ...row, context: this.stored(row.id, row.context) })}\n`);
          at[i] = written;
          len[i] = bytes.length - 1;
          written += bytes.length;
          pending.push(bytes);
          size += bytes.length;
          if (size >= 1 << 20) flush();
        }
        flush();
        fsyncSync(out);
      } finally {
        closeSync(out);
      }
      // Opened before the rename, which carries them with the file: once it is renamed nothing is left that can fail.
      opened = { write: openSync(next, "a"), read: openSync(next, "r") };
      renameSync(next, this.contextPath);
    } catch (error) {
      if (opened) [opened.write, opened.read].forEach((fd) => closeSync(fd));
      if (existsSync(next)) unlinkSync(next);
      this.say?.(`The context file could not be rewritten, and is kept as it is: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    syncDir(this.contextPath);
    closeSync(this.contextFd);
    closeSync(this.contextReadFd);
    [this.contextFd, this.contextReadFd] = [opened.write, opened.read];
    [this.ctxAt, this.ctxLen] = [at, len];
    this.contextBytes = written;
    this.liveBytes = written;
  }

  /** Moves the published mark up to the first event whose context is not settled, and returns the ids it passed. */
  private advance(): number[] {
    const passed: number[] = [];
    while (this.published < this.heads.length && !this.unsettled.has(this.published + 1)) passed.push(this.heads[this.published++]!.id);
    return passed;
  }

  get lastId(): number {
    return this.heads.at(-1)?.id ?? 0;
  }

  /** The id of the last published event. */
  get publishedThrough(): number {
    return this.published;
  }

  get size(): number {
    return this.heads.length;
  }

  get baselineSize(): number {
    return this.baselines;
  }

  /** The bytes of the log and of the context file, and of the context rows no later row replaced. */
  get bytes(): { log: number; context: number; live: number } {
    return { log: this.logBytes, context: this.contextBytes, live: this.liveBytes };
  }

  has(found: Found): boolean {
    return this.holds(dedupeKey(found));
  }

  /** The heads of the events recorded for a token, oldest first. */
  forToken(found: Pick<Found, "token" | "detail">): readonly EventHead[] {
    return this.byToken.get(tokenKey(found)) ?? [];
  }

  /** The head of every event, oldest first. */
  allHeads(): readonly EventHead[] {
    return this.heads;
  }

  /** An event whole, with its latest context, read from disk; nothing for an id the log does not hold. */
  event(id: number): WatchEvent | undefined {
    if (!Number.isInteger(id) || !this.heads[id - 1]) return undefined;
    const event = readSpan(this.readFd, this.rowAt[id - 1]!, this.rowLen[id - 1]!) as WatchEvent;
    if (this.ctxLen[id - 1]! > 0) event.context = this.expanded(id, (readSpan(this.contextReadFd, this.ctxAt[id - 1]!, this.ctxLen[id - 1]!) as ContextRow).context);
    return event;
  }

  /** Every event whole, oldest first: the whole log read from disk, for a test or a tool, never a path that runs often. */
  all(): WatchEvent[] {
    return this.heads.map(({ id }) => this.event(id)!);
  }

  /** New events whose context is not settled yet, oldest first. */
  pending(): WatchEvent[] {
    return [...this.unsettled].sort((a, b) => a - b).map((id) => this.event(id)!);
  }

  /**
   * Numbers and writes the rows that are not in the log yet, in one write that is flushed to disk before it returns, and
   * returns them with the events that became published. Two rows with the same kind, token and ref are one event.
   */
  append(rows: readonly (Found & { observedAt: string })[]): { written: WatchEvent[]; published: WatchEvent[] } {
    const fresh: WatchEvent[] = [];
    const seen = new Set<string>();
    let id = this.lastId;
    for (const { baseline, observedAt, ...found } of rows) {
      const key = dedupeKey(found);
      if (seen.has(key) || this.holds(key)) continue;
      seen.add(key);
      fresh.push({ id: ++id, ...found, observedAt, context: {}, ...(baseline ? { baseline } : {}) });
    }
    if (fresh.length === 0) return { written: [], published: [] };
    const lines = fresh.map((event) => Buffer.from(`${JSON.stringify(event)}\n`));
    writeAll(this.fd, Buffer.concat(lines));
    fsyncSync(this.fd);
    for (const [i, event] of fresh.entries()) {
      this.index(event, this.logBytes, lines[i]!.length - 1);
      this.logBytes += lines[i]!.length;
      if (!event.baseline) this.unsettled.add(event.id);
    }
    const byId = new Map(fresh.map((event) => [event.id, event]));
    return { written: fresh, published: this.advance().map((passed) => byId.get(passed) ?? this.event(passed)!) };
  }

  /**
   * Writes the rest of a published event's context, which was read after it went out, as a row of its own that names the
   * event. The event is served with it from then on. Returns the event, or nothing for one not yet published.
   */
  update(id: number, context: Record<string, unknown>): WatchEvent | undefined {
    if (!this.heads[id - 1] || this.unsettled.has(id)) return undefined;
    this.writeContext({ id, update: true, context });
    return this.event(id);
  }

  /** Published events whose context went out unfinished, to be read again after a restart. */
  unfinished(): WatchEvent[] {
    return [...this.unfinishedIds]
      .filter((id) => id <= this.published && !this.heads[id - 1]!.baseline)
      .sort((a, b) => a - b)
      .map((id) => this.event(id)!);
  }

  /** Writes an event's context, and returns the events that became published, in order. */
  settle(id: number, context: Record<string, unknown>): WatchEvent[] {
    if (!this.unsettled.has(id)) return [];
    this.writeContext({ id, context });
    this.unsettled.delete(id);
    return this.advance().map((passed) => this.event(passed)!);
  }

  /** The heads of the published events after an id, oldest first. */
  headsAfter(id: number): readonly EventHead[] {
    return this.heads.slice(Math.max(0, id), this.published);
  }

  /**
   * The published events that match, oldest first. With `since`, those after it, up to `limit`; without it, the newest
   * `limit`. Rows from the baseline are left out unless asked for.
   */
  query(query: Query = {}): Page {
    const { ids, next, more } = this.select(query);
    return { events: ids.map((id) => this.event(id)!), next, more };
  }

  /** The ids of the events `query` answers with, for a reader that reads them one at a time. */
  select({ since, kinds, tokens, limit = DEFAULT_LIMIT, baseline = false }: Query = {}): { ids: number[]; next: number; more: boolean } {
    const end = this.published;
    const matching = this.heads.slice(0, end).filter((event) => (baseline || !event.baseline) && matches(event, { kinds, tokens }));
    const after = !since ? matching : "id" in since ? matching.filter((event) => event.id > since.id) : matching.filter((event) => Date.parse(event.observedAt) >= since.time);
    const events = since ? after.slice(0, limit) : after.slice(-limit);
    const more = after.length > events.length;
    // Once nothing was held back, the caller has seen everything that matches up to the published mark, and goes on from there.
    const next = since && more ? events.at(-1)!.id : Math.max(since && "id" in since ? since.id : 0, end);
    return { ids: events.map(({ id }) => id), next, more };
  }

  close(): void {
    closeSync(this.fd);
    closeSync(this.readFd);
    closeSync(this.contextFd);
    closeSync(this.contextReadFd);
  }
}

/** Puts a rename in a folder on disk, where the system allows a folder to be opened for it. */
function syncDir(path: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(join(path, ".."), "r");
    fsyncSync(fd);
  } catch {
    // Some systems refuse to sync a folder; the rename stands either way.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
