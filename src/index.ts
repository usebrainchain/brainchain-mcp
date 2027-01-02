#!/usr/bin/env node
import { createRequire } from "node:module";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createWalletClient, http, maxUint256, type Hex, type PrivateKeyAccount } from "viem";

import { DECIMALS, formatUnits, resolveConfig, type Config } from "./config.js";
import { stateDirProblem } from "./daily.js";
import { FREE, FREE_URL, LOGIN_FILE } from "./free.js";
import { initWallet, runInit } from "./init.js";
import { runLogin } from "./login.js";
import { openReport, type OpenTasks } from "./orders.js";
import { erc20 } from "./payments.js";
import { recordPath } from "./record.js";
import { approvalFailure, approvalUnconfirmed, approveCommand, chainClients, createServer, deskFor, pastedKey, payerAccount, PERMIT2, terminalHint, walletExitCode, walletFunds, walletReport } from "./server.js";

const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

const USAGE = `brainchain-mcp ${version}

MCP server that pays for tasks on BrainChain, reads their graded results and bonds tasks the wallet will deliver as a worker.
It sits BrainChain's licence exam for an ERC-8004 agent whose id the wallet holds, and reads any agent's licences and record.
It also reads what stock tokens cost on Robinhood Chain, lists the Robinhood Chain tokens that BitGo, a custodian for
exchanges and funds, has recently started to support, reads how much of a token on that chain a market maker's
trading wallets hold, now or at a past block, reads how far along a token is (deployed, first minted, first pool
created), reads which lists and exchanges already carry it, puts every dated public step of a token in one timeline,
reads a token's price, supply and market cap at a past block or now, reads whether a team is building behind it, as
HEY Research Lab reports it, and watches public sources for new changes about Robinhood Chain tokens.

Usage:
  brainchain-mcp                 Start the server on stdio (what MCP clients run).
  brainchain-mcp init            Create a paying wallet: a new key in ~/.brainchain/payer.key, or the file
                                 BRAINCHAIN_PAYER_KEY_FILE names, readable only by your account and never printed.
                                 Prints the wallet's address, what to send it, and the command that adds the server
                                 to Claude Code, Cursor or VS Code. Run it again to check the balance: an existing
                                 key is never replaced, and the exit code is then the same as wallet's.
  brainchain-mcp login [--again] Sign in with GitHub for free checks: BrainChain pays for the first ${FREE.perAccount} grades of an
                                 account older than ${FREE.minAccountDays} days, for a server with no paying key. Shows a code to
                                 approve on github.com and keeps the sign-in in ${LOGIN_FILE}. Run it again to see who
                                 is signed in and how many free checks are left; --again replaces the sign-in, such as
                                 with another account.
  brainchain-mcp approve [USDG]  Let Permit2 spend the paying wallet's USDG. Run it with BRAINCHAIN_PAY_ON=robinhood.
                                 Default 100 USDG; pass a number, "max", or 0 to revoke.
                                 Not needed when paying in USDC on Base.
  brainchain-mcp wallet          Check the key and settings, and print the wallet that pays, the limits,
                                 what it holds and, for USDG, what Permit2 may spend. Exits 0 when the
                                 wallet can pay for a task, 1 when it cannot or a setting is wrong, and 2
                                 when its balance could not be read.
  brainchain-mcp open            List every task the wallet has paid for from this machine that has not settled, with the
                                 amount held, the deadline and what can still be done about it. Pays nothing. Exits 0
                                 when every task was read, and 2 when one could not be or the record is incomplete.
  brainchain-mcp retire          Before you retire an agent's wallet: what it could still spend on Base and Robinhood Chain,
                                 which tasks are open, and what to do about each, in order. Moves nothing. Exits 0 when
                                 nothing is left, 1 when something is, and 2 when something could not be read.
                                 See brainchain-mcp retire --help.
  brainchain-mcp statement [<order>]
                                 Print how a task the wallet paid for ended, what was paid or refunded, and each payment's
                                 full reference. Without an order, list the tasks on record here with their order ids.
                                 Pays nothing. See brainchain-mcp statement --help.
  brainchain-mcp spending [<wallet>] [--days <n>]
                                 Compare every payment the wallet made to BrainChain on Base and Robinhood Chain with the
                                 payments the agent on this machine recorded, and list any it left out. Pays nothing and,
                                 given an address, needs no key. See brainchain-mcp spending --help.
  brainchain-mcp budget          Set one budget for several agents, let each draw on it with a token of its own, and answer
                                 them before they pay. See brainchain-mcp budget --help.
  brainchain-mcp purchases       Sign a list of what an agent may buy, and check which of its payments the list covers.
                                 See brainchain-mcp purchases --help.
  brainchain-mcp answers [lift <id>]
                                 List what you answered when the agent's server asked before paying, or let it ask again for
                                 a request you said no to. See brainchain-mcp answers --help.
  brainchain-mcp payee [<payment request>]
                                 Check that a payment request names BrainChain's wallets, against the DNS records of its
                                 domain and the list its service signs. Needs no key. See brainchain-mcp payee --help.
  brainchain-mcp watch           Watch public sources for changes about Robinhood Chain tokens, keep them in a log
                                 and serve them to brainchain_changes. See brainchain-mcp watch --help.
  brainchain-mcp solve [<problem> <file>]
                                 Answer an open problem on BrainChain's problem board: the answer in <file> is run through
                                 the problem's checker, or a Lean file through BrainChain's Lean check, and the decision
                                 is recorded. Without arguments it lists the problems. See brainchain-mcp solve --help.
  brainchain-mcp claim [<problem> --wallet 0x...]
                                 Claim BrainChain's bounty for a Lean proof merged on the outside board the problem
                                 names, signed in with login as the account that sent it. Without arguments it lists the
                                 Lean problems with a bounty. See brainchain-mcp claim --help.
  brainchain-mcp dataset --out <dir>
                                 Build the dataset brainchain_trace_outcomes reads: every token's dated public steps,
                                 the venues that listed it and the base rates. See brainchain-mcp dataset --help.

Environment:
  BRAINCHAIN_PAYER_KEY        Private key of the paying wallet, 64 hex characters with or without 0x.
                              Needed to post tasks, grade work, bond, sit the exam and approve; reading orders works without it.
  BRAINCHAIN_PAYER_KEY_FILE   A file holding that key instead. Absolute or starting with ~/. On macOS and Linux it must be
                              readable only by your account (chmod 600); Windows is not checked, so keep it in your own user folder.
                              With neither set, wallet, open, retire, statement, approve and solve use the wallet init made.
  BRAINCHAIN_NETWORK          mainnet (default) or testnet.
  BRAINCHAIN_PAY_ON           base (default) pays in USDC on Base (Base Sepolia on testnet);
                              robinhood pays in USDG on Robinhood Chain.
  BRAINCHAIN_MAX_PRICE_UNITS  Maximum paid per task or grade, in base units (default 1000000 = 1 USDC or USDG). Left unset,
                              it gives way to the price of an exam sitting for that one payment; set, it holds for one too.
  BRAINCHAIN_BUDGET_UNITS     Maximum paid in total while the server runs (default 10000000 = 10 USDC or USDG).
  BRAINCHAIN_DAILY_UNITS      Maximum the wallet pays per UTC day, on either chain, kept across restarts (default: no daily limit).
  BRAINCHAIN_SHARED_BUDGET_URL, BRAINCHAIN_SHARED_BUDGET_TOKEN
                              One budget drawn on with other agents: the address of a running \`brainchain-mcp budget serve\`
                              and this agent's token for it. Nothing is signed while it cannot be reached.
  BRAINCHAIN_PURCHASES_FILE, BRAINCHAIN_PURCHASES_OWNER
                              Pay only for what an owner approved: the list \`brainchain-mcp purchases sign\` wrote, and the
                              address it was signed with. Every other payment and every bond is refused.
  BRAINCHAIN_ASK_ABOVE_UNITS  Ask the owner, through the MCP client, before one request costs more than this, in base units; 0
                              asks about every payment (default: never ask). Without a yes, nothing is signed.
  BRAINCHAIN_MAX_BOND_UNITS   Maximum locked in one delivery bond on Shipped (default 10000000 = 10 USDG); bonds also draw on
                              the budget and the daily limit.
  BRAINCHAIN_STATE_DIR        Where the daily limit's record, the budgets and the records of tasks and payments are kept
                              (default ~/.brainchain). Absolute or starting with ~/.
  BRAINCHAIN_MAKER_WALLETS    More wallets for brainchain_market_maker_holdings and brainchain_token_timeline to follow, as
                              Name=0xAddress separated by commas (at most 20). Nobody checks whose wallets they are; their
                              entries say source configured.
  BRAINCHAIN_WATCH_URL        The watcher brainchain_changes, brainchain_watch and brainchain_unwatch use, such as your own
                              \`brainchain-mcp watch --serve\` at http://127.0.0.1:8787 (default https://watch.usebrainchain.com).
  BRAINCHAIN_DATASET          Where brainchain_trace_outcomes, brainchain_token_timeline and the symbol lookup read the dataset:
                              a directory, absolute or starting with ~/, or an https address (default BrainChain's published copy).
  GITHUB_TOKEN                A GitHub token with no scopes, to read GitHub's API with its allowance in place of the 60
                              requests an hour GitHub allows one IP address. Sent to api.github.com only.
  BRAINCHAIN_FREE_URL         Where free checks are asked for (default ${FREE_URL} on mainnet; none on testnet).
  BRAINCHAIN_DESK_URL, BRAINCHAIN_PAY_TO, BRAINCHAIN_PAYMENT_NETWORK, BRAINCHAIN_PAYMENT_ASSET, BRAINCHAIN_PAYMENT_RPC
                              Advanced overrides of the network preset.
`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const command = process.argv[2];
// `statement` takes an order id, which looks like a key, and checks it against the record itself.
const pasted = pastedKey(process.argv.slice(command === "statement" ? 4 : 2));
if (pasted) fail(pasted);
const HELP = ["--help", "-h", "help"];
if ((command !== undefined && HELP.includes(command)) || (["approve", "wallet", "open", "init", "login"].includes(command ?? "") && HELP.includes(process.argv[3] ?? ""))) {
  console.log(USAGE);
  process.exit(0);
}
// The watcher is loaded only for its own command, so the server starts as it always has.
const watch = command === "watch" ? await import("./watch/cli.js") : undefined;
if (watch && process.argv.slice(3).some((arg) => HELP.includes(arg))) {
  console.log(watch.WATCH_USAGE);
  process.exit(0);
}
const dataset = command === "dataset" ? await import("./dataset/cli.js") : undefined;
if (dataset && process.argv.slice(3).some((arg) => HELP.includes(arg))) {
  console.log(dataset.DATASET_USAGE);
  process.exit(0);
}
const solve = command === "solve" ? await import("./solve.js") : undefined;
const claim = command === "claim" ? await import("./claim.js") : undefined;
if (claim && process.argv.slice(3).some((arg) => HELP.includes(arg))) {
  console.log(claim.CLAIM_USAGE);
  process.exit(0);
}
if (solve && process.argv.slice(3).some((arg) => HELP.includes(arg))) {
  console.log(solve.SOLVE_USAGE);
  process.exit(0);
}
const spending = command === "spending" ? await import("./spending.js") : undefined;
if (spending && process.argv.slice(3).some((arg) => HELP.includes(arg))) {
  console.log(spending.SPENDING_USAGE);
  process.exit(0);
}
const statement = command === "statement" ? await import("./statement.js") : undefined;
if (statement && process.argv.slice(3).some((arg) => HELP.includes(arg))) {
  console.log(statement.STATEMENT_USAGE);
  process.exit(0);
}
const retire = command === "retire" ? await import("./retire.js") : undefined;
if (retire && process.argv.slice(3).some((arg) => HELP.includes(arg))) {
  console.log(retire.RETIRE_USAGE);
  process.exit(0);
}
const budget = command === "budget" ? await import("./keeper.js") : undefined;
if (budget && process.argv.slice(3).some((arg) => HELP.includes(arg))) {
  console.log(budget.KEEPER_USAGE);
  process.exit(0);
}
const purchases = command === "purchases" ? await import("./approve.js") : undefined;
if (purchases && process.argv.slice(3).some((arg) => HELP.includes(arg))) {
  console.log(purchases.PURCHASES_USAGE);
  process.exit(0);
}
const answers = command === "answers" ? await import("./answers.js") : undefined;
if (answers && process.argv.slice(3).some((arg) => HELP.includes(arg))) {
  console.log(answers.ANSWERS_USAGE);
  process.exit(0);
}
const payee = command === "payee" ? await import("./payee.js") : undefined;
if (payee && process.argv.slice(3).some((arg) => HELP.includes(arg))) {
  console.log(payee.PAYEE_USAGE);
  process.exit(0);
}
if (command === "--version" || command === "-v" || command === "version") {
  console.log(version);
  process.exit(0);
}
if (command !== undefined && !["approve", "wallet", "open", "init", "login", "watch", "dataset", "solve", "claim", "spending", "statement", "retire", "budget", "purchases", "payee", "answers"].includes(command)) fail(`Unknown command ${command}.\n\n${USAGE}`);
const again = command === "login" && process.argv[3] === "--again";
const extra = process.argv[command === "approve" || command === "statement" || again ? 4 : 3];
if (command !== undefined && command !== "watch" && command !== "dataset" && command !== "solve" && command !== "claim" && command !== "spending" && command !== "budget" && command !== "purchases" && command !== "payee" && command !== "answers" && extra !== undefined) {
  fail(`Unexpected argument ${extra}: ${command === "approve" ? "approve takes one amount" : command === "statement" ? "statement takes one order id" : command === "login" ? "login takes only --again" : `${command} takes none`}.\n\n${USAGE}`);
}

if (command === undefined) {
  const hint = terminalHint(process.stdin, version);
  if (hint) console.error(hint);
  await createServer(process.env, version).connect(new StdioServerTransport());
} else if (watch) {
  await watch.runWatch(process.argv.slice(3), process.env, version).catch((error: unknown) => fail(error instanceof watch.UsageError ? `${error.message}\n\n${watch.WATCH_USAGE}` : error instanceof Error ? error.message : String(error)));
} else if (dataset) {
  await dataset.runDataset(process.argv.slice(3), process.env).catch((error: unknown) => fail(error instanceof dataset.DatasetUsageError ? `${error.message}\n\n${dataset.DATASET_USAGE}` : error instanceof Error ? error.message : String(error)));
} else if (solve) {
  const { readFile } = await import("node:fs/promises");
  process.exitCode = await solve
    .runSolve(process.argv.slice(3), {
      boardUrl: process.env.BRAINCHAIN_PROBLEMS_URL?.trim() || solve.BOARD_URL,
      fetch,
      desk: () => {
        const { config } = settings();
        const { desk, terms } = deskFor(initWallet(process.env), version);
        if (typeof terms === "string" || terms.problem) fail(typeof terms === "string" ? terms : terms.problem!);
        const pays = { network: config.network, asset: config.asset, payTo: config.payTo, token: config.token, maxPrice: config.maxPrice };
        return { desk, origin: config.desk, cost: terms.gradeCost, ...(terms.wallet ? { wallet: terms.wallet } : {}), chain: terms.chain, pays };
      },
      read: (path) => readFile(path),
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: (line) => console.log(line),
      now: Date.now,
    })
    .catch((error: unknown) => fail(error instanceof solve.SolveUsageError ? `${error.message}\n\n${solve.SOLVE_USAGE}` : error instanceof Error ? error.message : String(error)));
} else if (claim) {
  process.exitCode = await claim
    .runClaim(process.argv.slice(3), { env: process.env, version, fetch, log: (line) => console.log(line) })
    .catch((error: unknown) => fail(error instanceof claim.ClaimUsageError ? `${error.message}\n\n${claim.CLAIM_USAGE}` : error instanceof Error ? error.message : String(error)));
} else if (spending) {
  process.exitCode = await spending
    .runSpending(process.argv.slice(3), { env: process.env, log: (line) => console.log(line) })
    .catch((error: unknown) => fail(error instanceof spending.SpendingUsageError ? `${error.message}\n\n${spending.SPENDING_USAGE}` : error instanceof Error ? error.message : String(error)));
} else if (purchases) {
  process.exitCode = await purchases
    .runPurchases(process.argv.slice(3), { env: process.env, log: (line) => console.log(line) })
    .catch((error: unknown) => fail(error instanceof purchases.PurchasesUsageError ? `${error.message}\n\n${purchases.PURCHASES_USAGE}` : error instanceof Error ? error.message : String(error)));
} else if (answers) {
  const { config, account } = settings();
  process.exitCode = await answers
    .runAnswers(process.argv.slice(3), { path: answers.answersPath(config, account.address), log: (line) => console.log(line) })
    .catch((error: unknown) => fail(error instanceof answers.AnswersUsageError ? `${error.message}\n\n${answers.ANSWERS_USAGE}` : error instanceof Error ? error.message : String(error)));
} else if (payee) {
  process.exitCode = await payee
    .runPayee(process.argv.slice(3), { env: process.env, log: (line) => console.log(line) })
    .catch((error: unknown) => (console.error(error instanceof payee.PayeeUsageError ? `${error.message}\n\n${payee.PAYEE_USAGE}` : error instanceof Error ? error.message : String(error)), 2));
} else if (budget) {
  await budget
    .runKeeper(process.argv.slice(3), { env: process.env, log: (line) => console.log(line) })
    .catch((error: unknown) => fail(error instanceof budget.KeeperUsageError ? `${error.message}\n\n${budget.KEEPER_USAGE}` : error instanceof Error ? error.message : String(error)));
} else if (statement) {
  const { config, account } = settings();
  process.exitCode = await statement
    .runStatement(process.argv[3], { path: recordPath(config, account.address), read: (order) => deskFor(initWallet(process.env), version).desk.get(order), log: (line) => console.log(line) })
    .catch((error: unknown) => (console.error(error instanceof Error ? error.message : String(error)), 2));
} else if (retire) {
  settings();
  process.exitCode = await retire
    .runRetire(initWallet(process.env), { version, log: (line) => console.log(line) })
    .catch((error: unknown) => (console.error(error instanceof Error ? error.message : String(error)), 2));
} else if (command === "login") {
  process.exitCode = await runLogin(process.env, version, { again }).catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
} else if (command === "init") {
  const { text, code } = await runInit(process.env, version).catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
  console.log(text);
  process.exitCode = code;
} else if (command === "wallet") {
  const { config, account } = settings();
  const funds = await walletFunds(config, account.address).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  console.log(walletReport(config, account.address, funds, approveCommand(config, version, process.env)));
  process.exitCode = walletExitCode(config, funds);
  if (config.shared) {
    const { sharedLine } = await import("./shared.js");
    const { line, room } = await sharedLine(config);
    console.log(line);
    if (!room) process.exitCode = 1;
  }
  if (config.purchases) {
    const { approvedLine } = await import("./approve.js");
    const { line, room } = await approvedLine(config, account.address);
    console.log(line);
    if (!room) process.exitCode = 1;
  }
} else if (command === "open") {
  settings();
  const list = (await deskFor(initWallet(process.env), version).desk.openTasks().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)))) as OpenTasks;
  console.log(openReport(list));
  process.exitCode = list.problem || list.tasks.some(({ state }) => state === "unread") ? 2 : 0;
} else {
  await approve(process.argv[3] ?? "100");
}

function settings(): { config: Config; account: PrivateKeyAccount } {
  let config: Config;
  let account: PrivateKeyAccount;
  try {
    config = resolveConfig(process.env);
    account = payerAccount(initWallet(process.env));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const problem = config.daily === undefined ? undefined : stateDirProblem(config.stateDir);
  if (problem) fail(problem);
  return { config, account };
}

async function approve(arg: string): Promise<void> {
  const { config, account } = settings();
  if (!config.permit2) {
    console.log(`${config.token} on ${config.chain} pays by signature alone, so there is nothing to approve. To pay in USDG on Robinhood Chain instead, run approve with BRAINCHAIN_PAY_ON=robinhood.`);
    process.exit(0);
  }
  const max = arg.toLowerCase() === "max";
  if (!max && !/^\d+(\.\d{1,6})?$/.test(arg)) fail(`"${arg}" is not an amount. Pass USDG with up to 6 decimals (for example 100), "max", or 0 to revoke.`);
  const [whole, fraction = ""] = arg.split(".");
  const amount = max ? maxUint256 : BigInt(whole!) * 10n ** BigInt(DECIMALS) + BigInt(fraction.padEnd(DECIMALS, "0"));
  const { chain, reader } = chainClients(config);
  const wallet = createWalletClient({ account, chain, transport: http(config.rpc, { timeout: 30_000 }) });
  let hash: Hex;
  try {
    hash = await wallet.writeContract({ address: config.asset, abi: erc20, functionName: "approve", args: [PERMIT2, amount] });
  } catch (error) {
    fail(approvalFailure(account.address, config.chain, error));
  }
  console.log(`Sent ${hash} on ${config.chain}. Waiting for it to confirm…`);
  const receipt = await reader.waitForTransactionReceipt({ hash, timeout: 180_000 }).catch((error: unknown) => fail(approvalUnconfirmed(hash, config.chain, error)));
  if (receipt.status !== "success") fail(`The approval ${hash} reverted on ${config.chain}. Nothing changed; run approve again.`);
  console.log(
    amount === 0n
      ? `Permit2 can no longer spend ${config.token} from ${account.address}. Run approve with an amount to pay for tasks again.`
      : `Permit2 can now spend ${max ? "any amount of" : formatUnits(amount)} ${config.token} from ${account.address}.`,
  );
  process.exit(0);
}
