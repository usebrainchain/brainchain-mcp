// What this server may spend from its wallet: the budget for the run, counted
// before the first await so parallel calls cannot overshoot it, and the daily
// limit kept on disk. Posts and bonds draw on the same two, and a post can draw on a named budget as well.
import { join } from "node:path";

import { budgetFile, type Budgets, type Share } from "./budgets.js";
import type { Config } from "./config.js";
import { dailyLedger, type DailyLedger, type Reservation } from "./daily.js";

export type Refusal = "budget" | "daily limit" | "named budget";

/** An amount counted against the limits, to give back if it is never charged. */
export interface Hold {
  amount: bigint;
  reservation?: Reservation | undefined;
  share?: Share | undefined;
}

export interface Limits {
  spent(): bigint;
  /** Counts `amount` against the budget, today's limit and the named budget when there is one; a refusal names which stopped it. */
  take(amount: bigint, name?: string): Promise<Hold | Refusal>;
  /** What would refuse `amount` now. It counts nothing, so each payment is still taken on its own. */
  refuses(amount: bigint): Promise<Refusal | undefined>;
  give(hold: Hold): Promise<void>;
  /** What the wallet has signed today under the daily limit; undefined without one, or when its record cannot be read. */
  spentToday(): Promise<bigint | undefined>;
  /** The named budgets of this wallet, on this network. */
  budgets(): Budgets;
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

  async function give(hold: Hold): Promise<void> {
    spent -= hold.amount;
    const given = await Promise.allSettled([hold.reservation && daily()!.release(hold.reservation), hold.share && budgets().settle(hold.share, { state: "uncharged" })]);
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
      return today && (await today.spentToday()) + amount > config.daily! ? "daily limit" : undefined;
    },
    give,
    spentToday: async () => daily()?.spentToday().catch(() => undefined),
    budgets,
  };
}
