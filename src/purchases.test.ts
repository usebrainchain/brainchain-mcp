import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { keccak256, numberToHex, pad, toBytes, toEventSelector, verifyTypedData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it } from "vitest";

import { approvedLine, cover, listFile, parseItems, PurchasesUsageError, runPurchases } from "./approve.js";
import { createBonds } from "./bonds.js";
import { resolveConfig, type Config } from "./config.js";
import { createLimits } from "./limits.js";
import { createDesk, orderIdOf } from "./payments.js";
import { NumberedScheme, parseApproved, purchaseNumber, purchasesMessage, type Approved, type Item, type Purchases } from "./purchases.js";
import { nonceOf } from "./record.js";
import { numberUsed } from "./server.js";
import type { Payment } from "./spending.js";

// Anvil's second, third and fourth default accounts: public test keys that hold nothing anywhere.
const agent = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const OWNER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const owner = privateKeyToAccount(OWNER_KEY);
const stranger = privateKeyToAccount("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
const base = resolveConfig({ BRAINCHAIN_NETWORK: "testnet" });
const robinhood = resolveConfig({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_PAY_ON: "robinhood" });
const NOW = Date.now();
const LATER = Math.floor(NOW / 1000) + 86_400;
const report = { title: "Market report", brief: "In two paragraphs.", levels: ["Accurate", "Wrong"] };
const item = (more: Partial<Item> = {}): Item => ({ buys: "task", title: report.title, cap: 1_000_000n, until: LATER, ...more });

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "brainchain-mcp-purchases-"));
});

async function signed(items: Item[], more: Partial<Purchases> = {}, by = owner): Promise<Approved> {
  const list: Purchases = { id: "0x000102030405060708090a0b0c0d0e0f", wallet: agent.address, network: base.network, payTo: base.payTo, items, ...more };
  return { ...list, owner: by.address, signature: await by.signMessage({ message: purchasesMessage(list) }) };
}

async function gated(config: Config, list: Approved): Promise<Config> {
  const file = join(folder, "list.json");
  await writeFile(file, listFile(list));
  return { ...config, stateDir: folder, purchases: { file, owner: owner.address } };
}

/** A desk that takes payments one way or the other, and a chain that remembers the numbers it took. */
function world(config: Config, answer: (payload: any) => Response | Promise<Response> = (payload) => Response.json({ order: orderIdOf({ payload }) }, { status: 202 })) {
  const sent: any[] = [];
  const taken = new Set<string>();
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "GET") return Response.json({ error: "Nothing with that id." }, { status: 404 });
    const header = request.headers.get("payment-signature");
    if (!header) {
      const amount = request.url.endsWith("/grades") ? "250000" : request.url.endsWith("/exams") ? "2000000" : "1000000";
      const extra = config.permit2 ? { assetTransferMethod: "permit2" } : { name: "USDC", version: "2" };
      const accepts = [{ scheme: "exact", network: config.network, amount, asset: config.asset, payTo: config.payTo, maxTimeoutSeconds: 300, extra }];
      return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, error: "Payment required", resource: { url: request.url, description: "", mimeType: "application/json" }, accepts })).toString("base64") } });
    }
    const { payload } = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    sent.push(payload);
    const reply = await answer(payload);
    if (reply.ok) taken.add(nonceOf({ payload }));
    return reply;
  }) as typeof fetch;
  const start = (gate: Config, used = async (number: Hex) => taken.has(number)) => createDesk({ config: gate, signer: agent, approveCommand: "approve-it", fetch: fetchImpl, used });
  return { sent, taken, start };
}

describe("the numbers of a signed list", () => {
  it("are the hash of the text the owner signed, the signature and the item", async () => {
    const list = await signed([item({ until: 1_800_000_000 }), item({ buys: "grade", cap: 250_000n, until: 1_800_000_000 })]);
    const message = [
      "BrainChain approved purchases v1",
      "list 0x000102030405060708090a0b0c0d0e0f",
      "wallet 0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
      "network eip155:84532",
      "pay to 0xf848984c8a0d9e49cc9c97380c62b34c6f3b97d1",
      "1. task, at most 1, until 2027-01-15T08:00:00Z: Market report",
      "2. grade, at most 0.25, until 2027-01-15T08:00:00Z: Market report",
    ].join("\n");
    expect(purchasesMessage(list)).toBe(message);
    expect(purchaseNumber(list, 1)).toBe(keccak256(toBytes(`BrainChain purchase v1\nitem 2\nsignature ${list.signature}\n${message}`)));
    expect(purchaseNumber(list, 0)).not.toBe(purchaseNumber(list, 1));
  });

  it("change with the signer and with the list's id", async () => {
    const numbers = await Promise.all([signed([item()]), signed([item()], {}, stranger), signed([item()], { id: `0x${"11".repeat(16)}` })]);
    expect(new Set(numbers.map((list) => purchaseNumber(list, 0))).size).toBe(3);
  });

  it("read back from the file, and a list changed after signing shows another signer", async () => {
    const list = await signed([item()]);
    expect(await parseApproved(listFile(list))).toEqual(list);
    const raised = await parseApproved(listFile({ ...list, items: [item({ cap: 9_000_000n })] }));
    expect(raised.owner).not.toBe(owner.address);
  });

  it("refuse the signature's other forms, which would give each item a second number", async () => {
    const list = await signed([item()]);
    const { signature } = list;
    const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const twin = `${signature.slice(0, 66)}${(order - BigInt(`0x${signature.slice(66, 130)}`)).toString(16).padStart(64, "0")}${signature.endsWith("1b") ? "1c" : "1b"}` as Hex;
    const short = `${signature.slice(0, 130)}${signature.endsWith("1b") ? "00" : "01"}` as Hex;
    for (const other of [twin, short, `0x${signature.slice(2).toUpperCase()}` as Hex]) await expect(parseApproved(listFile({ ...list, signature: other }))).rejects.toThrow("its signature is not in the usual form");
  });

  it("refuse a list the paying wallet signed, one of eleven, and a title that hides a line", async () => {
    await expect(parseApproved(listFile(await signed([item()], {}, agent)))).rejects.toThrow("signed by the wallet that pays");
    await expect(parseApproved(listFile(await signed(Array.from({ length: 11 }, () => item()))))).rejects.toThrow("1 to 10 purchases");
    await expect(parseApproved(listFile(await signed([item({ title: "Report\n2. task, at most 99" })])))).rejects.toThrow("a title of one line");
    await expect(parseApproved(listFile(await signed([item({ title: "Report\u202e" })])))).rejects.toThrow("a title of one line");
  });
});

describe("paying from a list", () => {
  it("signs a transfer authorization that carries the item's number", async () => {
    const list = await signed([item({ buys: "grade", cap: 250_000n }), item()]);
    const { sent, start } = world(base);
    const reply = await start(await gated(base, list)).post(report);
    expect(reply).toMatchObject({ approved: { list: list.id, purchase: 2 } });
    const { authorization, signature } = sent[0];
    expect(authorization.nonce).toBe(purchaseNumber(list, 1));
    const types = { TransferWithAuthorization: [["from", "address"], ["to", "address"], ["value", "uint256"], ["validAfter", "uint256"], ["validBefore", "uint256"], ["nonce", "bytes32"]].map(([name, type]) => ({ name: name!, type: type! })) };
    const domain = { name: "USDC", version: "2", chainId: base.chainId, verifyingContract: base.asset };
    expect(await verifyTypedData({ address: agent.address, domain, types, primaryType: "TransferWithAuthorization", message: authorization, signature })).toBe(true);
  });

  it("signs a Permit2 transfer that carries the item's number", async () => {
    const list = await signed([item()], { network: robinhood.network });
    const { sent, start } = world(robinhood);
    await start(await gated(robinhood, list)).post(report);
    const { permit2Authorization: permit, signature } = sent[0];
    expect(permit.nonce).toBe(BigInt(purchaseNumber(list, 0)).toString());
    const typed = (fields: string[][]) => fields.map(([name, type]) => ({ name: name!, type: type! }));
    const types = {
      PermitWitnessTransferFrom: typed([["permitted", "TokenPermissions"], ["spender", "address"], ["nonce", "uint256"], ["deadline", "uint256"], ["witness", "Witness"]]),
      TokenPermissions: typed([["token", "address"], ["amount", "uint256"]]),
      Witness: typed([["to", "address"], ["validAfter", "uint256"]]),
    };
    const domain = { name: "Permit2", chainId: robinhood.chainId, verifyingContract: "0x000000000022D473030F116dDEE9F6B43aC78BA3" as const };
    expect(await verifyTypedData({ address: agent.address, domain, types, primaryType: "PermitWitnessTransferFrom", message: permit, signature })).toBe(true);
  });

  it("leaves a permit's own count alone, and every payment when there is no list", async () => {
    const seen: any[] = [];
    const signer = { ...agent, signTypedData: async (data: any) => (seen.push(data), "0x" as Hex) };
    const scheme = new NumberedScheme(signer as any, () => pad("0x7"));
    await (scheme as any).signer.signTypedData({ primaryType: "Permit", message: { nonce: 3n } });
    expect(seen[0].message.nonce).toBe(3n);
    const { sent, start } = world(base);
    const desk = start({ ...base, stateDir: folder });
    expect(await desk.post(report)).not.toHaveProperty("approved");
    await desk.post({ ...report, title: "Another" });
    expect(sent[0].authorization.nonce).not.toBe(sent[1].authorization.nonce);
  });

  it("signs nothing for a title, kind, cap or date the list does not cover, and counts nothing", async () => {
    const soon = Math.floor(Date.now() / 1000) + 300;
    const list = await signed([item({ buys: "grade", cap: 250_000n }), item({ title: "Cheap", cap: 999_999n }), item({ title: "Late", until: soon })]);
    const { sent, start } = world(base);
    const desk = start(await gated(base, list));
    await expect(desk.post(report)).rejects.toThrow('No task titled "Market report" is on the list your owner approved. A payment needs the kind and title exactly as they are there: grade "Market report", task "Cheap", task "Late". Nothing was charged. Ask your owner');
    await expect(desk.post({ ...report, title: "Cheap" })).rejects.toThrow("purchase 2 may cost at most 0.999999, and this costs 1.");
    await expect(desk.post({ ...report, title: "Late" })).rejects.toThrow("and a payment needs 10 minutes before that");
    await expect(desk.grade({ brief: "b", result: "r" })).rejects.toThrow("No grade without a title is on the list");
    expect(sent).toEqual([]);
    expect(desk.spent()).toBe(0n);
  });

  it("pays one item once, also after a restart", async () => {
    const config = await gated(base, await signed([item()]));
    const { sent, start } = world(base);
    await start(config).post(report);
    await expect(start(config).post(report)).rejects.toThrow("purchase 1 is already paid for");
    expect(sent).toHaveLength(1);
  });

  it("gives two payments at once an item each, and a third none", async () => {
    const list = await signed([item(), item()]);
    const { sent, start } = world(base);
    const desk = start(await gated(base, list));
    const settled = await Promise.allSettled([1, 2, 3].map((n) => desk.post({ ...report, brief: `Part ${n}.` })));
    expect(settled.filter(({ status }) => status === "rejected")).toHaveLength(1);
    expect(sent.map(({ authorization }) => authorization.nonce).sort()).toEqual([purchaseNumber(list, 0), purchaseNumber(list, 1)].sort());
  });

  it("tries a refused item again with the same number, and an untried one of that title first", async () => {
    const one = await signed([item()]);
    const refusing = world(base, () => Response.json({ error: "insufficient_funds" }, { status: 402 }));
    const desk = refusing.start(await gated(base, one));
    for (let i = 0; i < 2; i++) await expect(desk.post(report)).rejects.toThrow("Nothing was charged.");
    expect(refusing.sent.map(({ authorization }) => authorization.nonce)).toEqual([purchaseNumber(one, 0), purchaseNumber(one, 0)]);

    const two = await signed([item(), item()]);
    const lost = world(base, () => new Response("{}", { status: 502 }));
    const again = lost.start(await gated(base, two));
    await again.post(report);
    await again.post({ ...report, brief: "Another." });
    expect(lost.sent.map(({ authorization }) => authorization.nonce)).toEqual([purchaseNumber(two, 0), purchaseNumber(two, 1)]);
  });

  it("posts a set only when the list has a purchase for each answer", async () => {
    const { sent, start } = world(base);
    const config = await gated(base, await signed([item(), item()]));
    await expect(start(config).post(report, undefined, 3)).rejects.toThrow("The 3 answers to post each need a purchase your owner approved under this title, and 2 are open, so none was posted. Nothing was charged.");
    expect(sent).toEqual([]);
    await start(config).post(report, undefined, 2);
    expect(new Set(sent.map(({ authorization }) => authorization.nonce)).size).toBe(2);
    await expect(start(config).post(report, undefined, 2)).rejects.toThrow("and none is open");
  });

  it("signs nothing when the list is missing, someone else's, another wallet's or another chain's, or the chain is silent", async () => {
    const { sent, start } = world(base);
    const refused = async (list: Approved, words: string) => expect(start(await gated(base, list)).post(report)).rejects.toThrow(words);
    await refused(await signed([item()], {}, stranger), `is signed by ${stranger.address}, and this server takes only lists signed by ${owner.address}`);
    await refused(await signed([item()], { wallet: stranger.address }), `is for the wallet ${stranger.address}`);
    await refused(await signed([item()], { network: robinhood.network }), "is for payments to");
    await refused(await signed([item()], { payTo: stranger.address }), "is for payments to");
    const config = await gated(base, await signed([item()]));
    const silent = start(config, async () => {
      throw new Error("HTTP 503");
    });
    await expect(silent.post(report)).rejects.toThrow("could not be read from Base Sepolia, so nothing was signed.");
    await expect(start({ ...config, purchases: { file: join(folder, "none.json"), owner: owner.address } }).post(report)).rejects.toThrow("could not be read (ENOENT)");
    expect(sent).toEqual([]);
  });

  it("covers grades and exam sittings, and refuses bonds", async () => {
    const list = await signed([item({ buys: "grade", cap: 250_000n }), item({ buys: "exam", title: "agent 42, class code", cap: 2_000_000n })]);
    const { sent, start } = world(base, (payload) => Response.json({ grade: orderIdOf({ payload }), sitting: orderIdOf({ payload }), state: "open", briefs: [] }));
    const config = { ...(await gated(base, list)), budget: 9_000_000n };
    const desk = start(config);
    await desk.grade({ title: report.title, brief: "b", result: "r" });
    await desk.sit({ agentId: "42", class: "code", price: 2_000_000n }).catch(() => undefined);
    expect(sent.map(({ authorization }) => authorization.nonce)).toEqual([purchaseNumber(list, 0), purchaseNumber(list, 1)]);
    await expect(desk.sit({ agentId: "43", class: "code", price: 2_000_000n })).rejects.toThrow('No exam titled "agent 43, class code"');
    const mainnet = { ...resolveConfig({ BRAINCHAIN_PAY_ON: "robinhood" }), purchases: config.purchases };
    const bonds = createBonds({ config: mainnet, signer: () => agent, limits: createLimits(mainnet, () => agent) });
    await expect(bonds.bond(1n, 2_000_000n)).rejects.toThrow("a bond cannot be one of them. Nothing was bonded.");
  });

  it("needs both settings, and says in `wallet` what is still open", async () => {
    expect(() => resolveConfig({ BRAINCHAIN_PURCHASES_FILE: "/list.json" })).toThrow("must be set together");
    expect(() => resolveConfig({ BRAINCHAIN_PURCHASES_FILE: "list.json", BRAINCHAIN_PURCHASES_OWNER: owner.address })).toThrow("must be an absolute path");
    const list = await signed([item(), item({ title: "Second" })]);
    const config = await gated(base, list);
    const line = await approvedLine(config, agent.address, async (number) => number === purchaseNumber(list, 0));
    expect(line.room).toBe(true);
    expect(line.line).toContain(`It pays only for purchases ${owner.address} approved: 1 of 2 still open.\n  task: Second, at most 1, until `);
    expect((await approvedLine(config, agent.address, async () => true)).room).toBe(false);
  });
});

describe("whether a number was used on chain", () => {
  const NUMBER = `0x${"00".repeat(31)}c8` as Hex;
  const STATE = "0xe94a0102";

  async function ask(direct: object, bitmap: object): Promise<boolean> {
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const { id, params } = JSON.parse(body);
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ jsonrpc: "2.0", id, ...(params[0].data.startsWith(STATE) ? direct : bitmap) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      return await numberUsed({ ...base, rpc: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, agent.address, NUMBER);
    } finally {
      server.close();
    }
  }
  const word = (value: bigint) => ({ result: pad(numberToHex(value)) });

  it("asks the token and Permit2, whose word holds the number's own bit", async () => {
    expect(await ask(word(0n), word(0n))).toBe(false);
    expect(await ask(word(1n), word(0n))).toBe(true);
    expect(await ask(word(0n), word(1n << 200n))).toBe(true);
    expect(await ask(word(0n), word(1n << 72n))).toBe(false);
  });

  it("takes a token without authorizations as unused, and a chain that fails as unread", async () => {
    expect(await ask({ error: { code: 3, message: "execution reverted", data: "0x" } }, word(0n))).toBe(false);
    expect(await ask({ result: "0x" }, word(1n << 200n))).toBe(true);
    await expect(ask({ error: { code: -32601, message: "no such method" } }, word(0n))).rejects.toThrow();
  });
});

const paid = (number: Hex | undefined, more: Partial<Payment> = {}): Payment => ({ at: NOW - 3_600_000, amount: 1_000_000n, tx: pad("0x1"), input: `0xe3ee160e${number?.slice(2) ?? ""}00`, ...more });

describe("checking payments against lists", () => {
  it("covers a payment by its number, and never one by a list signed later", async () => {
    const list = await signed([item()]);
    const later = await signed([item()], { id: `0x${"22".repeat(16)}` });
    const payment = paid(purchaseNumber(list, 0));
    expect(cover([payment], [later, list])[0]!.covered).toMatchObject({ list: { id: list.id }, index: 0 });
    expect(cover([payment], [later])).toEqual([{ payment }]);
    expect(cover([paid(undefined)], [list])[0]).not.toHaveProperty("covered");
  });

  it("covers one payment per purchase, within its cap and before it lapses", async () => {
    const list = await signed([item({ until: Math.floor(NOW / 1000) })]);
    const number = purchaseNumber(list, 0);
    const [first, second] = cover([paid(number, { at: NOW - 1000 }), paid(number, { at: NOW - 2000 })], [list]);
    expect(first).toMatchObject({ payment: { at: NOW - 2000 }, covered: { index: 0 } });
    expect(second).toMatchObject({ why: "purchase 1 already covers another payment" });
    expect(cover([paid(number, { amount: 1_000_001n })], [list])[0]).toMatchObject({ why: "purchase 1 may cost at most 1" });
    expect(cover([paid(number, { at: NOW + 2000 })], [list])[0]!.why).toMatch(/^purchase 1 lapsed at /);
  });

  it("tells payments that share a transaction apart", async () => {
    const list = await signed([item(), item({ buys: "grade", cap: 250_000n })]);
    const input = `0x${purchaseNumber(list, 0).slice(2)}${purchaseNumber(list, 1).slice(2)}`;
    const verdicts = cover([paid(undefined, { input, amount: 250_000n }), paid(undefined, { input })], [list]);
    expect(verdicts.map(({ covered }) => covered?.index)).toEqual([1, 0]);
  });
});

const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
const HEAD = 9_000_000;

/** Both testnet payment chains, with one payment each way it is asked for. */
function chains(payments: { config: Config; amount: bigint; input: string }[], down?: string): typeof fetch {
  const logs = payments.map((one, i) => ({ ...one, tx: pad(numberToHex(i + 1)) }));
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (down && url.includes(down)) return new Response("{}", { status: 403 });
    const config = url.includes("robinhood") ? robinhood : base;
    const one = ({ id, method, params }: any) => {
      const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
      if (method === "eth_blockNumber") return reply(numberToHex(HEAD));
      if (method === "eth_getBlockByNumber") return reply({ number: params[0], timestamp: numberToHex(Math.floor((NOW - (HEAD - Number(params[0])) * 200) / 1000)), transactions: [] });
      if (method === "eth_getTransactionByHash") return reply({ hash: params[0], input: logs.find(({ tx }) => tx === params[0])!.input, type: "0x0", value: "0x0", gas: "0x0", nonce: "0x0" });
      const [{ address, fromBlock, toBlock, topics }] = params;
      const block = HEAD - 5000;
      const found = topics[1] === pad(agent.address.toLowerCase() as Hex) && Number(fromBlock) <= block && block <= Number(toBlock) ? logs.filter((log) => log.config === config) : [];
      return reply(found.map(({ amount, tx }) => ({ address, topics: [TRANSFER, topics[1], topics[2]], data: pad(numberToHex(amount)), blockNumber: numberToHex(block), transactionHash: tx, transactionIndex: "0x0", blockHash: pad("0x1"), logIndex: "0x0", removed: false })));
    };
    const body = JSON.parse(String(init!.body));
    return Response.json(Array.isArray(body) ? body.map(one) : one(body));
  }) as typeof fetch;
}

describe("brainchain-mcp purchases", () => {
  const run = async (args: string[], more: { env?: Record<string, string>; fetch?: typeof fetch } = {}) => {
    const lines: string[] = [];
    const code = await runPurchases(args, { env: { BRAINCHAIN_NETWORK: "testnet", ...more.env }, log: (line) => lines.push(line), now: NOW, gapMs: 0, retryMs: 1, ...(more.fetch ? { fetch: more.fetch } : {}) });
    return { code, text: lines.join("\n") };
  };
  const write = async (name: string, text: string) => {
    const path = join(folder, name);
    await writeFile(path, text, { mode: 0o600 });
    return path;
  };

  it("creates a key once, and never prints it", async () => {
    const path = join(folder, "owner.key");
    const { text } = await run(["key", path]);
    const kept = await readFile(path, "utf8");
    expect((await stat(path)).mode & 0o077).toBe(0);
    expect(text).toContain(privateKeyToAccount(kept.trim() as Hex).address);
    expect(text).not.toContain(kept.trim().slice(2));
    await expect(run(["key", path])).rejects.toThrow("a key is never replaced");
    expect(await readFile(path, "utf8")).toBe(kept);
  });

  it("signs a list the server takes and the check covers", async () => {
    const key = await write("owner.key", OWNER_KEY);
    const items = await write("items.json", JSON.stringify([{ title: report.title, cap: "1", until: "2099-01-31" }]));
    const out = join(folder, "signed.json");
    const args = ["sign", items, "--wallet", agent.address.toLowerCase(), "--key", key, "--out", out];
    const { text } = await run(args);
    expect(text).toContain(`1. task, at most 1, until 2099-01-31T23:59:59Z: ${report.title}`);
    expect(text).toContain(`BRAINCHAIN_PURCHASES_FILE=${out}\nBRAINCHAIN_PURCHASES_OWNER=${owner.address}`);
    expect(text).not.toContain(OWNER_KEY.slice(2));
    await expect(run(args)).rejects.toThrow("a signed list is never replaced");

    const { sent, start } = world(base);
    await start({ ...base, stateDir: folder, purchases: { file: out, owner: owner.address } }).post(report);
    const good = { config: base, amount: 1_000_000n, input: `0xe3ee160e${sent[0].authorization.nonce.slice(2)}` };
    const check = ["check", out, "--owner", owner.address];
    const clean = await run(check, { fetch: chains([good]) });
    expect(clean.code).toBe(0);
    expect(clean.text).toMatch(/Base Sepolia: 1 payment, 1 test USDC, all approved\.\n .*Task: Market report \(purchase 1 of list 0x[0-9a-f]{8}\)/);
    expect(clean.text).toContain("Robinhood Chain testnet: no payments.");

    const stray = await run(check, { fetch: chains([good, { config: robinhood, amount: 250_000n, input: good.input }]) });
    expect(stray.code).toBe(1);
    expect(stray.text).toContain("Robinhood Chain testnet: 1 payment, 0.25 test USDG, 1 not approved.");
    expect((await run(check, { fetch: chains([good], "robinhood") })).code).toBe(2);
    const other = await write("other.json", listFile(await signed([item()], { wallet: stranger.address })));
    await expect(run(["check", out, other, "--owner", owner.address], { fetch: chains([]) })).rejects.toThrow("Check one wallet at a time");
    await expect(run(["check", out, "--owner", stranger.address], { fetch: chains([]) })).rejects.toThrow("not by");
    await expect(run(check, { env: { BRAINCHAIN_NETWORK: "mainnet" }, fetch: chains([]) })).rejects.toThrow("Set BRAINCHAIN_NETWORK=testnet");
  });

  it("refuses to sign with the agent's own key", async () => {
    const key = await write("agent.key", "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
    await expect(run(["sign", "none.json", "--wallet", agent.address, "--key", key])).rejects.toThrow("Sign with a key the agent does not hold");
  });

  it("refuses purchases it would have to guess at", () => {
    const one = (more: object) => () => parseItems(JSON.stringify([{ title: "Report", cap: "1", until: "2099-01-31", ...more }]), NOW);
    expect(one({ until: "2099-01-31T18:00:00+01:00" })()[0]!.until).toBe(Date.parse("2099-01-31T17:00:00Z") / 1000);
    for (const until of ["2099-02-31", "31/01/2099", "2099-01-31T18:00", 5]) expect(one({ until })).toThrow("needs a date in until");
    expect(one({ until: "2020-01-31" })).toThrow("has already lapsed");
    for (const cap of [1, "-1", "1.0000001", ""]) expect(one({ cap })).toThrow("needs a cap");
    expect(one({ cap: "0" })).toThrow("a cap above 0");
    expect(one({ buys: "bond" })).toThrow("must buy a task, a grade or an exam");
    expect(one({ price: "1" })).toThrow("a field this command does not know: price");
    expect(() => parseItems("[]", NOW)).toThrow("1 to 10 purchases");
  });

  it("names the arguments it needs", async () => {
    for (const args of [[], ["show"], ["key"], ["sign"], ["sign", "a", "--wallet", "0x1"], ["check"], ["check", "a"], ["check", "a", "--owner", owner.address, "--days", "91"], ["check", "a", "--owner"]]) await expect(run(args)).rejects.toThrow(PurchasesUsageError);
  });
});
