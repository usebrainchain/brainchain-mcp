import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { numberToHex, pad, toEventSelector } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it } from "vitest";

import { resolveConfig, type Config } from "./config.js";
import { createDesk } from "./payments.js";
import { nonceOf, recordPath, savedPayments, type Paid } from "./record.js";
import { match, parseArgs, runSpending, SpendingUsageError } from "./spending.js";

// Anvil's second default account: a public test key that holds nothing anywhere.
const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const NOW = Date.now();
const HOUR = 3_600_000;
const HEAD = 9_000_000;
const BLOCK_MS = 200;
const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
const base = resolveConfig({ BRAINCHAIN_PAY_ON: "base" });
const robinhood = resolveConfig({ BRAINCHAIN_PAY_ON: "robinhood" });
const nonce = (n: number) => pad(numberToHex(n + 0xabc000), { size: 32 });
const hash = (n: number) => pad(numberToHex(n), { size: 32 });
const task = { title: "Part 1", brief: "Paragraph.", levels: ["Accurate", "Wrong"] };

interface Move {
  config: Config;
  at: number;
  amount: bigint;
  input?: string;
  back?: boolean;
  tx?: `0x${string}`;
}

let stateDir: string;
let path: string;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "brainchain-mcp-spending-"));
  path = recordPath({ stateDir, name: "mainnet" }, signer.address);
});

const blockAt = (at: number) => HEAD - Math.floor((NOW - at) / BLOCK_MS);

/** Both payment chains, behind the endpoints the command asks. */
function chains(moves: Move[], { maxSpan = 10_000_000, down, busy }: { maxSpan?: number; down?: string; busy?: boolean } = {}) {
  const asked: { url: string; method: string; search?: { from: number; to: number; back: boolean } }[] = [];
  const logs = moves.map((move, i) => ({ ...move, tx: move.tx ?? hash(i + 1), block: blockAt(move.at) }));
  const answer = (url: string, method: string, params: any[]): { result?: unknown; error?: { code: number; message: string } } => {
    const config = url.includes("robinhood") ? robinhood : base;
    if (method === "eth_blockNumber") return { result: numberToHex(HEAD) };
    if (method === "eth_getBlockByNumber") {
      const number = Number(params[0]);
      return { result: { number: numberToHex(number), timestamp: numberToHex(Math.floor((NOW - (HEAD - number) * BLOCK_MS) / 1000)), transactions: [] } };
    }
    if (method === "eth_getTransactionByHash") return { result: { hash: params[0], input: logs.find(({ tx }) => tx === params[0])!.input ?? "0x", type: "0x0", value: "0x0", gas: "0x0", nonce: "0x0" } };
    const [{ address, fromBlock, toBlock, topics }] = params;
    const [from, to] = [Number(fromBlock), Number(toBlock)];
    const ends = [pad(signer.address.toLowerCase() as `0x${string}`), pad(config.payTo.toLowerCase() as `0x${string}`)];
    const back = topics[1] === ends[1];
    asked.at(-1)!.search = { from, to, back };
    expect(topics).toEqual([TRANSFER, ...(back ? [ends[1], ends[0]] : ends)]);
    if (to - from + 1 > maxSpan) return { error: { code: -32701, message: `exceed maximum block range: ${maxSpan}` } };
    const found = logs.filter((log) => log.config.network === config.network && !!log.back === back && address.toLowerCase() === config.asset.toLowerCase() && log.block >= from && log.block <= to);
    return {
      result: found.map((log) => ({
        address,
        topics: [TRANSFER, ...(log.back ? [ends[1], ends[0]] : ends)],
        data: pad(numberToHex(log.amount)),
        blockNumber: numberToHex(log.block),
        transactionHash: log.tx,
        transactionIndex: "0x0",
        blockHash: hash(1),
        logIndex: "0x0",
        removed: false,
      })),
    };
  };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (down && url.includes(down)) return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32602, message: "Archive requests require a personal token." } }), { status: 403 });
    const body = JSON.parse(String(init!.body));
    const one = ({ id, method, params }: any) => (asked.push({ url, method }), { jsonrpc: "2.0", id, ...answer(url, method, params) });
    const reply = Array.isArray(body) ? body.map(one) : one(body);
    if (busy && body.method === "eth_getLogs" && url.includes("publicnode")) return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: 429, message: "Too many requests" } }), { status: 429 });
    return new Response(JSON.stringify(reply));
  }) as typeof fetch;
  return { asked, fetchImpl };
}

async function run(moves: Move[], args = [signer.address as string], env: Record<string, string> = {}, options = {}) {
  const lines: string[] = [];
  const { asked, fetchImpl } = chains(moves, options);
  const code = await runSpending(args, { env: { BRAINCHAIN_STATE_DIR: stateDir, ...env }, log: (line) => lines.push(line), fetch: fetchImpl, now: NOW, gapMs: 0, retryMs: 1 });
  return { code, text: lines.join("\n"), asked };
}

const paid = (n: number, more: Partial<Paid> = {}): Paid => ({ at: NOW - 2 * HOUR, kind: "task", id: hash(n), title: `Part ${n}`, amount: "1000000", network: base.network, nonce: nonce(n), ...more });
const save = (...records: Paid[]) => writeFile(path, records.map((one) => `\n${JSON.stringify(one)}\n`).join(""));
const move = (n: number, more: Partial<Move> = {}): Move => ({ config: base, at: NOW - 2 * HOUR, amount: 1_000_000n, input: `0xe3ee160e${nonce(n).slice(2)}00`, ...more });

describe("a wallet's payments against its agent's record", () => {
  it("says so when every payment on both chains is on record", async () => {
    await save(paid(1), paid(2, { network: robinhood.network, kind: "grade", amount: "250000" }));
    const { code, text } = await run([move(1), move(2, { config: robinhood, amount: 250_000n })]);
    expect(code).toBe(0);
    expect(text).toContain("Base: 1 payment, 1 USDC, all on record.");
    expect(text).toContain("Robinhood Chain: 1 payment, 0.25 USDG, all on record.");
    expect(text).toContain("1 USDC  Task: Part 1");
    expect(text).toContain("0.25 USDG  Grade: Part 2");
  });

  it("lists a payment the agent left out first, with its transaction", async () => {
    await save(paid(1));
    const { code, text } = await run([move(1), move(9)]);
    expect(code).toBe(1);
    expect(text).toContain("Base: 2 payments, 2 USDC, 1 not on record.");
    expect(text.indexOf("NOT ON RECORD")).toBeLessThan(text.indexOf("Task: Part 1"));
    expect(text).toContain(`NOT ON RECORD\n    ${hash(2)}`);
  });

  it("does not take a record for another chain, another amount or a plain transfer", async () => {
    await save(paid(1, { network: robinhood.network }), paid(2, { amount: "250000" }), paid(3));
    const { code, text } = await run([move(1), move(2), move(3, { input: "0xa9059cbb" })]);
    expect(code).toBe(1);
    expect(text).toContain("3 not on record");
    expect(text).toContain("3 recorded payments had no transfer in this period.");
  });

  it("lets one record explain one transfer, even inside one transaction", async () => {
    await save(paid(1), paid(2));
    const input = `0x${nonce(1).slice(2)}${nonce(2).slice(2)}`;
    const both = { input, tx: hash(77) };
    expect((await run([move(1, both), move(2, both)])).code).toBe(0);
    const { code, text } = await run([move(1, both), move(2, both), move(3, both)]);
    expect(code).toBe(1);
    expect(text).toContain("3 payments, 3 USDC, 1 not on record");
    expect(match([], [paid(1)])).toEqual([]);
  });

  it("adds up what was sent back apart from what was paid, and leaves out what is older", async () => {
    await save(paid(1));
    const { code, text } = await run([move(1), move(8, { back: true }), move(9, { at: NOW - 24 * HOUR - 60_000 }), move(10, { amount: 0n })], [signer.address, "--days", "1"]);
    expect(code).toBe(0);
    expect(text).toContain("Base: 1 payment, 1 USDC, all on record, 1 sent back.");
  });

  it("reads every block of the period once, in spans the endpoint takes", async () => {
    await save(...[1, 2, 3, 4].map((n) => paid(n, { at: NOW - n * 40 * HOUR })));
    const { code, text, asked } = await run([1, 2, 3, 4].map((n) => move(n, { at: NOW - n * 40 * HOUR })), undefined, undefined, { maxSpan: 20_000 });
    expect(code).toBe(0);
    expect(text).toContain("Base: 4 payments, 4 USDC, all on record.");
    for (const way of [false, true]) {
      const spans = asked.flatMap(({ url, search }) => (url.includes("publicnode") && search?.back === way && search.to - search.from < 20_000 ? [search] : [])).sort((a, b) => a.from - b.from);
      expect(spans[0]!.from).toBeLessThanOrEqual(blockAt(NOW - 7 * 24 * HOUR));
      expect(spans[0]!.from).toBeGreaterThan(blockAt(NOW - 7 * 24 * HOUR - 2 * HOUR));
      spans.slice(1).forEach(({ from }, i) => expect(from).toBe(spans[i]!.to + 1));
      expect(spans.at(-1)!.to).toBe(HEAD - 25);
    }
  });

  it("does not call a period clear when a chain could not be read", async () => {
    await save(paid(1));
    const { code, text } = await run([move(2, { config: robinhood })], undefined, undefined, { down: "publicnode" });
    expect(text).toContain("Base: could not be read. HTTP 403. Ask for fewer days, or set BRAINCHAIN_PAY_ON=base and BRAINCHAIN_PAYMENT_RPC");
    expect(code).toBe(1);
    expect((await run([], undefined, undefined, { down: "publicnode" })).code).toBe(2);
    expect((await run([], undefined, undefined, { maxSpan: 1_000 })).text).toContain("Base: could not be read.");
  });

  it("gives up on an endpoint that says it was asked too often, and does not search in smaller pieces", async () => {
    const { text, asked } = await run([], undefined, undefined, { busy: true });
    expect(text).toContain("Base: could not be read. ");
    expect(asked.filter(({ url, search }) => url.includes("publicnode") && search && search.to - search.from + 1 < 50_000 && search.to !== HEAD - 25)).toEqual([]);
  });

  it("asks an endpoint of one's own for its chain alone", async () => {
    const other = await run([], undefined, { BRAINCHAIN_PAY_ON: "robinhood", BRAINCHAIN_PAYMENT_RPC: "https://own.robinhood.example" });
    expect(new Set(other.asked.map(({ url }) => new URL(url).host))).toEqual(new Set(["own.robinhood.example", "base-rpc.publicnode.com"]));
    const { asked } = await run([], undefined, { BRAINCHAIN_PAYMENT_RPC: "https://own.example/key" });
    expect(new Set(asked.map(({ url }) => new URL(url).host))).toEqual(new Set(["own.example", "rpc.mainnet.chain.robinhood.com"]));
  });

  it("says when there is no record, when it starts late and when a line is damaged", async () => {
    const none = await run([move(1)]);
    expect(none.code).toBe(1);
    expect(none.text).toContain(`There is no record of payments at ${path}.`);
    await save(paid(1));
    expect((await run([move(1)])).text).toContain("so an earlier payment is not on it.");
    await writeFile(path, `\n${JSON.stringify(paid(1))}\n\n{"at":1,"kin\n${JSON.stringify(paid(2))}\n`);
    const cut = await run([move(1), move(2)]);
    expect(cut.code).toBe(2);
    expect(cut.text).toContain(`1 line of the record at ${path} could not be read.`);
    expect(cut.text).toContain("2 payments, 2 USDC, all on record");
  });

  it("does not count a payment signed minutes ago as unused, and prints no control characters", async () => {
    await save(paid(1, { at: NOW - 60_000 }), paid(2, { title: "Part\u001b[2J 2" }));
    const { text } = await run([move(2)]);
    expect(text).not.toContain("had no transfer");
    expect(text).toContain("Task: Part [2J 2");
  });

  it("reads the server's own wallet when none is given", async () => {
    const { text } = await run([], [], { BRAINCHAIN_PAYER_KEY: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" });
    expect(text).toContain(`${signer.address}, payments to BrainChain since`);
  });

  it("takes an address and a number of days", () => {
    expect(parseArgs([])).toEqual({ days: 7 });
    expect(parseArgs(["--days", "90", signer.address.toLowerCase()])).toEqual({ wallet: signer.address, days: 90 });
    for (const args of [["--days"], ["--days", "0"], ["--days", "91"], ["--days", "1.5"], ["0x12"], [signer.address, signer.address], ["--day", "3"]]) expect(() => parseArgs(args)).toThrow(SpendingUsageError);
  });
});

describe("the record a server keeps", () => {
  for (const config of [base, robinhood]) {
    it(`names the payment by what its transaction will carry on ${config.chain}, before it is sent`, async () => {
      const nonces: string[] = [];
      let before: Paid[] = [];
      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const header = request.headers.get("payment-signature");
        if (!header) {
          const extra = config.permit2 ? { name: "USDG", version: "1", assetTransferMethod: "permit2" } : { name: "USD Coin", version: "2" };
          const accepts = [{ scheme: "exact", network: config.network, amount: request.url.endsWith("grades") ? "250000" : "1000000", asset: config.asset, payTo: config.payTo, maxTimeoutSeconds: 300, extra }];
          const required = { x402Version: 2, error: "Payment required", resource: { url: request.url, description: "", mimeType: "application/json" }, accepts };
          return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64") } });
        }
        nonces.push(nonceOf(JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { payload: unknown }));
        before = (await savedPayments(path))!.payments;
        throw new TypeError("fetch failed");
      }) as typeof fetch;
      const desk = createDesk({ config: { ...config, stateDir }, signer, approveCommand: "approve-it", fetch: fetchImpl });
      const reply = (await desk.post(task)) as { order: string };
      expect(before).toMatchObject([{ kind: "task", title: "Part 1", id: reply.order, amount: "1000000", network: config.network, nonce: nonces[0] }]);
      await desk.grade({ title: "Check", brief: "b", levels: ["Good", "Bad"], result: "r" } as never);
      expect(before[1]).toMatchObject({ kind: "grade", title: "Check", amount: "250000", nonce: nonces[1] });
      if (process.platform !== "win32") expect((await stat(path)).mode & 0o077).toBe(0);
      const { code } = await run([move(0, { config, at: NOW - 1000 * 60, input: `0x${nonces[0]!.slice(2)}` }), move(0, { config, at: NOW - 1000 * 60, amount: 250_000n, input: `0x${nonces[1]!.slice(2)}` })]);
      expect(code).toBe(0);
    });
  }

  it("records an exam sitting as one", async () => {
    let sent = false;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.headers.has("payment-signature")) {
        sent = true;
        throw new TypeError("fetch failed");
      }
      const accepts = [{ scheme: "exact", network: base.network, amount: "1000000", asset: base.asset, payTo: base.payTo, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }];
      const required = { x402Version: 2, error: "Payment required", resource: { url: request.url, description: "", mimeType: "application/json" }, accepts };
      return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64") } });
    }) as typeof fetch;
    const desk = createDesk({ config: { ...base, stateDir }, signer, approveCommand: "approve-it", fetch: fetchImpl, postTimeoutMs: 500, askAgainMs: 1 });
    await desk.sit({ agentId: "12", class: "code", price: 1_000_000n } as never);
    expect(sent).toBe(true);
    expect((await savedPayments(path))!.payments).toMatchObject([{ kind: "exam", title: "agent 12, class code", amount: "1000000" }]);
  });

  it("writes a nonce as the 32 bytes a transaction carries, in one file whatever the address's case", () => {
    expect(nonceOf({ payload: { permit2Authorization: { nonce: "255" } } })).toBe(`0x${"0".repeat(62)}ff`);
    expect(recordPath(base, signer.address)).toBe(recordPath(base, signer.address.toLowerCase()));
  });

  it("pays when it cannot be written, and writes what was missed with the next payment", async () => {
    const { paymentRecord } = await import("./record.js");
    const add = paymentRecord({ ...base, stateDir }, () => signer.address);
    const { mkdir, rm } = await import("node:fs/promises");
    await mkdir(path);
    await expect(add(paid(1))).rejects.toThrow();
    await rm(path, { recursive: true });
    await add(paid(2));
    expect((await savedPayments(path))!.payments.map(({ title }) => title)).toEqual(["Part 1", "Part 2"]);
    expect(await readFile(path, "utf8")).toMatch(/^\n\{/);
    await expect(paymentRecord({ ...base, stateDir: "/dev/x" }, () => signer.address)(paid(3))).rejects.toThrow("system folder");
  });
});
