import { AUTH_CAPTURE_ESCROW_V1_1_ADDRESS as ESCROW, EIP3009_TOKEN_COLLECTOR_ADDRESS as COLLECTOR } from "@x402/evm";
import { BaseError, createPublicClient, createWalletClient, defineChain, encodeAbiParameters, http, keccak256, parseAbi, parseAbiParameters, toBytes, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/** The escrow's PaymentInfo as JSON holds it, and as BrainChain's grade route takes it: the amount in decimal, the salt in hex. */
export interface PaymentInfo {
  operator: Address;
  payer: Address;
  receiver: Address;
  token: Address;
  maxAmount: string;
  preApprovalExpiry: number;
  authorizationExpiry: number;
  refundExpiry: number;
  minFeeBps: number;
  maxFeeBps: number;
  feeReceiver: Address;
  salt: Hex;
}

const INFO =
  "(address operator, address payer, address receiver, address token, uint120 maxAmount, uint48 preApprovalExpiry, uint48 authorizationExpiry, uint48 refundExpiry, uint16 minFeeBps, uint16 maxFeeBps, address feeReceiver, uint256 salt)";
const [infoTuple] = parseAbiParameters(INFO);
const INFO_TYPEHASH = keccak256(toBytes(`PaymentInfo${INFO.replaceAll(", ", ",")}`));

const JUDGED_CAPTURE = parseAbi([
  `function authorize(${INFO} paymentInfo, uint256 amount, address tokenCollector, bytes collectorData)`,
  "error WrongOperator()",
  "error WrongToken()",
  "error PartialHold()",
  "error OverCap()",
  "error NoBrain()",
  "error DeadlineTooSoon()",
]);
const PAYMENT_STATE = parseAbi(["function paymentState(bytes32 paymentInfoHash) view returns (bool hasCollectedPayment, uint120 capturableAmount, uint120 refundableAmount)"]);

const onChain = (info: PaymentInfo) => ({ ...info, maxAmount: BigInt(info.maxAmount), salt: BigInt(info.salt) });

/** What the buyer signs as the payment's salt: the task, the bar in basis points and when the windows close. */
export const saltOf = (task: Hex, barBps: number, windowsClose: number): Hex => toHex((BigInt(task) << 64n) | (BigInt(barBps) << 48n) | BigInt(windowsClose), { size: 32 });

/** The escrow's own id for a payment. */
export function paymentId(info: PaymentInfo, chainId: number): Hex {
  const inner = keccak256(encodeAbiParameters([{ type: "bytes32" }, infoTuple], [INFO_TYPEHASH, onChain(info)]));
  return keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "bytes32" }], [BigInt(chainId), ESCROW, inner]));
}

/** A buyer's payment for one order, as the seller keeps it. */
export interface Payment {
  id: Hex;
  chain: `eip155:${number}`;
  info: PaymentInfo;
  signature: Hex;
  /** Unix seconds. Nothing is paid out before it. */
  windowsClose: number;
  /** Set once the escrow held it. */
  held?: boolean;
  tx?: Hex;
}

export interface Escrow {
  chain: `eip155:${number}`;
  /** BrainChain's JudgedCapture, which pays the seller or returns the payment on BrainChain's decision. */
  contract: Address;
  /** `none` until the payment is collected, `gone` once it has left. */
  state(payment: Payment): Promise<"none" | "held" | "gone">;
  /** Throws when the escrow would not take the payment as signed. Sends nothing. */
  check(payment: Payment): Promise<void>;
  /** Puts the payment into escrow and waits for the transaction. The seller's wallet pays the gas. */
  hold(payment: Payment): Promise<Hex>;
}

export function createEscrow({ chain, contract, rpc, key }: { chain: `eip155:${number}`; contract: Address; rpc: string; key: Hex }): Escrow {
  const account = privateKeyToAccount(key);
  const id = Number(chain.split(":")[1]);
  const viemChain = defineChain({ id, name: chain, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const transport = http(rpc);
  const client = createPublicClient({ chain: viemChain, transport });
  const wallet = createWalletClient({ account, chain: viemChain, transport });
  let last: Promise<unknown> = Promise.resolve();

  const simulate = async ({ info, signature }: Payment) => {
    const { request } = await client
      .simulateContract({ account, address: contract, abi: JUDGED_CAPTURE, functionName: "authorize", args: [onChain(info), BigInt(info.maxAmount), COLLECTOR, signature] })
      .catch((error: unknown) => {
        throw error instanceof BaseError ? new Error(error.shortMessage.replace(/\s+/g, " ")) : error;
      });
    return request;
  };

  return {
    chain,
    contract,
    async state(payment) {
      const [collected, capturable] = await client.readContract({ address: ESCROW, abi: PAYMENT_STATE, functionName: "paymentState", args: [payment.id] });
      return !collected ? "none" : capturable > 0n ? "held" : "gone";
    },
    check: async (payment) => void (await simulate(payment)),
    hold(payment) {
      // One at a time: two transactions prepared together would take the same nonce.
      const sent = last.then(async () => {
        const tx = await wallet.writeContract(await simulate(payment));
        const { status } = await client.waitForTransactionReceipt({ hash: tx, timeout: 60_000 });
        if (status !== "success") throw new Error(`the transaction reverted (${tx})`);
        return tx;
      });
      last = sent.catch(() => undefined);
      return sent;
    },
  };
}
