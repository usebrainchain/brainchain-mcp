// `brainchain-mcp spending`: what a wallet paid BrainChain, read from the payment chains, against what its agent recorded.
import { BaseError, createPublicClient, formatUnits as fromUnits, getAddress, http, HttpRequestError, isAddress, isAddressEqual, RpcRequestError, type Address, type PublicClient } from "viem";

import { DECIMALS, formatUnits, REPOST_AFTER_MINUTES, resolveConfig, type Config } from "./config.js";
import { paced, RETRY_MS, transferEvent } from "./history.js";
import { printable } from "./orders.js";
import { brief } from "./payments.js";
import { recordPath, savedPayments, type Paid, type Saved } from "./record.js";
import { payerAccount } from "./server.js";
import { initWallet } from "./init.js";

export const SPENDING_USAGE = `Usage: brainchain-mcp spending [<wallet>] [--days <n>]

Reads every payment a wallet made to BrainChain on Base and Robinhood Chain, and compares them with the payments the agent
on this machine recorded. A payment the agent did not record is listed first. It pays nothing, asks BrainChain nothing and,
given the wallet's address, needs no key.

  <wallet>    The paying wallet's address (default: the wallet the server pays from).
  --days <n>  How many days back to read, from 1 to 90 (default 7). A month can take a minute or two. The public endpoint for
              Base serves about 30 days; set BRAINCHAIN_PAYMENT_RPC to an endpoint of your own to read further.

Exits 0 when every payment is on record, 1 when one is not, and 2 when a chain or the record could not be read in full.
`;

export class SpendingUsageError extends Error {}

const DAY_MS = 24 * 60 * 60_000;
/**
 * What each public endpoint takes: the blocks one search covers at first, how many searches go out together, and how many
 * small reads share a request. Robinhood Chain's counts every read in a request, and turns away about 25 in a burst.
 */
const PACE = { robinhood: { span: 10_000_000n, atOnce: 1, batch: 5 }, base: { span: 50_000n, atOnce: 4, batch: 20 } };
/** Between requests to Robinhood Chain's endpoint. */
const GAP_MS = 350;
/** An endpoint that serves less than this at a time would take thousands of requests a day of history. */
const MIN_SPAN = 2_000n;
/** Base's own public endpoint takes payments' reads and refuses searches for logs. */
const LOGS_RPC: Record<string, string> = { "eip155:8453": "https://base-rpc.publicnode.com", "eip155:84532": "https://base-sepolia-rpc.publicnode.com" };
/** The newest blocks are left out: endpoints behind one address do not all have them yet. */
const LAG = 25n;
const OVERRIDES = ["BRAINCHAIN_PAYMENT_NETWORK", "BRAINCHAIN_PAYMENT_ASSET", "BRAINCHAIN_PAYMENT_RPC"];

export interface Payment {
  at: number;
  amount: bigint;
  tx: string;
  input: string;
}

export interface Read {
  payments: Payment[];
  /** What BrainChain's payment address sent back to the wallet. */
  returned: bigint;
}

type Reader = Pick<PublicClient, "getBlock" | "getBlockNumber" | "getTransaction">;
interface Readers {
  reader: Reader;
  /** Log searches go out one to a request: Base's endpoint answers several in one request far more slowly. */
  searcher: Pick<PublicClient, "getLogs">;
}
type Env = Record<string, string | undefined>;

export function parseArgs(args: readonly string[]): { wallet?: Address; days: number } {
  let wallet: Address | undefined;
  let days: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--days" && days === undefined) {
      const value = args[++i] ?? "";
      if (!/^\d{1,2}$/.test(value) || Number(value) < 1 || Number(value) > 90) throw new SpendingUsageError("--days takes a whole number from 1 to 90.");
      days = Number(value);
    } else if (!wallet && isAddress(arg, { strict: false })) wallet = getAddress(arg.toLowerCase());
    else throw new SpendingUsageError(`Unexpected argument ${arg}: spending takes one wallet address and --days.`);
  }
  return { ...(wallet ? { wallet } : {}), days: days ?? 7 };
}

/** The endpoint refused how much was asked for at once, rather than how often. */
function tooWide(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  const answered = error.walk((cause) => cause instanceof RpcRequestError || cause instanceof HttpRequestError) as RpcRequestError | HttpRequestError | null;
  return answered !== null && (answered as { status?: number }).status !== 429 && /range|too many|exceeds limit|more than|timed out/i.test(answered.details);
}

/** Reads a range `atOnce` spans at a time, in smaller ones when the endpoint asks for that. */
async function eachSpan<L>(read: (from: bigint, to: bigint) => Promise<L[]>, from: bigint, to: bigint, span: bigint, atOnce: number): Promise<L[]> {
  const found: L[] = [];
  for (let low = from; low <= to; ) {
    const starts = Array.from({ length: atOnce }, (_, i) => low + BigInt(i) * span).filter((start) => start <= to);
    try {
      const logs = await Promise.all(starts.map((start) => read(start, start + span - 1n < to ? start + span - 1n : to)));
      found.push(...logs.flat());
      low += BigInt(atOnce) * span;
    } catch (error) {
      if (!tooWide(error) || span / 2n < MIN_SPAN) throw error;
      span /= 2n;
    }
  }
  return found;
}

/**
 * A block made at or a little before `time`, found from the newest one backwards: an endpoint without the whole chain
 * refuses a block from before its history, so the search must not start at the first.
 */
async function blockBefore(reader: Reader, time: number, newest: bigint): Promise<bigint> {
  const stamp = async (block: bigint) => Number((await reader.getBlock({ blockNumber: block })).timestamp) * 1000;
  const newestAt = await stamp(newest);
  let near = newest > 10_000n ? newest - 10_000n : 0n;
  let nearAt = await stamp(near);
  for (let tries = 0; tries < 20 && near > 0n; tries++) {
    if (nearAt <= time && time - nearAt < DAY_MS / 24) return near;
    const pace = Math.max(newestAt - nearAt, 1) / Number(newest - near);
    const back = BigInt(Math.ceil((newestAt - time + DAY_MS / 96) / pace));
    near = back < newest ? newest - back : 0n;
    nearAt = await stamp(near);
  }
  if (near > 0n && nearAt > time) throw new Error(`No block from ${new Date(time).toISOString()} was found.`);
  return near;
}

async function readChain({ reader, searcher }: Readers, config: Config, wallet: Address, since: number): Promise<Read> {
  const newest = (await reader.getBlockNumber()) - LAG;
  const from = await blockBefore(reader, since, newest);
  // Each way is searched by itself: Robinhood Chain's endpoint takes a hundredth of the blocks for a filter with a choice in it.
  const transfers = (args: { from: Address; to: Address }) =>
    eachSpan((low, high) => searcher.getLogs({ address: config.asset, event: transferEvent, args, fromBlock: low, toBlock: high, strict: true }), from, newest, PACE[config.payOn].span, PACE[config.payOn].atOnce);
  const logs = [...(await transfers({ from: wallet, to: config.payTo })), ...(await transfers({ from: config.payTo, to: wallet }))];
  const dated = await Promise.all(
    logs.map(async (log) => {
      const out = isAddressEqual(log.args.from, wallet);
      const [block, tx] = await Promise.all([reader.getBlock({ blockNumber: log.blockNumber }), out ? reader.getTransaction({ hash: log.transactionHash }) : undefined]);
      return { at: Number(block.timestamp) * 1000, amount: log.args.value, tx: log.transactionHash, input: tx?.input ?? "", out };
    }),
  );
  const inTime = dated.filter(({ at, amount }) => at >= since && amount > 0n);
  return { payments: inTime.filter(({ out }) => out), returned: inTime.reduce((sum, { out, amount }) => (out ? sum : sum + amount), 0n) };
}

/** Each transfer beside the record of the payment it took; a record explains one transfer at most. */
export function match(payments: readonly Payment[], records: readonly Paid[]): [Payment, Paid | undefined][] {
  const left = new Set(records);
  return payments.map((payment) => {
    const paid = [...left].find(({ nonce, amount }) => BigInt(amount) === payment.amount && payment.input.toLowerCase().includes(nonce.slice(2)));
    if (paid) left.delete(paid);
    return [payment, paid];
  });
}

/** The environment for each chain a wallet can pay on, the server's own first. An override names one chain's own, so it stays with the chain the server pays on. */
export function bothChains(env: Env): [Env, Env] {
  const other = resolveConfig(env).payOn === "base" ? "robinhood" : "base";
  const rest = Object.fromEntries(Object.entries(env).filter(([name]) => !OVERRIDES.includes(name)));
  return [env, { ...rest, BRAINCHAIN_PAY_ON: other }];
}

function chains(env: Env): Config[] {
  return bothChains(env).map((one) => {
    const config = resolveConfig(one);
    return { ...config, rpc: one.BRAINCHAIN_PAYMENT_RPC?.trim() ? config.rpc : (LOGS_RPC[config.network] ?? config.rpc) };
  });
}

export const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
export const minute = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
export const KIND = { task: "Task", grade: "Grade", exam: "Exam sitting" };

export interface SpendingOptions {
  env: Env;
  log: (line: string) => void;
  fetch?: typeof fetch;
  now?: number;
  gapMs?: number;
  retryMs?: number;
}

/** What the wallet paid BrainChain on each chain since then, or in a few words why a chain could not be read. */
export async function readPayments(wallet: Address, since: number, { env, fetch: fetchImpl = fetch, gapMs = GAP_MS, retryMs = RETRY_MS }: Pick<SpendingOptions, "env" | "fetch" | "gapMs" | "retryMs">): Promise<{ config: Config; read: Read | string }[]> {
  return Promise.all(
    chains(env).map(async (config) => {
      const fetchFn = config.payOn === "robinhood" ? paced(fetchImpl, gapMs) : fetchImpl;
      const client = (batch: false | { batchSize: number }) => createPublicClient({ transport: http(config.rpc, { batch, fetchFn, retryCount: 4, retryDelay: retryMs, timeout: 15_000 }) });
      const read = await readChain({ reader: client({ batchSize: PACE[config.payOn].batch }), searcher: client(false) }, config, wallet, since).catch((error: unknown) => brief(error));
      return { config, read };
    }),
  );
}

/** Said of a chain that could not be read. */
export const unreadLine = ({ chain, payOn }: Config, why: string) => `${chain}: could not be read. ${printable(why)} Ask for fewer days, or set BRAINCHAIN_PAY_ON=${payOn} and BRAINCHAIN_PAYMENT_RPC to an endpoint of your own.`;

export async function runSpending(args: readonly string[], { env, log, now = Date.now(), ...options }: SpendingOptions): Promise<number> {
  const { wallet: given, days } = parseArgs(args);
  const wallet = given ?? payerAccount(initWallet(env)).address;
  const since = now - days * DAY_MS;
  const path = recordPath(resolveConfig(env), wallet);
  const saved: Saved = (await savedPayments(path)) ?? { payments: [], damaged: 0 };

  log(`${wallet}, payments to BrainChain since ${minute(since)}`);
  const reads = await readPayments(wallet, since, { env, ...options });

  let unread = saved.damaged > 0;
  let missing = 0;
  const unused: Paid[] = [];
  for (const { config, read } of reads) {
    log("");
    if (typeof read === "string") {
      unread = true;
      log(unreadLine(config, read));
      continue;
    }
    const records = saved.payments.filter(({ network }) => network === config.network);
    const rows = match(read.payments, records);
    const unknown = rows.filter(([, paid]) => !paid);
    missing += unknown.length;
    const used = new Set(rows.map(([, paid]) => paid));
    // A payment signed just now may still be taken.
    unused.push(...records.filter((paid) => !used.has(paid) && paid.at >= since && now - paid.at > REPOST_AFTER_MINUTES * 60_000));
    const total = read.payments.reduce((sum, { amount }) => sum + amount, 0n);
    const back = read.returned > 0n ? `, ${formatUnits(read.returned)} sent back` : "";
    log(`${config.chain}: ${read.payments.length === 0 ? "no payments" : `${count(read.payments.length, "payment")}, ${formatUnits(total)} ${config.token}, ${unknown.length === 0 ? "all on record" : `${unknown.length} not on record`}`}${back}.`);
    for (const [{ at, amount, tx }, paid] of [...unknown, ...rows.filter(([, one]) => one)]) {
      const what = paid ? `${KIND[paid.kind]}: ${printable(paid.title) || paid.id}` : "NOT ON RECORD";
      log(`  ${minute(at)}  ${fromUnits(amount, DECIMALS)} ${config.token}  ${what}`);
      log(`    ${tx}`);
    }
  }

  log("");
  const first = saved.payments.reduce((earliest, { at }) => Math.min(earliest, at), Infinity);
  if (saved.damaged > 0) log(`${count(saved.damaged, "line")} of the record at ${path} could not be read.`);
  if (saved.payments.length === 0) log(`There is no record of payments at ${path}. Run this on the machine the agent pays from, with its BRAINCHAIN_STATE_DIR if it sets one.`);
  else if (first > since) log(`The record at ${path} starts ${minute(first)}, so an earlier payment is not on it.`);
  if (unused.length > 0) log(`${count(unused.length, "recorded payment")} had no transfer in this period.`);
  log("The transfers come from the chains and the names from the agent's own record. A payment by another program or machine that uses the same wallet is not on it.");
  return missing > 0 ? 1 : unread ? 2 : 0;
}
