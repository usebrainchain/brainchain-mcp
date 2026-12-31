// What an owner approved: a signed list of purchases, each with a number of its own that the payment for it carries.
// The number is made from the list and the owner's signature, so a list signed after a payment cannot match it.
import { readFile } from "node:fs/promises";

import type { ClientEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { getAddress, isAddress, isAddressEqual, keccak256, recoverMessageAddress, toBytes, type Address, type Hex } from "viem";

import { formatUnits, MAX_TIMEOUT_SECONDS, type Config } from "./config.js";
import { printable } from "./orders.js";
import { nonceOf, type Paid } from "./record.js";

export type Kind = Paid["kind"];

export interface Item {
  buys: Kind;
  title: string;
  /** The most it may cost, in the token's smallest unit. */
  cap: bigint;
  /** The Unix second it lapses. */
  until: number;
}

export interface Purchases {
  /** Random, so the same purchases approved again get new numbers. */
  id: Hex;
  /** The agent's wallet, the only one the list covers. */
  wallet: Address;
  network: string;
  payTo: Address;
  items: Item[];
}

export interface Approved extends Purchases {
  owner: Address;
  signature: Hex;
}

export const MAX_ITEMS = 10;
export const MAX_TITLE = 120;
const KINDS: readonly Kind[] = ["task", "grade", "exam"];
const FILE_LIMIT = 65_536;
/** Half the order of secp256k1. Every signature has a twin above it that recovers to the same address. */
const HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

export const day = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
export const sameTitle = (a: string, b: string) => a.normalize("NFC").trim() === b.normalize("NFC").trim();

/** What the owner signs, as plain text a wallet can show. */
export function purchasesMessage({ id, wallet, network, payTo, items }: Purchases): string {
  return [
    "BrainChain approved purchases v1",
    `list ${id}`,
    `wallet ${wallet.toLowerCase()}`,
    `network ${network}`,
    `pay to ${payTo.toLowerCase()}`,
    ...items.map(({ buys, title, cap, until }, i) => `${i + 1}. ${buys}, at most ${formatUnits(cap)}, until ${day(until)}: ${title}`),
  ].join("\n");
}

/** The number a payment for item `index` carries as its nonce. */
export const purchaseNumber = (list: Purchases & { signature: Hex }, index: number): Hex => keccak256(toBytes(`BrainChain purchase v1\nitem ${index + 1}\nsignature ${list.signature}\n${purchasesMessage(list)}`));

/** One item as it was read from a file; throws with what is wrong with it. */
export function checkItem({ buys, title, cap, until }: Item, name: string): Item {
  if (!KINDS.includes(buys)) throw new Error(`${name} must buy a task, a grade or an exam.`);
  if (typeof title !== "string" || title === "" || title.length > MAX_TITLE || printable(title) !== title) throw new Error(`${name} needs a title of one line, up to ${MAX_TITLE} characters.`);
  if (cap <= 0n) throw new Error(`${name} needs a cap above 0.`);
  if (!Number.isSafeInteger(until) || until <= 0 || until > 8_640_000_000_000) throw new Error(`${name} needs a date it lapses.`);
  return { buys, title, cap, until };
}

/** Reads a signed list and recovers who signed it. */
export async function parseApproved(raw: string): Promise<Approved> {
  const broken = (what: string) => new Error(`It is not a signed list of purchases: ${what}`);
  let given: Record<string, unknown>;
  try {
    given = Object(JSON.parse(raw)) as Record<string, unknown>;
  } catch {
    throw broken("it is not JSON.");
  }
  const { id, wallet, network, payTo, items, signature } = given;
  if (given.version !== 1) throw broken("this version of brainchain-mcp reads version 1.");
  if (typeof id !== "string" || !/^0x[0-9a-f]{32}$/.test(id)) throw broken("its id is wrong.");
  if (typeof network !== "string" || !/^eip155:\d+$/.test(network)) throw broken("its network is wrong.");
  if (typeof wallet !== "string" || !isAddress(wallet) || typeof payTo !== "string" || !isAddress(payTo)) throw broken("an address is wrong.");
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS) throw broken(`it must hold 1 to ${MAX_ITEMS} purchases.`);
  // Only the one form a wallet writes: another form of the same signature would give every item a second number.
  if (typeof signature !== "string" || !/^0x[0-9a-f]{128}(1b|1c)$/.test(signature) || BigInt(`0x${signature.slice(66, 130)}`) > HALF_ORDER) throw broken("its signature is not in the usual form.");
  const list: Purchases = {
    id: id as Hex,
    wallet: getAddress(wallet),
    network,
    payTo: getAddress(payTo),
    items: items.map((item: unknown, i) => {
      const { buys, title, cap, until } = Object(item) as Record<string, unknown>;
      if (typeof cap !== "string" || !/^\d{1,30}$/.test(cap)) throw broken(`purchase ${i + 1} has no cap.`);
      return checkItem({ buys, title, cap: BigInt(cap), until } as Item, `Purchase ${i + 1}`);
    }),
  };
  const owner = await recoverMessageAddress({ message: purchasesMessage(list), signature: signature as Hex }).catch(() => {
    throw broken("its signature cannot be read.");
  });
  if (isAddressEqual(owner, list.wallet)) throw new Error("The list is signed by the wallet that pays, so it shows no one else's approval.");
  return { ...list, owner, signature: signature as Hex };
}

export async function readApproved(path: string): Promise<Approved> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    throw new Error(`The list of approved purchases at ${path} could not be read (${(error as NodeJS.ErrnoException).code ?? String(error)}).`);
  }
  if (raw.length > FILE_LIMIT) throw new Error(`The file at ${path} is too large to be a list of purchases.`);
  return parseApproved(raw).catch((error: Error) => {
    throw new Error(`The list at ${path} cannot be used. ${error.message}`);
  });
}

/** The purchase a payment is for, and the number it has to carry. */
export interface Purchase {
  list: Hex;
  item: number;
  number: Hex;
}

export interface Gate {
  /** The open item a payment may use, kept from other payments until `release`, or why there is none. */
  take(kind: Kind, title: string, amount: bigint): Promise<Purchase | string>;
  release(purchase: Purchase): void;
  /** How many payments of `amount` the list still allows under this title. */
  open(kind: Kind, title: string, amount: bigint): Promise<number>;
  /** The items not paid for and not lapsed. */
  left(): Promise<{ owner: Address; items: Item[]; of: number }>;
}

/**
 * Holds each payment against the owner's list. The file is read again for each one, so a new list needs no restart, and
 * `used` asks the payment chain, so a purchase stays used whatever this machine remembers.
 */
export function purchaseGate(config: Pick<Config, "purchases" | "network" | "payTo" | "chain">, wallet: () => string, used: (number: Hex) => Promise<boolean>, now: () => number = Date.now): Gate {
  const { file, owner } = config.purchases!;
  const busy = new Set<Hex>();
  /** Numbers signed for in this run. One may still be taken, so another item of the same title goes first. */
  const signed = new Set<Hex>();

  async function read(): Promise<Approved> {
    const list = await readApproved(file);
    if (!isAddressEqual(list.owner, owner)) throw new Error(`The list at ${file} is signed by ${list.owner}, and this server takes only lists signed by ${owner}.`);
    if (list.wallet.toLowerCase() !== wallet().toLowerCase()) throw new Error(`The list at ${file} is for the wallet ${list.wallet}, and this server pays from ${wallet()}.`);
    if (list.network !== config.network || !isAddressEqual(list.payTo, config.payTo)) throw new Error(`The list at ${file} is for payments to ${list.payTo} on ${list.network}, and this server pays ${config.payTo} on ${config.network}.`);
    return list;
  }

  const spent = (number: Hex) =>
    used(number).catch(() => {
      throw new Error(`Whether an approved purchase was already paid for could not be read from ${config.chain}, so nothing was signed.`);
    });
  // A signature the desk holds can be taken for MAX_TIMEOUT_SECONDS, and it must not be taken after the item lapses.
  const lapsed = ({ until }: Item) => now() / 1000 + MAX_TIMEOUT_SECONDS > until;
  const matching = (list: Approved, kind: Kind, title: string) => list.items.map((item, i) => ({ item, i, number: purchaseNumber(list, i) })).filter(({ item }) => item.buys === kind && sameTitle(item.title, title));

  return {
    async take(kind, title, amount) {
      const list = await read();
      const named = matching(list, kind, title);
      if (named.length === 0) return `${title ? `No ${kind} titled "${printable(title)}"` : `No ${kind} without a title`} is on the list your owner approved. A payment needs the kind and title exactly as they are there: ${list.items.map((item) => `${item.buys} "${item.title}"`).join(", ")}.`;
      const why: string[] = [];
      for (const { item, i, number } of named.sort((a, b) => Number(signed.has(a.number)) - Number(signed.has(b.number)))) {
        if (lapsed(item)) why.push(`purchase ${i + 1} lapses at ${day(item.until)}, and a payment needs ${MAX_TIMEOUT_SECONDS / 60} minutes before that`);
        else if (amount > item.cap) why.push(`purchase ${i + 1} may cost at most ${formatUnits(item.cap)}, and this costs ${formatUnits(amount)}`);
        else if (busy.has(number)) why.push(`purchase ${i + 1} is being paid for now`);
        else {
          busy.add(number);
          const gone = await spent(number).catch((error: unknown) => {
            busy.delete(number);
            throw error;
          });
          if (!gone) {
            signed.add(number);
            return { list: list.id, item: i + 1, number };
          }
          busy.delete(number);
          why.push(`purchase ${i + 1} is already paid for`);
        }
      }
      return `The list your owner approved does not cover this payment: ${why.join("; ")}.`;
    },
    release: ({ number }) => void busy.delete(number),
    async open(kind, title, amount) {
      const fit = matching(await read(), kind, title).filter(({ item, number }) => !lapsed(item) && amount <= item.cap && !busy.has(number));
      return (await Promise.all(fit.map(({ number }) => spent(number)))).filter((gone) => !gone).length;
    },
    async left() {
      const list = await read();
      const gone = await Promise.all(list.items.map((_, i) => spent(purchaseNumber(list, i))));
      return { owner: list.owner, items: list.items.filter((item, i) => !gone[i] && !lapsed(item)), of: list.items.length };
    },
  };
}

/** The payments whose nonce this server chooses; a permit's nonce is the token's own count and stays as it is. */
const PAYMENTS = ["TransferWithAuthorization", "PermitWitnessTransferFrom"];

/** x402's exact scheme, with the payment's nonce taken from `number` when there is one. */
export class NumberedScheme extends ExactEvmScheme {
  constructor(
    signer: ClientEvmSigner,
    private readonly number: () => Hex | undefined,
  ) {
    super({
      ...signer,
      signTypedData: (data) => {
        const chosen = number();
        if (chosen === undefined || !PAYMENTS.includes(data.primaryType)) return signer.signTypedData(data);
        return signer.signTypedData({ ...data, message: { ...data.message, nonce: data.primaryType === PAYMENTS[0] ? chosen : BigInt(chosen) } });
      },
    });
  }

  override async createPaymentPayload(...args: Parameters<ExactEvmScheme["createPaymentPayload"]>): ReturnType<ExactEvmScheme["createPaymentPayload"]> {
    const made = await super.createPaymentPayload(...args);
    const chosen = this.number();
    if (chosen === undefined) return made;
    const { authorization, permit2Authorization } = made.payload as { authorization?: object; permit2Authorization?: object };
    const payload = {
      ...made.payload,
      ...(authorization ? { authorization: { ...authorization, nonce: chosen } } : {}),
      ...(permit2Authorization ? { permit2Authorization: { ...permit2Authorization, nonce: BigInt(chosen).toString() } } : {}),
    };
    if (nonceOf({ payload }) !== chosen) throw new Error("The payment could not be given its purchase's number.");
    return { ...made, payload };
  }
}
