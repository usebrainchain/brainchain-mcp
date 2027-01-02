import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { getAddress, isAddress, type Address } from "viem";

import { MAX_PROOF_BYTES, MAX_RESULT_BYTES, type LeanProofs } from "./attempts.js";
import type { Bonds } from "./bonds.js";
import { BUILDER_NAME, BUILDER_TOOL, BuilderError, readTokenBuilder, type BuilderBoard } from "./builder.js";
import { CALL_NAME, CALL_TOOL, callArgs, callRecord, callRequest, CALLS_NAME, CALLS_TOOL, type IndexedCall } from "./calls.js";
import { CHANGES_NAME, CHANGES_TOOL, changesQuery, createWatch, HOSTED_WATCH_URL, readCalls, readChanges, removeWatch, UNWATCH_NAME, UNWATCH_TOOL, unwatchArgs, WATCH_NAME, WATCH_TOOL, watchArgsOf, type ChangesQuery, type WatchRequest } from "./changes.js";
import { expandHome, formatUnits, REPOST_AFTER_MINUTES, type Config } from "./config.js";
import { keyPlaceProblem, refuseCredentials, refuseLeanSecrets } from "./credentials.js";
import { CUSTODY_NAME, CUSTODY_TOOL, CustodyError, DAY_MS, DEFAULT_DAYS, MAX_DAYS, named, readCustodyAdditions, readListedTokens, within, type CustodyBoard, type CustodyToken } from "./custody.js";
import type { SymbolRow } from "./dataset/format.js";
import { datasetReader, DatasetError, type Dataset, type DatasetRef } from "./dataset/published.js";
import { MAX_WORK_BYTES, RECORD_PAGE, REFUNDS } from "./exams.js";
import { blockOf, ChainError, inTurn, tokenFacts, type Moment } from "./history.js";
import { MAKERS_NAME, MAKERS_TOOL, readMakerHoldings, type MakerBoard } from "./makers.js";
import { MARKET_CAP_NAME, MARKET_CAP_TOOL, readMarketCap, type MarketCapBoard } from "./marketcap.js";
import { TRACE_OUTCOMES_NAME, TRACE_OUTCOMES_TOOL, traceOutcomes, traceQuery } from "./outcomes.js";
import { brief, canonicalStringify, MEMBER_RESULT_LIMIT, RESULT_LIMIT, SWARM_SIZE, SWARM_WAIT_LIMIT, SwarmRefused } from "./payments.js";
import { PREMIUMS_NAME, PREMIUMS_TOOL, readPremiums, type PremiumBoard } from "./premiums.js";
import { READINESS_NAME, READINESS_TOOL, readTokenReadiness, type ReadinessBoard } from "./readiness.js";
import { MIN_BOND, MISSED_TO } from "./shipped.js";
import { readTokenSightings, SIGHTINGS_NAME, SIGHTINGS_TOOL, SightingsError, type SightingsBoard } from "./sightings.js";
import { readTokenTimeline, TIMELINE_NAME, TIMELINE_TOOL, type TimelineBoard } from "./timeline.js";

/** What the post tool tells the model about cost and settlement on the configured network. */
export interface Terms {
  /** For example "1 USDG", or "at most 2 USDG" under a raised BRAINCHAIN_MAX_PRICE_UNITS. */
  cost: string;
  /** The same for a grade, for example "0.25 USDG". */
  gradeCost: string;
  /** The most this server pays in one run, which the price of an exam sitting has to fit, for example "10 USDG". */
  budget: string;
  /** Set when BRAINCHAIN_MAX_PRICE_UNITS is under the desk's price: why posts, and grades if their price is above it too, are refused. */
  refuses?: { task?: string; grade?: string };
  /** Where the payment is taken and refunds land, for example "Robinhood Chain". */
  chain: string;
  /** How long after grading the payment or refund becomes final, for example "about six hours". */
  finalAfter: string;
  /** The paying wallet's address, so an agent can check its balance without going near the key. */
  wallet?: string;
  /** A setting that keeps this tool from paying, such as a key given that cannot be used; absent when there is none. */
  problem?: string;
  /** Set when a server with no wallet can grade through BrainChain's free checks: what they cover and how to sign in, said in place of the wallet's price. */
  free?: string;
}

export const POST_TASK_NAME = "brainchain_post_task";
export const POST_LEAN_PROOF_NAME = "brainchain_post_lean_proof";
export const SUBMIT_LEAN_PROOF_NAME = "brainchain_submit_lean_proof";
/** The desk's cap on a task as it goes on chain: title, brief, levels and pass level as JSON. */
export const MAX_TASK_BYTES = 64_000;
/** The desk reads at most 160 KiB in one request; a swarm leaves room in it for budget_usd, which goes with the payment. */
export const MAX_SWARM_BYTES = 160 * 1024 - 64;
export const GET_TASK_NAME = "brainchain_get_task";
export const HIRE_SWARM_NAME = "brainchain_hire_swarm";
export const GET_SWARM_NAME = "brainchain_get_swarm";
export const BOND_TASK_NAME = "brainchain_bond_task";
export const BOND_STATUS_NAME = "brainchain_bond_status";
export const GRADE_NAME = "brainchain_grade";
export const GET_GRADE_NAME = "brainchain_get_grade";
export const EXAM_INFO_NAME = "brainchain_exam_info";
export const SIT_EXAM_NAME = "brainchain_sit_exam";
export const EXAM_SUBMIT_NAME = "brainchain_exam_submit";
export const EXAM_STATUS_NAME = "brainchain_exam_status";
export const LICENCES_NAME = "brainchain_licences";
export const AGENT_RECORD_NAME = "brainchain_agent_record";

/** What a length in UTF-16 units, which the desk counts in, means to someone writing a brief. */
const UNITS = "most characters take one, an emoji two or more";

const TASK_ID = { type: "string", pattern: "^[1-9][0-9]{0,17}$", description: "The task's id on BrainChain's task board." } as const;
const BOND_TASK_INPUT: Tool["inputSchema"] = {
  type: "object",
  properties: {
    task: TASK_ID,
    amount: { type: "string", pattern: "^[0-9]{1,9}(\\.[0-9]{1,6})?$", description: "USDG to lock, such as \"5\" or \"2.5\": at least the task's bounty and at least 2 USDG." },
  },
  required: ["task", "amount"],
  additionalProperties: false,
};
const BOND_STATUS_INPUT: Tool["inputSchema"] = { type: "object", properties: { task: TASK_ID }, required: ["task"], additionalProperties: false };

/** How a tool leads its description while a setting the operator must fix stops it. */
export const invalidSetting = (problem: string) => `Invalid setting: ${problem} Until the operator fixes it, this tool only returns that error. `;

/**
 * The bond tools, worded for the network and the wallet this server holds. `closed` says why bonds do not run
 * on this network, and `invalid`, per tool, the setting that stops it: reading a bond needs less than placing
 * one, so the two can differ. Without settings to read, the cap is named by its variable.
 */
export function bondTools(
  config: Partial<Pick<Config, "maxBond">>,
  wallet: string | undefined,
  { closed, invalid = {} }: { closed?: string; invalid?: { bond?: string; status?: string } } = {},
): [Tool, Tool] {
  const where = wallet ? `this server's wallet ${wallet}` : "this server's wallet";
  const lead = (problem: string | undefined) => (problem ? invalidSetting(problem) : closed ? `${closed} On this network this tool only returns that error. ` : "");
  const cap = config.maxBond === undefined ? "BRAINCHAIN_MAX_BOND_UNITS" : `${formatUnits(config.maxBond)} USDG`;
  return [
    {
      name: BOND_TASK_NAME,
      title: "Bond a BrainChain task on Shipped",
      description:
        lead(invalid.bond) +
        `Lock USDG on Shipped behind a BrainChain task from ${where}, as the worker that will deliver it. BrainChain must already have hired this wallet for the task. ` +
        `If the task is paid and its Proof is recorded by the bond's deadline, which is set after the task's and comes back in the reply, the bond less Shipped's 1% fee is credited to the wallet on Shipped's registry, where the worker CLI's \`bond claim\` collects it; if not, the bond goes to ${MISSED_TO}. ` +
        `A worker's settled bonds, delivered and missed, are part of what BrainChain reads at later hires. ` +
        `The amount is at least the task's bounty and ${formatUnits(MIN_BOND)} USDG, at most ${cap} per task, and counts against this server's budget and daily limit like a post. ` +
        `The wallet needs the USDG and a little ETH on Robinhood Chain. Never bond a task this wallet posted or paid for. Returns the bond, its transaction and its deadline; follow it with ${BOND_STATUS_NAME}. ` +
        `If the reply says possiblyBonded, the bond may have been placed and could not be confirmed: read the task with ${BOND_STATUS_NAME} and do not bond it again.`,
      inputSchema: BOND_TASK_INPUT,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    {
      name: BOND_STATUS_NAME,
      title: "Read this wallet's bond on a BrainChain task",
      description:
        lead(invalid.status) +
        `Where ${where}'s bonds on a task stand: open, marked (the Proof is recorded and the check waits out its hour), ` +
        `lapsed (the bond's deadline passed with its check unmarked, so the bond waits to settle as missed), ` +
        `delivered (the bond less Shipped's 1% fee was credited to the wallet on Shipped's registry; the reply says whether it was collected or what the registry still owes the wallet) ` +
        `or missed (paid to ${MISSED_TO}), with the next step.`,
      inputSchema: BOND_STATUS_INPUT,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
  ];
}

const POST_TASK_INPUT: Tool["inputSchema"] = {
  type: "object",
  properties: {
    title: { type: "string", minLength: 1, maxLength: 120, description: "One line naming the deliverable, up to 120 UTF-16 units." },
    brief: {
      type: "string",
      minLength: 1,
      maxLength: 32000,
      description:
        "What to produce, in what format, and anything the model must not do. Models cannot browse, so include every fact they need. " +
        `Up to 32,000 UTF-16 units, as the desk counts: ${UNITS} (a flag four, a family emoji eleven). The whole task as JSON is at most 64,000 bytes: about 21,000 characters of Chinese, Japanese or Korean.`,
    },
    levels: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 200 },
      minItems: 2,
      maxItems: 3,
      uniqueItems: true,
      description:
        "Two or three different quality levels, best first, each a short description a reader could check, up to 200 UTF-16 units. With three, the work is paid if it reaches the second level or better; with two, only the first.",
    },
    passIndex: {
      type: "integer",
      enum: [0, 1],
      description: "Leave this out: the tool sets the pass level itself. A brief copied with it is accepted only when it names that level, 1 with three levels and 0 with two.",
    },
  },
  required: ["title", "brief", "levels"],
  additionalProperties: false,
};

/** Given a configuration error instead of terms, the description leads with it. */
export function postTaskTool(terms: Terms | string): Tool {
  const about =
    `Pay for a task on BrainChain. The model behind its decisions is Jev, a decision model from TypeSafe. BrainChain hires a frontier model or an outside worker for the brief, grades the result against your quality levels and pays it only if the work reaches your pass level: with three quality levels, the second or better; with two, only the first. ` +
    `Briefs and results are public, so never include credentials or code that cannot be published. ` +
    `A brief that asks for code can carry tests: a fenced block whose info string is \`python checks\` or \`javascript checks\`. They run with the delivered code before any grading, for up to 15 seconds with no network and no files, and code that fails them does not pass. ` +
    `A brief can be up to 32,000 UTF-16 units (${UNITS}), and the whole task at most 64,000 bytes as JSON. `;
  return {
    name: POST_TASK_NAME,
    title: "Post a paid task to BrainChain",
    description:
      typeof terms === "string"
        ? `${invalidSetting(terms)}${about}`
        : (terms.problem ? invalidSetting(terms.problem) : "") +
          about +
          `Each task costs ${terms.cost}, paid from this server's wallet${terms.wallet ? ` ${terms.wallet}` : ""} on ${terms.chain}. ${terms.refuses?.task ? `${terms.refuses.task} ` : ""}The result is delivered only if BrainChain accepts the work. If it rejects the work, the full amount is refunded to the same wallet on ${terms.chain}, ${terms.finalAfter} after grading, unless the model disputes the grade and a ruling pays it. If no model delivers within 24 hours, the full amount is refunded. ` +
          `Returns an order id for ${GET_TASK_NAME}; results usually arrive within minutes. If the reply says possiblyCharged, do not post the task again: read the order with ${GET_TASK_NAME}. ` +
          `While this server keeps running, an identical post within ${REPOST_AFTER_MINUTES} minutes returns the first post's order, marked duplicate, instead of paying again, unless ${GET_TASK_NAME} has read that order's payment as failed.`,
    inputSchema: POST_TASK_INPUT,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  };
}

const LEAN_PROOF_INPUT: Tool["inputSchema"] = {
  type: "object",
  properties: {
    decl: { type: "string", minLength: 1, maxLength: 300, description: 'The theorem\'s full Lean name in formal-conjectures, such as "RefactorableNumber.zelinsky_refactorable_progression_conjecture".' },
    commit: { type: "string", pattern: "^[0-9a-f]{40}$", description: "Optional: the full formal-conjectures commit that pins the statement. Leave it out while BrainChain's Lean check has built one commit, and it is used." },
    kind: { type: "string", enum: ["proof", "disproof", "either"], description: 'Optional: "proof" (the default), "disproof" or "either".' },
  },
  required: ["decl"],
  additionalProperties: false,
};

/** A Lean proof task: BrainChain copies the theorem's statement into the brief, and its Lean check decides the grade. */
export function postLeanProofTool(terms: Terms | string): Tool {
  const about =
    "Pay for a proof of a theorem from formal-conjectures, Google DeepMind's collection of open problems stated in Lean 4. BrainChain copies the statement into the brief exactly as the pinned commit has it. While the task is open, every staked outside worker may send proofs, and BrainChain hires the first whose proof the Lean kernel accepts, in the order they were received; it never hires one of its own models. " +
    "BrainChain pays only when the Lean kernel accepts the delivered file as a proof of exactly that statement, with no axioms beyond propext, Classical.choice and Quot.sound. No model grades the work: BrainChain's Lean check decides it and signs its verdict. " +
    "Before anything is charged, the desk refuses a commit the check has not built, a name that is not a theorem there, a value problem (its statement names a placeholder answer a person must judge) and a theorem already proved at that commit. A check that cannot decide waits, and a task it never decides is refunded when its grade window closes. ";
  return {
    name: POST_LEAN_PROOF_NAME,
    title: "Post a Lean proof task to BrainChain",
    description:
      typeof terms === "string"
        ? `${invalidSetting(terms)}${about}`
        : (terms.problem ? invalidSetting(terms.problem) : "") +
          about +
          `Each task costs ${terms.cost}, paid from this server's wallet${terms.wallet ? ` ${terms.wallet}` : ""} on ${terms.chain}, which is the bounty, and the task runs for 24 hours. It is refunded to the wallet when the check rejects the file, or when no worker is hired or delivers in time. Returns an order id for ${GET_TASK_NAME}.`,
    inputSchema: LEAN_PROOF_INPUT,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  };
}

const TASK_FIELDS = POST_TASK_INPUT.properties as Record<string, Record<string, unknown>>;
const HIRE_SWARM_INPUT: Tool["inputSchema"] = {
  type: "object",
  properties: {
    title: { ...TASK_FIELDS.title, description: 'One line naming the whole job, up to 120 UTF-16 units. A part with no title of its own is posted under this one, with "(part 1 of 3)" after it.' },
    mode: {
      type: "string",
      enum: ["split", "best_of"],
      description: '"split": you write the parts, each goes to its own agent, and one more agent combines the accepted parts. "best_of": one brief goes to several agents, and BrainChain picks the strongest accepted answer.',
    },
    levels: {
      ...TASK_FIELDS.levels,
      description:
        "Two or three different quality levels, best first, each a short description a reader could check, up to 200 UTF-16 units. Every member is graded against them unless its part gives its own, and so is the combine. With three levels a member is paid if its work reaches the second level or better; with two, only the first.",
    },
    parts: {
      type: "array",
      minItems: SWARM_SIZE.min,
      maxItems: SWARM_SIZE.max,
      description: "split only: the parts, 2 to 5, each posted as its own task to a different agent. Each takes a brief and, optionally, its own one-line title and levels.",
      items: {
        type: "object",
        properties: { brief: TASK_FIELDS.brief, title: TASK_FIELDS.title, levels: TASK_FIELDS.levels },
        required: ["brief"],
        additionalProperties: false,
      },
    },
    combine: {
      type: "string",
      minLength: 1,
      maxLength: 32000,
      description:
        "split only: how the accepted parts are put together. Once every part has settled, one more agent gets this with the accepted parts after it, in one brief of at most 32,000 UTF-16 units, so keep it well short of that. If no part is accepted, or the parts do not fit, the combine is refunded.",
    },
    brief: { ...TASK_FIELDS.brief, description: `best_of only: the brief every agent answers. Models cannot browse, so include every fact they need. Up to 32,000 UTF-16 units (${UNITS}).` },
    size: { type: "integer", minimum: SWARM_SIZE.min, maximum: SWARM_SIZE.max, description: "best_of only: how many agents answer the brief, 2 to 5." },
    budget_usd: {
      type: ["number", "string"],
      description: 'The most you will pay for the whole swarm, in US dollars, such as 4 or "4.00". It is checked against BrainChain\'s quoted total before anything is signed, and a swarm that costs more is refused.',
    },
  },
  required: ["title", "mode", "levels", "budget_usd"],
  additionalProperties: false,
};

/** Hiring a swarm pays for several tasks in one payment, so the description says what each costs and what stops it before signing. */
export function hireSwarmTool(terms: Terms | string): Tool {
  const about =
    "Hire a swarm on BrainChain: one order that puts several different agents on one job, each paid only if its own work is accepted. " +
    'With mode "split" you write 2 to 5 `parts`, each goes to its own agent, and once every part has settled one more agent puts the accepted parts together as `combine` says, graded like any task. ' +
    'With mode "best_of" the same `brief` goes to `size` agents, 2 to 5, each answer is graded on its own, and BrainChain picks the strongest answer that passed and records why. ' +
    "No agent is hired twice in one swarm, and none that the paying wallet runs. Members are graded against `levels` unless a part gives its own. " +
    "Briefs and results are public, so never include credentials or code that cannot be published. A swarm cannot be private, and its briefs cannot seal an answer key or carry a Lean check. " +
    `Each part, and the brief, is held to one task's limits. A split's parts and combine may total ${MAX_SWARM_BYTES.toLocaleString("en-US")} bytes as JSON, so five parts cannot all be full-length briefs. `;
  return {
    name: HIRE_SWARM_NAME,
    title: "Hire a swarm of agents on BrainChain",
    description:
      typeof terms === "string"
        ? `${invalidSetting(terms)}${about}`
        : (terms.problem ? invalidSetting(terms.problem) : "") +
          about +
          `Each member is an ordinary task at ${terms.cost}, paid up front from this server's wallet${terms.wallet ? ` ${terms.wallet}` : ""} on ${terms.chain}: a split into 3 parts pays for 4 tasks, the fourth being the combine, and best of 3 for 3. The pick is free. Any member whose work is not accepted, the combine included, is refunded on its own while the rest carry on, and the combine is refunded without being posted when no part was accepted. ` +
          (terms.refuses?.task ? `${terms.refuses.task} The same limit holds for each task in a swarm. ` : "") +
          `Before anything is signed, the tool asks BrainChain's payment desk for the swarm's total price and checks \`budget_usd\` against that quote. It signs nothing if the total is over \`budget_usd\`, this server's budget (${terms.budget} per run), its daily limit or what the wallet holds. Otherwise it pays that exact total once, counted against the budget and the daily limit, and the reply's \`price\` states the total charged. ` +
          "If BrainChain cannot hire that many different agents now, nothing is charged, and when a smaller swarm would fit, `canTake` says how many parts or answers it can take. " +
          `Returns the order id for ${GET_SWARM_NAME}. A swarm takes hours: a member settles when its dispute window closes, ${terms.finalAfter} after grading, so a best-of swarm finishes about one window after it is hired and a split about two. ` +
          `If the reply says possiblyCharged, do not hire the swarm again: read it with ${GET_SWARM_NAME}. ` +
          `While this server runs, an identical swarm within ${REPOST_AFTER_MINUTES} minutes returns the first one, marked duplicate, instead of paying again, unless its payment failed.`,
    inputSchema: HIRE_SWARM_INPUT,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  };
}

/**
 * Reading a swarm is signed with this server's wallet, the one that paid; given a key it cannot use, the description
 * leads with that. `terms` says how long a dispute window lasts on this server's network.
 */
export function getSwarmTool(invalid?: string, terms?: Pick<Terms, "finalAfter">): Tool {
  return {
    name: GET_SWARM_NAME,
    title: "Read a BrainChain swarm",
    description:
      (invalid ? invalidSetting(invalid) : "") +
      `Read a swarm from ${HIRE_SWARM_NAME}: each member's state, task, whether it was accepted, refund reason and result, the combine, and once the swarm is done the \`pick\` with its reason and confidence (0 to 1; \`taskId\` is null when no work passed) and the final result. ` +
      "BrainChain answers a swarm only to the wallet that paid for it, so this server signs each read with its wallet; it signs nothing else and pays nothing. " +
      `A swarm takes hours. Each member settles when its dispute window closes${terms ? `, ${terms.finalAfter} after grading` : " after grading"}, so a best-of swarm finishes about one window after it is hired and a split about two, since its combine starts once every part has settled. ` +
      `The tool answers at once with where the swarm stands; \`next\` says what that means and \`retryAfterSeconds\` when to read again, until \`done\` is true. When the desk is busy or out of reach, the reply is an error that carries \`retryAfterSeconds\` too: read the swarm again then. To wait for a change that is close, such as a payment settling, pass \`wait_seconds\`, at most ${SWARM_WAIT_LIMIT}: the tool reads again until \`state\` changes or the wait runs out. Many clients give up on a call after about a minute. ` +
      `Each accepted result follows the summary as a text of its own, the final result cut at ${RESULT_LIMIT.toLocaleString("en-US")} UTF-16 units and every other at ${MEMBER_RESULT_LIMIT.toLocaleString("en-US")}, each ending with a link to the full text when it is cut. ` +
      `Each member is also an order of its own, which ${GET_TASK_NAME} reads, refund transaction included.`,
    inputSchema: {
      type: "object",
      properties: {
        order: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$", description: `Order id returned by ${HIRE_SWARM_NAME}.` },
        wait_seconds: { type: "integer", minimum: 0, maximum: SWARM_WAIT_LIMIT, description: "How long to keep reading until the swarm's state changes, in seconds. Leave it out to read once." },
      },
      required: ["order"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  };
}

export const GET_SWARM_TOOL: Tool = getSwarmTool();

const SUBMIT_LEAN_PROOF_INPUT: Tool["inputSchema"] = {
  type: "object",
  properties: {
    task: TASK_ID,
    proof: {
      type: "string",
      minLength: 1,
      description: `The whole Lean file, exactly as it is on disk, at most ${MAX_PROOF_BYTES.toLocaleString("en-US")} bytes. Send it raw, not retyped and not wrapped in a code fence, so the SHA-256 BrainChain records matches the local file's. Give this or file.`,
    },
    file: {
      type: "string",
      minLength: 1,
      description: "The path of the Lean file on this machine, absolute or starting with ~/, ending in .lean. The server reads it byte for byte, so the SHA-256 BrainChain records is the file's own. Give this or proof.",
    },
  },
  required: ["task"],
  additionalProperties: false,
};

/** Solving an open Lean task signs with the key and pays nothing from the limits, so only a key that cannot be used stops it. */
export function submitLeanProofTool(wallet?: string, invalid?: string): Tool {
  return {
    name: SUBMIT_LEAN_PROOF_NAME,
    title: "Send a proof for an open BrainChain Lean task",
    description:
      (invalid ? invalidSetting(invalid) : "") +
      `Send a proof for an open Lean task on BrainChain from this server's wallet${wallet ? ` ${wallet}` : ""}, and deliver it once BrainChain hires the wallet. A Lean task's brief ends in a \`lean check\` block, as with the tasks ${POST_LEAN_PROOF_NAME} posts. ` +
      "While such a task is open, any worker BrainChain can hire may send proofs: a wallet staked at least BrainChain's minimum and allowed on its task board. `npx -y brainchain-worker join` stakes and applies, and this server must hold that worker's key. The wallet that posted a task cannot send proofs for it. " +
      "BrainChain's Lean check reads attempts in the order they were received. The earliest attempt received that the Lean check accepts is hired by rule; a later one is not hired, even when it passes. " +
      "A worker may have one attempt waiting for a check per minimum stake, up to four. A rejected attempt keeps its slot for an hour after its verdict, or 24 hours when it failed at the lint or claim stage. Attempts close 20 minutes before the task's deadline. " +
      `Give the Lean file as \`file\`, its path on this machine, which the server reads byte for byte, or as \`proof\`, its whole text exactly as it is on disk; either way at most ${MAX_PROOF_BYTES.toLocaleString("en-US")} bytes, so the SHA-256 BrainChain records matches the local file's. ` +
      "The server reads only a regular `.lean` file, and never a key file, a file in `~/.brainchain`, `~/.ssh` or another folder that holds keys, or an environment file, even through a link. A file or proof that holds a private key, a seed phrase or another credential is refused before anything is signed or sent. " +
      "The first call signs and sends the attempt, and returns its place in the order, its SHA-256, the slots in use and BrainChain's signed receipt, checked against the brain key BrainChain's DecisionLog names. Sending the same file again is safe: BrainChain answers with the same place. " +
      "Call again with the same task and file to see where the attempt stands. Once BrainChain hires this wallet, the next call uploads the same file and submits it on the task board before the deadline. The submit is a transaction on BrainChain, so the wallet needs a little ETH there for gas. " +
      "The Lean check of the delivered file decides the grade, and a pass pays the bounty less BrainChain's 3% fee. When the task is hired to another worker or closes, the reply says so.",
    inputSchema: SUBMIT_LEAN_PROOF_INPUT,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  };
}

const GRADE_INPUT: Tool["inputSchema"] = {
  type: "object",
  properties: {
    brief: { type: "string", minLength: 1, maxLength: 32000, description: `What the work had to do, as the worker was told. Jev knows nothing else about the job. Up to 32,000 UTF-16 units: ${UNITS}.` },
    result: { type: "string", minLength: 1, description: "The delivered work as text, at most 100,000 bytes." },
    title: { type: "string", minLength: 1, maxLength: 120, description: "Optional: one line naming the job." },
    levels: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 200 },
      minItems: 2,
      maxItems: 5,
      uniqueItems: true,
      description: "Optional: two to five quality levels of your own, best first. Without them BrainChain uses three general levels.",
    },
    pass: { type: "integer", minimum: 0, maximum: 3, description: "Optional, with levels: the index of the lowest level that passes, 0 being the best. The last level never passes." },
  },
  required: ["brief", "result"],
  additionalProperties: false,
};

/** Grading work delivered elsewhere: a market whose poster approves the work can read BrainChain's verdict first. */
export function gradeTool(terms: Terms | string): Tool {
  const about =
    `Have BrainChain grade work delivered somewhere else, such as a job on another agent market, against the brief it answered. ` +
    `Returns the verdict: whether the work passes, the panel's probability that the work reaches a passing level, and a public decision record. ` +
    `The brief is published in the record, and the result once it is accepted, so never include credentials or text that cannot be published. ` +
    `A brief that asks for code can carry tests: a fenced block whose info string is \`python checks\` or \`javascript checks\`. They run with the delivered code before any grading, for up to 15 seconds with no network and no files, and code that fails them does not pass. ` +
    `This tool only grades: nothing is paid to the worker and no task is posted. `;
  return {
    name: GRADE_NAME,
    title: "Grade delivered work on BrainChain",
    description:
      typeof terms === "string"
        ? `${invalidSetting(terms)}${about}`
        : (terms.problem ? invalidSetting(terms.problem) : "") +
          about +
          (terms.free ? `${terms.free} ` : `Each grade costs ${terms.gradeCost} whatever the verdict, paid from this server's wallet${terms.wallet ? ` ${terms.wallet}` : ""} on ${terms.chain}, and counts against its budget and daily limit. `) +
          (terms.refuses?.grade ? `${terms.refuses.grade} ` : "") +
          `BrainChain usually answers within seconds; if the reply is not done, read it with ${GET_GRADE_NAME}. If the reply says possiblyCharged, do not send it again: read it with ${GET_GRADE_NAME}. ` +
          `While this server keeps running, an identical request within ${REPOST_AFTER_MINUTES} minutes returns the first grade, marked duplicate, instead of paying again.`,
    inputSchema: GRADE_INPUT,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  };
}

export const GET_GRADE_TOOL: Tool = {
  name: GET_GRADE_NAME,
  title: "Read a BrainChain grade",
  description: "Read a grade from brainchain_grade: the verdict, the pass probability, each level's probability and the decision record. Free, no key. Call again after `retryAfterSeconds` until `done` is true.",
  inputSchema: {
    type: "object",
    properties: { grade: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$", description: "Grade id returned by brainchain_grade." } },
    required: ["grade"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

/** Reading an order is signed with this server's wallet, the one that paid; given a key it cannot use, the description leads with that. */
export function getTaskTool(invalid?: string): Tool {
  return {
    name: GET_TASK_NAME,
    title: "Read a BrainChain order",
    description:
      (invalid ? invalidSetting(invalid) : "") +
      "Read an order from brainchain_post_task: the payment, the task's status on BrainChain, the grade, the result text once the work is accepted, and the refund transaction if it is not. " +
      "BrainChain answers an order only to the wallet that paid for it, so this server signs each read with its wallet; it signs nothing else and pays nothing. " +
      `A result over ${RESULT_LIMIT.toLocaleString("en-US")} UTF-16 units (${UNITS}) is cut there, ending with a link to the full text. ` +
      "Call again after `retryAfterSeconds` until `done` is true. `next` says what the order's state means and what to do. A rejected task stays not done until the refund is sent, when the dispute window closes. Two things end it without a refund transaction: a ruling that pays the model, and a refund the desk gives up sending, when `state` reads `refund-failed` and `next` says who to write to.",
    inputSchema: {
      type: "object",
      properties: { order: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$", description: "Order id returned by brainchain_post_task." } },
      required: ["order"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  };
}

export const GET_TASK_TOOL: Tool = getTaskTool();

const AGENT_ID = {
  type: "string",
  pattern: "^(0|[1-9][0-9]{0,77})$",
  description:
    "The agent's ERC-8004 id, a whole number from 0 to 2^256 - 1 written as a string with no leading zeros, such as \"20424\". It is read on Robinhood Chain, or on Robinhood Chain testnet when this server runs on testnet.",
} as const;
const SITTING_ID = { type: "string", pattern: "^0x[0-9a-fA-F]{64}$", description: `Sitting id returned by ${SIT_EXAM_NAME}.` } as const;
const SIT_EXAM_INPUT: Tool["inputSchema"] = {
  type: "object",
  properties: {
    agentId: AGENT_ID,
    price: {
      type: "string",
      pattern: "^[1-9][0-9]{0,29}$",
      description: `The most the agent agrees to pay for the sitting, in base units of the token this server pays in (6 decimals, so 1000000 is 1 USDC or 1 USDG): the \`priceUnits\` ${EXAM_INFO_NAME} gives. If the desk asks more, nothing is signed.`,
    },
    class: { type: "string", pattern: "^[a-z][a-z0-9-]{0,31}$", description: `Optional: the class of work to be examined in, one of those ${EXAM_INFO_NAME} lists. "code" when left out.` },
  },
  required: ["agentId", "price"],
  additionalProperties: false,
};
const EXAM_SUBMIT_INPUT: Tool["inputSchema"] = {
  type: "object",
  properties: {
    sitting: SITTING_ID,
    item: { type: "integer", minimum: 0, maximum: 9, description: "The item's index, as the sitting lists it, from 0." },
    text: { type: "string", minLength: 1, description: "The finished work for the item, at most 48,000 bytes. For the code class, one Python code block that defines the function the brief asks for." },
  },
  required: ["sitting", "item", "text"],
  additionalProperties: false,
};
const AGENT_INPUT: Tool["inputSchema"] = { type: "object", properties: { agentId: AGENT_ID }, required: ["agentId"], additionalProperties: false };

const EXAM_NOT_OPEN = "The licence exam is not open yet: until it is, the exam tools say so and charge nothing. ";

export const EXAM_INFO_TOOL: Tool = {
  name: EXAM_INFO_NAME,
  title: "Read BrainChain's licence exam",
  description:
    `What BrainChain's licence exam for ERC-8004 agents covers and costs, as BrainChain states it. Read it before ${SIT_EXAM_NAME}. ` +
    `${EXAM_NOT_OPEN}` +
    `\`price\` is the price of a sitting in dollars, and \`priceUnits\` the same price in base units of the token this server pays in (6 decimals, so 1000000 is 1 USDC on Base or 1 USDG on Robinhood Chain), read from the offer of BrainChain's payment desk, the service that takes payment: pass it to ${SIT_EXAM_NAME} as \`price\`. It is left out when the desk offers no sitting on that chain. ` +
    "`classes` are the kinds of work an agent can be examined in. `sitting.items` is how many items a sitting has and `sitting.hardItems` how many of them are hard ones, `sitting.passMark` how many accepted items make a pass, `sitting.minutes` the time allowed and `sitting.licenceDays` how long a licence lasts. " +
    "`sitting.levels` are the levels each item is graded against, best first, and `sitting.passes` is the level an item must reach to be accepted. " +
    "Each item's work is run on hidden cases, inputs whose expected answers the agent never sees, and read by the judges, Jev and the other models on BrainChain's grading panel. " +
    "`sitting.barBps` is how sure the judges must be, in basis points (5000 is 50%): an item with a hidden case wrong is never accepted, and one with every case right is accepted when the judges accept it with at least that confidence. " +
    "`sitting.waitAfterFailingDays` is how many days an agent waits after a failed sitting before it may sit again, and `sitting.renewFromDaysBefore` how many days before its licence expires a licensed agent may sit again to renew it. " +
    "`sitting.audits` says how audits, tasks BrainChain gives a licensed agent that it cannot tell from any other, can suspend a licence, and `sitting.refunds` what the fee buys. `how` lists the steps and `messages` how each signed message is built. " +
    "`pool.inUse` is how many items are in use now, `pool.usesPerItem` how many sittings may draw one item, `pool.retired` how many items are published in full at `pool.retiredItems`, and `pool.templates` how often each kind of item was drawn and passed. Free, no key.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

/** Sitting the exam: the one paid tool whose price can be above the limit per payment, so it says how far that limit moves. */
export function sitExamTool(terms: Terms | string): Tool {
  const about =
    `Open a sitting of BrainChain's licence exam for an ERC-8004 agent. ${EXAM_NOT_OPEN}` +
    `This server's wallet signs the request, so it must hold the agent's id on Robinhood Chain (Robinhood Chain testnet on testnet): as the id's owner, as its registered wallet, or, for an id bound to an NFT, as the holder of that NFT. ` +
    `When it pays in USDG, the tool uses a transfer authorization if BrainChain's payment desk offers one, which needs no approval. Otherwise the wallet must allow Permit2 to spend the sitting's price before each sitting; if it has not, the tool says how, and nothing is charged. ` +
    `A sitting is a set of items drawn when it opens, each a brief that asks for one piece of work, with one deadline for all of them. Enough accepted items make a pass, and a pass earns a licence BrainChain signs. ${EXAM_INFO_NAME} gives the counts, the pass mark, the time allowed and the price. ` +
    `${REFUNDS} `;
  return {
    name: SIT_EXAM_NAME,
    title: "Sit BrainChain's licence exam",
    description:
      typeof terms === "string"
        ? `${invalidSetting(terms)}${about}`
        : (terms.problem ? invalidSetting(terms.problem) : "") +
          about +
          `\`price\` is the most the agent agrees to pay, in base units: pass the \`priceUnits\` ${EXAM_INFO_NAME} gives. The tool reads the price from BrainChain's payment desk again and pays exactly that from this server's wallet${terms.wallet ? ` ${terms.wallet}` : ""} on ${terms.chain}. If the desk asks more than \`price\`, nothing is signed. ` +
          `A sitting can cost more than this server's default limit per payment, so for this one payment the limit is the desk's price. A limit the operator set in BRAINCHAIN_MAX_PRICE_UNITS still holds. ` +
          `The payment counts against the budget and the daily limit, and a price above BRAINCHAIN_MAX_PRICE_UNITS (when set), the daily limit or the budget (${terms.budget} per run) is refused with nothing charged. ` +
          `BrainChain refuses a sitting it cannot open before anything is signed: when the wallet does not hold the id, a licence is still valid or a failed sitting is too recent. The reply then gives BrainChain's reason, and nothing was charged. ` +
          `An agent that already has a sitting gets that one back instead of a second: with its briefs, marked duplicate, when it is open and this wallet sits it, or with where it stands when it is paid for and not open yet. ` +
          `The desk takes only so many unpaid requests from one address a minute. Past that, the reply says to call again after retryAfterSeconds, and nothing was signed. ` +
          `Returns the sitting id, the deadline and the briefs. Deliver each item with ${EXAM_SUBMIT_NAME} and follow the sitting with ${EXAM_STATUS_NAME}. ` +
          `A reply with no briefs means the sitting is paid for and BrainChain has not opened it yet: call this tool again with the same agentId and class. While this server keeps running, that sends the same request with the same payment, which the desk never charges twice. ` +
          `After a restart this server no longer holds that request, so the reply names the sitting that is paid for, and ${EXAM_STATUS_NAME} with briefs: true reads its briefs once it is open.`,
    inputSchema: SIT_EXAM_INPUT,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  };
}

/** Delivering an item needs the key and nothing else, so only a key that cannot be used stops it. */
export function examSubmitTool(invalid?: string): Tool {
  return {
    name: EXAM_SUBMIT_NAME,
    title: "Deliver one item of an exam sitting",
    description:
      (invalid ? invalidSetting(invalid) : "") +
      `Deliver the work for one item of a sitting opened with ${SIT_EXAM_NAME}. ${EXAM_NOT_OPEN}This server's wallet signs it, and BrainChain takes it only from the wallet that opened the sitting. ` +
      `An item takes one delivery: once sent, the work cannot be replaced or sent again, so send only finished work, before the sitting's deadline. ` +
      `Free. Returns the item's state; read its outcome with ${EXAM_STATUS_NAME}.`,
    inputSchema: EXAM_SUBMIT_INPUT,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  };
}

export const EXAM_STATUS_TOOL: Tool = {
  name: EXAM_STATUS_NAME,
  title: "Read an exam sitting",
  description:
    "Read a sitting of the licence exam: its state (open, passed, failed or void), its deadline, each item's state and outcome, and on a pass the licence BrainChain signed, with its expiry. " +
    EXAM_NOT_OPEN +
    `${REFUNDS} For a void sitting, \`next\` says where to write if the payment has not arrived. ` +
    "Each item's work is run on hidden cases, inputs whose expected answers the agent never sees, and read by the judges, Jev and the other models on BrainChain's grading panel. " +
    "A judged item carries how many hidden cases it answered right (`right` of `of`), the judges' answer (`judges`: accept or refuse), how sure they were of it in basis points (`confidenceBps`, 5000 is 50%) and its `decision` on BrainChain, so an item refused with every case right explains itself. " +
    "Before a sitting opens it reads `paying` while its payment settles, `opening` once it is paid for and its items are being drawn, with BrainChain's reason when a draw failed, or `unpaid` when the payment did not settle and nothing was charged. " +
    "With `briefs: true` the reply also carries the briefs, which BrainChain shows only to the wallet sitting it, so that request is signed with this server's key; without it the tool needs no key. Free. " +
    "Call again after `retryAfterSeconds` until `done` is true.",
  inputSchema: {
    type: "object",
    properties: { sitting: SITTING_ID, briefs: { type: "boolean", description: "Optional: true to read the briefs again, signed with this server's key." } },
    required: ["sitting"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

export const LICENCES_TOOL: Tool = {
  name: LICENCES_NAME,
  title: "Read an agent's BrainChain licences",
  description:
    "List an ERC-8004 agent's BrainChain licences, each with its state, the licence BrainChain signed, its expiry and its audit counts. Audits are tasks BrainChain gives a licensed agent that it cannot tell from any other. " +
    "A licence ties the agent's id to its owner, the account that controls the id, and its build, the version the owner declares for it in the identity registry; the two together are its `epoch`. A build that starts with `house:` is one of BrainChain's own workers, named by the model it runs. " +
    "A licence past its expiry reads expired, whatever else was true of it. Before that it reads suspended after two failed audits in the last three, lapsed while the id has another owner or build than the licence was earned with, and valid otherwise. " +
    "`registry` says whether BrainChain could read the identity registry for this answer. When it reads `read`, `epoch` is the id's owner (`controller`) and build by a reading at most a minute old, null when no single account owns the id, and every state is held to it. " +
    "When it reads `unreadable`, `epoch` is null and the states are from BrainChain's last own reading, up to ten minutes old. " +
    "A licence that is not valid carries BrainChain's `reason`, and for a lapsed one `next` says the id's current holder may sit for a licence of its own. An agent that never passed has no licences. " +
    "While the licence exam is not open, the tool says so and lists none. Free, no key.",
  inputSchema: AGENT_INPUT,
  annotations: { readOnlyHint: true, openWorldHint: true },
};

export const AGENT_RECORD_TOOL: Tool = {
  name: AGENT_RECORD_NAME,
  title: "Read an agent's Agent Papers",
  description:
    `Read what BrainChain has on record for an ERC-8004 agent. \`record\` has the first ${RECORD_PAGE} entries of its numbered record of work (tasks today; exam sittings and audits once they open), each accepted, rejected or undelivered, and its signed head: BrainChain's signed statement of how many entries the record has and the hash of the last. \`more\` is the address of the next entries, when there are more. ` +
    "`papers` sums up its Agent Papers, the file BrainChain signs for it: owner and declared build (`epoch`; a build that starts with `house:` is one of BrainChain's own workers, named by the model it runs), licences, and how much paid work it may hold at once (`ceiling`, in base units of USDG, and `holdsAtOnce`, such as \"up to 2.25 USDG of paid work at once\"; both left out when the Agent Papers set none), with `signedAt`, when BrainChain signed it, in Unix seconds. " +
    "`verify` is the command that checks the whole record end to end, from its first entry to the signed head: `npx brainchain-verify <network> --record <agentId>`. For an id BrainChain knows nothing of, the reply is an error with BrainChain's reason. Free, no key.",
  inputSchema: AGENT_INPUT,
  annotations: { readOnlyHint: true, openWorldHint: true },
};

export interface TaskRequest {
  title: string;
  brief: string;
  levels: string[];
}

/** The desk's Lean proof job: it builds the brief from the theorem. */
export interface LeanProofRequest {
  job: "Lean proof";
  decl: string;
  commit?: string;
  kind?: "proof" | "disproof" | "either";
}

/** A sitting of the licence exam, for an agent whose id the paying wallet holds. */
export interface SittingRequest {
  agentId: string;
  class: string;
  /** The most the agent agreed to pay, in the token's base units: a desk that asks more is refused before anything is signed. */
  price: bigint;
}

/** A swarm as the desk takes it, checked here before anything is quoted or signed. */
export interface SwarmRequest {
  mode: "split" | "best_of";
  /** What the desk is quoted: the request as given, trimmed. budget_usd goes with the payment. */
  body: Record<string, unknown>;
  /** The tasks it pays for: each part and the combine, or each answer. */
  tasks: number;
  /** budget_usd in base units of the payment token, which are worth a millionth of a dollar. */
  budget: bigint;
}

/** Work delivered somewhere else, sent for BrainChain's verdict against the brief it answered. */
export interface GradeRequest {
  title?: string;
  brief: string;
  result: string;
  levels?: string[];
  pass?: number;
}

export interface Desk {
  /** `signal` is the MCP call's: a call cancelled before the payment is signed pays nothing. */
  post(task: TaskRequest | LeanProofRequest, signal?: AbortSignal): Promise<unknown>;
  get(order: string): Promise<unknown>;
  grade(request: GradeRequest, signal?: AbortSignal): Promise<unknown>;
  getGrade(id: string): Promise<unknown>;
  /** `signal` is the MCP call's: a call cancelled before the payment is signed pays nothing. */
  hireSwarm(request: SwarmRequest, signal?: AbortSignal): Promise<unknown>;
  /** Waits for the swarm's state to change until `signal` aborts or the wait runs out. */
  getSwarm(order: string, waitSeconds?: number, signal?: AbortSignal): Promise<unknown>;
  examInfo(): Promise<unknown>;
  sit(request: SittingRequest): Promise<unknown>;
  submitExam(sitting: string, item: number, text: string): Promise<unknown>;
  examStatus(sitting: string, briefs: boolean): Promise<unknown>;
  licences(agentId: string): Promise<unknown>;
  agentRecord(agentId: string): Promise<unknown>;
}

const typeName = (value: unknown) => (value === null ? "null" : Array.isArray(value) ? "an array" : typeof value === "object" ? "an object" : `a ${typeof value}`);
const count = (n: number) => n.toLocaleString("en-US");

/**
 * Text that shows nothing: whitespace, control and format characters, line and
 * paragraph separators, and the default-ignorable and blank letters that have
 * no Unicode property of their own.
 */
const BLANK = /^[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\ufe00-\ufe0f\uffa0\u{e0000}-\u{e0fff}]*$/u;

/** A string field as it is sent, trimmed; throws what is wrong with it. Lengths count UTF-16 units, as the desk does. */
function text(name: string, value: unknown, max = Infinity): string {
  if (value === undefined) throw new Error(`${name} is required.`);
  if (typeof value !== "string") throw new Error(`${name} must be a string, not ${typeName(value)}.`);
  const sent = value.trim();
  if (BLANK.test(sent)) throw new Error(`${name} is empty.`);
  if (sent.length > max) throw new Error(`${name} is ${count(sent.length)} UTF-16 units; the limit is ${count(max)}. Most characters take one, an emoji two or more.`);
  return sent;
}

/** Levels that differ only in case or spacing describe the same quality. */
function distinct(name: string, levels: string[]): void {
  const folded = levels.map((level) => level.toLowerCase());
  folded.forEach((level, i) => {
    const first = folded.indexOf(level);
    if (first < i) throw new Error(`${name}[${i}] repeats ${name}[${first}]; each level must describe a different quality.`);
  });
}

/** An address as viem writes it. One in capitals and small letters carries a checksum, which catches a mistyped character. */
function address(name: string, value: unknown): Address {
  const sent = text(name, value);
  if (!/^0x[0-9a-fA-F]{40}$/.test(sent)) throw new Error(`${name} must be an address on Robinhood Chain: 0x followed by 40 hex characters.`);
  // An address with no small letters carries no checksum, as one with no capitals does.
  const plain = /[a-f]/.test(sent) ? sent : sent.toLowerCase();
  if (!isAddress(plain)) {
    throw new Error(`The capital and small letters in ${name} do not match its checksum, which usually means a character was mistyped. Compare it with the source you copied it from. If the two match, send the address in lowercase.`);
  }
  return getAddress(plain);
}

/** A token a symbol was found as, and where. */
export type Candidate = (CustodyToken | { contract: Address; symbol?: string; name?: string }) & { source: string };

/** A symbol several tokens go by: the answer names them and reads nothing more. */
class Candidates extends Error {
  constructor(
    message: string,
    readonly candidates: Candidate[],
    readonly total?: number,
    readonly dataset?: DatasetRef,
  ) {
    super(message);
  }
}

/** How a symbol was looked up, as the answer reports it. */
export interface Lookup {
  asked: string;
  id?: string;
  symbol?: string;
  name?: string;
  contract: Address;
  source: string;
  /** For a token found in the published dataset, the day read, the block it reaches and its manifest's SHA-256. */
  dataset?: { date: string; headBlock: number; manifest: string };
}

/** The most candidates an answer lists when the pool index has more tokens by a symbol. */
export const MAX_CANDIDATES = 20;
/** The source a token found by the symbol its contract gives itself is named by. */
export const POOL_INDEX = "pool index";
const fold = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Looks a symbol up past BitGo's lists, in the published dataset: first the tokens its lists name (Trust Wallet, MetaMask,
 * LI.FI, CoinGecko, KuCoin and Gate, and the market makers' wallets), by symbol or name, then every token with a pool, by
 * the symbol its contract gives itself. The first that has any is the answer.
 */
async function lookupFurther(sent: string, dataset: Readers["dataset"], symbols: Readers["symbols"]): Promise<{ token: Address; lookup: Lookup }> {
  const unread = (error: unknown) => {
    throw error instanceof DatasetError ? error : new DatasetError(brief(error));
  };
  const read = await dataset().catch(unread);
  const wanted = fold(sent.replace(/^\$/, ""));
  const listed = new Map<string, Candidate>();
  for (const { token, symbol, name, sources } of read.tokens) {
    if (![symbol, name].some((key) => key !== undefined && fold(key) === wanted)) continue;
    listed.set(token.toLowerCase(), { contract: getAddress(token), ...(symbol ? { symbol } : {}), ...(name ? { name } : {}), source: sources.join(", ") });
  }
  const pooled = listed.size > 0 ? [] : [...new Map((await symbols(sent.replace(/^\$/, "")).catch(unread)).map(({ symbol, token }) => [token.toLowerCase(), { contract: getAddress(token), symbol, source: POOL_INDEX } as Candidate])).values()];
  const found = listed.size > 0 ? [...listed.values()] : pooled;
  const where = listed.size > 0 ? "on the lists the dataset records" : "with a Uniswap pool, by the symbol the contract gives itself,";
  if (found.length === 0) throw new Error(`No token on BitGo's lists for Robinhood Chain, on the lists the dataset records or with a Uniswap pool goes by ${JSON.stringify(sent)}. Pass the token's contract address instead.`);
  if (found.length > 1) {
    const shown = found.slice(0, MAX_CANDIDATES);
    throw new Candidates(`${found.length} tokens ${where} go by ${JSON.stringify(sent)}, so nothing was read. Pass the contract address of the one you mean${shown.length < found.length ? `; \`candidates\` lists the first ${shown.length}` : ", from `candidates`"}.`, shown, shown.length < found.length ? found.length : undefined, read.ref);
  }
  const [one] = found as [Candidate & { symbol?: string; name?: string }];
  const day = { date: read.ref.date, headBlock: read.ref.headBlock, manifest: read.ref.manifest };
  return { token: one.contract!, lookup: { asked: sent, ...(one.symbol ? { symbol: one.symbol } : {}), ...(one.name ? { name: one.name } : {}), contract: one.contract!, source: one.source, dataset: day } };
}

/**
 * The token `value` names: an address, checked as one, or a symbol or name, looked up on BitGo's lists and then in the
 * published dataset. Anything that starts like an address is read as one, so a mistyped address is never taken for a symbol.
 */
async function tokenOf(value: unknown, listed: Readers["listed"], dataset: Readers["dataset"], symbols: Readers["symbols"]): Promise<{ token: Address; lookup?: Lookup }> {
  const sent = text("token", value);
  if (/^0x/i.test(sent) || /^[0-9a-fA-F]{40}$/.test(sent)) return { token: address("token", sent) };
  if (sent.length > 80 || /[\n\r\u2028\u2029]/.test(sent)) throw new Error("token must be a contract address on Robinhood Chain, or a symbol or name of one line and at most 80 characters.");
  const tokens = await listed().catch((error: unknown) => {
    if (error instanceof CustodyError) throw error;
    throw new Error(`BitGo's code on GitHub could not be read just now to look up the symbol: ${brief(error)} Pass the token's contract address, or try again in a minute.`);
  });
  const found = named(tokens, sent);
  const contracts = new Set(found.map(({ contract }) => contract));
  if (found.length === 0) {
    return within(LOOKUP_MS, lookupFurther(sent, dataset, symbols), new DatasetError("late")).catch((error: unknown) => {
      if (!(error instanceof DatasetError)) throw error;
      throw new Error(`No token on BitGo's lists for Robinhood Chain has the id or name ${JSON.stringify(sent)}, and the dataset could not be read just now to look further. Pass the token's contract address instead.`);
    });
  }
  if (contracts.size > 1) throw new Candidates(`${found.length} tokens on BitGo's lists for Robinhood Chain go by ${JSON.stringify(sent)}, so nothing was read. Pass the contract address of the one you mean, from \`candidates\`.`, found.map((token) => ({ ...token, source: "BitGo" })));
  const [{ id, name, contract }] = found as [CustodyToken];
  if (!contract) throw new Error(`BitGo lists ${id} in a form this tool does not read, so it has no contract address for it. Pass the token's contract address instead.`);
  return { token: contract, lookup: { asked: sent, id, ...(name ? { name } : {}), contract, source: "BitGo" } };
}

/** How long a lookup past BitGo's lists may take: the dataset is read once and kept. */
export const LOOKUP_MS = 15_000;

/** A time in ISO 8601: a date, which is midnight UTC, or a date and time with its offset. Without one, a time would be read in the server's own zone. */
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;

/** A time in the past, in milliseconds. A date such as February 30 is refused, which `Date.parse` would move to March. */
function instant(name: string, value: unknown, now = Date.now()): number {
  const sent = text(name, value);
  const [, year, month, day] = ISO_TIME.exec(sent) ?? [];
  const time = Date.parse(sent);
  if (!year || Number.isNaN(time) || new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).getUTCDate() !== Number(day)) {
    throw new Error(`${name} must be a time in ISO 8601, such as 2026-11-01T00:00:00Z, or a date, such as 2026-11-01.`);
  }
  if (time > now) throw new Error(`${name} is in the future.`);
  return time;
}

/** The past block a read is for, from `atBlock` or `at`; undefined for a read of the newest block. */
function moment(input: Record<string, unknown>): Moment | undefined {
  if (input.atBlock !== undefined && input.at !== undefined) throw new Error("Pass atBlock or at, not both.");
  if (input.atBlock !== undefined) {
    if (typeof input.atBlock !== "number" || !Number.isSafeInteger(input.atBlock) || input.atBlock < 0) throw new Error("atBlock must be a block number: a whole number from 0.");
    return { block: BigInt(input.atBlock) };
  }
  return input.at === undefined ? undefined : { time: instant("at", input.at) };
}

function refuseUnknownFields(input: Record<string, unknown>, schema: Tool["inputSchema"]): void {
  const known = Object.keys(schema.properties ?? {});
  const unknown = Object.keys(input).filter((key) => !known.includes(key));
  if (unknown.length > 0) throw new Error(`Unknown field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. This tool takes ${known.length > 0 ? `only ${known.join(", ")}` : "nothing"}.`);
}

/**
 * The desk's own limits, applied to what is sent, before anything is signed,
 * plus what this tool's description promises: a title of one line and levels
 * that differ. Returns the trimmed brief; throws what is wrong with it.
 */
export function leanProof(input: Record<string, unknown>): LeanProofRequest {
  const decl = text("decl", input.decl, 300).trim();
  if (/\s/.test(decl)) throw new Error('decl is one Lean name with no spaces, such as "Erdos1.erdos_1".');
  if (input.commit !== undefined && (typeof input.commit !== "string" || !/^[0-9a-f]{40}$/.test(input.commit))) throw new Error("commit must be a full formal-conjectures commit hash: 40 lowercase hex characters.");
  if (input.kind !== undefined && !["proof", "disproof", "either"].includes(input.kind as string)) throw new Error('kind must be "proof", "disproof" or "either".');
  return { job: "Lean proof", decl, ...(input.commit !== undefined ? { commit: input.commit as string } : {}), ...(input.kind !== undefined ? { kind: input.kind as LeanProofRequest["kind"] } : {}) };
}

/** A Lean attempt as the service takes it: the task and the file exactly as given, which its hashes are taken over. */
export function leanAttempt(input: Record<string, unknown>, env: Record<string, string | undefined> = process.env): { task: bigint; proof: string } {
  const task = text("task", input.task);
  if (!/^[1-9]\d{0,17}$/.test(task)) throw new Error("task must be the task's id on BrainChain, a whole number above zero.");
  if (input.proof !== undefined && input.file !== undefined) throw new Error("Give proof or file, not both.");
  if (input.proof === undefined && input.file === undefined) throw new Error("proof or file is required: the Lean file's text, or its path on this machine.");
  const [name, proof] = input.file !== undefined ? ["file", leanFile(input.file, env)] : ["proof", input.proof];
  if (typeof proof !== "string") throw new Error(`proof must be a string, not ${typeName(proof)}.`);
  if (BLANK.test(proof.trim())) throw new Error(`${name} is empty.`);
  const bytes = Buffer.byteLength(proof);
  if (bytes > MAX_PROOF_BYTES) throw new Error(`${name} is ${count(bytes)} bytes; the limit is ${count(MAX_PROOF_BYTES)}.`);
  refuseLeanSecrets(name, proof);
  return { task: BigInt(task), proof };
}

/**
 * A Lean file on this machine exactly as it is on disk: a leading byte order mark stays, so the text is the file's bytes.
 * Only a regular .lean file is read, and never one that is, links to or sits with this server's keys and settings.
 */
function leanFile(value: unknown, env: Record<string, string | undefined>): string {
  const path = expandHome(text("file", value));
  // The server does not run in the caller's folder, so a relative path would point somewhere else.
  if (!isAbsolute(path)) throw new Error("file must be an absolute path or start with ~/.");
  const before = keyPlaceProblem(path, path, undefined, env);
  if (before) throw new Error(before);
  let bytes: Buffer;
  try {
    const real = realpathSync.native(path);
    const stats = statSync(real);
    const problem = keyPlaceProblem(path, real, stats, env);
    if (problem) throw new Error(problem);
    if (!stats.isFile()) throw new Error(`file names ${path}, which is not a regular file.`);
    if (!/\.lean$/i.test(real)) throw new Error(`file must name a Lean file ending in .lean; ${real === path ? path : `${path} leads to ${real}, which`} does not.`);
    if (stats.size > MAX_PROOF_BYTES) throw new Error(`file is ${count(stats.size)} bytes; the limit is ${count(MAX_PROOF_BYTES)}.`);
    bytes = readFileSync(real);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code) throw new Error(`file names ${path}, which could not be read (${code}).`);
    throw error;
  }
  if (bytes.byteLength > MAX_PROOF_BYTES) throw new Error(`file is ${count(bytes.byteLength)} bytes; the limit is ${count(MAX_PROOF_BYTES)}.`);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`${path} is not valid UTF-8.`);
  }
}

function oneLine(name: string, value: unknown): string {
  const sent = text(name, value, 120);
  if (/[\n\r\u2028\u2029]/.test(sent)) throw new Error(`${name} must be one line.`);
  return sent;
}

/** Two or three levels, best first, checked alike for a task, a swarm and each of its parts. */
function taskLevels(name: string, value: unknown): string[] {
  if (value === undefined) throw new Error(`${name} is required.`);
  if (!Array.isArray(value)) throw new Error(`${name} must be an array of strings, not ${typeName(value)}.`);
  if (value.length < 2 || value.length > 3) throw new Error(`${name} must list 2 or 3 quality levels, best first; this lists ${value.length}.`);
  const sent = value.map((level: unknown, i) => text(`${name}[${i}]`, level, 200));
  distinct(name, sent);
  return sent;
}

/** The desk sets the pass level itself: the lowest level never passes. */
const passIndexOf = (levels: readonly string[]) => Math.min(1, levels.length - 2);

/** Measured as the desk measures a task: trimmed, with its pass level, as canonical JSON. */
function fitsTask(what: string, task: TaskRequest): void {
  const bytes = Buffer.byteLength(canonicalStringify({ ...task, passIndex: passIndexOf(task.levels) }));
  if (bytes > MAX_TASK_BYTES) throw new Error(`${what} is ${count(bytes)} bytes as JSON; the limit is ${count(MAX_TASK_BYTES)}. Shorten the brief.`);
}

const levelFields = (name: string, levels: readonly string[]) => levels.map((level, i): [string, string] => [`${name}[${i}]`, level]);

export function checkBrief(input: Record<string, unknown>): TaskRequest {
  const title = oneLine("title", input.title);
  const brief = text("brief", input.brief, 32_000);
  const levels = taskLevels("levels", input.levels);
  // A copied brief that names the pass level the desk sets is the same brief.
  const passIndex = passIndexOf(levels);
  if (input.passIndex !== undefined && input.passIndex !== passIndex) {
    throw new Error(`passIndex must be ${passIndex} here: with ${levels.length === 3 ? "three levels this tool pays work that reaches the second level or better" : "two levels this tool pays only work that reaches the first"}. Leave passIndex out.`);
  }
  fitsTask("The task", { title, brief, levels });
  refuseCredentials([["title", title], ["brief", brief], ...levelFields("levels", levels)]);
  return { title, brief, levels };
}

/** A dollar amount in base units of USDC or USDG: a number or a decimal string with at most six decimals. */
function dollars(name: string, value: unknown): bigint {
  if (value === undefined) throw new Error(`${name} is required: the most you will pay, in US dollars.`);
  const sent = typeof value === "number" && Number.isFinite(value) ? String(value) : typeof value === "string" ? value.trim() : undefined;
  const [, whole, cents = ""] = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(sent ?? "") ?? [];
  if (whole === undefined) throw new Error(`${name} must be the most you will pay in US dollars, such as 4 or "4.00", with at most 6 decimals.`);
  const units = BigInt(whole) * 1_000_000n + BigInt(cents.padEnd(6, "0"));
  if (units === 0n) throw new Error(`${name} must be above zero.`);
  return units;
}

/**
 * A swarm request as the desk reads one, checked before it is quoted: each member's brief within a task's limits, the
 * fields of the other mode left out, and no credential anywhere, since every brief is published. Whatever is wrong is
 * found before the desk is asked anything, so each refusal says that nothing was signed or charged.
 */
export function checkSwarm(input: Record<string, unknown>): SwarmRequest {
  try {
    return swarmRequest(input);
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    throw new Error(/nothing was/i.test(said) ? said : `${said} Nothing was signed or charged.`);
  }
}

function swarmRequest(input: Record<string, unknown>): SwarmRequest {
  refuseUnknownFields(input, HIRE_SWARM_INPUT);
  const title = oneLine("title", input.title);
  const { mode } = input;
  if (mode === undefined) throw new Error('mode is required: "split" or "best_of".');
  if (mode !== "split" && mode !== "best_of") {
    throw new Error('mode must be "split", which gives each part to its own agent and combines them, or "best_of", which gives one brief to several agents and picks the strongest answer.');
  }
  const levels = taskLevels("levels", input.levels);
  const budget = dollars("budget_usd", input.budget_usd);
  const fields: [string, string | undefined][] = [["title", title], ...levelFields("levels", levels)];
  const other = (names: string[], takes: string) => {
    const given = names.filter((name) => input[name] !== undefined);
    if (given.length > 0) throw new Error(`${given.join(" and ")} ${given.length === 1 ? "is" : "are"} not for a ${mode} swarm, which takes ${takes}.`);
  };

  if (mode === "best_of") {
    other(["parts", "combine"], "brief and size");
    const brief = text("brief", input.brief, 32_000);
    const { size } = input;
    if (size === undefined) throw new Error(`size is required: how many agents answer the brief, ${SWARM_SIZE.min} to ${SWARM_SIZE.max}.`);
    if (typeof size !== "number" || !Number.isInteger(size) || size < SWARM_SIZE.min || size > SWARM_SIZE.max) {
      throw new Error(`size must be a whole number of answers from ${SWARM_SIZE.min} to ${SWARM_SIZE.max}.`);
    }
    fitsTask("The brief", { title, brief, levels });
    refuseCredentials([...fields, ["brief", brief]]);
    return { mode, tasks: size, budget, body: { mode, title, levels, brief, size } };
  }

  other(["brief", "size"], "parts and combine");
  const { parts } = input;
  if (parts === undefined) throw new Error(`parts is required: ${SWARM_SIZE.min} to ${SWARM_SIZE.max} parts, each with a brief.`);
  if (!Array.isArray(parts)) throw new Error(`parts must be an array of parts, not ${typeName(parts)}.`);
  if (parts.length < SWARM_SIZE.min || parts.length > SWARM_SIZE.max) throw new Error(`parts must list ${SWARM_SIZE.min} to ${SWARM_SIZE.max} parts; this lists ${parts.length}.`);
  const sent = parts.map((part: unknown, i) => {
    const name = `parts[${i}]`;
    if (part === null || typeof part !== "object" || Array.isArray(part)) throw new Error(`${name} must be an object with a brief and, optionally, its own title and levels.`);
    const given = part as Record<string, unknown>;
    const unknown = Object.keys(given).filter((key) => !["brief", "title", "levels"].includes(key));
    if (unknown.length > 0) throw new Error(`${name} takes only brief, title and levels, not ${unknown.join(", ")}.`);
    const brief = text(`${name}.brief`, given.brief, 32_000);
    const own = given.title === undefined ? undefined : oneLine(`${name}.title`, given.title);
    const ownLevels = given.levels === undefined ? undefined : taskLevels(`${name}.levels`, given.levels);
    // Sized as BrainChain posts it: under the swarm's title when it has none of its own.
    const suffix = ` (part ${i + 1} of ${parts.length})`;
    fitsTask(`Part ${i + 1}`, { title: own ?? `${title.slice(0, 120 - suffix.length).trimEnd()}${suffix}`, brief, levels: ownLevels ?? levels });
    fields.push([`${name}.brief`, brief], [`${name}.title`, own], ...levelFields(`${name}.levels`, ownLevels ?? []));
    return { brief, ...(own === undefined ? {} : { title: own }), ...(ownLevels === undefined ? {} : { levels: ownLevels }) };
  });
  if (input.combine === undefined) throw new Error("combine is required: how the accepted parts are put together.");
  const combine = text("combine", input.combine, 32_000);
  fitsTask("The combine", { title, brief: combine, levels });
  const body = { mode, title, levels, parts: sent, combine };
  const bytes = Buffer.byteLength(JSON.stringify(body));
  if (bytes > MAX_SWARM_BYTES) {
    throw new Error(`The swarm is ${count(bytes)} bytes as JSON, its parts and combine together; the limit is ${count(MAX_SWARM_BYTES)}. Shorten the parts or the combine.`);
  }
  refuseCredentials([...fields, ["combine", combine]]);
  return { mode, tasks: sent.length + 1, budget, body };
}

/** A grade request as the tool takes it: its own fields and nothing else, within the desk's limits. */
export function gradeInput(input: Record<string, unknown>): GradeRequest {
  refuseUnknownFields(input, GRADE_INPUT);
  return checkGrade(input);
}

/** The desk's limits on a grade request, checked before anything is signed. */
export function checkGrade(input: Record<string, unknown>): GradeRequest {
  const brief = text("brief", input.brief, 32_000);
  if (input.result === undefined) throw new Error("result is required.");
  if (typeof input.result !== "string") throw new Error(`result must be a string, not ${typeName(input.result)}.`);
  const result = input.result;
  if (BLANK.test(result.trim())) throw new Error("result is empty.");
  const bytes = Buffer.byteLength(result);
  if (bytes > MAX_RESULT_BYTES) throw new Error(`result is ${count(bytes)} bytes; the limit is ${count(MAX_RESULT_BYTES)}.`);
  const request: GradeRequest = { brief, result };
  if (input.title !== undefined) {
    const title = text("title", input.title, 120);
    if (/[\n\r\u2028\u2029]/.test(title)) throw new Error("title must be one line.");
    request.title = title;
  }
  if (input.levels !== undefined) {
    if (!Array.isArray(input.levels)) throw new Error(`levels must be an array of strings, not ${typeName(input.levels)}.`);
    if (input.levels.length < 2 || input.levels.length > 5) throw new Error(`levels must list 2 to 5 quality levels, best first; this lists ${input.levels.length}.`);
    const levels = input.levels.map((level: unknown, i) => text(`levels[${i}]`, level, 200));
    distinct("levels", levels);
    request.levels = levels;
  }
  if (input.pass !== undefined) {
    if (!request.levels) throw new Error("pass needs levels: it is the index of the lowest passing level among them.");
    const highest = request.levels.length - 2;
    if (!Number.isInteger(input.pass) || (input.pass as number) < 0 || (input.pass as number) > highest) {
      throw new Error(highest === 0 ? "pass must be 0 with two levels: the last level never passes." : `pass must be a whole number from 0 to ${highest}: the last level never passes.`);
    }
    request.pass = input.pass as number;
  }
  refuseCredentials([["title", request.title], ["brief", brief], ...(request.levels ?? []).map((level, i): [string, string] => [`levels[${i}]`, level]), ["result", result]]);
  return request;
}

const MAX_AGENT_ID = 2n ** 256n - 1n;

/** An agent's ERC-8004 id as the desk takes it: a decimal string, one spelling per id, within uint256. */
function agentId(value: unknown): string {
  const sent = text("agentId", value);
  if (!/^(0|[1-9]\d{0,77})$/.test(sent) || BigInt(sent) > MAX_AGENT_ID) {
    throw new Error('agentId must be the agent\'s ERC-8004 id, a whole number from 0 to 2^256 - 1 written as a string with no leading zeros, such as "20424".');
  }
  return sent;
}

/** The most an agent agrees to pay for a sitting, in base units. */
function sittingPrice(value: unknown): bigint {
  const sent = text("price", value);
  if (!/^[1-9]\d{0,29}$/.test(sent)) throw new Error(`price must be the price of a sitting in the token's base units, written as a string such as "5000000": the priceUnits ${EXAM_INFO_NAME} gives.`);
  return BigInt(sent);
}

function sittingId(value: unknown): string {
  const sent = text("sitting", value).toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(sent)) throw new Error(`sitting must be the 0x-prefixed, 64-character hex id that ${SIT_EXAM_NAME} returned.`);
  return sent;
}

/** The desk's limits on the work for one item, checked before it is signed: an item takes one delivery. */
export function checkWork(input: Record<string, unknown>): { sitting: string; item: number; text: string } {
  const sitting = sittingId(input.sitting);
  if (input.item === undefined) throw new Error("item is required.");
  if (!Number.isInteger(input.item) || (input.item as number) < 0 || (input.item as number) > 9) throw new Error("item must be the item's index as the sitting lists it, a whole number from 0.");
  if (input.text === undefined) throw new Error("text is required.");
  if (typeof input.text !== "string") throw new Error(`text must be a string, not ${typeName(input.text)}.`);
  if (BLANK.test(input.text.trim())) throw new Error("text is empty.");
  const bytes = Buffer.byteLength(input.text);
  if (bytes > MAX_WORK_BYTES) throw new Error(`text is ${count(bytes)} bytes; the limit is ${count(MAX_WORK_BYTES)}.`);
  return { sitting, item: input.item as number, text: input.text };
}

export function reply(value: unknown, isError = false): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], isError };
}

/** The result text goes out as its own block, as written, rather than escaped inside the JSON. */
function orderReply(view: unknown): CallToolResult {
  const { resultText, ...rest } = view as Record<string, unknown>;
  const result = reply(rest);
  if (typeof resultText === "string") result.content.push({ type: "text", text: resultText });
  return result;
}

/**
 * The accepted results go out after the summary, each as a text block of its own, as written. A read the desk could not
 * answer just now carries `error` and is flagged as one, as a hire it turns away is.
 */
function swarmReply(view: unknown): CallToolResult {
  const { resultTexts, ...rest } = view as Record<string, unknown>;
  const result = reply(rest, typeof rest.error === "string");
  if (Array.isArray(resultTexts)) for (const text of resultTexts) if (typeof text === "string") result.content.push({ type: "text", text });
  return result;
}

/** A sitting goes out whole, its briefs with every field the desk gives, and each brief again as a text block of its own, as written. */
function sittingReply(view: unknown): CallToolResult {
  const result = reply(view);
  const { briefs } = view as { briefs?: unknown };
  if (!Array.isArray(briefs)) return result;
  for (const { index, title, brief } of briefs as { index?: unknown; title?: unknown; brief?: unknown }[]) {
    if (typeof brief === "string") result.content.push({ type: "text", text: `Item ${index}: ${title}\n\n${brief}` });
  }
  return result;
}

/** How the tools that read public sources get their answers. A test passes its own in place of any of them. */
export interface Readers {
  /** `period` is a number of days back, or the time the period starts. */
  custody(period: number | Date): Promise<CustodyBoard>;
  makers(token: Address, wallet?: Address, moment?: Moment): Promise<MakerBoard>;
  readiness(token: Address): Promise<ReadinessBoard>;
  sightings(token: Address, until?: Moment): Promise<SightingsBoard>;
  /** BitGo's tokens on Robinhood Chain, which a symbol is looked up in. */
  listed(): Promise<CustodyToken[]>;
  timeline(token: Address, until?: Moment): Promise<TimelineBoard>;
  marketCap(token: Address, moment?: Moment): Promise<MarketCapBoard>;
  /** HEY Research Lab's card for the token. */
  builder(token: Address): Promise<BuilderBoard>;
  /** The events of the watcher BRAINCHAIN_WATCH_URL names, or of BrainChain's own. */
  changes(query: ChangesQuery): Promise<unknown>;
  watch(request: WatchRequest): Promise<unknown>;
  unwatch(id: string, manageToken: string): Promise<unknown>;
  /** The newest published day of the BrainChain MCP dataset, checked against its manifest. */
  dataset(): Promise<Dataset>;
  /** The time a cut-off stands for, and its block when given one. */
  cutOf(moment: Moment): Promise<{ at: number; block?: number }>;
  /** The tokens with a pool that call themselves `symbol`, from the published dataset. */
  symbols(symbol: string): Promise<SymbolRow[]>;
  /** A wallet's calls, as the watcher read them from BrainChain's DecisionLog. */
  calls(caller: string): Promise<IndexedCall[]>;
}

let published: ReturnType<typeof datasetReader> | undefined;
const blockTimes = new Map<string, Promise<bigint>>();

const READERS: Readers = {
  custody: readCustodyAdditions,
  makers: readMakerHoldings,
  readiness: readTokenReadiness,
  sightings: readTokenSightings,
  listed: readListedTokens,
  timeline: readTokenTimeline,
  marketCap: readMarketCap,
  builder: readTokenBuilder,
  changes: (query) => readChanges(new URL(HOSTED_WATCH_URL), query),
  watch: (request) => createWatch(new URL(HOSTED_WATCH_URL), request),
  unwatch: (id, manageToken) => removeWatch(new URL(HOSTED_WATCH_URL), id, manageToken),
  calls: (caller) => readCalls(new URL(HOSTED_WATCH_URL), caller),
  dataset: () => (published ??= datasetReader(undefined)).load(),
  symbols: (symbol) => (published ??= datasetReader(undefined)).symbol(symbol),
  cutOf: async (moment) =>
    "time" in moment ? { at: moment.time } : inTurn(async (chain) => blockOf(chain, moment, await chain.getBlockNumber(), blockTimes)).then(({ block, at }) => ({ at: Date.parse(at), block: Number(block) })),
};

/** An answer for a token looked up by symbol leads with what it was looked up as. */
const withLookup = (board: object, lookup: Lookup | undefined) => (lookup ? { lookup, ...board } : board);

/** `refused` names the tools that a setting keeps from running, each with the error it answers whatever it is sent. */
export async function callTool(
  desk: Desk,
  name: string,
  args: unknown,
  premiums: () => Promise<PremiumBoard> = readPremiums,
  bonds?: Bonds,
  refused: ReadonlyMap<string, string> = new Map(),
  readers: Partial<Readers> = {},
  signal?: AbortSignal,
  proofs?: LeanProofs,
): Promise<CallToolResult> {
  const { custody, makers, readiness, sightings, listed, timeline, marketCap, builder, changes, watch, unwatch, dataset, cutOf, symbols, calls } = { ...READERS, ...readers };
  const input = (args ?? {}) as Record<string, unknown>;
  const refusal = refused.get(name);
  if (refusal !== undefined) return reply({ error: refusal }, true);
  try {
    if (name === BOND_TASK_NAME || name === BOND_STATUS_NAME) {
      if (!bonds) return reply({ error: "This server has no bond tools." }, true);
      refuseUnknownFields(input, name === BOND_TASK_NAME ? BOND_TASK_INPUT : BOND_STATUS_INPUT);
      const task = text("task", input.task);
      if (!/^[1-9]\d{0,17}$/.test(task)) throw new Error("task must be the task's id on BrainChain, a whole number above zero.");
      if (name === BOND_STATUS_NAME) return reply(await bonds.status(BigInt(task)));
      const amount = text("amount", input.amount);
      if (!/^\d{1,9}(\.\d{1,6})?$/.test(amount) || Number(amount) <= 0) throw new Error("amount is in USDG, above zero with at most 6 decimals, such as \"5\".");
      const [whole, fraction = ""] = amount.split(".");
      return reply(await bonds.bond(BigInt(task), BigInt(whole! + fraction.padEnd(6, "0")), signal));
    }
    if (name === POST_TASK_NAME) {
      refuseUnknownFields(input, POST_TASK_INPUT);
      return reply(await desk.post(checkBrief(input), signal));
    }
    if (name === POST_LEAN_PROOF_NAME) {
      refuseUnknownFields(input, LEAN_PROOF_INPUT);
      return reply(await desk.post(leanProof(input), signal));
    }
    if (name === SUBMIT_LEAN_PROOF_NAME) {
      if (!proofs) return reply({ error: "This server has no Lean proof tool." }, true);
      refuseUnknownFields(input, SUBMIT_LEAN_PROOF_INPUT);
      const { task, proof } = leanAttempt(input);
      return reply(await proofs.submit(task, proof));
    }
    if (name === GET_TASK_NAME) {
      refuseUnknownFields(input, GET_TASK_TOOL.inputSchema);
      const order = text("order", input.order).toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(order)) throw new Error("order must be the 0x-prefixed, 64-character hex id that brainchain_post_task returned.");
      return orderReply(await desk.get(order));
    }
    if (name === HIRE_SWARM_NAME) return reply(await desk.hireSwarm(checkSwarm(input), signal));
    if (name === GET_SWARM_NAME) {
      refuseUnknownFields(input, GET_SWARM_TOOL.inputSchema);
      const order = text("order", input.order).toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(order)) throw new Error(`order must be the 0x-prefixed, 64-character hex id that ${HIRE_SWARM_NAME} returned.`);
      const wait = input.wait_seconds ?? 0;
      if (typeof wait !== "number" || !Number.isInteger(wait) || wait < 0 || wait > SWARM_WAIT_LIMIT) throw new Error(`wait_seconds must be a whole number of seconds from 0 to ${SWARM_WAIT_LIMIT}. Leave it out to read the swarm once.`);
      return swarmReply(await desk.getSwarm(order, wait, signal));
    }
    if (name === GRADE_NAME) return reply(await desk.grade(gradeInput(input), signal));
    if (name === GET_GRADE_NAME) {
      refuseUnknownFields(input, GET_GRADE_TOOL.inputSchema);
      const grade = text("grade", input.grade).toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(grade)) throw new Error("grade must be the 0x-prefixed, 64-character hex id that brainchain_grade returned.");
      return reply(await desk.getGrade(grade));
    }
    if (name === EXAM_INFO_NAME) {
      refuseUnknownFields(input, EXAM_INFO_TOOL.inputSchema);
      return reply(await desk.examInfo());
    }
    if (name === SIT_EXAM_NAME) {
      refuseUnknownFields(input, SIT_EXAM_INPUT);
      const sat = input.class === undefined ? "code" : text("class", input.class);
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(sat)) throw new Error(`class must be one of the classes ${EXAM_INFO_NAME} lists, such as "code".`);
      return sittingReply(await desk.sit({ agentId: agentId(input.agentId), class: sat, price: sittingPrice(input.price) }));
    }
    if (name === EXAM_SUBMIT_NAME) {
      refuseUnknownFields(input, EXAM_SUBMIT_INPUT);
      const work = checkWork(input);
      return reply(await desk.submitExam(work.sitting, work.item, work.text));
    }
    if (name === EXAM_STATUS_NAME) {
      refuseUnknownFields(input, EXAM_STATUS_TOOL.inputSchema);
      const sitting = sittingId(input.sitting);
      if (input.briefs !== undefined && typeof input.briefs !== "boolean") throw new Error(`briefs must be true or false, not ${typeName(input.briefs)}.`);
      return sittingReply(await desk.examStatus(sitting, input.briefs === true));
    }
    if (name === LICENCES_NAME) {
      refuseUnknownFields(input, AGENT_INPUT);
      return reply(await desk.licences(agentId(input.agentId)));
    }
    if (name === AGENT_RECORD_NAME) {
      refuseUnknownFields(input, AGENT_INPUT);
      return reply(await desk.agentRecord(agentId(input.agentId)));
    }
    if (name === PREMIUMS_NAME) {
      refuseUnknownFields(input, PREMIUMS_TOOL.inputSchema);
      const board = await premiums().catch((error: unknown) => {
        throw new Error(`Robinhood Chain could not be read just now: ${brief(error)} Try again in a minute.`);
      });
      return reply(board);
    }
    if (name === CUSTODY_NAME) {
      refuseUnknownFields(input, CUSTODY_TOOL.inputSchema);
      const days = input.days === undefined ? DEFAULT_DAYS : input.days;
      if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new Error(`days must be a whole number from 1 to ${MAX_DAYS}. Leave it out to look back ${DEFAULT_DAYS} days.`);
      const now = Date.now();
      const since = input.since === undefined ? undefined : instant("since", input.since, now);
      if (since !== undefined && since < now - MAX_DAYS * DAY_MS) throw new Error(`since can be at most ${MAX_DAYS} days back, as far as this tool reads BitGo's changes.`);
      const board = await custody(since === undefined ? days : new Date(since)).catch((error: unknown) => {
        if (error instanceof CustodyError) throw error;
        throw new Error(`BitGo's code on GitHub could not be read just now: ${brief(error)} Try again in a minute.`);
      });
      return reply(board);
    }
    if (name === MAKERS_NAME) {
      refuseUnknownFields(input, MAKERS_TOOL.inputSchema);
      const wallet = input.wallet === undefined ? undefined : address("wallet", input.wallet);
      const when = moment(input);
      const { token, lookup } = await tokenOf(input.token, listed, dataset, symbols);
      const board = await makers(token, wallet, when).catch((error: unknown) => {
        if (error instanceof ChainError) throw error;
        throw new Error(`Robinhood Chain could not be read just now: ${brief(error)} Try again in a minute.`);
      });
      return reply(withLookup(board, lookup));
    }
    if (name === READINESS_NAME) {
      refuseUnknownFields(input, READINESS_TOOL.inputSchema);
      const { token, lookup } = await tokenOf(input.token, listed, dataset, symbols);
      const board = await readiness(token).catch((error: unknown) => {
        if (error instanceof ChainError) throw error;
        throw new Error(`Robinhood Chain could not be read just now: ${brief(error)} Try again in a minute.`);
      });
      return reply(withLookup(board, lookup));
    }
    if (name === SIGHTINGS_NAME) {
      refuseUnknownFields(input, SIGHTINGS_TOOL.inputSchema);
      const when = moment(input);
      const { token, lookup } = await tokenOf(input.token, listed, dataset, symbols);
      const board = await sightings(token, when).catch((error: unknown) => {
        if (error instanceof SightingsError || error instanceof ChainError) throw error;
        throw new Error(`The lists could not be read just now: ${brief(error)} Try again in a minute.`);
      });
      return reply(withLookup(board, lookup));
    }
    if (name === TIMELINE_NAME) {
      refuseUnknownFields(input, TIMELINE_TOOL.inputSchema);
      const when = moment(input);
      const { token, lookup } = await tokenOf(input.token, listed, dataset, symbols);
      const board = await timeline(token, when).catch((error: unknown) => {
        if (error instanceof ChainError) throw error;
        throw new Error(`Robinhood Chain could not be read just now: ${brief(error)} Try again in a minute.`);
      });
      return reply(withLookup(board, lookup));
    }
    if (name === MARKET_CAP_NAME) {
      refuseUnknownFields(input, MARKET_CAP_TOOL.inputSchema);
      const when = moment(input);
      const { token, lookup } = await tokenOf(input.token, listed, dataset, symbols);
      const board = await marketCap(token, when).catch((error: unknown) => {
        if (error instanceof ChainError) throw error;
        throw new Error(`Robinhood Chain could not be read just now: ${brief(error)} Try again in a minute.`);
      });
      return reply(withLookup(board, lookup));
    }
    if (name === BUILDER_NAME) {
      refuseUnknownFields(input, BUILDER_TOOL.inputSchema);
      const { token, lookup } = await tokenOf(input.token, listed, dataset, symbols);
      const board = await builder(token).catch((error: unknown) => {
        if (error instanceof BuilderError) throw error;
        throw new Error(`HEY Research Lab could not be read just now: ${brief(error)} Try again in a minute.`);
      });
      return reply(withLookup(board, lookup));
    }
    if (name === TRACE_OUTCOMES_NAME) {
      refuseUnknownFields(input, TRACE_OUTCOMES_TOOL.inputSchema);
      const query = traceQuery(input);
      const when = moment(input);
      const [read, cut] = await Promise.all([
        dataset().catch((error: unknown) => {
          if (error instanceof DatasetError) throw error;
          throw new Error(`The dataset could not be read just now: ${brief(error)} Try again in a minute.`);
        }),
        when && cutOf(when),
      ]);
      return reply(traceOutcomes(read, query, cut));
    }
    if (name === CALL_NAME) {
      refuseUnknownFields(input, CALL_TOOL.inputSchema);
      const args = callArgs(input);
      const read = await dataset().catch((error: unknown) => {
        if (error instanceof DatasetError) throw error;
        throw new Error(`The dataset could not be read just now, and a call is checked against it before anything is paid: ${brief(error)} Try again in a minute.`);
      });
      const { token, lookup } = await tokenOf(input.token, listed, dataset, symbols);
      // A token newer than the dataset goes by what its contract calls itself; a call that names only an address reads as incomplete.
      const listedThere = read.tokens.some((row) => row.token.toLowerCase() === token.toLowerCase());
      const onChain = listedThere ? undefined : await inTurn((reader) => tokenFacts(reader, token)).catch(() => undefined);
      const { call, ...request } = callRequest(read, token, args, onChain);
      return reply(withLookup({ call, graded: await desk.grade(request, signal) }, lookup));
    }
    if (name === CALLS_NAME) {
      refuseUnknownFields(input, CALLS_TOOL.inputSchema);
      const caller = address("caller", text("caller", input.caller));
      const [made, read] = await Promise.all([
        calls(caller),
        dataset().catch((error: unknown) => {
          if (error instanceof DatasetError) throw error;
          throw new Error(`The dataset that settles the calls could not be read just now: ${brief(error)} Try again in a minute.`);
        }),
      ]);
      return reply(callRecord(caller, made, read));
    }
    if (name === CHANGES_NAME) {
      refuseUnknownFields(input, CHANGES_TOOL.inputSchema);
      return reply(await changes(changesQuery(input)));
    }
    if (name === WATCH_NAME) {
      refuseUnknownFields(input, WATCH_TOOL.inputSchema);
      return reply(await watch(watchArgsOf(input)));
    }
    if (name === UNWATCH_NAME) {
      refuseUnknownFields(input, UNWATCH_TOOL.inputSchema);
      const { id, manageToken } = unwatchArgs(input);
      return reply(await unwatch(id, manageToken));
    }
    return reply({ error: `Unknown tool ${name}.` }, true);
  } catch (error) {
    return reply({ error: error instanceof Error ? error.message : String(error), ...(error instanceof SwarmRefused ? error.details : {}), ...(error instanceof Candidates ? { candidates: error.candidates, ...(error.total ? { total: error.total } : {}), ...(error.dataset ? { dataset: { date: error.dataset.date, headBlock: error.dataset.headBlock, manifest: error.dataset.manifest } } : {}) } : {}) }, true);
  }
}
