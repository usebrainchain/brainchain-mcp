// `brainchain-mcp retire`: what an agent's wallet could still spend and what it still has open, before its owner retires it.
import { formatEther, maxUint256, type Address } from "viem";

import { formatUnits, MAX_TIMEOUT_SECONDS, resolveConfig, type Config } from "./config.js";
import { NOTE, printable, taskLines, type OpenTask, type OpenTasks } from "./orders.js";
import { erc20, firstLine } from "./payments.js";
import { recordPath, savedPayments, type Paid } from "./record.js";
import { chainClients, cliCommand, deskFor, payerAccount, walletFunds, type WalletFunds } from "./server.js";
import { shippedAbi } from "./shipped.js";
import { bothChains } from "./spending.js";

export const RETIRE_USAGE = `Usage: brainchain-mcp retire

Run it before you retire an agent's wallet, on the machine the agent paid from. It prints what the wallet could still
spend on Base and Robinhood Chain, which tasks it has open, and what to do about each, in order.

It moves nothing, approves nothing and deletes nothing. It needs the paying wallet's key, since BrainChain answers an order
only to the wallet that paid for it.

Exits 0 when nothing is left, 1 when something is, and 2 when a balance, a task or a record could not be read, or this
machine has no record of the wallet's payments.
`;

type Env = Record<string, string | undefined>;

export interface Holdings extends WalletFunds {
  /** What Shipped's registry may still take for a bond, and what it holds for the wallet to collect. */
  bondAllowance?: bigint;
  owed?: bigint;
}

export interface RetireOptions {
  version: string;
  log: (line: string) => void;
  now?: number;
  platform?: NodeJS.Platform;
  holdings?: (config: Config, wallet: Address) => Promise<Holdings>;
  open?: (env: Env) => Promise<OpenTasks>;
}

async function readHoldings(config: Config, wallet: Address): Promise<Holdings> {
  const funds = walletFunds(config, wallet);
  if (config.payOn !== "robinhood" || !config.bonds) return funds;
  const { registry, usdg } = config.bonds;
  const { reader } = chainClients(config);
  const [held, bondAllowance, owed] = await Promise.all([
    funds,
    reader.readContract({ address: usdg, abi: erc20, functionName: "allowance", args: [wallet, registry] }),
    reader.readContract({ address: registry, abi: shippedAbi, functionName: "owed", args: [wallet, usdg] }),
  ]);
  return { ...held, bondAllowance, owed };
}

/** Only a server that pays on a refund's own chain can confirm it, so refunds on the other chain are looked up a second time. */
async function openOnBoth(envs: [Env, Env], [main]: Config[], open: (env: Env) => Promise<OpenTasks>): Promise<OpenTasks> {
  const first = await open(envs[0]);
  const elsewhere = (task: OpenTask) => task.chain !== main!.chain;
  if (!first.tasks.some((task) => elsewhere(task) && task.state === "refunded")) return first;
  const second = await open(envs[1]);
  const tasks = second.tasks.map((task) => (elsewhere(task) ? task : (first.tasks.find(({ order }) => order === task.order) ?? task)));
  const problem = first.problem ?? second.problem;
  return { ...second, tasks, ...(problem ? { problem } : {}) };
}

const upTo = (units: bigint, token: string) => (units >= maxUint256 / 2n ? `any amount of its ${token}` : `up to ${formatUnits(units)} ${token}`);

export async function runRetire(env: Env, options: RetireOptions): Promise<0 | 1 | 2> {
  const { version, log, now = Date.now(), platform = process.platform, holdings = readHoldings } = options;
  const open = options.open ?? (async (one: Env) => (await deskFor(one, version).desk.openTasks()) as OpenTasks);
  const wallet = payerAccount(env).address;
  const envs = bothChains(env);
  const configs = envs.map((one) => resolveConfig(one));
  const [held, list, saved] = await Promise.all([
    Promise.all(configs.map((config) => holdings(config, wallet).catch((error: unknown) => firstLine(error)))),
    openOnBoth(envs, configs, open),
    savedPayments(recordPath(configs[0]!, wallet)).catch((error: unknown) => firstLine(error)),
  ]);

  let unread = list.problem !== undefined || list.tasks.some(({ state }) => state === "unread");
  const steps: string[] = [];
  const gas: string[] = [];

  log(wallet);
  log("");
  log("What it could still spend");
  configs.forEach((config, i) => {
    const { chain, token } = config;
    const funds = held[i]!;
    if (typeof funds === "string") {
      unread = true;
      log(`  ${chain}: could not be read. ${printable(funds)}`);
      return;
    }
    const { balance, allowance = 0n, bondAllowance = 0n, owed = 0n, eth } = funds;
    log(`  ${chain}: ${formatUnits(balance)} ${token} and ${formatEther(eth)} ETH.`);
    if (allowance > 0n) log(`    Permit2, which takes its payments, may move ${upTo(allowance, token)}.`);
    if (bondAllowance > 0n) log(`    Shipped's registry, which takes its delivery bonds, may move ${upTo(bondAllowance, token)}.`);
    if (owed > 0n) log(`    Shipped's registry holds ${formatUnits(owed)} ${token} for it to collect.`);

    const todo: string[] = [];
    if (owed > 0n) todo.push(`Collect the ${formatUnits(owed)} ${token} Shipped's registry holds, with \`bond claim\` in brainchain-worker.`);
    if (balance > 0n) todo.push(`Send the ${formatUnits(balance)} ${token} on ${chain} to a wallet of your own, from any wallet app that holds this key.`);
    if (allowance > 0n) todo.push(`Withdraw Permit2's approval: \`${cliCommand("approve 0", config, version, env, platform)}\`.`);
    if (bondAllowance > 0n) todo.push(`Withdraw the approval of Shipped's registry: from a wallet app, approve 0 ${token} for ${config.bonds!.registry} on ${chain}.`);
    if (todo.length > 0 && eth === 0n) steps.push(`Send the wallet a little ETH on ${chain}: it has none to pay for the next ${todo.length === 1 ? "step" : `${todo.length} steps`}.`);
    steps.push(...todo);
    if (eth > 0n) gas.push(`${formatEther(eth)} ETH on ${chain}`);
  });

  if (typeof saved === "string" || (saved?.damaged ?? 0) > 0) {
    unread = true;
    log(`  Payments signed in the last ${MAX_TIMEOUT_SECONDS / 60} minutes could not all be read. ${typeof saved === "string" ? printable(saved) : "Part of the record of payments is damaged."}`);
  }
  // An empty list on the wrong machine must not read as nothing open.
  if (saved === undefined) {
    unread = true;
    log(`  There is no record of payments in ${configs[0]!.stateDir}. If the agent paid from another machine or with another BRAINCHAIN_STATE_DIR, run this there: its open tasks are not shown here.`);
  }
  // A signature outlives the server that made it.
  const recent: Paid[] = (typeof saved === "string" ? [] : (saved?.payments ?? [])).filter(({ at }) => now - at < MAX_TIMEOUT_SECONDS * 1000);
  if (recent.length > 0) {
    const until = new Date(Math.max(...recent.map(({ at }) => at)) + MAX_TIMEOUT_SECONDS * 1000).toISOString();
    log(`  It signed ${recent.length === 1 ? "a payment" : `${recent.length} payments`} in the last ${MAX_TIMEOUT_SECONDS / 60} minutes. One that BrainChain has not taken yet can still be taken until ${until}.`);
    steps.push(`Wait until ${until}, when the last payment it signed can no longer be taken.`);
  }

  log("");
  const total = Object.entries(list.held).map(([token, amount]) => `${amount} ${token}`).join(" and ");
  log(list.open === 0 ? "No open tasks on record here." : `Open tasks: ${list.open}, worth ${total}`);
  if (list.problem) log(`The list may be incomplete. ${printable(list.problem)}`);
  for (const task of list.tasks) for (const line of ["", ...taskLines(task)]) log(line ? `  ${line}` : "");
  log("");
  log(`  ${NOTE}`);
  const act = list.tasks.filter(({ action }) => action !== "none").length;
  if (act > 0) steps.push(`Decide about the ${act === 1 ? "task" : `${act} tasks`} above that you can still dispute, appeal or write about. A dispute or an appeal is signed with this wallet's key.`);
  if (list.open > 0) steps.push("Keep the key until every open task has ended. A refund is sent to this wallet, and only its key can move it on.");

  const stateDir = env.BRAINCHAIN_STATE_DIR?.trim();
  const again = cliCommand("retire", configs[0]!, version, env, platform, stateDir ? { BRAINCHAIN_STATE_DIR: stateDir } : {});
  const file = env.BRAINCHAIN_PAYER_KEY_FILE?.trim();
  log("");
  if (steps.length === 0 && !unread) {
    log(`Nothing is left to do about its payments. If the agent still has the server, remove it from the agent's client and quit the client. You can then delete the key${file ? ` in ${file}` : ""}, unless the wallet holds something this does not cover.${gas.length > 0 ? ` It still holds ${gas.join(" and ")}.` : ""}`);
  } else {
    const key = file ? `move the key file ${file} where the agent cannot read it, and give its new place as BRAINCHAIN_PAYER_KEY_FILE in the commands below` : "take BRAINCHAIN_PAYER_KEY out of the agent's settings, keeping a copy of the key yourself";
    const all = [
      `Stop the agent's payments: remove brainchain-mcp from its client, quit the client so that a running server stops, then ${key}. An agent that could read the key may have kept a copy, so do not leave money in the wallet.`,
      ...steps,
      `Run \`${again}\` again${unread ? ", since not everything could be read" : ""}. Delete the key only once it exits 0.`,
    ];
    log("What to do, in this order");
    all.forEach((step, i) => log(`  ${i + 1}. ${step}`));
  }
  log("");
  log(`This covers ${configs.map(({ token, chain }) => `${token} on ${chain}`).join(" and ")}. Other tokens, delivery bonds still open, a worker's stake and an ERC-8004 agent id held by this wallet are not shown. Look for those before you delete the key.`);
  return unread ? 2 : steps.length > 0 ? 1 : 0;
}
