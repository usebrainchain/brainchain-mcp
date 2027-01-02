import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { watchUrl } from "../changes.js";
import { boardUrlFrom, claimsFrom, type Claims } from "../claims.js";
import { expandHome } from "../config.js";
import { countsFor } from "../dataset/counts.js";
import { datasetReader, MANIFEST_MS, type DatasetReader } from "../dataset/published.js";
import { FREE } from "../free.js";
import { hasGitHubToken, useGitHubToken } from "../github.js";
import { hostedMcp } from "../hosted.js";
import { ChainError } from "../history.js";
import { configuredMakers, firstApprovals, MARKET_MAKERS } from "../makers.js";
import { marketCap, type CapKept } from "../marketcap.js";
import { ROBINHOOD_RPC } from "../premiums.js";
import { firstQueued } from "../queued.js";
import { readinessIn } from "../readiness.js";
import { sightingsReader, tokenSightings } from "../sightings.js";
import { sponsorFrom, type Sponsor } from "../sponsor.js";
import { bitGoLists, bitGoMerges, bitGoPullRequests, bitGoReleases } from "./bitgo.js";
import { chainFirsts, chainKept, chainPoller } from "./chain.js";
import { chainTurn, createdBlocks, eventContext, loadWorth, saveWorth, worthOf } from "./context.js";
import { CallIndex } from "./calls.js";
import { Deliveries } from "./deliver.js";
import { EventLog, type WatchEvent } from "./events.js";
import { marketPoller, universeFrom, VENUE_HOSTS, VENUE_LISTS, VENUE_PER_HOUR } from "./exchanges.js";
import { Requests } from "./http.js";
import { listMerges, listPullRequests, METAMASK, TRUST_WALLET } from "./lists.js";
import { pinnedPost, publicTarget, relayed, webhookUrl, type Relay } from "./net.js";
import { PoolIndex } from "./pools.js";
import { beatKeyFrom, createProblemsLive, type ProblemsLive } from "./problems.js";
import { chainReader, hostsOf, privateReader, redactor, RPC_SETTING, rpcSetting } from "./rpc.js";
import { serveEvents } from "./serve.js";
import { NOTICE_SOURCES, noticePoller } from "./notices.js";
import { lockStateDir, StateFile } from "./state.js";
import { coingecko, gate, kucoin, lifi, robinhoodNames, robinhoodPages, robinhoodPairs, type NamesState } from "./venues.js";
import { describe, Watcher, type Poller } from "./watcher.js";
import { indexedWorth, type EthKept } from "./worth.js";

export const WATCH_USAGE = `Usage: brainchain-mcp watch [--state <dir>] [--serve [host:]<port>] [--print] [--trust-proxy]

Watches public sources for changes about Robinhood Chain tokens and keeps each one as an event in an append-only log:
new Uniswap pools for tokens with a public trace, a followed market maker wallet's first approval or first receipt of a
token, a market maker's multisig queuing a token's pool for its trading contracts for the first time, pull requests and
merges that add a Robinhood Chain token in BitGo's, Trust Wallet's and MetaMask's public code, releases of @bitgo/statics
that include one, the pair list Robinhood serves to API clients and its crypto sitemap, KuCoin's, Gate's, LI.FI's and
CoinGecko's lists, an exchange adding a market for a token or changing its status, read from the market lists Binance
Futures, Upbit, Bithumb and Bitget publish, and an announcement naming a token in Kraken's Asset Listings posts,
Bithumb's notices or Bitget's announcements. Each event carries the token's earlier public steps, what it is worth now
and, from the newest published dataset, how often earlier tokens with the same step were listed within 7, 30 and 90 days.
The first run records what is already public as a baseline and reports none of it as new.

  --state <dir>          Where the log and the watcher's state are kept (default: BRAINCHAIN_STATE_DIR/watch, or
                         ~/.brainchain/watch). A restart resumes from there.
  --serve [host:]<port>  Serve the events on 127.0.0.1 unless a host is given: GET /events?since=&kinds=&tokens=&limit=,
                         GET /events/stream (server-sent events), POST /watches to have them sent to a webhook, Discord,
                         Slack or Telegram, GET and DELETE /watches/:id, GET /pools?token= (a token's Uniswap pools, with
                         a private RPC set), GET /pools?after= (the whole pool index a page at a time, which
                         brainchain-mcp dataset reads), GET /robinhood/names (Robinhood's name for the asset on each
                         crypto page, read from the US pages when the watcher runs in the US, which the dataset reads
                         too), GET /calls?caller=, GET /calls?after= (every call a page at a time, which the dataset
                         reads) and GET /calls/:grade (the calls made with brainchain_call, read from BrainChain's
                         DecisionLog), POST /mcp (the hosted BrainChain MCP: its keyless tools over Streamable HTTP),
                         and GET /health. Point BRAINCHAIN_WATCH_URL at it.
  --print                Write each new event to stdout as one line of JSON.
  --trust-proxy          Behind Cloudflare and a proxy such as Render's, take a client's address from CF-Connecting-IP, or
                         else from the X-Forwarded-For entry before the proxy's own.

Environment: GITHUB_TOKEN, or GITHUB_TOKEN_FILE naming a file that holds it, lets the watcher read GitHub about once a
minute; without one each GitHub source is read every ten minutes, inside the 60 requests an hour GitHub allows one IP
address. BRAINCHAIN_WATCH_RPC reads Robinhood Chain from another RPC, or several separated by commas, tried in order, with
the public endpoint as the last fallback; only an RPC's host is ever logged. BRAINCHAIN_MAKER_WALLETS adds wallets to
follow. BRAINCHAIN_DATASET reads the dataset from a directory or another address in place of BrainChain's published copy. BRAINCHAIN_WATCH_URL is the address the replies of POST /mcp give for this
watcher, such as https://watch.usebrainchain.com behind a proxy. GET /health shows anyone whether each source is reading, and its full
detail to a request with BRAINCHAIN_WATCH_ADMIN_TOKEN as a Bearer token. BRAINCHAIN_WATCH_DISCORD_RELAY sends Discord
deliveries through a relay, signed with BRAINCHAIN_WATCH_DISCORD_RELAY_KEY, for an address Discord refuses.
BRAINCHAIN_SPONSOR_KEY_FILE and GITHUB_CLIENT_ID turn on free checks, and both are needed: with only one, the watcher says
so and runs without them. BRAINCHAIN_SPONSOR_KEY_FILE names a file holding the private key of the wallet that pays for
them, in USDC on Base (Base Sepolia with BRAINCHAIN_NETWORK=testnet). GITHUB_CLIENT_ID is the client id of the GitHub
OAuth app people sign in with through brainchain-mcp login, with device flow on; it needs no secret. With both set, --serve
also answers GET /free, GET /free/me and POST /free/grade, and pays for the first ${FREE.perAccount} grades of each GitHub
account older than ${FREE.minAccountDays} days, at most ${FREE.perDay} a day and ${FREE.total} in all. BRAINCHAIN_FREE_DAY_CAPS sets
other caps for listed UTC days, such as 2026-11-30=200,2026-12-01=200, and BRAINCHAIN_FREE_TOTAL replaces the ${FREE.total}.
GITHUB_CLIENT_ID alone also turns on GET /claims and POST /claims: bounty claims for Lean proofs on the board
BRAINCHAIN_PROBLEMS_URL names (default BrainChain's), checked against GitHub and kept in claims/claims.json in the state.
With claims on, --serve also answers GET /problems/live: the board's live figures, from that board and from Left to Solve,
which it reads once a minute for the agents at work and every 20 seconds for one Lean problem's steps. BRAINCHAIN_BEAT_KEY,
32 characters or more, turns on POST /problems/beat, where BrainChain's own solvers, sending it as a Bearer token, say
they are at work on a problem; each counts for 15 minutes after its last beat.`;

/** The relay Discord deliveries go through, from BRAINCHAIN_WATCH_DISCORD_RELAY and its key, or none. */
export function discordRelay(env: Record<string, string | undefined>): Relay | undefined {
  const given = env.BRAINCHAIN_WATCH_DISCORD_RELAY?.trim();
  if (!given) return undefined;
  const key = env.BRAINCHAIN_WATCH_DISCORD_RELAY_KEY?.trim() ?? "";
  if (key.length < 32) throw new Error("BRAINCHAIN_WATCH_DISCORD_RELAY_KEY must hold the relay's key, 32 characters or more, when BRAINCHAIN_WATCH_DISCORD_RELAY is set.");
  return { url: webhookUrl(given), key };
}

/** An argument the command cannot take: the usage goes out with it. */
export class UsageError extends Error {}

export interface WatchArgs {
  state?: string;
  serve?: { host: string; port: number };
  print: boolean;
  trustProxy: boolean;
}

/** The command's arguments, checked; throws what is wrong. */
export function watchArgs(argv: readonly string[]): WatchArgs {
  const args: WatchArgs = { print: false, trustProxy: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--print") args.print = true;
    else if (arg === "--trust-proxy") args.trustProxy = true;
    else if (arg === "--state") {
      const dir = argv[++i];
      if (!dir) throw new UsageError("--state needs a folder.");
      args.state = dir;
    } else if (arg === "--serve") {
      const given = argv[++i] ?? "";
      const [, host = "127.0.0.1", port] = /^(?:([\w.-]+|\[[0-9a-fA-F:]+\]):)?(\d{1,5})$/.exec(given) ?? [];
      if (!port || Number(port) < 1 || Number(port) > 65_535) throw new UsageError("--serve needs a port, such as 8787, or a host and a port, such as 0.0.0.0:8787.");
      args.serve = { host: host.replace(/^\[|\]$/g, ""), port: Number(port) };
    } else throw new UsageError(`Unknown argument ${arg}.`);
  }
  return args;
}

export const GITHUB_EVERY = { withToken: 60_000, withoutToken: 10 * 60_000 };
/** How often each GitHub source is read: about once a minute with a token, every ten minutes without one. */
export const githubEvery = (token: boolean) => (token ? GITHUB_EVERY.withToken : GITHUB_EVERY.withoutToken);
/** How many requests an hour the watcher allows itself: GitHub's API with and without a key, and each Robinhood Chain endpoint. */
export const ALLOWANCES = { githubWithToken: 4_000, githubWithoutToken: 50, publicChain: 4_000, privateChain: 20_000, poolFill: 20_000 };

/**
 * Reads GitHub with the token in GITHUB_TOKEN_FILE's file or in GITHUB_TOKEN, checked as the MCP server checks it, and says
 * what is wrong with one it cannot use. Neither value is ever part of a message.
 */
export function githubToken(env: Record<string, string | undefined>): { token: boolean; note?: string } {
  const file = env.GITHUB_TOKEN_FILE?.trim();
  if (file && !existsSync(expandHome(file))) {
    useGitHubToken(undefined);
    return { token: false, note: "GITHUB_TOKEN_FILE names a file that is not there yet, so GitHub is read without a key until the watcher restarts with it." };
  }
  const problem = useGitHubToken(file ? readFileSync(expandHome(file), "utf8").trim() : env.GITHUB_TOKEN?.trim());
  return { token: hasGitHubToken(), ...(problem ? { note: problem.replace("Fix it in this server's environment and restart the server.", "Fix it and restart the watcher.") } : {}) };
}

/**
 * The last resort, behind the reads that each catch their own failures. A rejection nobody waited for leaves nothing half
 * done, so it is logged in one line and the watcher keeps serving. An exception thrown out of the event loop can, so it
 * stops the watcher, logged the same way. Either line goes through `say`, which keeps a node's address out of the log;
 * Node's own report would print the error whole, the URL it was sent to included.
 */
export function guardProcess(say: (line: string) => void, target: Pick<NodeJS.Process, "on" | "exit"> = process): void {
  const frames = (error: unknown) => (error instanceof Error ? (error.stack ?? "").split("\n").filter((line) => line.trimStart().startsWith("at ")).slice(0, 4).map((line) => line.trim()).join(" ") : "");
  target.on("unhandledRejection", (reason: unknown) => say(`A read failed with nothing waiting for it; the watcher goes on. ${describe(reason)} ${frames(reason)}`.trim()));
  target.on("uncaughtException", (error: unknown) => {
    say(`Stopping on an error nothing caught: ${describe(error)} ${frames(error)}`.trim());
    target.exit(1);
  });
}

export async function runWatch(argv: readonly string[], env: Record<string, string | undefined>, version: string): Promise<void> {
  const args = watchArgs(argv);
  const dir = expandHome(args.state ?? join(env.BRAINCHAIN_STATE_DIR?.trim() || "~/.brainchain", "watch"));
  const wallets = [...MARKET_MAKERS, ...configuredMakers(env.BRAINCHAIN_MAKER_WALLETS)];
  const { token, note } = githubToken(env);
  const rpcs = rpcSetting(env[RPC_SETTING]);
  const rpc = rpcs.length > 0;
  const redact = redactor(rpcs);
  const say = (line: string) => console.error(`${new Date().toISOString()} ${redact(line)}`);
  guardProcess(say);

  const release = lockStateDir(dir);
  const log = new EventLog(dir, { say });
  const state = new StateFile(dir);
  const requests = new Requests({
    validators: state.state.validators,
    allowances: [
      { hosts: ["api.github.com"], perHour: token ? ALLOWANCES.githubWithToken : ALLOWANCES.githubWithoutToken },
      { hosts: [new URL(ROBINHOOD_RPC).host], perHour: ALLOWANCES.publicChain },
      ...rpcs.map((url) => ({ hosts: [url.host], perHour: ALLOWANCES.privateChain })),
      ...VENUE_HOSTS.map((host) => ({ hosts: [host], perHour: VENUE_PER_HOUR })),
    ],
  });
  const github = githubEvery(token);
  const reader = chainReader(requests, rpcs);
  const kept = chainKept();
  // Every pool on the chain, so a token's pools are a lookup. It is filled from the private endpoint alone, on an allowance
  // of its own so the fill never holds back the polls, and then kept current by the chain poll.
  const poolIndex = new PoolIndex(dir, say);
  const fillRequests = new Requests({ allowances: rpcs.map((url) => ({ hosts: [url.host], perHour: ALLOWANCES.poolFill })) });
  const eth: EthKept = {};
  // Each token's pool index and creation block are kept on disk, so a restart does not search its history again.
  const worthFile = join(dir, "worth.json");
  const worthKept = loadWorth(worthFile);
  // The hosted watcher's address is shared, and the public endpoint often turns it away: a long search it refuses is
  // answered from state instead, and tried again next time.
  const capKept: CapKept = { starts: new Map(), pools: new Map(), swaps: new Map(), changes: new Map(), supply: new Map(), times: new Map(), index: worthKept.index, byState: true };
  let saving: ReturnType<typeof setTimeout> | undefined;
  const keepWorth = () => {
    saving ??= setTimeout(() => {
      saving = undefined;
      try {
        saveWorth(worthFile, worthKept);
      } catch (error) {
        say(`the pool index could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, 5_000);
  };
  const lists = bitGoLists(requests);
  // Where each token's contract was created, so the search for its pools starts there and not at the chain's first block.
  const createdBlock = createdBlocks(reader, worthKept.created);

  let watchedAt = -1;
  let watched = new Set<string>();
  const tracked = () => {
    if (log.size !== watchedAt) {
      watched = new Set(log.allHeads().flatMap((event) => (event.kind !== "pool.created" && event.token.address ? [event.token.address.toLowerCase()] : [])));
      watchedAt = log.size;
    }
    return watched;
  };

  // Every symbol the sitemap has given a page, for the names on those pages.
  let pagedAt = -1;
  let paged: string[] = [];
  const pageSymbols = () => {
    if (log.size !== pagedAt) {
      paged = [...new Set(log.allHeads().flatMap((event) => (event.kind === "robinhood.page_added" && event.token.symbol ? [event.token.symbol.toUpperCase()] : [])))];
      pagedAt = log.size;
    }
    return paged;
  };

  const universe = universeFrom(log);
  const pollers: Poller[] = [
    // With a private endpoint the chain is read every 10 s, so an event is out within about 20 s of its block.
    chainPoller({ reader, wallets, watched: tracked, firsts: chainFirsts(reader, kept), kept: kept.queued, ...(rpc ? { interval: 10_000 } : {}), onPools: (from, to, pools) => poolIndex.addLive(from, to, pools) }),
    bitGoPullRequests(requests, lists, github),
    bitGoMerges(requests, lists, github),
    bitGoReleases(requests, lists),
    listPullRequests(requests, TRUST_WALLET, github),
    listMerges(requests, TRUST_WALLET, github),
    listPullRequests(requests, METAMASK, github),
    listMerges(requests, METAMASK, github),
    robinhoodPairs(requests),
    robinhoodPages(requests),
    robinhoodNames(pageSymbols, requests.fetchFor("robinhood-names")),
    kucoin(requests),
    gate(requests),
    lifi(requests),
    coingecko(requests),
    // The exchanges' own market lists and announcements, matched to the tokens the log knows.
    ...VENUE_LISTS.map((list) => marketPoller(requests, list, universe)),
    ...NOTICE_SOURCES.map((source) => noticePoller(requests, source, universe)),
  ];
  // The timeline takes only Trust Wallet's and MetaMask's dates from the sightings, so the context reads their files and no
  // other list: Bitstamp's robots.txt closes its API to a watcher, and the exchanges' lists are megabytes each.
  const allSightings = sightingsReader(requests.fetchFor("context"));
  const GITHUB_HOSTS = new Set(["raw.githubusercontent.com", "github.com", "api.github.com"]);
  const sightings: typeof allSightings = { get: (source) => (GITHUB_HOSTS.has(new URL(source.url).host) ? allSightings.get(source) : Promise.reject(new Error("Not read by the watcher."))) };
  // How often each kind of step was followed by a listing, from the newest published dataset. A dataset that cannot be
  // read leaves the counts out and is not asked for again for half an hour.
  let datasets: DatasetReader | undefined;
  try {
    datasets = datasetReader(env.BRAINCHAIN_DATASET);
  } catch (error) {
    say(`The counts are left out of the events: ${error instanceof Error ? error.message : String(error)}`);
  }
  let unreadSince = 0;
  const counts = async (kind: WatchEvent["kind"]) => {
    if (!datasets || Date.now() - unreadSince < MANIFEST_MS) return undefined;
    try {
      return countsFor(await datasets.load(), kind);
    } catch (error) {
      unreadSince = Date.now();
      say(`The dataset could not be read, so the counts are left out of the events for half an hour: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  };
  const context = eventContext({
    log,
    wallets,
    counts,
    times: new Map(),
    readers: {
      chain: chainTurn(reader),
      readiness: readinessIn,
      approvals: (chain, address, followed, newest) => firstApprovals(chain, address, followed, kept, newest),
      queued: (chain, address, followed, newest) => Promise.all(followed.map((maker) => firstQueued(chain, maker, address, newest, kept.queued))),
      sightings: (address) => tokenSightings(sightings, address),
      // The steps up to the dataset's head come from it, so the context reads the chain only after.
      ...(datasets ? { dataset: () => datasets!.load() } : {}),
    },
    // Off the delivery path, the slow parts get longer: what is not ready by the first deadline follows as an update.
    ms: 150_000,
    // The public endpoint turns the hosted address away for minutes at a time; an older token's worth waits that out.
    patience: 12 * 60_000,
    worth: async (address) => {
      if (poolIndex.ready) {
        try {
          return await indexedWorth(reader, address, poolIndex, eth);
        } catch (error) {
          // An answer about the token stands; a read that failed is tried the long way, which ends at the public endpoint.
          if (error instanceof ChainError) throw error;
        }
      }
      try {
        return worthOf(await marketCap(reader, address, capKept, new Date(), undefined, await createdBlock(address)));
      } finally {
        keepWorth();
      }
    },
    say: (line) => say(line),
  });

  const relay = discordRelay(env);
  const deliveries = new Deliveries({ dir, log, post: relay ? relayed(pinnedPost(), relay) : pinnedPost(), check: async (url) => void (await publicTarget(url.hostname)), say });
  const adminToken = env.BRAINCHAIN_WATCH_ADMIN_TOKEN?.trim() || undefined;
  if (adminToken && !/^[\w-]{32,100}$/.test(adminToken)) throw new Error("BRAINCHAIN_WATCH_ADMIN_TOKEN must be 32 to 100 letters, digits, - or _.");
  const names = () => (state.source("robinhood-names") as NamesState).names ?? {};
  // The address /mcp's replies give for this watcher; without one they give its loopback address.
  let publicUrl: URL | undefined;
  try {
    publicUrl = env.BRAINCHAIN_WATCH_URL?.trim() ? watchUrl(env.BRAINCHAIN_WATCH_URL) : undefined;
  } catch (error) {
    say(`BRAINCHAIN_WATCH_URL is not used: ${(error as Error).message}`);
  }
  // A free-checks setting the watcher cannot use turns the free checks off, and the watcher runs on without them.
  let sponsor: Sponsor | undefined;
  try {
    sponsor = args.serve ? sponsorFrom(env, join(dir, "free"), { say }) : undefined;
  } catch (error) {
    say(`Free checks are off: ${(error as Error).message}`);
  }
  let claims: Claims | undefined;
  try {
    claims = args.serve ? claimsFrom(env, join(dir, "claims"), { say }) : undefined;
  } catch (error) {
    say(`Claims are off: ${(error as Error).message}`);
  }
  // The board's live figures come with the claims, from the same board.
  let problems: ProblemsLive | undefined;
  if (claims) {
    try {
      const beatKey = beatKeyFrom(env);
      problems = createProblemsLive({ dir: join(dir, "problems"), problemsUrl: boardUrlFrom(env).href, ...(beatKey ? { beatKey } : {}), say });
      say(`The problem board's live figures are on${beatKey ? ", with beats from BrainChain's own solvers" : "; beats are off without BRAINCHAIN_BEAT_KEY"}.`);
    } catch (error) {
      say(`The problem board's live figures are off: ${(error as Error).message}`);
    }
  }
  const calls = new CallIndex({ dir, ...(env.BRAINCHAIN_WATCH_BRAIN ? { brain: env.BRAINCHAIN_WATCH_BRAIN } : {}), say, ...(problems ? { answers: problems } : {}) });
  const served = args.serve ? serveEvents({ log, ...(rpc ? { pools: poolIndex } : {}), names, health: () => health(), adminToken, deliveries, calls, ...(sponsor ? { sponsor } : {}), ...(claims ? { claims } : {}), ...(problems ? { problems } : {}), mcp: hostedMcp(version, publicUrl ? { publicUrl } : {}), trustProxy: args.trustProxy }) : undefined;
  let ticking = false;
  const deliver = () => {
    if (ticking) return;
    ticking = true;
    setImmediate(() => {
      ticking = false;
      void deliveries.tick();
    });
  };
  const watcher = new Watcher({
    log,
    state,
    pollers,
    context,
    say,
    redact,
    onEvent: (event: WatchEvent) => {
      if (args.print) process.stdout.write(`${JSON.stringify(event)}\n`);
      served?.publish([event]);
      deliver();
    },
    onUpdate: (event: WatchEvent, first: Record<string, unknown>) => {
      if (args.print) process.stdout.write(`${JSON.stringify({ type: "update", id: event.id, context: event.context })}\n`);
      served?.update(event);
      deliveries.update(event, first);
      deliver();
    },
  });

  say(`brainchain-mcp ${version} watch: state in ${dir}, ${log.size} events in the log (${log.baselineSize} from the baseline), ${deliveries.active} watches.`);
  if (note) say(note);
  say(
    token
      ? "GitHub is read with a token: each GitHub source about once a minute, with ETags, so an unchanged answer costs nothing."
      : "No GitHub token is set, so GitHub is read without a key: each GitHub source every 10 minutes, to stay inside the 60 requests an hour GitHub allows one IP address. Set GITHUB_TOKEN or GITHUB_TOKEN_FILE to read it about once a minute.",
  );
  say(rpc ? `Robinhood Chain is read through ${hostsOf(rpcs)} from ${RPC_SETTING}, in that order, with the public endpoint as the fallback.` : "Robinhood Chain is read through its public endpoint.");
  if (relay) say(`Discord deliveries go through the relay at ${relay.url.hostname}.`);
  const pending = pollers.filter(({ name }) => state.source(name).baselined !== true).map(({ name }) => name);
  if (pending.length) say(`Recording the baseline for ${pending.join(", ")}: what is public now is kept and none of it is reported as new.`);

  const startedAt = new Date().toISOString();
  let stopping = false;
  const health = () => {
    const stats = requests.stats();
    const sources = Object.fromEntries([...watcher.status].map(([name, status]) => [name, { ...status, requests: stats[name] ?? { lastHour: 0, total: 0, notModified: 0 } }]));
    const chain = state.source("chain") as { block?: number; startBlock?: number };
    const waiting = Object.fromEntries(Object.entries(requests.waiting()).map(([host, wait]) => [redact(host), { ...wait, message: redact(wait.message) }]));
    return {
      ok: [...watcher.status.values()].every(({ failures }) => failures < 3),
      version,
      startedAt,
      readAt: new Date().toISOString(),
      events: { total: log.size, baseline: log.baselineSize, lastId: log.lastId, published: log.publishedThrough },
      chain: { block: chain.block ?? null, startBlock: chain.startBlock ?? null, rpc: rpc ? `${hostsOf(rpcs)}, then the public endpoint` : "public endpoint" },
      pools: poolIndex.status(),
      memoryMb: Math.round(process.memoryUsage().rss / 2 ** 20),
      github: { token, ...(requests.github ? { limit: requests.github.limit, remaining: requests.github.remaining, reset: new Date(requests.github.reset).toISOString() } : {}) },
      watches: deliveries.active,
      deliveries: deliveries.report(),
      calls: calls.status(),
      ...(problems ? { problems: problems.status() } : {}),
      waiting,
      sources,
      requests: stats,
    };
  };
  if (served && args.serve) {
    const { host, port } = args.serve;
    await new Promise<void>((resolve, reject) => {
      served.server.once("error", reject);
      served.server.listen(port, host, () => resolve());
    });
    say(`Serving the events on http://${host.includes(":") ? `[${host}]` : host}:${port}.`);
  }
  watcher.start();
  deliveries.start();
  calls.start();
  problems?.start();
  if (rpc) poolIndex.fill(privateReader(fillRequests.fetchFor("pools"), rpcs)).catch((error: unknown) => say(`pool index: the fill stopped and starts again with the watcher: ${describe(error)}`));
  else say("No private RPC is set, so the pool index is not filled and each token's pools are searched for as they are needed.");

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    const stoppedAt = Date.now();
    say("Stopping: finishing the reads in progress and saving the state.");
    served?.close();
    deliveries.stop();
    calls.stop();
    problems?.stop();
    await watcher.stop();
    clearTimeout(saving);
    poolIndex.close();
    try {
      saveWorth(worthFile, worthKept);
    } catch {
      // A pool index that could not be saved is searched again after the restart.
    }
    log.close();
    release();
    say(`Stopped in ${((Date.now() - stoppedAt) / 1000).toFixed(1)} s with the state saved.`);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
