import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { loadSettings, type Settings } from "../src/config.ts";
import { commandWorker, workerEnv } from "../src/worker.ts";

const KEY = "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ENV = { SELLER_KEY: KEY, SELLER_WORKER: "claude -p" };

describe("settings", () => {
  it("pays the public route in USDC on Base by default, at most 0.25 a grade and 2.50 a day", () => {
    expect(loadSettings(ENV, false)).toEqual({
      judge: {
        url: "https://brain.usebrainchain.com",
        payTo: "0x97D558417c3D61f1074422AD843e1Db1E565b952",
        network: "eip155:8453",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        token: "USDC",
        maxUnits: 250_000n,
        dailyUnits: 2_500_000n,
        dir: fileURLToPath(new URL("../state", import.meta.url)),
        key: `0x${KEY}`,
      },
      worker: "claude -p",
      port: 3000,
    });
  });

  it("keeps its state next to the example wherever it is started from, unless told otherwise", () => {
    const { judge } = loadSettings(ENV, false) as Settings;
    expect(isAbsolute(judge.dir)).toBe(true);
    expect(judge.dir).toBe(join(dirname(fileURLToPath(import.meta.url)), "..", "state"));
    expect((loadSettings({ ...ENV, SELLER_STATE_DIR: "/var/seller" }, false) as Settings).judge.dir).toBe("/var/seller");
  });

  it("takes a partner, Robinhood Chain and testnet", () => {
    const settings = loadSettings({ ...ENV, BRAINCHAIN_PARTNER: "acme", SELLER_PAY_ON: "robinhood", BRAINCHAIN_NETWORK: "testnet", SELLER_DAILY_UNITS: "1000000" }, false);
    expect(settings).toMatchObject({
      judge: { url: "https://brain.testnet.usebrainchain.com", partner: "acme", network: "eip155:46630", token: "test USDG", dailyUnits: 1_000_000n },
    });
  });

  it("sells into escrow only under a contract it is given, on the chain it is paid on", () => {
    expect(loadSettings(ENV, false)).not.toHaveProperty("sales");
    const contract = "0x00000000000000000000000000000000000c0de1";
    expect(loadSettings({ ...ENV, BRAINCHAIN_ESCROW_CONTRACT: contract }, false)).toMatchObject({ sales: { contract, rpc: "https://mainnet.base.org", price: 1_000_000n } });
    expect(loadSettings({ ...ENV, BRAINCHAIN_ESCROW_CONTRACT: contract, SELLER_PAY_ON: "robinhood", SELLER_PRICE_UNITS: "2500000", SELLER_RPC: "http://127.0.0.1:8545" }, false)).toMatchObject({
      sales: { contract, rpc: "http://127.0.0.1:8545", price: 2_500_000n },
    });
  });

  it("needs no key for a dry run, and never pays in one", () => {
    expect(loadSettings({ SELLER_WORKER: "claude -p" }, true)).toMatchObject({ judge: { url: "https://brain.usebrainchain.com" } });
    expect(loadSettings(ENV, true)).not.toHaveProperty("judge.key");
  });

  it.each([
    [{ SELLER_KEY: undefined }, /^SELLER_KEY is the private key/],
    [{ SELLER_KEY: "0x1234" }, /^SELLER_KEY is the private key/],
    [{ SELLER_WORKER: " " }, /^SELLER_WORKER is the command/],
    [{ BRAINCHAIN_PARTNER: "Acme Corp" }, /^BRAINCHAIN_PARTNER is the partner name/],
    [{ SELLER_MAX_GRADE_UNITS: "0.25" }, /^SELLER_MAX_GRADE_UNITS is the most one grade may cost/],
    [{ SELLER_PAY_ON: "solana" }, /^SELLER_PAY_ON is base/],
    [{ SELLER_PRICE_UNITS: "0" }, /^SELLER_PRICE_UNITS is what a buyer pays/],
    [{ BRAINCHAIN_ESCROW_CONTRACT: "0x1234" }, /^BRAINCHAIN_ESCROW_CONTRACT is the address/],
    [{ SELLER_RPC: "mainnet.base.org" }, /^SELLER_RPC is the http or https address/],
    [{ SELLER_RPC: "ws://localhost:8545" }, /^SELLER_RPC is the http or https address/],
  ])("refuses %o", (change, message) => {
    expect(loadSettings({ ...ENV, ...change }, false)).toMatch(message);
  });
});

describe("a key file", () => {
  async function keyFile(content: string, mode: number) {
    const file = join(await mkdtemp(join(tmpdir(), "seller-key-")), "key");
    await writeFile(file, content);
    await chmod(file, mode);
    return file;
  }

  it("holds the key out of the environment", async () => {
    const settings = loadSettings({ SELLER_KEY_FILE: await keyFile(`${KEY}\n`, 0o600), SELLER_WORKER: "claude -p" }, false);
    expect(settings).toMatchObject({ judge: { key: `0x${KEY}` } });
  });

  it.skipIf(process.platform === "win32")("is refused when another account can read it, without repeating the key", async () => {
    const message = loadSettings({ SELLER_KEY_FILE: await keyFile(KEY, 0o644), SELLER_WORKER: "claude -p" }, false);
    expect(message).toMatch(/^SELLER_KEY_FILE .+ can be read by other accounts\. Run chmod 600 on it\.$/);
    expect(message).not.toContain(KEY);
  });

  it("is refused alongside SELLER_KEY, or when it holds no key", async () => {
    expect(loadSettings({ ...ENV, SELLER_KEY_FILE: "/nowhere" }, false)).toBe("Set SELLER_KEY or SELLER_KEY_FILE, not both.");
    expect(loadSettings({ SELLER_KEY_FILE: "/nowhere/key", SELLER_WORKER: "x" }, false)).toBe("SELLER_KEY_FILE /nowhere/key cannot be read (ENOENT).");
    const notAKey = loadSettings({ SELLER_KEY_FILE: await keyFile("not a key", 0o600), SELLER_WORKER: "x" }, false);
    expect(notAKey).toMatch(/^SELLER_KEY_FILE names a file that holds the private key/);
  });
});

describe("a command worker", () => {
  it("never hands the command the wallet key, under any name", async () => {
    const env = { PATH: process.env.PATH, SELLER_KEY: `0x${KEY}`, seller_key_file: "/keys/seller", WALLET: KEY.toUpperCase(), HOME: "/home/seller" };
    expect(workerEnv(env, `0x${KEY}`)).toEqual({ PATH: process.env.PATH, HOME: "/home/seller" });
    const saved = process.env.SELLER_KEY;
    process.env.SELLER_KEY = `0x${KEY}`;
    try {
      const printed = await commandWorker(`"${process.execPath}" -e "process.stdout.write(JSON.stringify(process.env))"`, { key: `0x${KEY}` })("job");
      expect(printed.toLowerCase()).not.toContain(KEY);
      expect(JSON.parse(printed)).not.toHaveProperty("SELLER_KEY");
    } finally {
      if (saved === undefined) delete process.env.SELLER_KEY;
      else process.env.SELLER_KEY = saved;
    }
  });

  it("hands the job to the command on stdin and returns what it prints", async () => {
    expect(await commandWorker("tr a-z A-Z")("def f(): pass")).toBe("DEF F(): PASS");
  });

  it("takes the work of a command that never reads the job", async () => {
    await expect(commandWorker("printf done")("x".repeat(1 << 20))).resolves.toBe("done");
  });

  it("says why a command failed", async () => {
    await expect(commandWorker("echo out of credit >&2; exit 3")("job")).rejects.toThrow("The worker exited with 3: out of credit");
  });
});
