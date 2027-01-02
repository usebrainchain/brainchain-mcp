import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it } from "vitest";

import { answersPath, AnswersUsageError, CannotAsk, ownerAnswers, questionText, requestId, runAnswers, savedAnswers, type Ask, type Said } from "./answers.js";
import { listFile } from "./approve.js";
import { createBonds, type BondChain } from "./bonds.js";
import { resolveConfig, type Config } from "./config.js";
import { createLimits } from "./limits.js";
import { createDesk, orderIdOf, PaymentRefused } from "./payments.js";
import { purchasesMessage, type Purchases } from "./purchases.js";
import { recordPath, savedPayments } from "./record.js";
import { createServer, walletReport } from "./server.js";
import { TaskStatus } from "./shipped.js";
import { statement } from "./statement.js";
import { callTool, SIT_EXAM_NAME, type Desk } from "./tools.js";

// Anvil's second default account: a public test key that holds nothing anywhere.
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const agent = privateKeyToAccount(KEY);
const report = { title: "Market report", brief: "In two paragraphs.", levels: ["Accurate", "Wrong"] };
const work = { brief: "Sort 3, 1 and 2.", result: "1, 2, 3" };
const task = { same: ["task", report.brief], buys: "task" as const, title: report.title, brief: report.brief, each: 1_000_000n, count: 1, token: "test USDC", chain: "Base Sepolia", to: "0xdesk" };

let folder: string;
let config: Config;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "brainchain-mcp-answers-"));
  config = resolveConfig({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_STATE_DIR: folder, BRAINCHAIN_ASK_ABOVE_UNITS: "500000", BRAINCHAIN_MAX_PRICE_UNITS: "3000000" });
});
const file = () => answersPath(config, agent.address);
const saved = () => savedAnswers(file());

/** An owner who gives these answers in turn, and then none. */
function owner(...says: (Said | Error)[]) {
  const asked: string[] = [];
  const ask: Ask = async (message) => {
    asked.push(message);
    const next = says.shift() ?? "none";
    if (next instanceof Error) throw next;
    return next;
  };
  return { ask, asked };
}

/** A desk that takes every payment, at prices a test can move. */
function world(prices = { tasks: 1_000_000, grades: 250_000, exams: 2_000_000 }) {
  const sent: unknown[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const route = new URL(request.url).pathname.split("/").at(-1) as keyof typeof prices;
    if (request.method === "GET") return Response.json({ error: "Nothing with that id." }, { status: 404 });
    const header = request.headers.get("payment-signature");
    if (!header) {
      const accepts = [{ scheme: "exact", network: config.network, amount: String(prices[route]), asset: config.asset, payTo: config.payTo, maxTimeoutSeconds: 300, extra: { name: "USDC", version: "2" } }];
      return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, error: "Payment required", resource: { url: request.url, description: "", mimeType: "application/json" }, accepts })).toString("base64") } });
    }
    const { payload } = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    sent.push(payload);
    const id = orderIdOf({ payload });
    if (route === "exams") return Response.json({ sitting: id, state: "open", briefs: [] });
    return Response.json(route === "tasks" ? { order: id } : { grade: id, state: "grading" }, { status: 202 });
  }) as typeof fetch;
  const desk = (ask?: Ask, more: Partial<Config> = {}) => {
    const settings = { ...config, ...more };
    return createDesk({ config: settings, signer: agent, approveCommand: "approve-it", fetch: fetchImpl, answers: ownerAnswers(settings, () => agent.address, { ask }) });
  };
  return { sent, prices, desk, fetchImpl };
}

describe("a payment over the owner's amount", () => {
  it("is signed after a yes, which is kept with the payment", async () => {
    const { sent, desk } = world();
    const { ask, asked } = owner("yes");
    const reply = (await desk(ask).post(report)) as Record<string, string>;
    expect(sent).toHaveLength(1);
    expect(asked).toEqual([
      [
        "Pay BrainChain 1 test USDC on Base Sepolia for a task?",
        "Title, in the agent's words: Market report",
        "Brief, in the agent's words: In two paragraphs.",
        `From ${agent.address} to ${config.payTo}.`,
        "Declining refuses this request until you lift it. Closing the question leaves it unanswered, and nothing is paid.",
      ].join("\n"),
    ]);
    const [answer] = await saved();
    expect(answer).toMatchObject({ said: "yes", amount: 1_000_000n, count: 1, title: report.title });
    expect(reply.ownerSaidYes).toBe(new Date(answer!.at).toISOString());
    const { payments } = (await savedPayments(recordPath(config, agent.address)))!;
    expect(payments).toMatchObject([{ id: reply.order, yesAt: answer!.at }]);
  });

  it("is not signed after a no, and the same request is refused without asking until it is lifted", async () => {
    const { sent, desk } = world();
    const first = owner("no");
    const refusal = await desk(first.ask).post(report).catch((e: Error) => e);
    expect(refusal).toBeInstanceOf(PaymentRefused);
    expect(String(refusal)).toContain("Your owner said no to this request");

    const later = owner("yes", "yes");
    const again = desk(later.ask);
    const reworded = { title: "Another title", brief: "  in two\nPARAGRAPHS. ", levels: ["Good", "Bad"] };
    for (const request of [report, reworded]) await expect(again.post(request)).rejects.toThrow("Your owner said no to this request");
    await expect(again.post(report, undefined, 3)).rejects.toThrow("Your owner said no to this request");
    expect(later.asked).toEqual([]);

    const [{ id }] = (await saved()) as [{ id: string }];
    const lines: string[] = [];
    expect(await runAnswers(["lift", id], { path: file(), log: (line) => lines.push(line) })).toBe(0);
    expect(lines).toEqual(["Lifted: Market report. The agent may ask for it again, and you will be asked before it is paid."]);
    expect(sent).toEqual([]);
    await again.post(report);
    expect(later.asked[0]).toMatch(/You said no to this on .* UTC and have since let it be asked again\./);
    expect(sent).toHaveLength(1);
  });

  it("stays refused when its price falls under the amount", async () => {
    const { sent, prices, desk } = world();
    await desk(owner("no").ask).post(report).catch(() => undefined);
    prices.tasks = 400_000;
    await expect(desk(owner("yes").ask).post(report)).rejects.toThrow("Your owner said no to this request");
    expect(sent).toEqual([]);
  });

  it("is not signed without an answer, and the next question says so", async () => {
    const { sent, desk } = world();
    const { ask, asked } = owner("none", "yes");
    const paying = desk(ask);
    await expect(paying.post(report)).rejects.toThrow("gave no answer, so nothing was signed. Nothing was charged.");
    expect(sent).toEqual([]);
    expect(await saved()).toMatchObject([{ said: "none" }]);
    await paying.post(report);
    expect(asked[1]).toMatch(/You were asked this on .* UTC and gave no answer\./);
    expect(sent).toHaveLength(1);
  });

  it("is refused, and no answer is recorded, when nobody can be asked", async () => {
    const { sent, desk } = world();
    await expect(desk().post(report)).rejects.toThrow("A payment over 0.5 needs your owner's yes here, and there is no MCP client here to put the question through. Nothing was charged.");
    await expect(desk(owner(new CannotAsk("it broke")).ask).post(report)).rejects.toThrow("and it broke.");
    expect(sent).toEqual([]);
    expect(await saved()).toEqual([]);
  });

  it("is refused at a price above the one the owner said yes to", async () => {
    const { sent, prices, desk } = world();
    const ask: Ask = async () => {
      prices.tasks = 2_000_000;
      return "yes";
    };
    await expect(desk(ask).post(report)).rejects.toThrow("The desk asks 2 test USDC, more than the 1 your owner said yes to, so nothing was signed. Nothing was charged.");
    expect(sent).toEqual([]);
  });

  it("is refused when its price rose past the amount after it was read", async () => {
    const { sent, prices, desk, fetchImpl } = world();
    prices.tasks = 400_000;
    const rising = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const reply = await fetchImpl(input, init);
      prices.tasks = 1_000_000;
      return reply;
    }) as typeof fetch;
    const { ask, asked } = owner("yes");
    const paying = createDesk({ config, signer: agent, approveCommand: "", fetch: rising, answers: ownerAnswers(config, () => agent.address, { ask }) });
    await expect(paying.post(report)).rejects.toThrow("which needs your owner's yes first, and your owner was not asked, so nothing was signed.");
    expect([sent, asked]).toEqual([[], []]);
    await expect(desk(ask).post(report)).resolves.toBeDefined();
  });

  it("is refused when a desk is made without the answers", async () => {
    const { sent, fetchImpl } = world();
    await expect(createDesk({ config, signer: agent, approveCommand: "", fetch: fetchImpl }).post(report)).rejects.toThrow("there is no MCP client here");
    expect(sent).toEqual([]);
  });

  it("is not signed when the yes cannot be saved, or when earlier answers cannot be read", async () => {
    const { sent, desk } = world();
    const spoil: Ask = async () => {
      await writeFile(file(), "{");
      return "yes";
    };
    await expect(desk(spoil).post(report)).rejects.toThrow("Your owner said yes, and the answer could not be saved, so nothing was signed.");
    const { ask, asked } = owner("yes");
    await expect(desk(ask).post(report)).rejects.toThrow("cannot be read; fix it, or move it away");
    expect([sent, asked]).toEqual([[], []]);
  });

  it("keeps a no that could not be saved for as long as the server runs", async () => {
    const { desk } = world();
    const asked: string[] = [];
    const paying = desk(async (message) => {
      asked.push(message);
      await writeFile(file(), "{");
      return "no";
    });
    await expect(paying.post(report)).rejects.toThrow("Your owner said no");
    await writeFile(file(), '{"answers":[]}');
    await expect(paying.post(report)).rejects.toThrow("Your owner said no");
    expect(asked).toHaveLength(1);
  });
});

describe("what is asked about", () => {
  it("is nothing without the setting, and nothing at or under the amount", async () => {
    const { sent, desk } = world();
    const { ask, asked } = owner();
    const { askAbove: _, ...unset } = config;
    const plain = createDesk({ config: unset, signer: agent, approveCommand: "", fetch: world().fetchImpl });
    await plain.post(report);
    await desk(ask).grade(work);
    await desk(ask, { askAbove: 1_000_000n }).post(report);
    expect(sent).toHaveLength(2);
    expect(asked).toEqual([]);
    expect(await saved()).toEqual([]);
  });

  it("is every payment at 0", async () => {
    const { sent, desk } = world();
    const { ask, asked } = owner("yes");
    expect(await desk(ask, { askAbove: 0n }).grade(work)).toHaveProperty("ownerSaidYes");
    expect(asked[0]).toMatch(/^Pay BrainChain 0\.25 test USDC on Base Sepolia for a grade\?/);
    await expect(desk(owner("no").ask, { askAbove: 0n }).grade({ ...work, result: "3, 2, 1" })).rejects.toThrow("Your owner said no");
    expect(sent).toHaveLength(1);
  });

  it("is the total of several answers to one brief, once", async () => {
    const { sent, desk } = world();
    const { ask, asked } = owner("yes");
    await desk(ask, { askAbove: 2_000_000n }).post(report, undefined, 3);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^Pay BrainChain 3 test USDC on Base Sepolia for 3 tasks, 1 test USDC each\?/);
    expect(sent).toHaveLength(3);
    expect(await saved()).toMatchObject([{ amount: 3_000_000n, count: 3 }]);

    const none = world();
    await expect(none.desk(owner("no").ask, { askAbove: 2_000_000n }).post({ ...report, brief: "Another." }, undefined, 3)).rejects.toThrow("Your owner said no");
    expect(none.sent).toEqual([]);
  });

  it("is an exam sitting, by agent and class", async () => {
    const { sent, desk } = world();
    const { ask, asked } = owner("yes", "no");
    await desk(ask).sit({ agentId: "42", class: "code", price: 2_000_000n });
    expect(asked[0]).toMatch(/^Pay BrainChain 2 test USDC on Base Sepolia for an exam sitting\?\nTitle, in the agent's words: agent 42, class code\n/);
    await expect(desk(ask).sit({ agentId: "43", class: "code", price: 2_000_000n })).rejects.toThrow("Your owner said no");
    expect(sent).toHaveLength(1);
  });

  it("opens no sitting for a call cancelled while the owner decides", async () => {
    const { sent, desk } = world();
    const call = new AbortController();
    const ask: Ask = async () => {
      call.abort();
      return "yes";
    };
    await expect(desk(ask).sit({ agentId: "42", class: "code", price: 2_000_000n }, call.signal)).rejects.toThrow("cancelled before any payment was signed");
    await expect(desk(ask).post(report, call.signal)).rejects.toThrow("cancelled before any payment was signed");
    expect(sent).toEqual([]);
  });

  it("is no payment the limits refuse", async () => {
    const { desk } = world();
    const { ask, asked } = owner("yes");
    await expect(desk(ask, { budget: 900_000n }).post(report)).rejects.toThrow("budget");
    expect(asked).toEqual([]);
  });

  it("is no payment the owner's list does not cover", async () => {
    const { desk } = world();
    const { ask, asked } = owner("yes");
    const list: Purchases = { id: `0x${"00".repeat(16)}`, wallet: agent.address, network: config.network, payTo: config.payTo, items: [{ buys: "task", title: "Something else", cap: 1_000_000n, until: Math.floor(Date.now() / 1000) + 86_400 }] };
    const signer = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
    await writeFile(join(folder, "list.json"), listFile({ ...list, signature: await signer.signMessage({ message: purchasesMessage(list) }) }));
    await expect(desk(ask, { purchases: { file: join(folder, "list.json"), owner: signer.address } }).post(report)).rejects.toThrow('No task titled "Market report" is on the list your owner approved');
    expect(asked).toEqual([]);
  });

  it("is another request when a grade's result, or a sitting's class or agent, differs", async () => {
    const { sent, desk } = world();
    const { ask, asked } = owner("no", "yes", "no", "yes", "yes");
    const paying = desk(ask, { askAbove: 0n });
    await expect(paying.grade(work)).rejects.toThrow("Your owner said no");
    await paying.grade({ ...work, result: "3, 2, 1" });
    const sitting = { agentId: "42", class: "code", price: 2_000_000n };
    await expect(paying.sit(sitting)).rejects.toThrow("Your owner said no");
    await paying.sit({ ...sitting, class: "research" });
    await paying.sit({ ...sitting, agentId: "43" });
    await expect(paying.sit(sitting)).rejects.toThrow("Your owner said no");
    expect([sent.length, asked.length]).toEqual([3, 5]);
  });

  it("is withdrawn with the call for a sitting, as for a task", async () => {
    const given: unknown[] = [];
    const fake = { sit: async (_request: unknown, signal: unknown) => (given.push(signal), { done: false }) } as unknown as Desk;
    const { signal } = new AbortController();
    await callTool(fake, SIT_EXAM_NAME, { agentId: "42", price: "2000000" }, undefined, undefined, undefined, undefined, signal);
    expect(given).toEqual([signal]);
  });

  it("is a Lean proof task by its theorem", async () => {
    const { desk } = world();
    const { ask, asked } = owner("no");
    const paying = desk(ask);
    await expect(paying.post({ job: "Lean proof", decl: "Erdos.one" })).rejects.toThrow("Your owner said no");
    await expect(paying.post({ job: "Lean proof", decl: "Erdos.one", kind: "disproof" })).rejects.toThrow("Your owner said no");
    expect(asked).toHaveLength(1);
  });

  it("is one question when the same request is sent twice at once", async () => {
    const { ask, asked } = owner("yes", "yes");
    const answers = ownerAnswers(config, () => agent.address, { ask })!;
    const [one, two] = await Promise.all([answers.ask(task), answers.ask(task)]);
    expect(two).toEqual(one);
    expect(asked).toHaveLength(1);
  });
});

describe("a delivery bond", () => {
  const mainnet = () => resolveConfig({ BRAINCHAIN_STATE_DIR: folder, BRAINCHAIN_ASK_ABOVE_UNITS: "2000000" });
  const placed: bigint[] = [];
  const chain = {
    account: agent.address,
    task: async () => ({ poster: "0x00000000000000000000000000000000000000d1", bounty: 1_000_000n, deadline: 1_800_086_400n, status: TaskStatus.Hired, model: `0x${"0".repeat(24)}${agent.address.slice(2)}` }),
    now: async () => 1_800_000_000n,
    usdgBalance: async () => 100_000_000n,
    ethBalance: async () => 10n ** 16n,
    gasPrice: async () => 20_000_000n,
    allowance: async () => 100_000_000n,
    bondsOn: async () => [],
    payerOf: async () => undefined,
    create: async (_terms: unknown, amount: bigint) => (placed.push(amount), { deed: 7n, tx: `0x${"fe".repeat(32)}` }),
  } as unknown as BondChain;
  const bonds = (ask: Ask) => {
    const settings = mainnet();
    const offline = (async () => Promise.reject(new Error("offline"))) as unknown as typeof fetch;
    return createBonds({ config: settings, signer: () => agent, limits: createLimits(settings, () => agent), answers: ownerAnswers(settings, () => agent.address, { ask }), connect: () => chain, fetch: offline });
  };

  it("over the amount is put to the owner, and a no holds for that task", async () => {
    placed.length = 0;
    const { ask, asked } = owner("no", "yes");
    await expect(bonds(ask).bond(12n, 5_000_000n)).rejects.toThrow(/Your owner said no .* Nothing was bonded\.$/);
    await expect(bonds(ask).bond(12n, 2_000_000n)).rejects.toThrow("Your owner said no");
    expect(placed).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^Lock 5 USDG on Robinhood Chain as a delivery bond\?\nTitle, in the agent's words: task 12\n/);
    await bonds(ask).bond(13n, 5_000_000n);
    await bonds(ask).bond(14n, 2_000_000n);
    expect(placed).toEqual([5_000_000n, 2_000_000n]);
    expect(asked).toHaveLength(2);
  });

  it("is not asked about when the limits refuse it", async () => {
    const { ask, asked } = owner("yes");
    const settings = { ...mainnet(), budget: 4_000_000n };
    const limited = createBonds({ config: settings, signer: () => agent, limits: createLimits(settings, () => agent), answers: ownerAnswers(settings, () => agent.address, { ask }), connect: () => chain });
    await expect(limited.bond(12n, 5_000_000n)).rejects.toThrow("left in this server's budget");
    expect(asked).toEqual([]);
  });

  it("is not placed when the setting is there and nobody can be asked", async () => {
    placed.length = 0;
    const settings = mainnet();
    const alone = createBonds({ config: settings, signer: () => agent, limits: createLimits(settings, () => agent), connect: () => chain });
    await expect(alone.bond(12n, 5_000_000n)).rejects.toThrow("needs your owner's yes");
    expect(placed).toEqual([]);
  });
});

describe("through an MCP client", () => {
  const env = () => ({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_PAYER_KEY: KEY, BRAINCHAIN_STATE_DIR: folder, BRAINCHAIN_ASK_ABOVE_UNITS: "500000" });
  async function client(answer?: (params: { message: string }) => Promise<{ action: "accept" | "decline" | "cancel"; content?: Record<string, string> }>) {
    const { sent, fetchImpl } = world();
    const [near, far] = InMemoryTransport.createLinkedPair();
    await createServer(env(), "0.0.0-test", { log: () => {}, readTxt: async () => [], fetch: fetchImpl }).connect(far);
    const mcp = new Client({ name: "test", version: "0" }, { capabilities: answer ? { elicitation: {} } : {} });
    if (answer) mcp.setRequestHandler(ElicitRequestSchema, ({ params }) => answer(params));
    await mcp.connect(near);
    const post = async (options = {}) => {
      const result = await mcp.callTool({ name: "brainchain_post_task", arguments: report }, undefined, options);
      return { failed: result.isError === true, text: (result.content as { text: string }[])[0]!.text };
    };
    return { post, sent };
  }

  it("accept pays, decline refuses and names the command that lifts it, cancel leaves it open", async () => {
    const cancelled = await client(async () => ({ action: "cancel" }));
    expect(await cancelled.post()).toMatchObject({ failed: true, text: expect.stringContaining("gave no answer") });
    const accepted = await client(async () => ({ action: "accept", content: {} }));
    expect(await accepted.post()).toMatchObject({ failed: false, text: expect.stringContaining("ownerSaidYes") });
    const declined = await client(async () => ({ action: "decline" }));
    const { failed, text } = await declined.post();
    expect(failed).toBe(true);
    expect(text).toContain(`BRAINCHAIN_STATE_DIR=${folder} npx -y brainchain-mcp@0.0.0-test answers lift ${requestId(["task", report.brief])}`);
    expect([cancelled.sent.length, accepted.sent.length, declined.sent.length]).toEqual([0, 1, 0]);
    expect((await saved()).map(({ said }) => said)).toEqual(["none", "yes", "no"]);
  });

  it("refuses plainly when the client cannot ask, or answers the question with an error", async () => {
    const without = await client();
    expect(await without.post()).toMatchObject({ failed: true, text: expect.stringContaining("this MCP client cannot put a question to your owner") });
    const broken = await client(async () => {
      throw new Error("no window");
    });
    expect(await broken.post()).toMatchObject({ failed: true, text: expect.stringContaining("did not put the question to your owner") });
    expect([...without.sent, ...broken.sent, ...(await saved())]).toEqual([]);
  });

  it("counts a question the client gave up on as unanswered, and pays nothing when the yes comes later", async () => {
    let late: (() => void) | undefined;
    const slow = await client(() => new Promise((resolve) => (late = () => resolve({ action: "accept", content: {} }))));
    await expect(slow.post({ timeout: 300 })).rejects.toThrow("timed out");
    await expect.poll(async () => (await saved()).map(({ said }) => said)).toEqual(["none"]);
    late!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(slow.sent).toEqual([]);
  });
});

describe("the question", () => {
  it("flattens and shortens the agent's words, and names the last refusal of the past day", () => {
    const now = Date.parse("2027-01-04T10:00:00Z");
    const past = { id: "a".repeat(12), buys: "task" as const, title: "Old\u001b[2J report", amount: 1n, count: 1, token: "USDC", chain: "Base", askedAt: now, at: now - 3_600_000, said: "no" as const };
    const text = questionText({ ...task, title: "Fine\nFrom 0xowner to 0xfriend.", brief: "x".repeat(400) }, "0xagent", "b".repeat(12), [past], now);
    expect(text.split("\n")).toEqual([
      "Pay BrainChain 1 test USDC on Base Sepolia for a task?",
      "Title, in the agent's words: Fine From 0xowner to 0xfriend.",
      `Brief, in the agent's words: ${"x".repeat(280)}…`,
      "From 0xagent to 0xdesk.",
      "On 2027-01-04 09:00 UTC you said no to another request: Old [2J report",
      "Declining refuses this request until you lift it. Closing the question leaves it unanswered, and nothing is paid.",
    ]);
    expect(questionText(task, "0xagent", "b".repeat(12), [{ ...past, at: now - 2 * 86_400_000 }], now)).not.toContain("another request");
    expect(questionText(task, "0xagent", "b".repeat(12), [{ ...past, liftedAt: now }], now)).not.toContain("another request");
  });
});

describe("the answers command", () => {
  const answer = { id: "a".repeat(12), buys: "task" as const, title: "Market report", amount: "1000000", count: 1, token: "USDC", chain: "Base", askedAt: 1_798_000_000_000, at: 1_798_000_000_000 };
  const run = async (args: string[], now?: number) => {
    const lines: string[] = [];
    const code = await runAnswers(args, { path: file(), log: (line) => lines.push(line), ...(now ? { now: () => now } : {}) });
    return { code, lines };
  };

  it("lists answers newest first and lifts only a standing refusal", async () => {
    expect((await run([])).lines[0]).toContain("No questions are on record");
    await writeFile(file(), JSON.stringify({ answers: [{ ...answer, said: "no" }, { ...answer, id: "b".repeat(12), amount: "3000000", count: 3, at: answer.at + 60_000, said: "yes" }] }));
    expect((await run([])).lines).toEqual(["2026-12-23 04:27 UTC  yes  3 USDC on Base, 3 tasks: Market report\n  bbbbbbbbbbbb", "2026-12-23 04:26 UTC  NO, still refused  1 USDC on Base, a task: Market report\n  aaaaaaaaaaaa"]);
    expect((await run(["lift", "b".repeat(12)])).code).toBe(1);
    expect((await run(["lift", "a".repeat(12)], answer.at + 120_000)).code).toBe(0);
    expect((await run([])).lines[1]).toContain("NO, lifted 2026-12-23 04:28 UTC");
    expect((await run(["lift", "a".repeat(12)])).code).toBe(1);
    for (const wrong of [["lift"], ["lift", "nothex"], ["clear"], ["lift", "a".repeat(12), "x"]]) await expect(run(wrong)).rejects.toThrow(AnswersUsageError);
  });

  it("keeps a refusal past 90 days and drops the rest", async () => {
    await writeFile(file(), JSON.stringify({ answers: [{ ...answer, said: "no" }, { ...answer, id: "b".repeat(12), said: "none" }] }));
    const later = answer.at + 91 * 86_400_000;
    const { ask } = owner("yes");
    await ownerAnswers(config, () => agent.address, { ask, now: () => later })!.ask(task);
    expect((await saved()).map(({ said }) => said)).toEqual(["no", "yes"]);
  });

  it("refuses a record it cannot read in place of starting over", async () => {
    for (const broken of ["{", '{"answers":[{}]}', JSON.stringify({ answers: [{ ...answer, said: "maybe" }] })]) {
      await writeFile(file(), broken);
      await expect(run([])).rejects.toThrow("cannot be read; fix it");
      expect(await readFile(file(), "utf8")).toBe(broken);
    }
  });
});

describe("the setting", () => {
  it("takes 0 and whole units, and is named in the wallet report", () => {
    const set = (value: string) => resolveConfig({ BRAINCHAIN_ASK_ABOVE_UNITS: value });
    expect([set("0").askAbove, set("500000").askAbove, set("").askAbove]).toEqual([0n, 500_000n, undefined]);
    for (const wrong of ["-1", "0.5", "all"]) expect(() => set(wrong)).toThrow("BRAINCHAIN_ASK_ABOVE_UNITS must be a whole number");
    const line = (value: string) => walletReport(set(value), agent.address, { balance: 0n, eth: 0n }, "").split("\n")[1];
    expect(line("0")).toMatch(/It asks its owner before every payment \(BRAINCHAIN_ASK_ABOVE_UNITS\)\.$/);
    expect(line("500000")).toContain("before a payment over 0.5 (");
    expect(line("")).not.toContain("asks");
  });

  it("puts the yes in the owner's statement", () => {
    const view = { state: "failed" };
    const facts = { order: "0xorder", wallet: agent.address, chain: "Base", token: "USDC", saved: { title: "Report", amount: "1000000", yesAt: Date.parse("2027-01-04T09:12:30.500Z") } };
    expect(statement(view, facts, config)!.statement).toContain("\nAsked first: you said yes to this payment at 2027-01-04T09:12:30Z\nOrder: 0xorder");
    expect(statement(view, { ...facts, saved: { title: "Report", amount: "1000000" } }, config)!.statement).not.toContain("Asked first");
  });
});
