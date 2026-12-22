import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { formatMoney, resolveConfig } from "./config.js";

describe("resolveConfig", () => {
  it("pays in USDC on Base by default, which needs no approval and no ETH", () => {
    const config = resolveConfig({});
    expect(config).toMatchObject({
      name: "mainnet",
      payOn: "base",
      network: "eip155:8453",
      chainId: 8453,
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      token: "USDC",
      chain: "Base",
      permit2: false,
    });
    expect(config.terms).toEqual({
      cost: "1 USDC",
      gradeCost: "0.25 USDC",
      budget: "10 USDC",
      chain: "Base",
      finalAfter: "about six hours",
      stagedClosed: "BrainChain has no contract on Base to hold a staged job's payment yet, so staged jobs cannot be paid for.",
      sellersClosed: "BrainChain has no escrow contract on Base yet, so it cannot judge a payment to another seller there.",
    });
    expect(resolveConfig({ BRAINCHAIN_PAY_ON: "base" })).toEqual(config);
  });

  it("pays in USDG on Robinhood Chain with BRAINCHAIN_PAY_ON=robinhood, to the same desk", () => {
    const config = resolveConfig({ BRAINCHAIN_PAY_ON: "robinhood" });
    expect(config).toMatchObject({
      payOn: "robinhood",
      network: "eip155:4663",
      chainId: 4663,
      asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
      payTo: resolveConfig({}).payTo,
      desk: resolveConfig({}).desk,
      token: "USDG",
      chain: "Robinhood Chain",
      permit2: true,
    });
    expect(config.terms).toEqual({
      cost: "1 USDG",
      gradeCost: "0.25 USDG",
      budget: "10 USDG",
      chain: "Robinhood Chain",
      finalAfter: "about six hours",
      stagedClosed: "Staged jobs are paid in USDC on Base, and this server pays on Robinhood Chain. Set BRAINCHAIN_PAY_ON to base to post one.",
      sellersClosed: "BrainChain has no escrow contract on Robinhood Chain yet, so it cannot judge a payment to another seller there.",
    });
    expect(resolveConfig({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_PAY_ON: "Robinhood" })).toMatchObject({ network: "eip155:46630", token: "test USDG", permit2: true });
  });

  it("pairs testnet with Base Sepolia", () => {
    expect(resolveConfig({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_PAY_ON: "Base" })).toMatchObject({
      network: "eip155:84532",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      payTo: resolveConfig({ BRAINCHAIN_NETWORK: "testnet" }).payTo,
      chain: "Base Sepolia",
      token: "test USDC",
    });
  });

  it("treats empty and blank variables as unset, as MCP clients often pass them", () => {
    expect(resolveConfig({ BRAINCHAIN_NETWORK: "", BRAINCHAIN_PAY_ON: " ", BRAINCHAIN_PAYMENT_NETWORK: "", BRAINCHAIN_MAX_PRICE_UNITS: "" })).toMatchObject({
      name: "mainnet",
      payOn: "base",
      network: "eip155:8453",
      maxPrice: 1_000_000n,
    });
  });

  it("expands ~ in the state directory, since no shell does it for an MCP client", () => {
    expect(resolveConfig({}).stateDir).toBe(join(homedir(), ".brainchain"));
    expect(resolveConfig({ BRAINCHAIN_STATE_DIR: "~/.brainchain-audit" }).stateDir).toBe(join(homedir(), ".brainchain-audit"));
    expect(resolveConfig({ BRAINCHAIN_STATE_DIR: "/var/brainchain" }).stateDir).toBe("/var/brainchain");
  });

  it("refuses a state directory that would follow wherever the client starts", () => {
    for (const path of ["state", "./state", "~other/state", "$HOME/state"]) {
      expect(() => resolveConfig({ BRAINCHAIN_STATE_DIR: path })).toThrow("BRAINCHAIN_STATE_DIR must be an absolute path or start with ~/.");
    }
  });

  it("refuses a desk or RPC that is not a URL, without echoing it", () => {
    for (const name of ["BRAINCHAIN_DESK_URL", "BRAINCHAIN_PAYMENT_RPC"]) {
      for (const value of ["notaurl", "ftp://example.com", "file:///etc/passwd"]) {
        expect(() => resolveConfig({ [name]: value })).toThrow(new RegExp(`^${name} must be an http or https URL\\.$`));
      }
    }
    expect(resolveConfig({ BRAINCHAIN_DESK_URL: "http://localhost:8080/", BRAINCHAIN_PAY_TO: "0x000000000000000000000000000000000000dEaD" }).desk).toBe("http://localhost:8080");
  });

  it("sends payments to a desk over https, or plain http only on this machine", () => {
    expect(() => resolveConfig({ BRAINCHAIN_DESK_URL: "http://desk.example.com" })).toThrow(
      /^BRAINCHAIN_DESK_URL must be an https URL, or http on localhost or 127\.0\.0\.1\.$/,
    );
    expect(resolveConfig({ BRAINCHAIN_DESK_URL: "http://127.0.0.1:8080", BRAINCHAIN_PAY_TO: "0x000000000000000000000000000000000000dEaD" }).desk).toBe("http://127.0.0.1:8080");
    expect(resolveConfig({ BRAINCHAIN_DESK_URL: "http://[::1]:8080", BRAINCHAIN_PAY_TO: "0x000000000000000000000000000000000000dEaD" }).desk).toBe("http://[::1]:8080");
    expect(resolveConfig({ BRAINCHAIN_DESK_URL: "https://desk.example.com//", BRAINCHAIN_PAY_TO: "0x000000000000000000000000000000000000dEaD" }).desk).toBe("https://desk.example.com");
  });

  it("needs a payee for a desk other than the network's own", () => {
    const own = "BRAINCHAIN_DESK_URL names a desk other than the network's own, so set BRAINCHAIN_PAY_TO to the address that desk takes payment at: this server pays no other address.";
    expect(() => resolveConfig({ BRAINCHAIN_DESK_URL: "http://localhost:8080" })).toThrow(own);
    expect(() => resolveConfig({ BRAINCHAIN_DESK_URL: "https://brain.testnet.usebrainchain.com" })).toThrow(own);
    expect(resolveConfig({ BRAINCHAIN_DESK_URL: "https://Brain.usebrainchain.com/" }).desk).toBe("https://Brain.usebrainchain.com");
    expect(resolveConfig({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_DESK_URL: "https://brain.testnet.usebrainchain.com" }).payTo).toBe(resolveConfig({ BRAINCHAIN_NETWORK: "testnet" }).payTo);
    // A server that only reads goes to that desk all the same.
    expect(resolveConfig({ BRAINCHAIN_DESK_URL: "http://localhost:8080" }, { payments: false }).desk).toBe("http://localhost:8080");
  });

  it("leaves the settings only payments read at the preset for a server that only reads", () => {
    const env = { BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_BUDGET_UNITS: "-5", BRAINCHAIN_PAYMENT_RPC: "notaurl", BRAINCHAIN_STATE_DIR: "state", BRAINCHAIN_PAY_TO: "0x12" };
    expect(() => resolveConfig(env)).toThrow();
    expect(resolveConfig(env, { payments: false })).toEqual(resolveConfig({ BRAINCHAIN_NETWORK: "testnet" }));
    expect(() => resolveConfig({ ...env, BRAINCHAIN_PAY_ON: "solana" }, { payments: false })).toThrow("BRAINCHAIN_PAY_ON must be robinhood or base.");
  });

  it("gives both values, in base units and in the token, when a budget or daily limit is under the price limit", () => {
    expect(() => resolveConfig({ BRAINCHAIN_PAY_ON: "robinhood", BRAINCHAIN_BUDGET_UNITS: "500000" })).toThrow(
      "BRAINCHAIN_BUDGET_UNITS must be at least BRAINCHAIN_MAX_PRICE_UNITS: it is 500000 (0.5 USDG), and BRAINCHAIN_MAX_PRICE_UNITS is 1000000 (1 USDG).",
    );
    expect(() => resolveConfig({ BRAINCHAIN_PAY_ON: "base", BRAINCHAIN_MAX_PRICE_UNITS: "2000000", BRAINCHAIN_DAILY_UNITS: "1500000" })).toThrow(
      "BRAINCHAIN_DAILY_UNITS must be at least BRAINCHAIN_MAX_PRICE_UNITS: it is 1500000 (1.5 USDC), and BRAINCHAIN_MAX_PRICE_UNITS is 2000000 (2 USDC).",
    );
  });

  it("refuses a bond cap under the smallest bond, which would refuse every bond", () => {
    expect(() => resolveConfig({ BRAINCHAIN_MAX_BOND_UNITS: "1999999" })).toThrow("BRAINCHAIN_MAX_BOND_UNITS must be at least 2000000 (2 USDG), the smallest bond this server places.");
    expect(resolveConfig({ BRAINCHAIN_MAX_BOND_UNITS: "2000000" }).maxBond).toBe(2_000_000n);
  });

  it("names Base as the default chain wherever BRAINCHAIN_PAY_ON is documented", () => {
    const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    const server = JSON.parse(read("server.json")) as { packages: { environmentVariables: { name: string; default?: string; choices?: string[] }[] }[] };
    const listed = server.packages[0]!.environmentVariables.find(({ name }) => name === "BRAINCHAIN_PAY_ON")!;
    expect([listed.default, listed.choices]).toEqual([resolveConfig({}).payOn, ["base", "robinhood"]]);
    expect(read("README.md")).toContain("| `BRAINCHAIN_PAY_ON` | `base` |");
    expect(read("src/index.ts")).toMatch(/BRAINCHAIN_PAY_ON {11}base \(default\) pays in USDC on Base/);
    expect(read("examples/openclaw/brainchain/SKILL.md")).toContain("base (USDC, the default)");
  });

  it("pays tasks into escrow only once BRAINCHAIN_ESCROW is on, under a contract it can name", () => {
    expect(resolveConfig({})).not.toHaveProperty("escrow");
    expect(resolveConfig({ BRAINCHAIN_ESCROW: "off", BRAINCHAIN_ESCROW_CONTRACT: "0x1111111111111111111111111111111111111111" })).not.toHaveProperty("escrow");
    expect(resolveConfig({ BRAINCHAIN_ESCROW: "ON", BRAINCHAIN_ESCROW_CONTRACT: "0x1111111111111111111111111111111111111111" }).escrow).toBe("0x1111111111111111111111111111111111111111");
    expect(() => resolveConfig({ BRAINCHAIN_ESCROW: "yes" })).toThrow("BRAINCHAIN_ESCROW must be on or off.");
    expect(() => resolveConfig({ BRAINCHAIN_ESCROW: "on", BRAINCHAIN_ESCROW_CONTRACT: "0x12" })).toThrow("BRAINCHAIN_ESCROW_CONTRACT must be a 0x-prefixed, 40-character hex address.");
    expect(() => resolveConfig({ BRAINCHAIN_ESCROW: "on" })).toThrow("BRAINCHAIN_ESCROW is on, but BrainChain has no escrow contract on Base yet. Unset BRAINCHAIN_ESCROW to pay the desk directly.");
    expect(() => resolveConfig({ BRAINCHAIN_ESCROW: "on", BRAINCHAIN_PAY_ON: "robinhood", BRAINCHAIN_NETWORK: "testnet" })).toThrow("no escrow contract on Robinhood Chain testnet yet");
    // The network's contract holds payments for the network's desk, so another desk names its own.
    expect(() => resolveConfig({ BRAINCHAIN_ESCROW: "on", BRAINCHAIN_DESK_URL: "http://localhost:8080", BRAINCHAIN_PAY_TO: "0x000000000000000000000000000000000000dEaD" })).toThrow(
      "BRAINCHAIN_DESK_URL names a desk other than the network's own, so with BRAINCHAIN_ESCROW on, set BRAINCHAIN_ESCROW_CONTRACT to the contract that holds that desk's escrow payments.",
    );
    // A server that only reads never pays, into escrow or otherwise.
    expect(resolveConfig({ BRAINCHAIN_ESCROW: "maybe" }, { payments: false })).not.toHaveProperty("escrow");
  });

  it("pays another seller only under a JudgedCapture it can name, whether or not BRAINCHAIN_ESCROW is on", () => {
    const contract = "0x1111111111111111111111111111111111111111";
    const custom = { BRAINCHAIN_DESK_URL: "http://localhost:8080", BRAINCHAIN_PAY_TO: "0x000000000000000000000000000000000000dEaD" };
    expect(resolveConfig({}).judged).toEqual({ closed: "BrainChain has no escrow contract on Base yet, so it cannot judge a payment to another seller there." });
    expect(resolveConfig({ BRAINCHAIN_ESCROW_CONTRACT: contract }).judged).toEqual({ contract });
    expect(resolveConfig({ BRAINCHAIN_ESCROW_CONTRACT: contract }).terms).not.toHaveProperty("sellersClosed");
    expect(resolveConfig(custom).judged).toEqual({
      closed: "BRAINCHAIN_DESK_URL names a desk other than the network's own, so set BRAINCHAIN_ESCROW_CONTRACT to the contract that holds the payments that desk judges to pay a seller through it.",
    });
    expect(() => resolveConfig({ BRAINCHAIN_ESCROW_CONTRACT: "0x12" })).toThrow("BRAINCHAIN_ESCROW_CONTRACT must be a 0x-prefixed, 40-character hex address.");
  });

  it("pays for a staged job only into a StagedCapture it can name, on Base", () => {
    const contract = "0x1111111111111111111111111111111111111111";
    expect(resolveConfig({}).staged).toEqual({ closed: "BrainChain has no contract on Base to hold a staged job's payment yet, so staged jobs cannot be paid for." });
    expect(resolveConfig({ BRAINCHAIN_NETWORK: "testnet" }).staged).toEqual({ closed: "BrainChain has no contract on Base Sepolia to hold a staged job's payment yet, so staged jobs cannot be paid for." });
    expect(resolveConfig({ BRAINCHAIN_STAGED_CONTRACT: contract })).toMatchObject({ staged: { contract }, terms: { cost: "1 USDC" } });
    expect(resolveConfig({ BRAINCHAIN_STAGED_CONTRACT: contract }).terms).not.toHaveProperty("stagedClosed");
    expect(() => resolveConfig({ BRAINCHAIN_STAGED_CONTRACT: "0x12" })).toThrow("BRAINCHAIN_STAGED_CONTRACT must be a 0x-prefixed, 40-character hex address.");
    // The network's contract holds payments for the network's desk, so another desk names its own.
    expect(resolveConfig({ BRAINCHAIN_DESK_URL: "http://localhost:8080", BRAINCHAIN_PAY_TO: "0x000000000000000000000000000000000000dEaD" }).staged).toEqual({
      closed: "BRAINCHAIN_DESK_URL names a desk other than the network's own, so set BRAINCHAIN_STAGED_CONTRACT to the contract that holds that desk's staged payments to post a staged job there.",
    });
    // A server that only reads leaves the setting at the preset.
    expect(resolveConfig({ BRAINCHAIN_STAGED_CONTRACT: "0x12" }, { payments: false }).staged).toHaveProperty("closed");
  });

  it("refuses an unknown chain", () => {
    expect(() => resolveConfig({ BRAINCHAIN_PAY_ON: "solana" })).toThrow(/robinhood or base/);
  });
});

describe("formatMoney", () => {
  it("shows a price with two decimals and every digit it has, never rounded", () => {
    expect([0n, 900_000n, 5_000_000n, 2_500_000n, 899_999n, 1_234_567_890n].map(formatMoney)).toEqual(["0.00", "0.90", "5.00", "2.50", "0.899999", "1234.56789"]);
  });
});
