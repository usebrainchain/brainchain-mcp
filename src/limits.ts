// What this server may spend from its wallet: the budget for the run, counted
// before the first await so parallel calls cannot overshoot it, and the daily
// limit kept on disk. Posts and bonds draw on the same two, and a post can draw on a named budget as well.
// When the operator runs one budget for several agents, everything draws on that too.
import { join } from "node:path";

import { budgetFile, type Budgets, type Share } from "./budgets.js";
import type { Config } from "./config.js";
import { dailyLedger, type DailyLedger, type Reservation } from "./daily.js";
import { sharedBudget, type Buys, type SharedBudget } from "./shared.js";

export type Refusal = "budget" | "daily limit" | "shared budget" | "named budget";

/** An amount counted against the limits, to give back if it is never charged. */
export interface Hold {
  amount: bigint;
  reservation?: Reservation | undefined;
  share?: Share | undefined;
  /** The payment's id at the shared budget. */
  shared?: string | undefined;
}

export interface Limits {
  spent(): bigint;
  /** Counts `amount` against the budget, today's limit, the shared budget and the named budget when there are any; a refusal names which stopped it. */
  take(amount: bigint, name?: string): Promise<Hold | Refusal>;
  /** What would refuse `amount` now. It counts nothing, so each payment is still taken on its own. */
  refuses(amount: bigint): Promise<Refusal | undefined>;
  give(hold: Hold): Promise<void>;
  /** Names what a held payment buys, before it is sent; a throw means it must not be. */
  signed(hold: Hold, order: string, buys: Buys): Promise<void>;
  /** What the wallet has signed today under the daily limit; undefined without one, or when its record cannot be read. */
  spentToday(): Promise<bigint | undefined>;
  /** The named budgets of this wallet, on this network. */
  budgets(): Budgets;
  /** The budget this server shares with other agents, when its operator set one. */
  shared?: SharedBudget;
}

export function createLimits(config: Config, account: () => { address: string }): Limits {
  let spent = 0n;
  let ledger: DailyLedger | undefined;
  // Kept per network and wallet, so a testnet wallet never spends from the mainnet limit, and one
  // limit holds whichever chain the wallet pays on: USDG and USDC count in the same units.
  const daily = () =>
    config.daily === undefined
      ? undefined
      : (ledger ??= dailyLedger(join(config.stateDir, `spend-${config.name}-${account().address.toLowerCase()}.json`), config.daily));
  let file: Budgets | undefined;
  const budgets = () => (file ??= budgetFile(join(config.stateDir, `budgets-${config.name}-${account().address.toLowerCase()}.json`), { network: config.network, desk: config.desk }));

  const shared = config.shared && sharedBudget(config.shared, config);

  async function give(hold: Hold): Promise<void> {
    spent -= hold.amount;
    const given = await Promise.allSettled([hold.reservation && daily()!.release(hold.reservation), hold.shared && shared!.settle(hold.shared, { state: "uncharged" }), hold.share && budgets().settle(hold.share, { state: "uncharged" })]);
    for (const one of given) if (one.status === "rejected") throw one.reason;
  }

  return {
    spent: () => spent,
    async take(amount, name) {
      if (spent + amount > config.budget) return "budget";
      spent += amount;
      const hold: Hold = { amount };
      let refusal: Refusal | undefined;
      try {
        const today = daily();
        if (today && !(hold.reservation = await today.reserve(amount))) refusal = "daily limit";
        else if (shared && !(hold.shared = await shared.hold(amount))) refusal = "shared budget";
        else if (name !== undefined && !(hold.share = await budgets().hold(name, amount))) refusal = "named budget";
      } catch (error) {
        await give(hold).catch(() => undefined);
        throw error;
      }
      if (!refusal) return hold;
      await give(hold);
      return refusal;
    },
    async refuses(amount) {
      if (spent + amount > config.budget) return "budget";
      const today = daily();
      if (today && (await today.spentToday()) + amount > config.daily!) return "daily limit";
      return shared && (await shared.read()).left < amount ? "shared budget" : undefined;
    },
    give,
    async signed(hold, order, buys) {
      if (hold.shared) await shared!.signed(hold.shared, order, buys);
      if (hold.share) await budgets().signed(hold.share, order);
    },
    spentToday: async () => daily()?.spentToday().catch(() => undefined),
    budgets,
    ...(shared ? { shared } : {}),
  };
}
