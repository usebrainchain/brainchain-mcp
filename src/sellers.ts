// Paying a seller other than BrainChain, with the payment held in escrow until BrainChain judges the work. The buyer
// says what it asked for; BrainChain's desk answers with the task that stands for it; and the payment is signed only
// when the seller's own 402 names that task, under BrainChain's contract. The seller is a stranger, so its word that a
// payment was refused gives nothing back to the limits: it holds an authorization it can still use.
import { AUTH_CAPTURE_ESCROW_V1_1_ADDRESS } from "@x402/evm";
import { x402Client, x402HTTPClient, type PaymentRequired, type PaymentRequirements } from "@x402/fetch";
import { keccak256, toBytes } from "viem";

import { formatUnits, REPOST_AFTER_MINUTES, type Config } from "./config.js";
import { AUTH_CAPTURE, hashOf, heldIn, infoOf, sellerHoldOf, sellerScheme } from "./escrow.js";
import type { Limits } from "./limits.js";
import { capped, canonicalStringify, firstLine, jsonObject, lapsesInTime, orderIdOf, RESULT_LIMIT, sentence, type Signer } from "./payments.js";
import type { Holds } from "./reclaim.js";
import { DeliveryError, publicTarget, webhookUrl } from "./watch/net.js";

/** What the work is judged against, as BrainChain's terms route takes it. */
export interface SellerTerms {
  brief: string;
  title?: string;
  levels?: string[];
  pass?: number;
  checks?: Record<string, unknown>;
  schema?: Record<string, unknown>;
}

export interface SellerRequest {
  url: string;
  /** Sent as JSON in a POST; without it the seller is asked with a GET. */
  request?: Record<string, unknown>;
  terms: SellerTerms;
  /** The most the agent agreed to pay, in the token's base units. */
  maxPrice: bigint;
}

export interface Sellers {
  pay(request: SellerRequest, signal?: AbortSignal): Promise<unknown>;
}

export interface SellersOptions {
  config: Config;
  /** Called when the tool is used, so the server can start without a key. */
  signer: () => Signer;
  limits: Limits;
  holds: Holds;
  fetch?: typeof fetch;
  /** Refuses a seller's host that is on this machine's own network. */
  reachable?: (host: string) => Promise<unknown>;
  timeoutMs?: number;
}

const UNPAID = "Nothing was charged.";
const at = (seconds: number) => new Date(seconds * 1000).toISOString();

export function createSellers({ config, signer, limits, holds, fetch: fetchImpl = fetch, reachable = publicTarget, timeoutMs = 45_000 }: SellersOptions): Sellers {
  const recent = new Map<string, { at: number; reply: Promise<unknown> }>();

  function sellerUrl(given: string): URL {
    try {
      return webhookUrl(given);
    } catch (error) {
      throw new Error(`${firstLine(error)} ${UNPAID}`);
    }
  }

  /** The accept BrainChain gives a seller for these terms on the paying chain. */
  async function judgedTerms(terms: SellerTerms, signal: AbortSignal): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetchImpl(`${config.desk}/x402/grades/terms`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(terms), redirect: "error", signal });
    } catch {
      throw new Error(`BrainChain's desk at ${config.desk} could not be reached for the terms of this work. ${UNPAID} Try again in a minute.`);
    }
    if (response.status === 404) throw new Error(`BrainChain does not judge payments to other sellers yet, so nothing was signed. ${UNPAID}`);
    const reply = await jsonObject(response);
    if (!response.ok) throw new Error(`BrainChain gave no terms for this work: ${typeof reply?.error === "string" ? sentence(reply.error) : `it answered ${response.status}.`} ${UNPAID}`);
    const accepts = Array.isArray(reply?.accepts) ? (reply.accepts as Partial<PaymentRequirements>[]) : [];
    const extra = accepts.find((offer) => offer?.scheme === AUTH_CAPTURE && offer.network === config.network)?.extra;
    if (!extra) throw new Error(`BrainChain does not judge payments on ${config.chain}. ${UNPAID}`);
    return extra;
  }

  /** The seller's first offer this server can sign, or why it can sign none. */
  function offerOf(challenge: PaymentRequired, judged: Record<string, unknown>, operator: `0x${string}`, cap: bigint): PaymentRequirements {
    const offers = (Array.isArray(challenge.accepts) ? challenge.accepts : []).filter((offer) => offer?.scheme === AUTH_CAPTURE && offer.network === config.network && String(offer.asset).toLowerCase() === config.asset.toLowerCase());
    if (challenge.x402Version !== 2 || offers.length === 0) throw new Error(`The seller offers no payment in ${config.token} on ${config.chain} that waits in escrow for BrainChain's verdict. ${UNPAID}`);
    const refusals = offers.map((offer) => {
      if (!/^0x[0-9a-fA-F]{40}$/.test(String(offer.payTo))) return "The seller's offer names no address to be paid at.";
      if (!/^[1-9]\d{0,35}$/.test(String(offer.amount))) return "The seller's offer names no price.";
      if (BigInt(offer.amount) > cap) return `The seller asks ${formatUnits(BigInt(offer.amount))} ${config.token}, and this call pays at most ${formatUnits(cap)}: the lower of maxPrice and this server's BRAINCHAIN_MAX_PRICE_UNITS.`;
      if (!lapsesInTime(offer)) return "The seller asks for an authorization that lasts longer than this server signs.";
      const hold = sellerHoldOf(offer, judged, operator, Date.now());
      return typeof hold === "string" ? hold : undefined;
    });
    const fit = refusals.indexOf(undefined);
    if (fit === -1) throw new Error(`${refusals[0]} ${UNPAID}`);
    return offers[fit]!;
  }

  async function buy({ url: given, request, terms, maxPrice }: SellerRequest, cancel?: AbortSignal): Promise<unknown> {
    if ("closed" in config.judged) throw new Error(`${config.judged.closed} ${UNPAID}`);
    const operator = config.judged.contract;
    const url = sellerUrl(given);
    const wallet = signer();
    const deadline = AbortSignal.timeout(timeoutMs);
    // Until the payment leaves, the caller's cancel stops everything; after that the purchase is followed to its end.
    const before = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
    const ask = (signal: AbortSignal, headers: Record<string, string> = {}) =>
      fetchImpl(url, { method: request ? "POST" : "GET", headers: { ...(request ? { "content-type": "application/json" } : {}), ...headers }, ...(request ? { body: JSON.stringify(request) } : {}), redirect: "error", signal });

    await reachable(url.hostname).catch((error: unknown) => {
      throw new Error(`${error instanceof DeliveryError ? error.message : `${url.hostname} does not resolve.`} ${UNPAID}`);
    });
    const judged = await judgedTerms(terms, before);
    const asked = await ask(before).catch((error: unknown) => {
      throw new Error(`The seller at ${url.host} could not be reached (${firstLine(error)}). ${UNPAID}`);
    });
    if (asked.status !== 402) {
      void asked.body?.cancel().catch(() => undefined);
      throw new Error(`The seller at ${url.host} answered ${asked.status} without asking for a payment. ${UNPAID}`);
    }

    const client = new x402Client().register(config.network, sellerScheme(wallet, operator, judged)).setSpendControls({ allowedAssets: [{ network: config.network, asset: config.asset, maxAmountPerPayment: config.maxPrice.toString() }] });
    const http = new x402HTTPClient(client);
    let challenge: PaymentRequired;
    try {
      challenge = http.getPaymentRequiredResponse((name) => asked.headers.get(name), await jsonObject(asked));
    } catch {
      throw new Error(`The payment request of the seller at ${url.host} could not be read. ${UNPAID}`);
    }
    const offer = offerOf(challenge, judged, operator, maxPrice < config.maxPrice ? maxPrice : config.maxPrice);

    const taken = await limits.take(BigInt(offer.amount));
    if (typeof taken === "string") throw new Error(`This payment would pass this server's ${taken} (${taken === "budget" ? "BRAINCHAIN_BUDGET_UNITS" : "BRAINCHAIN_DAILY_UNITS"}). ${UNPAID}`);
    let headers: Record<string, string>;
    let order: `0x${string}`;
    let bought: Record<string, unknown>;
    let usableUntil: string;
    try {
      const signed = await http.createPaymentPayload({ ...challenge, accepts: [offer] });
      const info = infoOf(signed)!;
      order = orderIdOf(signed);
      headers = http.encodePaymentSignatureHeader(signed);
      usableUntil = at(info.preApprovalExpiry);
      // No desk has these terms, so a payment this machine could not take back later is not made.
      await holds.keep({ network: config.network, orders: [order], info }).catch((error: unknown) => {
        throw new Error(`the payment's terms could not be saved in ${config.stateDir}, and without them it could not be taken back (${firstLine(error)})`);
      });
      if (before.aborted) throw new Error(cancel?.aborted ? "the call was cancelled" : "it took too long");
      bought = {
        order,
        seller: info.receiver,
        price: `${formatUnits(info.maxAmount)} ${config.token}`,
        escrow: { ...heldIn(signed), address: AUTH_CAPTURE_ESCROW_V1_1_ADDRESS, paymentInfoHash: hashOf(info, config.chainId) },
      };
    } catch (error) {
      await limits.give(taken).catch(() => undefined);
      throw new Error(`The payment was not sent: ${sentence(firstLine(error))} ${UNPAID}`);
    }

    const unsure = (cause: string) => ({
      ...bought,
      possiblyCharged: true,
      error: `${cause} The seller holds a signed payment it can still put into escrow until ${usableUntil}, so the amount stays counted against this server's limits. Do not buy again before then. brainchain_reclaim with this order says whether the escrow holds it, and takes it back once the capture deadline has passed.`,
    });
    try {
      const response = await ask(deadline, headers);
      const { text, cut } = await capped(response);
      if (!response.ok) return unsure(`The seller answered ${response.status} to the payment.`);
      return {
        ...bought,
        ...(cut ? {} : { deliveryHash: keccak256(toBytes(text)) }),
        ...(cut || text.length > RESULT_LIMIT ? { deliveryCut: true } : {}),
        next:
          `The seller answered the payment${text ? " with the text below" : " with no text"}. It is paid only if BrainChain accepts the work it sends to be judged. If BrainChain refuses it, the payment comes back to this wallet. ` +
          `BrainChain judges what the seller sends it, and its grade shows that text's keccak256 as \`agreement.delivery\`: compare it with what you received. ` +
          "With no verdict by escrow.captureDeadline, call brainchain_reclaim with this order to take the payment back. Called earlier, it sends nothing and says whether the escrow holds the payment.",
        deliveryText: text.slice(0, RESULT_LIMIT),
      };
    } catch (error) {
      return unsure(`The seller did not finish answering the payment (${firstLine(error)}).`);
    }
  }

  return {
    pay(request, signal) {
      const now = Date.now();
      for (const [key, entry] of recent) if (now - entry.at >= REPOST_AFTER_MINUTES * 60_000) recent.delete(key);
      const key = canonicalStringify({ url: request.url, request: request.request, terms: request.terms });
      const previous = recent.get(key);
      if (previous) return previous.reply.then((reply) => ({ ...(reply as object), duplicate: true }));
      const entry = { at: now, reply: buy(request, signal) };
      recent.set(key, entry);
      entry.reply.catch(() => recent.delete(key));
      return entry.reply;
    },
  };
}
