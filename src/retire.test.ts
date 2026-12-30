import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { maxUint256 } from "viem";
import { beforeEach, describe, expect, it } from "vitest";

import { resolveConfig, type Config } from "./config.js";
import type { OpenTask, OpenTasks } from "./orders.js";
import { recordPath, type Paid } from "./record.js";
import { runRetire, type Holdings } from "./retire.js";

// Anvil's second default account: a public test key that holds nothing anywhere.
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const WALLET = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const NOW = Date.parse("2026-12-30T08:00:00.000Z");
const MINUTE = 60_000;
const EMPTY: Holdings = { balance: 0n, eth: 0n };
const REGISTRY = resolveConfig({}).bonds!.registry;

let stateDir: string;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-retire-"));
  await save(JSON.stringify(paid(60)));
});

const task = (n: number, more: Partial<OpenTask> = {}): OpenTask => ({
  order: `0x${n}`,
  title: `Part ${n}`,
  amount: "1",
  token: "USDC",
  chain: "Base",
  postedAt: "2026-12-30T07:00:00.000Z",
  state: "posted",
  status: "hired",
  action: "none",
  next: "A model is working on the task.",
  statusUrl: "",
  ...more,
});
const tasks = (list: OpenTask[], more: Partial<OpenTasks> = {}): OpenTasks => ({ wallet: WALLET, open: list.length, held: list.length ? { USDC: `${list.length}` } : {}, tasks: list, note: "", ...more });
const paid = (minutesAgo: number): Paid => ({ at: NOW - minutesAgo * MINUTE, kind: "task", id: "0x1", title: "Part 1", amount: "1000000", network: "eip155:8453", nonce: `0x${"1".repeat(64)}` });
const save = (...lines: string[]) => writeFile(recordPath({ stateDir, name: "mainnet" }, WALLET), lines.join("\n"));

interface World {
  base?: Holdings | Error;
  robinhood?: Holdings | Error;
  open?: OpenTasks | ((payOn: string) => OpenTasks);
  env?: Record<string, string>;
}

async function run({ base = EMPTY, robinhood = EMPTY, open = tasks([]), env = {} }: World = {}) {
  const lines: string[] = [];
  const opened: string[] = [];
  const read: Config[] = [];
  const code = await runRetire(
    { BRAINCHAIN_PAYER_KEY: KEY, BRAINCHAIN_STATE_DIR: stateDir, ...env },
    {
      version: "9.9.9",
      platform: "linux",
      now: NOW,
      log: (line) => lines.push(line),
      holdings: async (config, wallet) => {
        expect(wallet).toBe(WALLET);
        read.push(config);
        const held = config.payOn === "base" ? base : robinhood;
        if (held instanceof Error) throw held;
        return held;
      },
      open: async (one) => {
        const { payOn } = resolveConfig(one);
        opened.push(payOn);
        return typeof open === "function" ? open(payOn) : open;
      },
    },
  );
  const text = lines.join("\n");
  expect(text).not.toContain(KEY.slice(2));
  const steps = lines.filter((line) => /^ {2}\d+\. /.test(line)).map((line) => line.replace(/^ {2}\d+\. /, ""));
  return { code, text, steps, opened, read };
}

describe("retiring an agent's wallet", () => {
  it("says when nothing is left, with the gas money that remains", async () => {
    const { code, text, steps, read, opened } = await run({ robinhood: { ...EMPTY, eth: 400_000_000_000_000n } });
    expect(code).toBe(0);
    expect(steps).toEqual([]);
    expect(text).toContain("Nothing is left to do about its payments.");
    expect(text).toContain("It still holds 0.0004 ETH on Robinhood Chain.");
    expect(text).toContain("No open tasks on record here.");
    expect(read.map(({ payOn }) => payOn)).toEqual(["base", "robinhood"]);
    expect(opened).toEqual(["base"]);
  });

  it("puts stopping the server first, then the money, the approval, the tasks and the key", async () => {
    const { code, text, steps } = await run({
      base: { balance: 4_250_000n, eth: 0n },
      robinhood: { balance: 0n, allowance: 98_000_000n, eth: 1n },
      open: tasks([task(1)]),
    });
    expect(code).toBe(1);
    expect(text).toContain("  Base: 4.25 USDC and 0 ETH.");
    expect(text).toContain("may move up to 98 USDG.");
    expect(text).toContain("Open tasks: 1, worth 1 USDC\n\n  Part 1\n    0x1\n    1 USDC on Base");
    expect(steps).toEqual([
      expect.stringMatching(/^Stop the agent's payments: .*take BRAINCHAIN_PAYER_KEY out of the agent's settings/),
      "Send the wallet a little ETH on Base: it has none to pay for the next step.",
      "Send the 4.25 USDC on Base to a wallet of your own, from any wallet app that holds this key.",
      "Withdraw Permit2's approval: `BRAINCHAIN_PAY_ON=robinhood npx -y brainchain-mcp@9.9.9 approve 0`.",
      expect.stringContaining("Keep the key until every open task has ended."),
      `Run \`BRAINCHAIN_STATE_DIR=${stateDir} npx -y brainchain-mcp@9.9.9 retire\` again. Delete the key only once it exits 0.`,
    ]);
  });

  it("covers what Shipped's registry may take and what it owes", async () => {
    const { code, text, steps } = await run({ robinhood: { balance: 0n, allowance: maxUint256, bondAllowance: 5_000_000n, owed: 1_980_000n, eth: 0n } });
    expect(code).toBe(1);
    expect(text).toContain("may move any amount of its USDG.");
    expect(text).toContain("Shipped's registry holds 1.98 USDG for it to collect.");
    expect(steps.slice(1, 5)).toEqual([
      "Send the wallet a little ETH on Robinhood Chain: it has none to pay for the next 3 steps.",
      expect.stringContaining("Collect the 1.98 USDG"),
      expect.stringContaining("approve 0`"),
      `Withdraw the approval of Shipped's registry: from a wallet app, approve 0 USDG for ${REGISTRY} on Robinhood Chain.`,
    ]);
  });

  it("names the key file and the agent's own settings in the commands", async () => {
    const file = join(stateDir, "payer.key");
    await writeFile(file, KEY, { mode: 0o600 });
    const { steps } = await run({ base: { balance: 1n, eth: 1n }, env: { BRAINCHAIN_PAYER_KEY: "", BRAINCHAIN_PAYER_KEY_FILE: file } });
    expect(steps[0]).toContain(`move the key file ${file} where the agent cannot read it`);
    expect(steps.at(-1)).toContain(`BRAINCHAIN_PAYER_KEY_FILE=${file}`);
    expect((await run({ env: { BRAINCHAIN_PAYER_KEY: "", BRAINCHAIN_PAYER_KEY_FILE: file } })).text).toContain(`delete the key in ${file}`);
  });

  it("says until when a payment already signed can be taken", async () => {
    await save(JSON.stringify(paid(11)), JSON.stringify(paid(4)));
    const { code, text, steps } = await run();
    expect(code).toBe(1);
    expect(text).toContain("It signed a payment in the last 10 minutes. One that BrainChain has not taken yet can still be taken until 2026-12-30T08:06:00.000Z.");
    expect(steps[1]).toContain("Wait until 2026-12-30T08:06:00.000Z");
    await save(JSON.stringify(paid(2)), JSON.stringify(paid(7)));
    expect((await run()).text).toContain("It signed 2 payments in the last 10 minutes. One that BrainChain has not taken yet can still be taken until 2026-12-30T08:08:00.000Z.");
    await save(JSON.stringify(paid(10)));
    expect((await run()).code).toBe(0);
  });

  it("points out a task the wallet can still act on", async () => {
    const { steps } = await run({ open: tasks([task(1, { action: "dispute" }), task(2)]) });
    expect(steps[1]).toMatch(/^Decide about the task above/);
    expect((await run({ open: tasks([task(1, { action: "dispute" }), task(2, { action: "write" })]) })).steps[1]).toMatch(/^Decide about the 2 tasks above/);
  });

  it("never reads an unread balance, task or record as nothing left", async () => {
    const down = await run({ base: new Error("fetch failed\nlong report") });
    expect(down.code).toBe(2);
    expect(down.text).toContain("Base: could not be read. fetch failed\n");
    expect(down.text).not.toContain("Nothing is left");
    expect(down.steps.at(-1)).toContain("since not everything could be read");
    expect((await run({ open: tasks([task(1, { state: "unread" })]) })).code).toBe(2);
    const broken = await run({ open: tasks([], { problem: "The record cannot be read." }) });
    expect(broken.code).toBe(2);
    expect(broken.text).toContain("The list may be incomplete. The record cannot be read.");
    await save("{not json");
    const damaged = await run();
    expect(damaged.code).toBe(2);
    expect(damaged.text).toContain("Part of the record of payments is damaged.");
  });

  it("does not call a wallet finished on a machine with no record of it", async () => {
    await rm(recordPath({ stateDir, name: "mainnet" }, WALLET));
    const { code, text } = await run();
    expect(code).toBe(2);
    expect(text).toContain(`There is no record of payments in ${stateDir}.`);
    expect(text).not.toContain("Nothing is left");
  });

  it("confirms refunds on the chain the server does not pay on", async () => {
    const away = task(2, { chain: "Robinhood Chain", token: "USDG", state: "refunded", next: "a server that pays there can confirm" });
    const home = task(1, { state: "refunded", next: "read from Base" });
    const settled = await run({ open: (payOn) => (payOn === "base" ? tasks([home, away]) : tasks([{ ...home, next: "a server that pays there can confirm" }])) });
    expect(settled.opened).toEqual(["base", "robinhood"]);
    expect(settled.text).toContain("Open tasks: 1, worth 1 USDC");
    expect(settled.text).toContain("read from Base");
    expect(settled.text).not.toContain("a server that pays there can confirm");
    const waiting = await run({ open: tasks([{ ...away, state: "posted" }]) });
    expect(waiting.opened).toEqual(["base"]);
    const lost = await run({ open: (payOn) => (payOn === "base" ? tasks([away], { problem: "No room." }) : tasks([])) });
    expect(lost.code).toBe(2);
  });
});
