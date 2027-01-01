// Whether a payment request names a wallet BrainChain takes payment on, asked of two places: the DNS records of its own
// domain, and the list its service signs. Someone who controls only the service can change the request and not the domain.
import { Resolver } from "node:dns/promises";

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { createPublicClient, defineChain, http, isAddressEqual, parseAbi, recoverMessageAddress, type Address, type Hex } from "viem";

import { resolveConfig, type Config } from "./config.js";
import { brief, jsonObject, paidOn } from "./payments.js";

export const CHECK_PAYEE_NAME = "brainchain_check_payee";
export const MAX_REQUEST = 65_536;
const MAX_OFFERS = 20;
const LABEL = "_x402-payto";
const VERSION = "x402payto1";
const LIST_PREFIX = "BrainChain network manifest\n";
/** The service signs a new list every minute and a reader may keep one for ten, so an older one was kept back. */
const LIST_AGE_MS = 24 * 3_600_000;
const KEEP_MS = 5 * 60_000;
const READ_MS = 5_000;
const ZONE = "usebrainchain.com";
const HOST = { mainnet: `brain.${ZONE}`, testnet: `brain.testnet.${ZONE}` } as const;
/** The DecisionLog of set 3.7.0, whose brain() signs the mainnet list. config.ts still names the set before it, which has another key. */
const LIST_LOG: Partial<Record<Config["name"], Address>> = { mainnet: "0x664C6B5fD144b3f6FAEaF3a8e61187382Dcf6193" };

const NAMESPACE = /^[-a-z0-9]{3,8}$/;
const NETWORK = /^([-a-z0-9]{3,8}):[-_a-zA-Z0-9]{1,32}$/;
const ADDRESS = /^[a-zA-Z0-9]{20,100}$/;
const EVM = /^0x[0-9a-fA-F]{40}$/;

export interface Payee {
  network: string;
  payTo: string;
}
/** A wallet the domain names: on one network, or on every network of a family when the record gives none. */
export interface DnsPayee {
  payTo: string;
  network?: string;
  family?: string;
}
export type Said = "match" | "mismatch" | "not published" | "not read";
export interface Checked extends Payee {
  answer: Said;
  dns: Said;
  signedList: Said;
}
export interface PayeeCheck {
  answer: Said;
  checked: Checked[];
  /** Why a source could not be read, when one could not. */
  problems?: string[];
  next: string;
}

/** A name's TXT records, each in the pieces DNS carries it in. */
export type ReadTxt = (name: string) => Promise<string[][]>;

/** Each server on the system's list has its own timeout, so the whole question gets one too. */
const systemTxt: ReadTxt = async (name) => {
  const resolver = new Resolver({ timeout: 2_000, tries: 2 });
  const timer = setTimeout(() => resolver.cancel(), READ_MS);
  return resolver.resolveTxt(name).finally(() => clearTimeout(timer));
};

/** One TXT record: undefined when it is for something else, "malformed" when it is a payment record that cannot be read. */
export function parseRecord(text: string): DnsPayee | "malformed" | undefined {
  const fields = new Map<string, string>();
  let twice = false;
  for (const part of text.split(";")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    const key = part.slice(0, at).trim().toLowerCase();
    if (fields.has(key)) twice = true;
    else fields.set(key, part.slice(at + 1).trim());
  }
  if (fields.get("v") !== VERSION) return undefined;
  const [payTo = "", network, named] = [fields.get("a"), fields.get("c"), fields.get("n")];
  const scope = network === undefined ? undefined : NETWORK.exec(network)?.[1];
  if (twice || !ADDRESS.test(payTo) || (network !== undefined && !scope) || (named !== undefined && !NAMESPACE.test(named)) || (scope && named && scope !== named)) return "malformed";
  const family = scope ?? named ?? (EVM.test(payTo) ? "eip155" : undefined);
  if (family === "eip155" && !EVM.test(payTo)) return "malformed";
  return { payTo, ...(network ? { network } : {}), ...(family ? { family } : {}) };
}

const same = (a: string, b: string) => (EVM.test(a) && EVM.test(b) ? a.toLowerCase() === b.toLowerCase() : a === b);
const judge = (named: { payTo: string }[], payTo: string): Said => (named.length === 0 ? "not published" : named.some((one) => same(one.payTo, payTo)) ? "match" : "mismatch");

/** A record for one network says nothing about another, so an offer there is not published rather than wrong. */
export function inDns(records: DnsPayee[], { network, payTo }: Payee): Said {
  const family = network.split(":")[0];
  return judge(records.filter((one) => (one.network ? one.network === network : one.family === undefined || one.family === family)), payTo);
}

const inList = (payees: Payee[], { network, payTo }: Payee) => judge(payees.filter((one) => one.network === network), payTo);

/** The offers in an x402 payment request, as its header carries them or as JSON. */
export function offersIn(request: string): Payee[] {
  const text = request.trim().replace(/^payment-required:\s*/i, "");
  let accepts: unknown;
  try {
    accepts = (JSON.parse(text.startsWith("{") ? text : Buffer.from(text, "base64").toString("utf8")) as { accepts?: unknown } | null)?.accepts;
  } catch {
    throw new Error("The payment request could not be read. Pass the PAYMENT-REQUIRED header's value, or the same request as JSON.");
  }
  if (!Array.isArray(accepts) || accepts.length === 0) throw new Error("The payment request offers no way to pay: it has no `accepts` list.");
  if (accepts.length > MAX_OFFERS) throw new Error(`The payment request has ${accepts.length} offers, and this check reads at most ${MAX_OFFERS}.`);
  const offers = accepts.map((offer) => payeeOf((offer as Partial<Payee> | null)?.network, (offer as Partial<Payee> | null)?.payTo));
  return offers.filter((offer, i) => offers.findIndex((other) => other.network === offer.network && same(other.payTo, offer.payTo)) === i);
}

export function payeeOf(network: unknown, payTo: unknown): Payee {
  if (typeof network !== "string" || !NETWORK.test(network)) throw new Error("A network must look like eip155:8453 or solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp.");
  if (typeof payTo !== "string" || !ADDRESS.test(payTo) || (network.startsWith("eip155:") && !EVM.test(payTo))) throw new Error(`The wallet to pay on ${network} is not an address on that network.`);
  return { network, payTo };
}

/** The names a record can be at: the service's own host, then each parent up to BrainChain's domain. */
export const recordNames = (network: Config["name"]): string[] => {
  const labels = HOST[network].split(".");
  return labels.slice(0, labels.length - ZONE.split(".").length + 1).map((_, i) => `${LABEL}.${labels.slice(i).join(".")}`);
};

export function payeeCheck(config: Pick<Config, "name" | "brainchain">, fetchImpl: typeof fetch = fetch, readTxt: ReadTxt = systemTxt, now: () => number = Date.now) {
  const { rpc, chainId, decisionLog } = config.brainchain;
  const desk = `https://${HOST[config.name]}`;
  const client = createPublicClient({
    chain: defineChain({ id: chainId, name: "BrainChain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } }),
    transport: http(rpc, { retryCount: 0, timeout: READ_MS, fetchFn: fetchImpl }),
  });

  async function readDns(): Promise<DnsPayee[]> {
    const found = await Promise.all(
      recordNames(config.name).map((name) =>
        readTxt(name).catch((error: { code?: string }) => {
          // Only these two say there is no record. Anything else is a question DNS did not answer.
          if (error.code === "ENODATA" || error.code === "ENOTFOUND") return [];
          throw new Error(`The DNS records at ${name} could not be read (${error.code ?? "no answer"}).`);
        }),
      ),
    );
    const records = found.flat().flatMap((pieces) => parseRecord(pieces.join("")) ?? []);
    const read = records.filter((one) => one !== "malformed");
    if (read.length < records.length) throw new Error(`A payment record in the DNS of ${HOST[config.name]} is not written correctly, so the records were not used.`);
    return read;
  }

  async function readList(): Promise<Payee[]> {
    const unread = (why: string) => new Error(`BrainChain's signed address list could not be used: ${why}`);
    const signer = client.readContract({ address: LIST_LOG[config.name] ?? decisionLog, abi: parseAbi(["function brain() view returns (address)"]), functionName: "brain" });
    const [response, brain] = await Promise.all([fetchImpl(`${desk}/network.json`, { redirect: "error", signal: AbortSignal.timeout(READ_MS) }), signer]).catch((error: unknown) => {
      throw unread(brief(error));
    });
    const { signed, signature } = (response.ok ? await jsonObject(response) : undefined) ?? {};
    if (typeof signed !== "string" || typeof signature !== "string" || !signed.startsWith(LIST_PREFIX)) throw unread(`${desk}/network.json answered ${response.status} without one.`);
    const by = await recoverMessageAddress({ message: signed, signature: signature as Hex }).catch(() => undefined);
    if (!by || !isAddressEqual(by, brain)) throw unread("it is not signed with the key BrainChain's chain names. A newer brainchain-mcp may know a newer key.");
    // Read from the signed text, never from the copy beside it, which nobody signed.
    const list = JSON.parse(signed.slice(LIST_PREFIX.length)) as { chainId?: unknown; issuedAt?: unknown; payees?: unknown };
    if (list.chainId !== chainId) throw unread("it is for another network.");
    if (!(Math.abs(now() - Date.parse(String(list.issuedAt))) < LIST_AGE_MS)) throw unread("it was not signed within a day of this machine's clock.");
    if (!Array.isArray(list.payees)) throw unread("it names no wallets.");
    return (list.payees as Partial<Payee>[]).map(({ network, payTo }) => payeeOf(network, payTo));
  }

  /** A copy answers for five minutes. A failed read is not kept, and a mismatch is never told from a copy. */
  function kept<T>(read: () => Promise<T>) {
    let copy: { at: number; value: T } | undefined;
    return async (fresh: boolean): Promise<T | Error> => {
      if (!fresh && copy && now() - copy.at < KEEP_MS) return copy.value;
      try {
        copy = { at: now(), value: await read() };
        return copy.value;
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
      }
    };
  }
  const dns = kept(readDns);
  const list = kept(readList);

  async function compare(offers: Payee[], fresh = false): Promise<PayeeCheck> {
    const [records, payees] = await Promise.all([dns(fresh), list(fresh)]);
    const checked = offers.map((offer): Checked => {
      const said = { dns: records instanceof Error ? "not read" : inDns(records, offer), signedList: payees instanceof Error ? "not read" : inList(payees, offer) } satisfies Record<string, Said>;
      return { ...offer, answer: worst(Object.values(said)), ...said };
    });
    if (!fresh && checked.some(({ answer }) => answer === "mismatch")) return compare(offers, true);
    const problems = [records, payees].flatMap((one) => (one instanceof Error ? [one.message] : []));
    return { answer: worst(checked.map(({ answer }) => answer)), checked, ...(problems.length > 0 ? { problems } : {}), next: nextStep(checked) };
  }

  return {
    compare: (offers: Payee[]) => compare(offers),
    /** The offers in a request BrainChain's service makes when asked to post a task and sent no payment. */
    async asked(): Promise<Payee[]> {
      const response = await fetchImpl(`${desk}/x402/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", redirect: "error", signal: AbortSignal.timeout(15_000) }).catch((error: unknown) => {
        throw new Error(`BrainChain's service could not be asked for a payment request: ${brief(error)}`);
      });
      const header = response.headers.get("payment-required");
      if (!header) throw new Error(`BrainChain's service answered ${response.status} without a payment request. Try again in a minute.`);
      return offersIn(header);
    },
    async list(): Promise<Payee[]> {
      const payees = await list(true);
      if (payees instanceof Error) throw payees;
      return payees;
    },
  };
}
export type PayeeReader = ReturnType<typeof payeeCheck>;

const ORDER: Said[] = ["mismatch", "not read", "not published", "match"];
const worst = (said: Said[]): Said => ORDER.find((one) => said.includes(one))!;

const chainOf = (network: string) => {
  const { chain } = paidOn(network);
  return chain.startsWith("the chain") ? network : chain;
};
const wallets = (checked: Checked[]) => checked.map(({ network, payTo }) => `${payTo} on ${chainOf(network)}`).join(", ");

function nextStep(checked: Checked[]): string {
  const wrong = checked.filter(({ answer }) => answer === "mismatch");
  const unlisted = checked.filter(({ answer, signedList }) => answer !== "mismatch" && signedList === "not published");
  const steps: string[] = [];
  if (wrong.length > 0) steps.push(`Do not pay ${wallets(wrong)}: BrainChain publishes a different wallet there.`);
  if (unlisted.length > 0) steps.push(`Do not pay ${wallets(unlisted)}: BrainChain's signed list names no wallet on that network.`);
  const rest = checked.filter((one) => !wrong.includes(one) && !unlisted.includes(one));
  if (rest.some(({ answer }) => answer === "not read")) steps.push("One of the two places could not be read, so this is not a full check. Try again in a minute.");
  const listed = rest.filter(({ dns, signedList }) => dns === "not published" && signedList === "match");
  if (listed.length > 0) steps.push(`${wallets(listed)}: on BrainChain's signed list, and not in the DNS records of its domain. The list comes from the same service as a payment request, so this is one source and not two.`);
  const both = rest.filter(({ answer }) => answer === "match");
  if (both.length > 0) steps.push(`${wallets(both)}: named by BrainChain's domain and by its signed list. This covers the wallet, not the amount or the token.`);
  return steps.join(" ");
}

/** Says why a payment must not be signed, or nothing. Only a wallet that differs stops one: a source that is silent does not. */
export const payeeGuard =
  (reader: Pick<PayeeReader, "compare">) =>
  async (network: string, payTo: string): Promise<string | undefined> => {
    const { checked } = await reader.compare([{ network, payTo }]);
    const [one] = checked;
    if (one?.answer !== "mismatch") return undefined;
    const where = [...(one.dns === "mismatch" ? ["the DNS records of its domain"] : []), ...(one.signedList === "mismatch" ? ["the address list its service signs"] : [])].join(" and ");
    return `BrainChain publishes a different wallet than ${payTo} for payments on ${chainOf(network)}, in ${where}, so nothing was signed. Nothing was charged. Check for a newer brainchain-mcp, and write to security@usebrainchain.com if this is the newest.`;
  };

/** Whether payments go to BrainChain's own service, whose wallet its domain can speak for. */
export const ownDesk = (config: Pick<Config, "name" | "desk">) => new URL(config.desk).host === HOST[config.name];

export const CHECK_PAYEE_TOOL: Tool = {
  name: CHECK_PAYEE_NAME,
  title: "Check a BrainChain payment address",
  description:
    "Before paying BrainChain with any x402 client, check that the wallet a payment request names is BrainChain's. " +
    "Pass `paymentRequired`, the request's PAYMENT-REQUIRED header or the same as JSON, or one `network` and `payTo`. With neither, BrainChain's service is asked for a request and that one is checked. " +
    "Each wallet is compared with two places: the DNS records of usebrainchain.com (`dns`) and the address list BrainChain's service signs (`signedList`). " +
    "`answer` is `match` when both name it, `mismatch` when either names another wallet, `not published` when one names none for that network, and `not read` when one could not be read. " +
    "On `mismatch`, do not pay. It knows BrainChain's wallets only, so another seller's wallet is a mismatch here. It does not check the amount or the token. Free, no key.",
  inputSchema: {
    type: "object",
    properties: {
      paymentRequired: { type: "string", minLength: 1, maxLength: MAX_REQUEST, description: "The payment request: the PAYMENT-REQUIRED header's value, or its JSON." },
      network: { type: "string", maxLength: 41, description: "With payTo, in place of a request: the network, such as eip155:8453." },
      payTo: { type: "string", maxLength: 100, description: "With network: the wallet to check." },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

export const PAYEE_USAGE = `brainchain-mcp payee [<payment request>]
brainchain-mcp payee records

Checks that a payment request names BrainChain's wallets. Each one is compared with the DNS records of usebrainchain.com
and with the address list BrainChain's service signs. Without a request, BrainChain's service is asked for one.
<payment request> is the PAYMENT-REQUIRED header's value, or the same as JSON. Needs no key and pays nothing.

records prints the DNS records that would publish the wallets on the signed list, for whoever runs the domain.

Exits 0 when both places name every wallet, 1 when one names another wallet or the list names none on that network,
and 2 when a place names none yet or could not be read.
`;

export class PayeeUsageError extends Error {}

/** One record per wallet, each for its own network, so none of them speaks for a network BrainChain takes no payment on. */
export const recordsFor = (payees: Payee[], network: Config["name"]): string[] =>
  payees.map(({ network: on, payTo }) => {
    const family = on.split(":")[0]!;
    return `${recordNames(network)[0]}. 300 IN TXT "v=${VERSION}; a=${payTo}; ${family === "eip155" ? "" : `n=${family}; `}c=${on}"`;
  });

export async function runPayee(args: readonly string[], { env, log, reader }: { env: Record<string, string | undefined>; log: (line: string) => void; reader?: PayeeReader }): Promise<number> {
  const [first, extra] = args;
  if (extra !== undefined) throw new PayeeUsageError(`Unexpected argument ${extra}: payee takes one payment request.`);
  const config = resolveConfig({ BRAINCHAIN_NETWORK: env.BRAINCHAIN_NETWORK });
  const payee = reader ?? payeeCheck(config);
  if (first === "records") {
    const payees = await payee.list();
    // The service's word alone must not become the domain's: the wallet this package was released with has to agree.
    const other = payees.find((one) => one.network.startsWith("eip155:") && !same(one.payTo, config.payTo));
    if (other) throw new Error(`The signed list names ${other.payTo} on ${chainOf(other.network)}, and this version pays ${config.payTo}. No records were printed.`);
    for (const line of recordsFor(payees, config.name)) log(line);
    return 0;
  }
  const { checked, problems, next } = await payee.compare(first === undefined ? await payee.asked() : offersIn(first));
  for (const { network, payTo, dns, signedList } of checked) log(`${chainOf(network)}  ${payTo}\n  DNS records: ${dns}\n  Signed list: ${signedList}`);
  for (const problem of problems ?? []) log(problem);
  log(`\n${next}`);
  if (checked.some(({ answer, signedList }) => answer === "mismatch" || signedList === "not published")) return 1;
  return checked.every(({ answer }) => answer === "match") ? 0 : 2;
}
