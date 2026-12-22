// Taking a payment back from escrow. Once the capture deadline has passed, the escrow lets the paying wallet reclaim
// what it still holds, with no part played by BrainChain. That matters most when the desk cannot be reached, so the
// terms of every payment signed into escrow are kept on this machine, and the desk is asked only for an order this
// machine has no record of.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { AUTH_CAPTURE_ESCROW_V1_1_ADDRESS } from "@x402/evm";
import {
  BaseError,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  http,
  InsufficientFundsError,
  InternalRpcError,
  isAddress,
  keccak256,
  parseAbi,
  RpcError,
  RpcRequestError,
  toHex,
  WaitForTransactionReceiptTimeoutError,
  type Hex,
  type PrivateKeyAccount,
} from "viem";

import { formatUnits, type Config } from "./config.js";
import { hashOf, type PaymentInfo } from "./escrow.js";
import { brief, firstLine, paidOn } from "./payments.js";

const escrowAbi = parseAbi([
  "struct PaymentInfo { address operator; address payer; address receiver; address token; uint120 maxAmount; uint48 preApprovalExpiry; uint48 authorizationExpiry; uint48 refundExpiry; uint16 minFeeBps; uint16 maxFeeBps; address feeReceiver; uint256 salt; }",
  "function paymentState(bytes32 paymentInfoHash) view returns (bool hasCollectedPayment, uint120 capturableAmount, uint120 refundableAmount)",
  "function reclaim(PaymentInfo paymentInfo)",
  "error BeforeAuthorizationExpiry(uint48 timestamp, uint48 expiry)",
  "error ZeroAuthorization(bytes32 paymentInfoHash)",
  "error InvalidSender(address sender, address expected)",
]);

/** A payment signed into escrow, under every order it paid for: a task's own, or a staged job's and each of its stages'. */
export interface Held {
  network: string;
  orders: Hex[];
  info: PaymentInfo;
}

export interface Holds {
  keep(held: Held): Promise<void>;
  find(order: string): Promise<Held | undefined>;
}

const uint = (value: unknown, bits: number): bigint | undefined => {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  if (!/^(\d{1,78}|0x[0-9a-fA-F]{1,64})$/.test(String(value))) return undefined;
  const n = BigInt(value);
  return n < 1n << BigInt(bits) ? n : undefined;
};

/** A payment's terms as JSON carries them, in this server's record or the desk's reply; undefined when any is missing or unusable. */
export function readInfo(value: unknown): PaymentInfo | undefined {
  const given = (value ?? {}) as Record<string, unknown>;
  const [operator, payer, receiver, token, feeReceiver] = [given.operator, given.payer, given.receiver, given.token, given.feeReceiver];
  for (const address of [operator, payer, receiver, token, feeReceiver]) if (typeof address !== "string" || !isAddress(address, { strict: false })) return undefined;
  const maxAmount = uint(given.maxAmount, 120);
  const salt = uint(given.salt, 256);
  const small = [uint(given.preApprovalExpiry, 48), uint(given.authorizationExpiry, 48), uint(given.refundExpiry, 48), uint(given.minFeeBps, 16), uint(given.maxFeeBps, 16)];
  if (maxAmount === undefined || salt === undefined || small.includes(undefined)) return undefined;
  const [preApprovalExpiry, authorizationExpiry, refundExpiry, minFeeBps, maxFeeBps] = small.map(Number) as [number, number, number, number, number];
  return { operator, payer, receiver, token, maxAmount, preApprovalExpiry, authorizationExpiry, refundExpiry, minFeeBps, maxFeeBps, feeReceiver, salt } as PaymentInfo;
}

/** A line for each payment, appended, so servers sharing a wallet add to the same file without a lock. */
export function createHolds(config: Pick<Config, "name" | "stateDir">, account: () => { address: string }): Holds {
  // This run's own payments are found even when the folder cannot be written.
  const signed: Held[] = [];
  const file = () => join(config.stateDir, `escrow-${config.name}-${account().address.toLowerCase()}.jsonl`);
  const among = (held: readonly Held[], order: string) => held.find((h) => h.orders.some((id) => id.toLowerCase() === order.toLowerCase()));

  return {
    async keep(held) {
      signed.push(held);
      const { info } = held;
      await mkdir(config.stateDir, { recursive: true });
      // Starts its own line too, so a line a crash cut short cannot run into this one.
      await appendFile(file(), `\n${JSON.stringify({ ...held, info: { ...info, maxAmount: info.maxAmount.toString(), salt: toHex(info.salt, { size: 32 }) } })}\n`, { mode: 0o600 });
    },
    async find(order) {
      const here = among(signed, order);
      if (here) return here;
      const lines = (await readFile(file(), "utf8").catch(() => "")).split("\n");
      const kept = lines.flatMap((line): Held[] => {
        // A line cut short by a crash loses that payment, not the rest.
        try {
          const { network, orders, info } = JSON.parse(line) as Record<string, unknown>;
          const terms = readInfo(info);
          return terms && typeof network === "string" && Array.isArray(orders) ? [{ network, orders: orders.map(String) as Hex[], info: terms }] : [];
        } catch {
          return [];
        }
      });
      return among(kept, order);
    },
  };
}

/** What a reclaim reads and sends on the paying chain. */
export interface EscrowChain {
  now(): Promise<number>;
  state(hash: Hex): Promise<{ collected: boolean; held: bigint; refundable: bigint }>;
  /** With `unconfirmed`, the transaction was sent and may still confirm. */
  reclaim(info: PaymentInfo): Promise<{ tx: Hex; unconfirmed?: string }>;
}

const unstopped = (text: string) => text.trim().replace(/[.!?]+$/, "");

export function createEscrowChain(config: Pick<Config, "chainId" | "chain" | "rpc">, account: PrivateKeyAccount): EscrowChain {
  const chain = defineChain({ id: config.chainId, name: config.chain, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [config.rpc] } } });
  const transport = http(config.rpc, { retryCount: 2, timeout: 15_000 });
  const client = createPublicClient({ chain, transport, pollingInterval: 1_000 });
  const wallet = createWalletClient({ account, chain, transport });
  const escrow = { address: AUTH_CAPTURE_ESCROW_V1_1_ADDRESS, abi: escrowAbi } as const;
  const read = <T>(work: Promise<T>): Promise<T> =>
    work.catch((error: unknown) => {
      throw new Error(`${config.chain} could not be read just now: ${brief(error)} Nothing was sent. Try again in a minute.`);
    });
  const unsent = (error: unknown) => {
    const poor = (error instanceof BaseError && error.walk((cause) => cause instanceof InsufficientFundsError)) || /insufficient funds|exceeds the balance|gas required exceeds allowance/i.test(`${firstLine(error)} ${brief(error)}`);
    return new Error(poor ? `${account.address} needs a little ETH on ${config.chain} for the gas to take the payment back. Nothing was sent. Send it some, then call again.` : `The reclaim could not be sent: ${brief(error)} The payment is still in escrow.`);
  };

  return {
    now: async () => Number((await read(client.getBlock())).timestamp),
    async state(hash) {
      const [collected, held, refundable] = await read(client.readContract({ ...escrow, functionName: "paymentState", args: [hash] }));
      return { collected, held, refundable };
    },
    async reclaim(info) {
      const signed = await client
        .simulateContract({ ...escrow, account, functionName: "reclaim", args: [info] })
        .then(() => wallet.prepareTransactionRequest({ to: escrow.address, data: encodeFunctionData({ abi: escrowAbi, functionName: "reclaim", args: [info] }) }))
        .then((request) => wallet.signTransaction(request))
        .catch((error: unknown) => {
          throw unsent(error);
        });
      const tx = keccak256(signed);
      try {
        await client.sendRawTransaction({ serializedTransaction: signed });
      } catch (error) {
        // A node that answered with a refusal took nothing. Past that, the reclaim may confirm whatever came back.
        const answered = error instanceof BaseError && error.walk((cause) => cause instanceof RpcRequestError || cause instanceof RpcError);
        if (answered && !error.walk((cause) => cause instanceof InternalRpcError)) throw unsent(error);
        return { tx, unconfirmed: `no answer came when it was sent (${unstopped(brief(error))})` };
      }
      const receipt = await client
        .waitForTransactionReceipt({ hash: tx, timeout: 40_000 })
        .catch((error: unknown) => (error instanceof WaitForTransactionReceiptTimeoutError ? "it has not confirmed yet" : `its receipt could not be read (${unstopped(brief(error))})`));
      if (typeof receipt === "string") return { tx, unconfirmed: receipt };
      if (receipt.status !== "success") throw new Error(`The reclaim ${tx} reverted. Call again to read where the payment stands.`);
      return { tx };
    },
  };
}

export interface Reclaims {
  /** Takes back what the escrow still holds of an order's payment, or says why there is nothing to take back yet or any more. */
  reclaim(order: string, signal?: AbortSignal): Promise<unknown>;
}

export interface ReclaimsOptions {
  config: Pick<Config, "network" | "chainId" | "chain" | "token" | "rpc" | "payTo">;
  /** Called when the tool is used, so the server can start without a key. */
  signer: () => PrivateKeyAccount;
  holds: Holds;
  /** The desk's own view of an order. */
  view: (order: string) => Promise<unknown>;
  connect?: (config: Pick<Config, "chainId" | "chain" | "rpc">, account: PrivateKeyAccount) => EscrowChain;
}

export function createReclaims({ config, signer, holds, view, connect = createEscrowChain }: ReclaimsOptions): Reclaims {
  let chain: EscrowChain | undefined;

  async function paymentOf(order: string): Promise<Held> {
    const kept = await holds.find(order);
    if (kept) return kept;
    const read = (await view(order)) as { network?: unknown; escrow?: { paymentInfo?: unknown }; error?: unknown; state?: unknown };
    const info = readInfo(read.escrow?.paymentInfo);
    if (info && typeof read.network === "string") return { network: read.network, orders: [order as Hex], info };
    if (typeof read.error === "string") throw new Error(`This server has no record of this order's payment, and the desk did not give it: ${read.error} Nothing was sent. Try again in a minute.`);
    if (read.state === "deleted") throw new Error("This server has no record of this order's payment, and the desk has deleted the order's data. Nothing was sent.");
    throw new Error("This order was not paid into escrow, so there is nothing to take back from one. Read it with brainchain_get_task. Nothing was sent.");
  }

  async function take(order: string, signal?: AbortSignal): Promise<unknown> {
    const account = signer();
    const { network, info, orders } = await paymentOf(order);
    if (network !== config.network) {
      throw new Error(`This order's payment is in escrow on ${paidOn(network).chain}, and this server pays on ${config.chain}. Set BRAINCHAIN_PAY_ON and BRAINCHAIN_NETWORK to the chain it was paid on and restart the server. Nothing was sent.`);
    }
    if (info.payer.toLowerCase() !== account.address.toLowerCase()) throw new Error(`This order was paid by ${info.payer}, and only that wallet can take the payment back. This server signs with ${account.address}. Nothing was sent.`);

    chain ??= connect(config, account);
    const hash = hashOf(info, config.chainId);
    const [{ collected, held, refundable }, now] = await Promise.all([chain.state(hash), chain.now()]);
    const deadline = new Date(info.authorizationExpiry * 1000).toISOString();
    const amount = (units: bigint) => `${formatUnits(units)} ${config.token}`;
    const stands = { order, escrow: AUTH_CAPTURE_ESCROW_V1_1_ADDRESS, paymentInfoHash: hash, captureDeadline: deadline, held: amount(held) };
    // One payment holds a whole staged job, so what comes back is for every stage still undecided or refused.
    const job = orders.length > 1 ? " One payment holds the whole job, so this covers every stage." : "";

    if (!collected) {
      const pending = now <= info.preApprovalExpiry;
      return { ...stands, state: "not-held", done: !pending, next: `The escrow on ${config.chain} has not taken this payment, so there is nothing to take back.${pending ? ` The authorization can still be used until ${new Date(info.preApprovalExpiry * 1000).toISOString()}.` : " Its authorization has lapsed, so nothing was or will be charged."}` };
    }
    if (held === 0n) {
      const next =
        refundable > 0n
          ? `The escrow on ${config.chain} holds nothing more of this payment: BrainChain accepted work this payment was for, so the escrow released ${amount(refundable)} to ${info.receiver.toLowerCase() === config.payTo.toLowerCase() ? "it" : `the seller ${info.receiver}`}, and anything beyond that went back to this wallet.`
          : `The escrow on ${config.chain} holds nothing of this payment: it already went back to this wallet.`;
      return { ...stands, state: refundable > 0n ? "captured" : "returned", done: true, next };
    }
    if (now < info.authorizationExpiry) {
      return { ...stands, state: "held", done: false, next: `BrainChain can decide this payment until ${deadline}, and the escrow lets this wallet take it back only after that. Nothing was sent. Call again then if the order is still undecided.${job}`, retryAfterSeconds: info.authorizationExpiry - now };
    }

    if (signal?.aborted) throw new Error("The call was cancelled before anything was sent. The payment is still in escrow.");
    const { tx, unconfirmed } = await chain.reclaim(info);
    if (unconfirmed) {
      return { ...stands, state: "reclaiming", tx, done: false, next: `The reclaim ${tx} was sent on ${config.chain}, and ${unconfirmed}. Call again after retryAfterSeconds: it says whether the payment came back, and can never take it back twice.`, retryAfterSeconds: 60 };
    }
    return { ...stands, state: "reclaimed", held: amount(0n), reclaimed: amount(held), tx, done: true, next: `The escrow on ${config.chain} returned ${amount(held)} to this wallet in ${tx}.${job}` };
  }

  /** One at a time: each transaction takes its nonce from the node, and a second call for the same payment then finds it returned. */
  let queue: Promise<unknown> = Promise.resolve();
  return {
    reclaim(order, signal) {
      const turn = queue.then(() => take(order, signal));
      queue = turn.catch(() => undefined);
      return turn;
    },
  };
}
