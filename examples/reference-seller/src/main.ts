import { serve } from "@hono/node-server";
import { formatUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { loadSettings } from "./config.ts";
import { expressApp } from "./express.ts";
import { honoApp } from "./hono.ts";
import { createEscrow } from "./escrow.ts";
import { createJudge } from "./judge.ts";
import { createSeller } from "./seller.ts";
import { createShop } from "./shop.ts";
import { commandWorker } from "./worker.ts";

/** A buyer that pays up front waits for the work with its request open, and brainchain-mcp gives a seller 45 seconds in all. */
const PAID_WORK_MS = 25_000;

const [framework] = process.argv.slice(2);
const dry = process.argv.includes("--dry");
if (framework !== "express" && framework !== "hono") {
  console.error("usage: node src/main.ts express|hono [--dry]");
  process.exit(1);
}
const settings = loadSettings(process.env, dry);
if (typeof settings === "string") {
  console.error(settings);
  process.exit(1);
}

const { judge: config, worker, port, sales } = settings;
const judge = createJudge(config);
const escrow = sales && config.key ? createEscrow({ chain: config.network, contract: sales.contract, rpc: sales.rpc, key: config.key }) : undefined;
const seller = await createSeller({ dir: config.dir, judge, escrow, work: commandWorker(worker, { key: config.key }) });
const shop =
  sales && escrow && config.key
    ? createShop({ seller, judge, escrow, work: commandWorker(worker, { key: config.key, timeoutMs: PAID_WORK_MS }), payTo: privateKeyToAccount(config.key).address, asset: config.asset, price: sales.price })
    : undefined;
if (framework === "express") expressApp(seller, shop).listen(port);
else serve({ fetch: honoApp(seller, shop).fetch, port });

const payer = config.key ? `paid by ${privateKeyToAccount(config.key).address} in ${config.token}` : "printed, not paid (dry run)";
console.log(`Seller on http://localhost:${port} (${framework}). Grades at ${judge.url}, ${payer}.`);
if (sales && shop) console.log(`Paid orders at /buy for ${formatUnits(sales.price, 6)} ${config.token}, held in escrow under ${sales.contract} until BrainChain judges the work.`);
