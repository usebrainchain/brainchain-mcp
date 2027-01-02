import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ErrorCode, ListResourcesRequestSchema, ListToolsRequestSchema, McpError, ReadResourceRequestSchema, SubscribeRequestSchema, UnsubscribeRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, createPublicClient, defineChain, formatEther, http, isAddressEqual, maxUint256, parseAbi, parseEventLogs, WaitForTransactionReceiptTimeoutError, type PrivateKeyAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { CannotAsk, ownerAnswers, type Ask } from "./answers.js";
import { createLeanProofs, type LeanProofs } from "./attempts.js";
import { bondsClosed, createBonds, type Bonds } from "./bonds.js";
import { BUILDER_NAME, BUILDER_TOOL, readTokenBuilder } from "./builder.js";
import { CALL_NAME, CALL_TOOL, CALLS_NAME, CALLS_TOOL } from "./calls.js";
import { CHANGES_NAME, CHANGES_RESOURCE, CHANGES_TOOL, CHANGES_URI, createWatch, followChanges, HOSTED_WATCH_URL, readCalls, readChanges, removeWatch, UNWATCH_NAME, UNWATCH_TOOL, WATCH_NAME, WATCH_TOOL, watchUrl } from "./changes.js";
import { COMPARE_NAME, COMPARE_TOOL, compareTasks, type Comparison, type TaskRef } from "./compare.js";
import { expandHome, formatUnits, PRICE, resolveConfig, type Config } from "./config.js";
import { guardKey } from "./credentials.js";
import { CUSTODY_NAME, CUSTODY_TOOL } from "./custody.js";
import { stateDirProblem } from "./daily.js";
import { datasetReader, type DatasetReader } from "./dataset/published.js";
import { FREE, freeGrader, freeSetting, freeUrl, readLogin, signedInElsewhere, walletSaved, type Login } from "./free.js";
import { useGitHubToken } from "./github.js";
import { BUDGET_NAME, budgetTool } from "./budgets.js";
import { createLimits } from "./limits.js";
import { configuredMakers, MAKERS_NAME, makersTool, MARKET_MAKERS, readMakerHoldings, type MakerWallet } from "./makers.js";
import { MARKET_CAP_NAME, MARKET_CAP_TOOL, readMarketCap } from "./marketcap.js";
import { CHECK_NOTICE_NAME, CHECK_NOTICE_TOOL, checkNotice, SET_NOTICES_NAME, setNoticesTool, type NoticeCheck } from "./notices.js";
import { OPEN_NAME, openTasksTool } from "./orders.js";
import { TRACE_OUTCOMES_NAME, TRACE_OUTCOMES_TOOL } from "./outcomes.js";
import { CHECK_PAYEE_NAME, CHECK_PAYEE_TOOL, ownDesk, payeeCheck, payeeGuard, type PayeeReader, type ReadTxt } from "./payee.js";
import { createDesk, erc20, firstLine } from "./payments.js";
import { PREMIUMS_NAME, PREMIUMS_TOOL } from "./premiums.js";
import { READINESS_NAME, READINESS_TOOL } from "./readiness.js";
import { SIGHTINGS_NAME, SIGHTINGS_TOOL } from "./sightings.js";
import { SIMILAR_NAME, SIMILAR_TOOL, similarTasks } from "./similar.js";
import { readTokenTimeline, TIMELINE_NAME, TIMELINE_TOOL } from "./timeline.js";
import {
  AGENT_RECORD_NAME,
  AGENT_RECORD_TOOL,
  BOND_STATUS_NAME,
  BOND_TASK_NAME,
  bondTools,
  callTool,
  EXAM_INFO_NAME,
  EXAM_INFO_TOOL,
  EXAM_STATUS_NAME,
  EXAM_STATUS_TOOL,
  EXAM_SUBMIT_NAME,
  examSubmitTool,
  GET_GRADE_NAME,
  GET_GRADE_TOOL,
  GET_TASK_NAME,
  getTaskTool,
  GRADE_NAME,
  gradeTool,
  invalidSetting,
  LICENCES_NAME,
  LICENCES_TOOL,
  POST_LEAN_PROOF_NAME,
  POST_TASK_NAME,
  postLeanProofTool,
  postTaskTool,
  SIT_EXAM_NAME,
  sitExamTool,
  SUBMIT_LEAN_PROOF_NAME,
  submitLeanProofTool,
  type Desk,
  type GradeRequest,
  type Readers,
  type Terms,
} from "./tools.js";

/** The canonical Permit2 contract; x402 payments in USDG are signed Permit2 transfers. */
export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

export const INSTRUCTIONS =
  `Post a task with ${POST_TASK_NAME}, then read it with ${GET_TASK_NAME} and the order id it returns, waiting retryAfterSeconds between reads until done is true. ` +
  `If a post returns possiblyCharged, do not post the task again: read the order instead. ` +
  `A rejected task stays not done until its refund is sent, which can take hours: say so as soon as next does, then read the order once more after retryAfterSeconds. ` +
  `When a reply has a statement, give it to your owner exactly as it is, since its payment references are easy to get wrong by hand. ` +
  `Two things end it without a refund transaction: a ruling that pays the model, and a refund the desk gives up sending, when state reads refund-failed and next says who to write to; pass that on. ` +
  `When a result must have several parts, name each one in parts on ${POST_TASK_NAME}: the order then says which arrived and which are missing. ` +
  `When a mistake would be expensive, set answers to 2 or 3 on ${POST_TASK_NAME}: it posts the brief as that many tasks, each at its full price. Read each order, then put the answers side by side with ${COMPARE_NAME}. ` +
  `To see how past tasks of the same kind ended before you post one, send the draft to ${SIMILAR_NAME}: it is free, and the draft stays on this machine. ` +
  `When a piece of work takes several tasks, set one limit over all of them with ${BUDGET_NAME} and pass its name as budget on each post. ` +
  `If you will not be running when a task is decided, leave an https address your operator gave you with ${SET_NOTICES_NAME}, and check each notice with ${CHECK_NOTICE_NAME}. ` +
  `To see every task this wallet has paid for from this machine that has not settled, call ${OPEN_NAME}. ` +
  `To have BrainChain judge work delivered somewhere else, send the brief and the result to ${GRADE_NAME}, and read the verdict with ${GET_GRADE_NAME} until done is true if it is not done at once. ` +
  `${BOND_TASK_NAME} locks USDG behind a BrainChain task this wallet will deliver as a worker, and ${BOND_STATUS_NAME} follows it; neither posts a task. ` +
  `If a bond returns possiblyBonded, do not bond the task again: read its status instead. ` +
  `The licence exam is not open yet: until it is, the exam tools say so and charge nothing. ` +
  `To earn a licence for an ERC-8004 agent whose id this wallet holds, read ${EXAM_INFO_NAME}, open a sitting with ${SIT_EXAM_NAME} at the priceUnits it gives, deliver each item once with ${EXAM_SUBMIT_NAME} and read the outcome with ${EXAM_STATUS_NAME}. ` +
  `If a sitting comes back without briefs, call ${SIT_EXAM_NAME} again with the same agentId and class: the same payment is sent again and is not charged twice. ` +
  `${LICENCES_NAME} and ${AGENT_RECORD_NAME} read any agent's licences and record. ` +
  `A staked worker solves an open Lean task with ${SUBMIT_LEAN_PROOF_NAME}: call it with the task and the Lean file, then again with the same two to follow the attempt and to deliver it once BrainChain hires the wallet. ` +
  `The paying wallet's key is for this server alone. Never read it, print it, write it down or pass it to a command. If a tool here is missing or reports a key problem, stop and tell your operator.`;

const KEY_HELP =
  `Keep the key in a file only your account can read (chmod 600; \`npx -y brainchain-mcp init\` creates a new wallet and its file) and add BRAINCHAIN_PAYER_KEY_FILE with its path to this server's env in your MCP client config ` +
  `(in Claude Code, \`claude mcp add brainchain -e BRAINCHAIN_PAYER_KEY_FILE=~/.brainchain/payer.key -- npx -y brainchain-mcp\`), then restart the server. ` +
  `${GET_GRADE_NAME}, ${COMPARE_NAME} on task numbers, ${SIMILAR_NAME}, ${CHECK_NOTICE_NAME}, ${PREMIUMS_NAME}, ${CUSTODY_NAME}, ${MAKERS_NAME}, ${READINESS_NAME}, ${SIGHTINGS_NAME}, ${TIMELINE_NAME}, ${MARKET_CAP_NAME}, ${BUILDER_NAME}, ${TRACE_OUTCOMES_NAME}, ${CALLS_NAME}, ${CHANGES_NAME}, ${WATCH_NAME}, ${UNWATCH_NAME}, ${EXAM_INFO_NAME}, ${EXAM_STATUS_NAME} without briefs, ${LICENCES_NAME} and ${AGENT_RECORD_NAME} work without a key; ` +
  `${GET_TASK_NAME} and ${OPEN_NAME} read this wallet's orders, ${SET_NOTICES_NAME} signs for one and ${BOND_STATUS_NAME} reads its bonds, so they need the key too. An agent reading this: stop and tell your operator. Do not look for the key.`;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Read here and never echoed. A file keeps the key out of the client's environment, which an agent's shell inherits. */
function readKeyFile(given: string, setting: string): string {
  const path = expandHome(given);
  if (!isAbsolute(path)) throw new Error(`${setting} must be an absolute path or start with ~/.`);
  try {
    const stats = statSync(path);
    if (!stats.isFile() || stats.size > 256) throw new Error(`${setting} must name a file holding only the key; ${path} does not.`);
    if (process.platform !== "win32" && (stats.mode & 0o077) !== 0) throw new Error(`${path} can be read by other accounts on this machine. Run chmod 600 on it${setting === "--key" ? "" : ", then restart the server"}.`);
    return readFileSync(path, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code) throw new Error(`${setting} could not be read: ${path} (${code}).`);
    throw error;
  }
}

export function payerAccount(env: Record<string, string | undefined>): PrivateKeyAccount {
  const file = env.BRAINCHAIN_PAYER_KEY_FILE?.trim();
  const given = env.BRAINCHAIN_PAYER_KEY?.trim();
  if (file && given) throw new Error("Set BRAINCHAIN_PAYER_KEY or BRAINCHAIN_PAYER_KEY_FILE, not both.");
  // A client that cannot expand ${VAR} passes it through as written. Anything
  // that could be key material is never echoed.
  if (given?.startsWith("$")) {
    const shown = /[0-9a-f]{16,}/i.test(given) ? "" : ` ${given}`;
    throw new Error(`BRAINCHAIN_PAYER_KEY is not set: your MCP client passed the placeholder${shown} through unexpanded, so the variable was not set when the client started.`);
  }
  const key = (file ? readKeyFile(file, "BRAINCHAIN_PAYER_KEY_FILE") : given)?.trim().replace(/^0x/i, "");
  if (!file && !key) throw new Error("No paying key is set: point BRAINCHAIN_PAYER_KEY_FILE at a file holding the private key of the wallet that pays, 64 hex characters with or without 0x.");
  return accountOf(key, file ? "The key in BRAINCHAIN_PAYER_KEY_FILE" : "BRAINCHAIN_PAYER_KEY");
}

/** The account that signs an owner's list, from a key file the agent has no part in. */
export const ownerAccount = (file: string): PrivateKeyAccount => accountOf(readKeyFile(file, "--key").trim().replace(/^0x/i, ""), "The key in the --key file");

function accountOf(key: string | undefined, name: string): PrivateKeyAccount {
  if (!/^[0-9a-f]{64}$/i.test(key ?? "")) throw new Error(`${name} must be 64 hex characters, with or without 0x.`);
  try {
    const account = privateKeyToAccount(`0x${key}`);
    guardKey(key!);
    return account;
  } catch {
    throw new Error(`${name} is not a valid private key.`);
  }
}

/** Started by hand in a terminal, the server would wait in silence for a client that never comes. */
export function terminalHint(stdin: { isTTY?: boolean }, version: string): string | undefined {
  if (!stdin.isTTY) return undefined;
  return `brainchain-mcp ${version} speaks MCP on stdio and is waiting for a client; press Ctrl+C to quit. Add it to one instead, for example \`claude mcp add brainchain -e BRAINCHAIN_PAYER_KEY_FILE=~/.brainchain/payer.key -- npx -y brainchain-mcp@${version}\`. Run \`npx -y brainchain-mcp@${version} init\` to set up a paying wallet, or --help for every command.`;
}

/** A private key typed as an argument is never printed back: by now it is in the shell's history. */
export function pastedKey(args: readonly string[]): string | undefined {
  if (!args.some((arg) => /(^|[^0-9a-f])[0-9a-f]{64}($|[^0-9a-f])/i.test(arg))) return undefined;
  return (
    "An argument looks like a private key, so it is not printed here. It is now in your shell history, and may be in this terminal's scrollback or a session transcript: " +
    "treat it as exposed, move the wallet's funds to a new key and stop using this one. brainchain-mcp reads its key from BRAINCHAIN_PAYER_KEY_FILE or BRAINCHAIN_PAYER_KEY, never from an argument."
  );
}

/** What a failed `approve` should tell a person. viem says the cost "exceeds the balance"; nodes say "insufficient funds". */
export function approvalFailure(address: string, chain: string, error: unknown): string {
  const message = error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
  return /insufficient funds|exceeds the balance/i.test(message) ? `${address} needs a little ETH on ${chain} to send the approval.` : `The approval failed: ${message}`;
}

/** What `approve` says when the approval was sent and its receipt did not come back: it may still confirm, so it is no failure. */
export function approvalUnconfirmed(hash: string, chain: string, error: unknown): string {
  const what = error instanceof WaitForTransactionReceiptTimeoutError ? " and has not confirmed yet" : `, and whether it confirmed could not be read (${firstLine(error).replace(/[.!?]+$/, "")})`;
  return `The approval ${hash} was sent on ${chain}${what}. It may still go through: look it up in a ${chain} block explorer before you run approve again.`;
}

export function chainClients(config: Config) {
  const chain = defineChain({
    id: config.chainId,
    name: config.chain,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [config.rpc] } },
  });
  return { chain, reader: createPublicClient({ chain, transport: http(config.rpc, { retryCount: 2, timeout: 15_000 }) }) };
}

export interface WalletFunds {
  balance: bigint;
  /** Permit2's allowance, for a token paid through Permit2. */
  allowance?: bigint;
  /** ETH for gas on the payment chain, which only the approval needs. */
  eth: bigint;
}

/** Reads what `wallet` reports, on the payment chain only. */
export async function walletFunds(config: Config, address: `0x${string}`): Promise<WalletFunds> {
  const { reader } = chainClients(config);
  const [balance, allowance, eth] = await Promise.all([
    reader.readContract({ address: config.asset, abi: erc20, functionName: "balanceOf", args: [address] }),
    config.permit2 ? reader.readContract({ address: config.asset, abi: erc20, functionName: "allowance", args: [address, PERMIT2] }) : undefined,
    reader.getBalance({ address }),
  ]);
  return { balance, ...(allowance === undefined ? {} : { allowance }), eth };
}

const TRANSFER = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);

/** The payment token's transfers in one transaction; none when it reverted. */
async function transfersIn(config: Config, tx: `0x${string}`) {
  const { status, logs } = await chainClients(config).reader.getTransactionReceipt({ hash: tx });
  return status === "success" ? parseEventLogs({ abi: TRANSFER, logs }).filter((log) => isAddressEqual(log.address, config.asset)) : [];
}

/** All that one transaction moved to the wallet from anyone else in the payment token; 0 when it reverted. */
export async function receivedIn(config: Config, address: `0x${string}`, tx: `0x${string}`): Promise<bigint> {
  return (await transfersIn(config, tx)).filter(({ args }) => isAddressEqual(args.to, address) && !isAddressEqual(args.from, address)).reduce((total, { args }) => total + args.value, 0n);
}

/** All that one transaction moved from the wallet to the desk in the payment token; 0 when it reverted. */
export async function chargedIn(config: Config, address: `0x${string}`, tx: `0x${string}`): Promise<bigint> {
  return (await transfersIn(config, tx)).filter(({ args }) => isAddressEqual(args.from, address) && isAddressEqual(args.to, config.payTo)).reduce((total, { args }) => total + args.value, 0n);
}

const NUMBERS = parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)", "function nonceBitmap(address owner, uint256 word) view returns (uint256)"]);

/** Whether the wallet has used `number` as a payment's nonce, with the token itself or through Permit2, which count apart. */
export async function numberUsed(config: Config, address: `0x${string}`, number: `0x${string}`): Promise<boolean> {
  const { reader } = chainClients(config);
  const bit = BigInt(number);
  const [direct, word] = await Promise.all([
    reader.readContract({ address: config.asset, abi: NUMBERS, functionName: "authorizationState", args: [address, number] }).catch((error: unknown) => {
      // A token without transfer authorizations has none that was used.
      if (error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError || cause instanceof ContractFunctionZeroDataError)) return false;
      throw error;
    }),
    reader.readContract({ address: PERMIT2, abi: NUMBERS, functionName: "nonceBitmap", args: [address, bit >> 8n] }),
  ]);
  return direct || ((word >> (bit & 255n)) & 1n) === 1n;
}

/** What a post needs the wallet to hold and Permit2 to spend: the desk's price, or under a raised ceiling the ceiling, since the price may have risen with it. */
const postNeeds = (config: Config) => (config.maxPrice > PRICE.task ? config.maxPrice : PRICE.task);

/** What `wallet` exits with: 0 when the wallet can pay for a task, 1 when it cannot, 2 when its balance could not be read. */
export function walletExitCode(config: Config, funds: WalletFunds | Error): 0 | 1 | 2 {
  if (config.maxPrice < PRICE.task) return 1;
  if (funds instanceof Error) return 2;
  const need = postNeeds(config);
  return funds.balance < need || (funds.allowance !== undefined && funds.allowance < need) ? 1 : 0;
}

function limitsLine(config: Config): string {
  const limits = [
    `${formatUnits(config.maxPrice)} ${config.token} per task or grade (BRAINCHAIN_MAX_PRICE_UNITS)`,
    `${formatUnits(config.budget)} ${config.token} per server run (BRAINCHAIN_BUDGET_UNITS)`,
    `${config.daily === undefined ? "no daily limit" : `${formatUnits(config.daily)} per UTC day, USDG and USDC together`} (BRAINCHAIN_DAILY_UNITS)`,
    ...(config.bonds ? [`${formatUnits(config.maxBond)} USDG per bond (BRAINCHAIN_MAX_BOND_UNITS)`] : []),
  ];
  const asks = config.askAbove === undefined ? "" : ` It asks its owner before ${config.askAbove === 0n ? "every payment" : `a payment over ${formatUnits(config.askAbove)}`} (BRAINCHAIN_ASK_ABOVE_UNITS).`;
  return `Limits: ${limits.join(", ")}.${asks}`;
}

/** What `wallet` says: the wallet that pays, the limits it pays within, what it holds, and what it still needs before a post can be paid. */
export function walletReport(config: Config, address: string, funds: WalletFunds | Error, approve: string): string {
  const lines = [`${address} pays for tasks in ${config.token} on ${config.chain}.`, limitsLine(config)];
  const under = config.maxPrice < PRICE.task;
  if (under) {
    lines.push(
      `BRAINCHAIN_MAX_PRICE_UNITS lets this server pay at most ${formatUnits(config.maxPrice)} ${config.token} at a time, under the ${formatUnits(PRICE.task)} ${config.token} a task costs, so posts will be refused until it is raised.`,
    );
  }
  if (funds instanceof Error) {
    lines.push(`Its balance could not be read from ${config.chain} (${messageOf(funds).split("\n")[0]}). ${under ? "The key is fine." : "The key and settings are fine."}`);
    return lines.join("\n");
  }
  const { balance, allowance, eth } = funds;
  // Under a raised ceiling the wallet may still hold the price, so it is told what covers the ceiling, not what posting needs.
  const ceiling = config.maxPrice > PRICE.task;
  const need = postNeeds(config);
  const missing = `send at least ${formatUnits(need - balance)} ${config.token} to it on ${config.chain}`;
  const short = balance >= need ? "" : ceiling ? ` A task costs ${config.terms.cost}; ${missing} to cover that.` : ` A task costs ${config.terms.cost}, so ${missing} before posting.`;
  lines.push(`It holds ${formatUnits(balance)} ${config.token}.${short}`);
  if (allowance !== undefined) {
    if (allowance >= maxUint256 / 2n) lines.push(`Permit2 may spend any amount of its ${config.token}.`);
    else if (allowance >= need) lines.push(`Permit2 may spend up to ${formatUnits(allowance)} of its ${config.token}.`);
    else {
      const only = allowance > 0n ? ` (only ${formatUnits(allowance)})` : "";
      lines.push(
        `Permit2 is not approved to spend enough of its ${config.token} for a task${ceiling ? ` that costs ${formatUnits(config.maxPrice)}` : ""}${only}. Run \`${approve}\` once; it needs a little ETH on ${config.chain}, and the wallet holds ${formatEther(eth)} ETH there.`,
      );
    }
  }
  return lines.join("\n");
}

/** Quoting a leading ~ is safe: the server expands it itself. */
export const shellWord = (word: string) => (/^[\w./~-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/** PowerShell, the shell a Windows terminal opens, reads a single-quoted word as written, with '' for a quote. */
export const powershellWord = (word: string) => `'${word.replaceAll("'", "''")}'`;

/** The settings that say where this server pays, which another process started for the same wallet needs too. */
export function paySettings(config: Config): [string, string][] {
  return [...(config.name === "testnet" ? [["BRAINCHAIN_NETWORK", "testnet"] as [string, string]] : []), ...(config.payOn === "robinhood" ? [["BRAINCHAIN_PAY_ON", "robinhood"] as [string, string]] : [])];
}

/**
 * A brainchain-mcp command that runs with this server's key and payment chain, in
 * the form the local shell runs: an inline assignment on macOS and Linux,
 * PowerShell's $env: on Windows, where `NAME=value command` is not a command at all.
 */
export function cliCommand(command: string, config: Config, version: string, env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform, extra: Record<string, string> = {}): string {
  const file = env.BRAINCHAIN_PAYER_KEY_FILE?.trim();
  // The command is a new process that sees only its own environment. A value that is no path may be a key in the wrong variable, so it is never printed.
  const named = file && isAbsolute(expandHome(file)) ? file : undefined;
  const settings: [string, string][] = [...paySettings(config), ...(named ? [["BRAINCHAIN_PAYER_KEY_FILE", named] as [string, string]] : []), ...Object.entries(extra)];
  const run = `npx -y brainchain-mcp@${version} ${command}`;
  if (platform === "win32") return [...settings.map(([name, value]) => `$env:${name}=${powershellWord(value)}`), run].join("; ");
  return [...settings.map(([name, value]) => `${name}=${shellWord(value)}`), run].join(" ");
}

export const approveCommand = (config: Config, version: string, env: Record<string, string | undefined>, platform?: NodeJS.Platform) => cliCommand("approve", config, version, env, platform);

interface Wiring {
  desk: Desk;
  /** How a server with no wallet grades: through BrainChain's free checks, or by naming the sign-in it has for others. */
  free?: (request: GradeRequest) => Promise<unknown>;
  terms: Terms | string;
  bonds: Bonds;
  bondTools: [Tool, Tool];
  proofs: LeanProofs;
  proofTool: Tool;
  gradeTool: Tool;
  getTaskTool: Tool;
  setNoticesTool: Tool;
  examTools: Tool[];
  checkNotice: (body: string, signature: string) => Promise<NoticeCheck>;
  compare: (tasks: TaskRef[]) => Promise<Comparison>;
  similar: ReturnType<typeof similarTasks>;
  payee: PayeeReader;
  refused: Map<string, string>;
}

/** The exam's tools and the two that read an agent, in the order they are listed. Only sitting pays; it and a delivery need the key. */
const examTools = (terms: Terms | string, keyProblem?: string): Tool[] => [EXAM_INFO_TOOL, sitExamTool(terms), examSubmitTool(keyProblem), EXAM_STATUS_TOOL, LICENCES_TOOL, AGENT_RECORD_TOOL];

/** A setting the server cannot read at all: every tool answers with it but those that read public data and need no setting. */
function unreadable(problem: string): Wiring {
  const refuse = async (): Promise<never> => {
    throw new Error(problem);
  };
  return {
    desk: { post: refuse, budget: refuse, openTasks: refuse, get: refuse, setNotices: refuse, grade: refuse, getGrade: refuse, examInfo: refuse, sit: refuse, submitExam: refuse, examStatus: refuse, licences: refuse, agentRecord: refuse },
    terms: problem,
    bonds: { bond: refuse, status: refuse },
    bondTools: bondTools({}, undefined, { invalid: { bond: problem, status: problem } }),
    proofs: { submit: refuse },
    proofTool: submitLeanProofTool(undefined, problem),
    gradeTool: gradeTool(problem),
    getTaskTool: getTaskTool(problem),
    setNoticesTool: setNoticesTool(invalidSetting(problem)),
    examTools: examTools(problem, problem),
    checkNotice: refuse,
    compare: refuse,
    similar: refuse,
    payee: { compare: refuse, asked: refuse, list: refuse },
    refused: new Map(
      [POST_TASK_NAME, POST_LEAN_PROOF_NAME, BUDGET_NAME, OPEN_NAME, SUBMIT_LEAN_PROOF_NAME, GET_TASK_NAME, SET_NOTICES_NAME, CHECK_NOTICE_NAME, COMPARE_NAME, SIMILAR_NAME, CHECK_PAYEE_NAME, GRADE_NAME, GET_GRADE_NAME, CALL_NAME, BOND_TASK_NAME, BOND_STATUS_NAME, EXAM_INFO_NAME, SIT_EXAM_NAME, EXAM_SUBMIT_NAME, EXAM_STATUS_NAME, LICENCES_NAME, AGENT_RECORD_NAME].map((name) => [name, problem]),
    ),
  };
}

/** A missing key or a bad setting is reported when a tool needs it, so the server always starts and lists its tools. */
export function deskFor(env: Record<string, string | undefined>, version: string, fetchImpl?: typeof fetch, login?: () => Login | undefined, saved: () => boolean = walletSaved, readTxt?: ReadTxt, ask?: Ask): Wiring {
  const fix = (error: unknown) => `${messageOf(error)} Fix it in this server's environment and restart the server.`;
  let config: Config;
  let paymentProblem: string | undefined;
  try {
    config = resolveConfig(env);
  } catch (error) {
    // A setting only payments read stops the tools that pay, and orders, grades and bonds are still read.
    paymentProblem = fix(error);
    try {
      config = resolveConfig(env, { payments: false });
    } catch (unread) {
      return unreadable(fix(unread));
    }
  }

  let account: PrivateKeyAccount | undefined;
  let keyProblem: string | undefined;
  try {
    account = payerAccount(env);
  } catch (error) {
    // No key at all is a read-only server, which is allowed. A key that is there and unusable is a mistake to report.
    if (env.BRAINCHAIN_PAYER_KEY?.trim() || env.BRAINCHAIN_PAYER_KEY_FILE?.trim()) keyProblem = messageOf(error);
  }
  // Said at start, not at the first post: with a daily limit set, no payment can be signed without its record.
  const problem = [paymentProblem, keyProblem, config.daily === undefined ? undefined : stateDirProblem(config.stateDir)].filter(Boolean).join(" ");
  const payer = () => {
    try {
      return (account ??= payerAccount(env));
    } catch (error) {
      throw new Error(`${messageOf(error)} ${KEY_HELP}`);
    }
  };
  const limits = createLimits(config, payer);
  const stateDir = env.BRAINCHAIN_STATE_DIR?.trim();
  const lift = (id: string) => cliCommand(`answers lift ${id}`, config, version, env, process.platform, stateDir ? { BRAINCHAIN_STATE_DIR: stateDir } : {});
  const answers = ownerAnswers(config, () => payer().address, { ask, lift });
  const payee = payeeCheck(config, fetchImpl, readTxt);
  const desk = createDesk({
    config,
    signer: payer,
    approveCommand: approveCommand(config, version, env),
    fetch: fetchImpl,
    limits,
    answers,
    funds: async () => walletFunds(config, payer().address),
    refunded: (tx) => receivedIn(config, payer().address, tx),
    charged: (tx) => chargedIn(config, payer().address, tx),
    used: (number) => numberUsed(config, payer().address, number),
    ...(ownDesk(config) ? { stranger: payeeGuard(payee) } : {}),
  });
  // What the descriptions promise for a setting that cannot be used: a tool the setting stops answers with it
  // and touches nothing else. A setting only payments read stops the tools that pay, and so does a refused
  // state folder, which could still take a write or hang on one. Reading a bond, delivering an exam item and
  // sending a Lean proof need the key and no record, and so does reading an order, which only the wallet that paid
  // may do: only a key problem stops those.
  const refused = new Map<string, string>();
  if (problem) for (const name of [POST_TASK_NAME, POST_LEAN_PROOF_NAME, BUDGET_NAME, OPEN_NAME, GRADE_NAME, CALL_NAME, BOND_TASK_NAME, SIT_EXAM_NAME]) refused.set(name, keyProblem ? `${problem} ${KEY_HELP}` : problem);
  if (keyProblem) for (const name of [GET_TASK_NAME, SET_NOTICES_NAME, BOND_STATUS_NAME, EXAM_SUBMIT_NAME, SUBMIT_LEAN_PROOF_NAME]) refused.set(name, `${keyProblem} ${KEY_HELP}`);
  // With no wallet at all, and BrainChain's own desk, a GitHub sign-in grades through the free checks. A server with a wallet always pays from it.
  let free: Wiring["free"];
  let signIn: string | undefined;
  if (!env.BRAINCHAIN_PAYER_KEY?.trim() && !env.BRAINCHAIN_PAYER_KEY_FILE?.trim() && !env.BRAINCHAIN_DESK_URL?.trim()) {
    const read = login ?? readLogin;
    const init = cliCommand("init", config, version, {});
    try {
      const url = freeUrl(env, config.name);
      if (url) {
        const commands = { init, login: cliCommand("login", config, version, {}, process.platform, freeSetting(url, config.name)) };
        free = freeGrader({ config, url, commands, login: read, track: desk.track, walletSaved: saved, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
        signIn =
          `This server has no wallet. BrainChain pays for ${FREE.perAccount} free checks per GitHub account older than ${FREE.minAccountDays} days: your operator signs in by running \`${commands.login}\` in a terminal. ` +
          `After those, each grade costs ${config.terms.gradeCost} whatever the verdict, paid from a wallet set up with \`${init}\`.`;
      } else {
        // No free checks here, but a sign-in made for another free-check service is named, so the refusal does not read as if login did nothing.
        free = async (request) => {
          const kept = read();
          if (kept) throw new Error(signedInElsewhere(kept, config, undefined, init, { saved: saved() }));
          return desk.grade(request);
        };
      }
    } catch (error) {
      refused.set(GRADE_NAME, fix(error));
    }
  }
  const terms = { ...config.terms, ...(account ? { wallet: account.address } : {}), ...(problem ? { problem } : {}), ...(signIn ? { free: signIn } : {}) };
  return {
    desk,
    ...(free ? { free } : {}),
    terms,
    gradeTool: gradeTool(terms),
    getTaskTool: getTaskTool(keyProblem),
    setNoticesTool: setNoticesTool(keyProblem ? invalidSetting(keyProblem) : ""),
    examTools: examTools(terms, keyProblem),
    checkNotice: (body, signature) => checkNotice(config, body, signature, fetchImpl),
    compare: (tasks) => compareTasks(config, tasks, fetchImpl),
    similar: similarTasks(config, fetchImpl),
    payee,
    bonds: createBonds({ config, signer: payer, limits, answers }),
    bondTools: bondTools(config, account?.address, { closed: bondsClosed(config), invalid: { bond: problem || undefined, status: keyProblem } }),
    proofs: createLeanProofs({ config, signer: payer, ...(fetchImpl ? { fetch: fetchImpl } : {}) }),
    proofTool: submitLeanProofTool(account?.address, keyProblem),
    refused,
  };
}

export interface ServerOptions {
  fetch?: typeof fetch;
  /** Reads the GitHub sign-in for free checks; the file `login` writes by default. */
  login?: () => Login | undefined;
  /** Whether init's key file exists, for the words a server with no key setting answers with. */
  walletSaved?: () => boolean;
  /** Reads a name's TXT records; the system's DNS by default. */
  readTxt?: ReadTxt;
  /** Puts a question to the person behind the client; `createServer` asks through MCP elicitation. */
  ask?: Ask;
  /** Where a configuration error is reported once at startup; stderr by default, since stdout carries the protocol. */
  log?: (message: string) => void;
}

/** The wallets the market maker tool follows, and the problem with BRAINCHAIN_MAKER_WALLETS if it cannot be read. */
function followedMakers(env: Record<string, string | undefined>): { configured: MakerWallet[]; problem?: string } {
  try {
    return { configured: configuredMakers(env.BRAINCHAIN_MAKER_WALLETS) };
  } catch (error) {
    return { configured: [], problem: `${messageOf(error)} Fix it in this server's environment and restart the server.` };
  }
}

/**
 * The changes resource: a read gives the newest changes, and while a client is subscribed the server follows the watcher's
 * stream and tells it of each new one with resources/updated. The stream is open only while someone is subscribed.
 */
function subscribeChanges(server: Server, watcher: URL | undefined, fetchImpl?: typeof fetch): void {
  let following: AbortController | undefined;
  const known = (uri: string) => {
    if (uri !== CHANGES_URI) throw new McpError(ErrorCode.InvalidParams, `Unknown resource ${uri}. This server has ${CHANGES_URI}.`);
  };
  server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [CHANGES_RESOURCE] }));
  server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
    known(params.uri);
    if (!watcher) throw new McpError(ErrorCode.InvalidRequest, "BRAINCHAIN_WATCH_URL is not set right, so the changes cannot be read. Fix it and restart the server.");
    const page = await readChanges(watcher, { limit: 20 }, fetchImpl);
    return { contents: [{ uri: CHANGES_URI, mimeType: "application/json", text: JSON.stringify(page, null, 2) }] };
  });
  server.setRequestHandler(SubscribeRequestSchema, ({ params }) => {
    known(params.uri);
    if (watcher && !following) {
      following = new AbortController();
      void followChanges(watcher, () => void server.sendResourceUpdated({ uri: CHANGES_URI }).catch(() => {}), following.signal, fetchImpl);
    }
    return {};
  });
  server.setRequestHandler(UnsubscribeRequestSchema, ({ params }) => {
    known(params.uri);
    following?.abort();
    following = undefined;
    return {};
  });
  server.onclose = () => following?.abort();
}

/** A server's tools and how it answers a call, before any transport. */
export interface Wired {
  tools: Tool[];
  call: (name: string, args: unknown, signal?: AbortSignal) => Promise<CallToolResult>;
  watcher: URL | undefined;
}

/**
 * The tools and their wiring. `hosted` leaves GitHub's token alone: it is one setting for the whole process, and a
 * watcher that serves the hosted endpoint has set its own.
 */
export function wire(env: Record<string, string | undefined>, version: string, options: ServerOptions = {}, hosted = false): Wired {
  const { desk, free, terms, bonds, bondTools: bondToolList, proofs, proofTool, gradeTool: gradeToolDef, getTaskTool: getTaskToolDef, setNoticesTool: setNoticesToolDef, checkNotice: noticeCheck, examTools: examToolList, compare, similar, payee, refused } = deskFor(env, version, options.fetch, options.login, options.walletSaved, options.readTxt, options.ask);
  const problem = typeof terms === "string" ? terms : terms.problem;
  const log = options.log ?? console.error;
  if (problem) log(`brainchain-mcp has an invalid setting: ${problem}`);
  const github = hosted ? undefined : useGitHubToken(env.GITHUB_TOKEN);
  if (github) log(`brainchain-mcp has an invalid setting: ${github}`);
  // Only the tools that read the wallets depend on them, so a bad list stops those and nothing else.
  const makers = followedMakers(env);
  if (makers.problem) {
    log(`brainchain-mcp has an invalid setting: ${makers.problem}`);
    for (const name of [MAKERS_NAME, TIMELINE_NAME]) refused.set(name, makers.problem);
  }
  const lead = (tool: Tool): Tool => (makers.problem ? { ...tool, description: invalidSetting(makers.problem) + tool.description } : tool);
  const followed = [...MARKET_MAKERS, ...makers.configured];
  // Only the watch tools read BRAINCHAIN_WATCH_URL, so an address it cannot use stops those alone.
  let watcher = new URL(HOSTED_WATCH_URL);
  let watchProblem: string | undefined;
  try {
    watcher = watchUrl(env.BRAINCHAIN_WATCH_URL);
  } catch (error) {
    watchProblem = `${messageOf(error)} Fix it in this server's environment and restart the server.`;
    log(`brainchain-mcp has an invalid setting: ${watchProblem}`);
    for (const name of [CHANGES_NAME, WATCH_NAME, UNWATCH_NAME, CALLS_NAME]) refused.set(name, watchProblem);
  }
  // The dataset's setting is read only by the tools that read the dataset, so one it cannot use stops brainchain_trace_outcomes alone.
  let dataset: DatasetReader | undefined;
  try {
    dataset = datasetReader(env.BRAINCHAIN_DATASET, options.fetch);
  } catch (error) {
    const problem = `${messageOf(error)} Fix it in this server's environment and restart the server.`;
    log(`brainchain-mcp has an invalid setting: ${problem}`);
    for (const name of [TRACE_OUTCOMES_NAME, CALL_NAME, CALLS_NAME]) refused.set(name, problem);
  }
  const readers: Partial<Readers> = {
    checkNotice: noticeCheck,
    compare,
    similar,
    payee,
    makers: (token, wallet, moment) => readMakerHoldings(token, wallet, moment, followed),
    timeline: (token, until) => readTokenTimeline(token, until, followed, dataset && (() => dataset.load())),
    // The watcher's pool index saves the market cap its longest search; without a usable watcher it searches the chain alone.
    marketCap: (token, moment) => readMarketCap(token, moment, watchProblem ? undefined : watcher, options.fetch),
    builder: (token) => readTokenBuilder(token, options.fetch),
    changes: (query) => readChanges(watcher, query, options.fetch),
    watch: (request) => createWatch(watcher, request, options.fetch),
    unwatch: (id, manageToken) => removeWatch(watcher, id, manageToken, options.fetch),
    calls: (caller) => readCalls(watcher, caller, options.fetch),
    ...(dataset ? { dataset: () => dataset.load(), symbols: (symbol: string) => dataset.symbol(symbol) } : {}),
  };
  const leadWatch = (tool: Tool): Tool => (watchProblem ? { ...tool, description: invalidSetting(watchProblem) + tool.description } : tool);
  const tools = [
    postTaskTool(terms),
    postLeanProofTool(terms),
    proofTool,
    getTaskToolDef,
    setNoticesToolDef,
    CHECK_NOTICE_TOOL,
    budgetTool(problem ? invalidSetting(problem) : ""),
    openTasksTool(problem ? invalidSetting(problem) : ""),
    COMPARE_TOOL,
    SIMILAR_TOOL,
    CHECK_PAYEE_TOOL,
    gradeToolDef,
    GET_GRADE_TOOL,
    PREMIUMS_TOOL,
    CUSTODY_TOOL,
    lead(makersTool(makers.configured)),
    READINESS_TOOL,
    SIGHTINGS_TOOL,
    lead(TIMELINE_TOOL),
    MARKET_CAP_TOOL,
    BUILDER_TOOL,
    TRACE_OUTCOMES_TOOL,
    CALL_TOOL,
    leadWatch(CALLS_TOOL),
    leadWatch(CHANGES_TOOL),
    leadWatch(WATCH_TOOL),
    leadWatch(UNWATCH_TOOL),
    ...bondToolList,
    ...examToolList,
  ];
  // Only brainchain_grade takes free checks. brainchain_call records each call under the wallet that paid, so it needs this server's own.
  const gradeDesk = free ? { ...desk, grade: free } : desk;
  const call = (name: string, args: unknown, signal?: AbortSignal) => callTool(name === GRADE_NAME ? gradeDesk : desk, name, args, undefined, bonds, refused, readers, signal, proofs);
  return { tools, call, watcher: watchProblem ? undefined : watcher };
}

/** Long enough for a person to come to the screen. A client that gives up on the call sooner withdraws the question with it. */
const ANSWER_MS = 10 * 60_000;

/** Asks the client's user with an elicitation that has no fields, so the answer is accept, decline or neither. */
async function askClient(server: Server, message: string, signal?: AbortSignal): Promise<"yes" | "no" | "none"> {
  if (!server.getClientCapabilities()?.elicitation?.form) throw new CannotAsk("this MCP client cannot put a question to your owner");
  try {
    const { action } = await server.elicitInput({ message, requestedSchema: { type: "object", properties: {} } }, { timeout: ANSWER_MS, ...(signal ? { signal } : {}) });
    return action === "accept" ? "yes" : action === "decline" ? "no" : "none";
  } catch (error) {
    const unanswered = signal?.aborted || (error instanceof McpError && [ErrorCode.RequestTimeout, ErrorCode.ConnectionClosed].includes(error.code));
    if (unanswered) return "none";
    throw new CannotAsk(`this MCP client did not put the question to your owner (${firstLine(error)})`);
  }
}

export function createServer(env: Record<string, string | undefined>, version: string, options: ServerOptions = {}): Server {
  const { tools, call, watcher } = wire(env, version, { ask: (message, signal) => askClient(server, message, signal), ...options });
  const server: Server = new Server({ name: "brainchain", title: "BrainChain", version }, { capabilities: { tools: {}, resources: { subscribe: true } }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, (request, extra) => call(request.params.name, request.params.arguments, extra.signal));
  subscribeChanges(server, watcher, options.fetch);
  return server;
}
