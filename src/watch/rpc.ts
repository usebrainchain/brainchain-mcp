import { createPublicClient, fallback, http } from "viem";

import { paced, RETRY_MS, type ChainHistory } from "../history.js";
import { ROBINHOOD_RPC } from "../premiums.js";
import type { Requests } from "./http.js";

/**
 * Where the watcher reads Robinhood Chain from, in place of the public endpoint, which stays the last fallback: one URL,
 * or several separated by commas, tried in order.
 */
export const RPC_SETTING = "BRAINCHAIN_WATCH_RPC";
/** The public endpoint turns away an address that reads in bursts, so its requests go out this far apart. */
export const PUBLIC_GAP_MS = 300;
export const PRIVATE_GAP_MS = 50;

/**
 * The endpoints in the setting, checked, in the order they are tried. The public endpoint is always tried last, so an
 * entry for it is dropped from the list. Each value can hold a key, so no message repeats one.
 */
export function rpcSetting(value: string | undefined): URL[] {
  const given = (value ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  const publicHost = new URL(ROBINHOOD_RPC).host;
  const urls: URL[] = [];
  for (const [i, entry] of given.entries()) {
    const which = given.length > 1 ? ` (entry ${i + 1} of ${given.length})` : "";
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error(`${RPC_SETTING} must be an https URL, or several separated by commas${which}.`);
    }
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error(`${RPC_SETTING} must be an https URL, or http on localhost: it can hold a key${which}.`);
    if (url.host !== publicHost && !urls.some((other) => other.href === url.href)) urls.push(url);
  }
  return urls;
}

/** The most blocks Chainstack's endpoint searches for logs in one request (read 2026-11-19). */
export const PRIVATE_SPAN = 10_000n;
/** A log search up to this many blocks is split into `PRIVATE_SPAN` pieces on the private endpoint; a longer one goes to the public endpoint, which searches ten million at a time. */
export const MAX_SPLIT = 200_000n;
/** How many pieces of one split search are in flight at once. */
export const PIECES_AT_ONCE = 3;
/** The public endpoint's own limit on logs in one answer, kept when pieces are joined, so a caller halves a full range as before. */
const MAX_LOGS = 10_000;

/**
 * A fetch for an endpoint that searches at most `PRIVATE_SPAN` blocks for logs: a log search over more, up to `MAX_SPLIT`,
 * is sent as pieces and answered as one, and anything else is sent as it is. A piece that fails fails the whole, so the
 * fallback takes it to the public endpoint.
 */
export function splitting(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const call = typeof init?.body === "string" ? (JSON.parse(init.body) as { id?: unknown; method?: unknown; params?: [Record<string, unknown>] }) : undefined;
    const filter = call?.method === "eth_getLogs" ? call.params?.[0] : undefined;
    const [from, to] = [filter?.fromBlock, filter?.toBlock].map((block) => (typeof block === "string" && /^0x[0-9a-f]+$/i.test(block) ? BigInt(block) : undefined));
    if (!call || !filter || from === undefined || to === undefined || to - from + 1n <= PRIVATE_SPAN || to - from + 1n > MAX_SPLIT) return fetchImpl(input, init);
    const pieces: [bigint, bigint][] = [];
    for (let low = from; low <= to; low += PRIVATE_SPAN) pieces.push([low, low + PRIVATE_SPAN - 1n < to ? low + PRIVATE_SPAN - 1n : to]);
    const found: unknown[][] = [];
    let failed: Response | undefined;
    let next = 0;
    let count = 0;
    // A few pieces at a time, each into its own place, so the logs come back in block order.
    const worker = async () => {
      while (!failed && next < pieces.length) {
        const at = next++;
        const [low, high] = pieces[at]!;
        const body = JSON.stringify({ ...call, params: [{ ...filter, fromBlock: `0x${low.toString(16)}`, toBlock: `0x${high.toString(16)}` }] });
        const answer = await fetchImpl(input, { ...init, body });
        if (!answer.ok) {
          failed ??= answer;
          return;
        }
        const piece = (await answer.json()) as { result?: unknown[]; error?: unknown };
        if (!Array.isArray(piece.result)) {
          failed ??= Response.json(piece);
          return;
        }
        found[at] = piece.result;
        count += piece.result.length;
        if (count > MAX_LOGS) failed ??= Response.json({ jsonrpc: "2.0", id: call.id, error: { code: -32005, message: `logs matched by query exceeds limit of ${MAX_LOGS}` } });
      }
    };
    await Promise.all(Array.from({ length: Math.min(PIECES_AT_ONCE, pieces.length) }, worker));
    return failed ?? Response.json({ jsonrpc: "2.0", id: call.id, result: found.flat() });
  };
}

/** A reader for the configured endpoints alone, in order, for work that must never fall to the public endpoint. */
export function privateReader(fetchImpl: typeof fetch, urls: readonly URL[]): ChainHistory {
  const transports = urls.map((url) => http(url.href, { fetchFn: fetchImpl, retryCount: 2, retryDelay: RETRY_MS, timeout: 30_000 }));
  return createPublicClient({ transport: transports.length === 1 ? transports[0]! : fallback(transports, { retryCount: 1 }) });
}

/**
 * A reader for Robinhood Chain: the RPCs in the setting in order, then the public endpoint, each passed over when it
 * fails, refuses a range it does not serve, or is held back after a 403 or 429. Each endpoint has its own pace and its
 * own backoff. Without the setting, the public endpoint alone.
 */
export function chainReader(requests: Requests, primaries: readonly URL[] = []): ChainHistory {
  const transport = (url: string, fetchImpl: typeof fetch, gap: number) => http(url, { fetchFn: paced(fetchImpl, gap), retryCount: 2, retryDelay: RETRY_MS, timeout: 30_000 });
  const publicEndpoint = transport(ROBINHOOD_RPC, requests.fetchFor("chain"), PUBLIC_GAP_MS);
  if (primaries.length === 0) return createPublicClient({ transport: publicEndpoint });
  return createPublicClient({ transport: fallback([...primaries.map((url) => transport(url.href, splitting(requests.fetchFor("chain")), PRIVATE_GAP_MS)), publicEndpoint], { retryCount: 1 }) });
}

/** The hosts of `urls`, for a log line: a host is all of an RPC's address that is ever shown. */
export const hostsOf = (urls: readonly URL[]) => urls.map((url) => url.host).join(", ");

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Cuts every form of a secret URL in a message down to its host, so no log line or answer shows the path, query, user
 * name or password a node's key lives in: a URL with or without its scheme, a port or a user name becomes its host, and
 * the key is taken out wherever it appears on its own. viem's errors carry the URL in a `URL:` line and a `url` field;
 * either is cut the same way once it is in the text.
 */
export function redactor(secrets: readonly URL[]): (text: string) => string {
  if (secrets.length === 0) return (text) => text;
  const hosts = secrets.map((url) => escaped(url.hostname)).join("|");
  const pattern = new RegExp(`(?:https?://)?(?:[^\\s/@"'<>]*@)?(${hosts})(:\\d+)?(?:[/?#][^\\s"'<>]*)?`, "gi");
  const parts = secrets.flatMap((url) => [url.password, url.username, ...url.pathname.split("/"), ...[...url.searchParams.values()]].filter((part) => part.length >= 8));
  return (text) => parts.reduce((redacted, part) => redacted.split(part).join("[redacted]"), text.replace(pattern, (_, host: string, port = "") => `${host.toLowerCase()}${port}`));
}
