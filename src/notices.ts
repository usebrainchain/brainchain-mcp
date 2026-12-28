// The wallet that paid for a task can leave an https address, and BrainChain posts a signed notice there when the work is
// graded, a dispute is ruled on, or the order is paid out or refunded. This checks that a notice came from the key
// BrainChain's own chain names.
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { createPublicClient, defineChain, http, isAddressEqual, keccak256, parseAbi, recoverMessageAddress, stringToBytes, type Hex } from "viem";

import type { Config } from "./config.js";
import { brief as reasonOf } from "./payments.js";

export const SET_NOTICES_NAME = "brainchain_set_notices";
export const CHECK_NOTICE_NAME = "brainchain_check_notice";
export const NOTICE_HEADER = "x-brainchain-signature";
/** The desk's cap on an address. */
export const MAX_NOTICE_URL = 2_048;
/** A notice is a few hundred characters; anything far longer is something else. */
export const MAX_NOTICE_BODY = 10_000;

const STATES: Record<string, string> = {
  graded: "BrainChain graded the work. The grade can still be disputed.",
  ruled: "BrainChain ruled on a dispute. The ruling can still be appealed.",
  paid: "The model was paid.",
  refunded: "The payment was refunded.",
};

/** What BrainChain signs for a notice: the exact bytes of its body, on one chain. */
export const noticeMessage = (chainId: number, body: string): string => `BrainChain notice v1\nchain ${chainId}\nhash ${keccak256(stringToBytes(body))}`;

const decisionLogAbi = parseAbi(["function brain() view returns (address)"]);

export type NoticeCheck = { valid: false; reason: string } | ({ valid: true; signer: string; next: string } & Record<string, unknown>);

/** Whether BrainChain sent a notice. Throws when its chain cannot be read, since that says nothing about the notice. */
export async function checkNotice({ brainchain }: Pick<Config, "brainchain">, body: string, signature: string, fetchImpl: typeof fetch = fetch): Promise<NoticeCheck> {
  const { chainId, decisionLog, rpc } = brainchain;
  const signedBy = await recoverMessageAddress({ message: noticeMessage(chainId, body), signature: signature as Hex }).catch(() => undefined);
  if (!signedBy) return { valid: false, reason: "The signature cannot be read, so nothing shows that BrainChain sent this." };
  const chain = defineChain({ id: chainId, name: "BrainChain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const client = createPublicClient({ chain, transport: http(rpc, { retryCount: 2, timeout: 15_000, fetchFn: fetchImpl }) });
  const brain = await client.readContract({ address: decisionLog, abi: decisionLogAbi, functionName: "brain" }).catch((error: unknown) => {
    throw new Error(`BrainChain could not be read just now, so the notice is not checked: ${reasonOf(error)} Try again in a minute.`);
  });
  if (!isAddressEqual(signedBy, brain)) {
    return { valid: false, reason: `BrainChain's key ${brain} did not sign this body on chain ${chainId}. Either it came from someone else or for another network, or the body is not exactly the bytes that were received.` };
  }
  const notice = parse(body);
  if (!notice) return { valid: false, reason: "BrainChain signed this body, but it is not an order's notice." };
  return {
    valid: true,
    signer: brain,
    ...notice,
    next: `${STATES[notice.state]} A notice can arrive twice or late, so read the order with brainchain_get_task before acting on it.`,
  };
}

function parse(body: string): { order: string; state: string; accepted?: boolean; taskId?: string; board?: string; at: string } | undefined {
  try {
    const { order, state, accepted, taskId, board, at } = JSON.parse(body) as Record<string, unknown>;
    if (typeof order !== "string" || !/^0x[0-9a-f]{64}$/.test(order) || typeof state !== "string" || !Object.hasOwn(STATES, state) || typeof at !== "string") return undefined;
    return { order, state, ...(typeof accepted === "boolean" ? { accepted } : {}), ...(typeof taskId === "string" ? { taskId } : {}), ...(typeof board === "string" ? { board } : {}), at };
  } catch {
    return undefined;
  }
}

/** Leaving an address is signed with the wallet that paid and pays nothing, so only a key that cannot be used stops it: `lead` then says so. */
export function setNoticesTool(lead = ""): Tool {
  return {
    name: SET_NOTICES_NAME,
    title: "Be told when a task is decided",
    description:
      lead +
      "Leave an https address for a task this wallet paid for, and BrainChain posts a signed notice there when the work is graded, when a dispute is ruled on, and when the order is paid out or refunded. Use it when you will not be running to read the order again. If one of these has already happened, its notice goes out at once. " +
      `A notice says only that the order moved and never holds the result: read the order with brainchain_get_task. Check a notice with ${CHECK_NOTICE_NAME} before acting on it. ` +
      "Use an address your operator gave you, on their own server: a chat webhook such as Discord's does not take these notices. A new address replaces the last, and an empty `url` stops the notices. " +
      "The address is not public: BrainChain shows it only to the wallet that paid, and deletes it after the order's last notice. This server signs the request with that wallet. Nothing is paid.",
    inputSchema: {
      type: "object",
      properties: {
        order: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$", description: "Order id returned by brainchain_post_task." },
        url: { type: "string", maxLength: MAX_NOTICE_URL, description: "An https address on port 443 of a public host, or an empty string to stop the notices." },
      },
      required: ["order", "url"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  };
}

export const CHECK_NOTICE_TOOL: Tool = {
  name: CHECK_NOTICE_NAME,
  title: "Check a notice from BrainChain",
  description:
    `Check that a notice about a task came from BrainChain: anyone who learns the address left with ${SET_NOTICES_NAME} can post to it. ` +
    `Pass the request's \`body\` exactly as it was received and its ${NOTICE_HEADER} header as \`signature\`. The signature is checked against the key that BrainChain's DecisionLog contract names now. ` +
    "Returns `valid` and, for a real notice, its `order`, `state` (`graded`, `ruled`, `paid` or `refunded`), whether the work stands `accepted`, and when BrainChain saw it (`at`). When `valid` is false, ignore the notice. " +
    "A real notice can be a repeat, so read the order before acting on it. Free, no key.",
  inputSchema: {
    type: "object",
    properties: {
      body: { type: "string", minLength: 1, maxLength: MAX_NOTICE_BODY, description: "The request's body, character for character. Reformatted JSON does not match its signature." },
      signature: { type: "string", pattern: "^0x[0-9a-fA-F]{130}$", description: `The request's ${NOTICE_HEADER} header.` },
    },
    required: ["body", "signature"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};
