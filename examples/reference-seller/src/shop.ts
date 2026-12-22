import { zeroAddress, type Address, type Hex } from "viem";

import { paymentId, saltOf, type Escrow, type Payment } from "./escrow.ts";
import { deliverable, parseOrder, prompt, terms, type OrderRequest } from "./job.ts";
import type { Judge } from "./judge.ts";
import type { Seller } from "./seller.ts";

/** An answer either framework can send. A string is the delivery, sent as it is. */
export interface Reply {
  status: number;
  headers: Record<string, string>;
  body: string | Record<string, unknown>;
}

export interface Shop {
  /** Sells one order over x402: the offer without a payment, the delivery with one. */
  buy(body: unknown, header: string | undefined, url: string): Promise<Reply>;
}

/** JudgedCapture needs this long between the close of the windows and the capture deadline. */
const CAPTURE_MARGIN = 86_400;
/** How long after a sale its windows close: time for the grade, and for the grade to stand before BrainChain captures. */
const WINDOWS = 8 * 3_600;
/** How long a buyer's authorization lasts. */
const TIMEOUT = 300;
/** The least it must have left when it arrives, so the work is done and the payment held before it expires. */
const LEAST = 120;
/** Clocks differ. */
const DRIFT = 60;
/** BrainChain's sandbox runs at most this many characters of code and tests together. Counted here in bytes, as JSON. */
const MAX_PROGRAM = 64_000;

const now = () => Math.floor(Date.now() / 1000);
const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface Signed {
  payer: Address;
  validBefore: number;
  windowsClose: number;
  salt: string;
  signature: Hex;
}

/** What a PAYMENT-SIGNATURE header holds for an auth-capture payment. Nothing in it is trusted before the escrow's own check. */
function readPayment(header: string): Signed | undefined {
  try {
    const { x402Version, accepted, payload } = JSON.parse(Buffer.from(header, "base64").toString());
    const { from, validBefore } = payload.authorization;
    const windowsClose = accepted.extra.windowsClose;
    const read =
      x402Version === 2 &&
      accepted.scheme === "auth-capture" &&
      /^0x[0-9a-f]{40}$/i.test(from) &&
      /^\d{1,12}$/.test(validBefore) &&
      Number.isSafeInteger(windowsClose) &&
      /^0x[0-9a-f]{64}$/i.test(payload.salt) &&
      /^0x(?:[0-9a-f]{2}){1,4096}$/i.test(payload.signature);
    return read ? { payer: from, validBefore: Number(validBefore), windowsClose, salt: payload.salt, signature: payload.signature } : undefined;
  } catch {
    return undefined;
  }
}

export function createShop(options: {
  seller: Seller;
  judge: Judge;
  escrow: Escrow;
  /** Does the work while the buyer waits, so it has to be quick. */
  work: (prompt: string) => Promise<string>;
  payTo: Address;
  asset: Address;
  price: bigint;
  /** How long the buyer waits for its payment to be held, once the work is done. */
  holdMs?: number;
  log?: (line: string) => void;
}): Shop {
  const { seller, judge, escrow, work, payTo, asset, price, holdMs = 12_000, log = console.error } = options;
  const chainId = Number(escrow.chain.split(":")[1]);
  /** The purchase each wallet has open, by its signature. */
  const open = new Map<string, { signature: Hex; reply: Promise<Reply> }>();

  const refuse = (status: number, error: string, more: Record<string, unknown> = {}): Reply => ({ status, headers: {}, body: { error, ...more } });

  function offer(url: string, order: OrderRequest, extra: Record<string, unknown>, error = "Payment required"): Reply {
    const windowsClose = now() + WINDOWS;
    const deadline = windowsClose + CAPTURE_MARGIN;
    const accept = {
      scheme: "auth-capture",
      network: escrow.chain,
      asset,
      amount: price.toString(),
      payTo,
      maxTimeoutSeconds: TIMEOUT,
      extra: { ...extra, windowsClose, captureDeadline: deadline, refundDeadline: deadline },
    };
    const required = { x402Version: 2, error, resource: { url, description: "A Python function that passes your tests, judged by BrainChain.", mimeType: "text/markdown" }, accepts: [accept] };
    return { status: 402, headers: { "PAYMENT-REQUIRED": base64(required) }, body: { error, terms: terms(order) } };
  }

  /**
   * The payment this seller offered, rebuilt from its own terms and the buyer's wallet and times. The buyer's signature
   * covers every field, so the escrow's check fails for a payment signed on any other terms.
   */
  function paymentOf(signed: Signed, extra: { task: Hex; barBps: number }): Payment | string {
    const at = now();
    if (signed.validBefore < at + LEAST || signed.validBefore > at + TIMEOUT + DRIFT) return "The authorization expires too soon, or lasts longer than the offer allows.";
    if (signed.windowsClose < at + WINDOWS - TIMEOUT - DRIFT || signed.windowsClose > at + WINDOWS + DRIFT) return "The offer this payment was signed for has expired.";
    const salt = saltOf(extra.task, extra.barBps, signed.windowsClose);
    if (signed.salt.toLowerCase() !== salt) return "The payment was signed for other terms. Sign the task, the bar and the close in this offer as its salt.";
    const deadline = signed.windowsClose + CAPTURE_MARGIN;
    const info = {
      operator: escrow.contract,
      payer: signed.payer,
      receiver: payTo,
      token: asset,
      maxAmount: price.toString(),
      preApprovalExpiry: signed.validBefore,
      authorizationExpiry: deadline,
      refundExpiry: deadline,
      minFeeBps: 0,
      maxFeeBps: 0,
      feeReceiver: zeroAddress,
      salt,
    };
    return { id: paymentId(info, chainId), chain: escrow.chain, info, signature: signed.signature, windowsClose: signed.windowsClose };
  }

  /** The delivery, once the escrow holds the payment for it. */
  async function handOver(sale: { order: string; payment: Payment; delivery: string }): Promise<Reply> {
    const { order, payment, delivery } = sale;
    const location = `/orders/${order}`;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), holdMs)));
    const held = await Promise.race([seller.held(order), late]).finally(() => clearTimeout(timer));
    if (!held) {
      const failed = seller.view(order)?.state === "failed";
      return failed
        ? refuse(409, "The payment could not be held in escrow, so nothing is delivered.", { order })
        : { ...refuse(504, "The payment is not in escrow yet. Send the same request with the same payment again for the delivery.", { order }), headers: { location } };
    }
    const settled = { success: true, transaction: payment.tx ?? "", network: escrow.chain, payer: payment.info.payer };
    // The body is the graded text and nothing else, so the buyer can compare its hash with the one BrainChain publishes.
    return { status: 200, headers: { "content-type": "text/markdown; charset=utf-8", "PAYMENT-RESPONSE": base64(settled), location }, body: delivery };
  }

  /**
   * The work comes before the payment is held: work that fails costs the buyer nothing, where a held payment could only
   * come back through a grade or at the capture deadline.
   */
  async function sell(order: OrderRequest, payment: Payment): Promise<Reply> {
    let delivery: string;
    try {
      delivery = deliverable(await work(prompt(order)));
      if (Buffer.byteLength(JSON.stringify(delivery + order.tests)) > MAX_PROGRAM) throw new Error("The delivery and the tests are longer than BrainChain runs.");
      if (judge.leaks(delivery)) throw new Error("The delivery holds the seller's wallet key.");
    } catch (error) {
      log(`a paid order was not delivered: ${message(error)}`);
      return refuse(502, "The work could not be delivered. The payment was not put into escrow, and the seller will not use it.");
    }
    return handOver({ order: await seller.sell(order, delivery, payment), payment, delivery });
  }

  return {
    async buy(body, header, url) {
      const order = parseOrder(body);
      if (typeof order === "string") return refuse(400, order);
      // With the u flag a surrogate pair is one character, so only a lone one matches.
      if (/\p{Surrogate}/u.test([order.title, order.brief, order.tests, ...order.levels].join("\n"))) return refuse(400, "The order holds a broken character (a lone surrogate), so its terms cannot be signed.");
      const signed = header === undefined ? undefined : readPayment(header);
      if (header !== undefined && !signed) return refuse(400, "The payment could not be read. Pay with x402 version 2 and the auth-capture scheme.");
      const sold = signed && seller.sale(signed.signature);
      if (sold) return handOver(sold);

      if (!(await judge.room())) return refuse(503, "This seller has reached what it spends on grades today. Nothing was charged; try again tomorrow.");
      let extra: Awaited<ReturnType<Judge["terms"]>>;
      try {
        extra = await judge.terms(terms(order), escrow.contract);
      } catch (error) {
        log(message(error));
        return refuse(503, "BrainChain gave no terms for this order just now. Nothing was charged; try again.");
      }
      if (!signed) return offer(url, order, extra);

      const payment = paymentOf(signed, extra);
      if (typeof payment === "string") return offer(url, order, extra, payment);
      const refused = await escrow.check(payment).then(
        () => undefined,
        (error: unknown) => message(error),
      );
      const payer = payment.info.payer.toLowerCase();
      const current = open.get(payer);
      if (current?.signature === payment.signature) return current.reply;
      // The same payment may have been collected while it was checked here, which the escrow refuses like any other.
      const again = seller.sale(payment.signature);
      if (again) return handOver(again);
      if (refused !== undefined) {
        log(`a payment from ${payment.info.payer} was refused: ${refused}`);
        return offer(url, order, extra, "The escrow would not take this payment. Check the wallet's balance, and that every field of the offer was signed as it stands.");
      }

      // Only a checked signature opens a purchase, so nobody can hold up another wallet's. One wallet has one at a time:
      // several signed against one balance would each be worked on and only one could be paid.
      if (current) return refuse(409, "This wallet has a purchase under way. Nothing was charged; try again when it is done.");
      const reply = sell(order, payment).finally(() => open.delete(payer));
      open.set(payer, { signature: payment.signature, reply });
      return reply;
    },
  };
}
