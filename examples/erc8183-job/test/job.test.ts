import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { keccak256, toBytes, type PrivateKeyAccount } from "viem";
import { beforeEach, expect, test } from "vitest";

import { run } from "../src/cli.ts";
import { HOOK, JOBS } from "../src/contracts.ts";
import { createJudge } from "../src/judge.ts";
import { client, clientKey, fakeChain, fakeDesk, provider, providerKey, stranger } from "./fakes.ts";

const HOUR = 3600;
const DAY = 24 * HOUR;
const BRIEF = "Explain in one sentence how a Merkle proof shows that a leaf is in a tree.";
const RESULT = "Hashing the leaf with its siblings up the tree gives the root.\n";

let dir: string;
let chain: ReturnType<typeof fakeChain>;
let desk: ReturnType<typeof fakeDesk>;
let lines: string[];
const keys = new Map<string, string>();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "erc8183-job-"));
  chain = fakeChain();
  desk = fakeDesk(chain);
  lines = [];
  chain.give(client.address, 100_000_000n);
  chain.give(provider.address, 100_000_000n);
  writeFileSync(join(dir, "brief.txt"), `${BRIEF}\n`);
  writeFileSync(join(dir, "result.txt"), RESULT);
  for (const [account, key] of [[client, clientKey], [provider, providerKey]] as const) {
    const file = join(dir, account === client ? "client.key" : "provider.key");
    writeFileSync(file, `${key}\n`, { mode: 0o600 });
    keys.set(account.address, file);
  }
});

function as(account: PrivateKeyAccount | undefined, command: string, options: { waitMs?: number } = {}) {
  const argv = command.split(" ").map((word) => word.replace(/^@/, `${dir}/`));
  const judge = createJudge({ dir: join(dir, `state-${account?.address}`), fetch: desk.fetch, log: (line) => lines.push(line), pollMs: 1, waitMs: options.waitMs ?? 2000, ...(account ? { account } : {}) });
  return run(argv, account ? { JOB_KEY_FILE: keys.get(account.address) } : {}, { chain: chain.as(account?.address), judge, log: (line) => lines.push(line) });
}
const text = () => lines.join("\n");
const job = () => chain.jobs.get(1n)!;

async function funded() {
  await as(client, `open --provider ${provider.address} --brief @brief.txt --hours 24 --send`);
  await as(provider, "price 1 --budget 10 --send");
  await as(client, "fund 1 --max 10 --send");
}
async function submitted() {
  await funded();
  await as(provider, "submit 1 --result @result.txt --send");
}
async function decided(accept = true, confidenceBps = 9300) {
  await submitted();
  desk.state.answer = { accept, confidenceBps };
  await as(accept ? provider : client, "judge 1 --result @result.txt --send");
}

test("accepted work is paid once the appeal window closes", async () => {
  await funded();
  expect(job()).toMatchObject({ client: client.address, provider: provider.address, description: BRIEF, status: "funded", budget: 10_000_000n });
  expect(job().expiredAt).toBe(chain.now() + 24 * HOUR + HOUR + 3 * DAY);
  await as(provider, "submit 1 --result @result.txt --send");
  expect(job().hold.deliverable).toBe(keccak256(toBytes(RESULT)));
  await as(provider, "judge 1 --result @result.txt --send");
  expect(job().hold).toMatchObject({ stage: "decided", completes: true });
  expect(desk.charged).toEqual([{ payer: provider.address, units: "250000" }]);
  expect(text()).toContain("accept at 93% confidence. https://usebrainchain.com/decision?id=4000");
  await expect(as(client, "finalize 1 --send")).rejects.toThrow("when the appeal window closes");
  chain.pass(DAY + 1);
  await as(client, "finalize 1 --send");
  expect(job().status).toBe("completed");
  expect(chain.held(provider.address)).toBe(110_000_000n);
  expect(chain.held(JOBS)).toBe(0n);
});

test("refused work goes back to the client, and so does work accepted below the bar", async () => {
  for (const [accept, bps] of [[false, 9600], [true, 7900]] as const) {
    chain = fakeChain();
    desk = fakeDesk(chain);
    dir = mkdtempSync(join(tmpdir(), "erc8183-job-"));
    chain.give(client.address, 10_000_000n);
    writeFileSync(join(dir, "brief.txt"), BRIEF);
    writeFileSync(join(dir, "result.txt"), RESULT);
    await decided(accept, bps);
    expect(job().hold.completes).toBe(false);
    chain.pass(DAY + 1);
    await as(client, "finalize 1 --send");
    expect(job().status).toBe("rejected");
    expect(chain.held(client.address)).toBe(10_000_000n);
  }
});

test("an appeal that reverses the decision returns the budget and the bond", async () => {
  await decided();
  await expect(as(provider, "appeal 1 --send")).rejects.toThrow("Only the client of job 1");
  await as(client, "appeal 1 --send");
  expect(chain.held(HOOK)).toBe(1_000_000n);
  desk.state.answer = { accept: false, confidenceBps: 9100 };
  await as(client, "judge 1 --ruling --result @result.txt --send");
  expect(job().status).toBe("rejected");
  expect(chain.held(client.address)).toBe(100_000_000n);
  expect(chain.held(HOOK)).toBe(0n);
});

test("an appeal that is confirmed pays the bond to the other side", async () => {
  await decided();
  await as(client, "appeal 1 --send");
  await as(provider, "judge 1 --ruling --result @result.txt --send");
  expect(job().status).toBe("completed");
  expect(chain.held(provider.address)).toBe(111_000_000n);
});

test("the provider can appeal a refusal", async () => {
  await decided(false, 9600);
  await expect(as(client, "appeal 1 --send")).rejects.toThrow("Only the provider of job 1");
  await as(provider, "appeal 1 --send");
  expect(job().hold.appellant).toBe(provider.address);
});

test("a ruling that never comes leaves the first decision standing", async () => {
  await decided();
  await as(client, "appeal 1 --send");
  await expect(as(client, "finalize 1 --send")).rejects.toThrow("when the ruling period closes");
  chain.pass(2 * DAY + 1);
  await expect(as(client, "judge 1 --ruling --result @result.txt --send")).rejects.toThrow("too late to rule on");
  await as(provider, "finalize 1 --send");
  expect(job().status).toBe("completed");
  expect(chain.held(client.address)).toBe(90_000_000n);
});

test("an appeal is refused once the window closes", async () => {
  await decided();
  chain.pass(DAY + 1);
  await expect(as(client, "appeal 1 --send")).rejects.toThrow("The appeal window for job 1 closed");
});

test("nothing is sent without --send", async () => {
  await as(client, `open --provider ${provider.address} --brief @brief.txt --hours 24`);
  expect(chain.jobs.size).toBe(0);
  await as(client, `open --provider ${provider.address} --brief @brief.txt --hours 24 --send`);
  await as(provider, "price 1 --budget 10");
  expect(job().budget).toBe(0n);
  await as(provider, "price 1 --budget 10 --send");
  await as(client, "fund 1 --max 10");
  expect(chain.sent).toEqual(["createJob", "setBudget"]);
  await as(client, "fund 1 --max 10 --send");
  await as(provider, "submit 1 --result @result.txt");
  await as(provider, "submit 1 --result @result.txt --send");
  await as(client, "judge 1 --result @result.txt");
  expect(chain.sent).toEqual(["createJob", "setBudget", "approve", "fund", "submit"]);
  expect(desk.state.paidPosts).toBe(0);
  expect(text()).toContain("Would pay BrainChain for a grade, at most 0.25 USDC");
});

test("no money is locked while BrainChain is not judging jobs", async () => {
  desk.state.serving = false;
  await expect(as(client, `open --provider ${provider.address} --brief @brief.txt --hours 24 --send`)).rejects.toThrow("not judging ERC-8183 jobs at the moment");
  desk.state.serving = true;
  await as(client, `open --provider ${provider.address} --brief @brief.txt --hours 24 --send`);
  await as(provider, "price 1 --budget 10 --send");
  desk.state.serving = false;
  await expect(as(client, "fund 1 --max 10 --send")).rejects.toThrow("not judging ERC-8183 jobs at the moment");
  expect(chain.sent).toEqual(["createJob", "setBudget"]);
});

test("no job opens while the contracts are closed to new ones", async () => {
  chain.terms.open = false;
  await expect(as(client, `open --provider ${provider.address} --brief @brief.txt --hours 24 --send`)).rejects.toThrow("take no new jobs");
});

test("a brief BrainChain cannot grade is refused before the job opens", async () => {
  writeFileSync(join(dir, "brief.txt"), "```lean check\n{}\n```");
  await expect(as(client, `open --provider ${provider.address} --brief @brief.txt --hours 24 --send`)).rejects.toThrow("cannot grade work against this brief");
});

test("the client never funds above its own limit, in another token, or a job BrainChain would not decide", async () => {
  await as(client, `open --provider ${provider.address} --brief @brief.txt --hours 24 --send`);
  await expect(as(client, "fund 1 --max 10 --send")).rejects.toThrow("has not priced job 1");
  await as(provider, "price 1 --budget 10.5 --send");
  await expect(as(client, "fund 1 --max 10 --send")).rejects.toThrow("asks 10.5 USDC, above your --max of 10 USDC");
  job().token = stranger.address;
  await expect(as(client, "fund 1 --max 11 --send")).rejects.toThrow("in another token");
  job().hook = stranger.address;
  await expect(as(client, "fund 1 --max 11 --send")).rejects.toThrow("does not name BrainChain's evaluator");
});

test("a job that expires too soon is neither funded nor delivered", async () => {
  await as(client, `open --provider ${provider.address} --brief @brief.txt --hours 24 --send`);
  await as(provider, "price 1 --budget 10 --send");
  chain.pass(DAY);
  await expect(as(client, "fund 1 --max 10 --send")).rejects.toThrow("expires too soon");
  chain.pass(-HOUR);
  await as(client, "fund 1 --max 10 --send");
  chain.pass(HOUR);
  await expect(as(provider, "submit 1 --result @result.txt --send")).rejects.toThrow("can no longer be decided");
});

test("an undecided job is refunded after it expires and its hour of grace", async () => {
  await submitted();
  chain.pass(job().expiredAt - chain.now());
  await expect(as(provider, "refund 1 --send")).rejects.toThrow("can be refunded from");
  chain.pass(HOUR);
  await as(provider, "refund 1 --send");
  expect(chain.held(client.address)).toBe(100_000_000n);
  await expect(as(provider, "refund 1 --send")).rejects.toThrow("already expired and been refunded");
});

test("a refund returns the bond of an appeal the job outlived", async () => {
  await decided();
  await as(client, "appeal 1 --send");
  chain.pass(job().expiredAt + HOUR - chain.now());
  await as(provider, "refund 1 --send");
  expect(chain.held(client.address)).toBe(100_000_000n);
  expect(chain.held(HOOK)).toBe(0n);
});

test("a file other than the one submitted is never paid for", async () => {
  await submitted();
  writeFileSync(join(dir, "result.txt"), RESULT.trimEnd());
  await expect(as(client, "judge 1 --result @result.txt --send")).rejects.toThrow("not what the provider submitted");
  expect(desk.state.posts).toBe(2);
});

test("the second party reads the grade the first one paid for", async () => {
  await submitted();
  await as(provider, "judge 1 --result @result.txt --send");
  Object.assign(job().hold, { stage: "submitted" });
  await as(client, "judge 1 --result @result.txt --send");
  expect(desk.charged).toHaveLength(1);
  expect(text()).toContain("The other party has already paid for this grade");
});

test("a lost reply is not paid for twice, whether or not BrainChain took the payment", async () => {
  for (const taken of [true, false]) {
    chain = fakeChain();
    desk = fakeDesk(chain);
    dir = mkdtempSync(join(tmpdir(), "erc8183-job-"));
    chain.give(client.address, 10_000_000n);
    writeFileSync(join(dir, "brief.txt"), BRIEF);
    writeFileSync(join(dir, "result.txt"), RESULT);
    await submitted();
    desk.state.paid = {
      taken,
      reply: () => {
        throw new Error("socket hang up");
      },
    };
    await expect(as(client, "judge 1 --result @result.txt --send")).rejects.toThrow("sends this payment again, never a second one");
    const [file] = readdirSync(join(dir, `state-${client.address}`));
    expect(statSync(join(dir, `state-${client.address}`, file!)).mode & 0o077).toBe(0);
    const { grade } = JSON.parse(readFileSync(join(dir, `state-${client.address}`, file!), "utf8")) as { grade: string };
    await as(client, "judge 1 --result @result.txt --send");
    expect([...desk.grades.keys()]).toEqual([grade]);
    expect(desk.charged).toHaveLength(1);
    expect(job().hold.stage).toBe("decided");
  }
});

test("a dry run does not send a saved payment", async () => {
  await submitted();
  desk.state.paid = { taken: false, reply: () => Response.json({}, { status: 503 }) };
  await expect(as(client, "judge 1 --result @result.txt --send")).rejects.toThrow("answered 503");
  await as(client, "judge 1 --result @result.txt");
  expect(desk.charged).toHaveLength(0);
});

test("a refused payment is dropped, and a 402 for a grade BrainChain holds is not", async () => {
  await submitted();
  desk.state.paid = { taken: false, reply: () => Response.json({ error: "insufficient_funds" }, { status: 402 }) };
  await expect(as(client, "judge 1 --result @result.txt --send")).rejects.toThrow("insufficient_funds Nothing was charged");
  expect(readdirSync(join(dir, `state-${client.address}`))).toEqual([]);
  desk.state.paid = { taken: true, reply: () => Response.json({}, { status: 402 }) };
  await as(client, "judge 1 --result @result.txt --send");
  expect(desk.charged).toHaveLength(1);
});

test("a slow grade is waited for, and picked up again by the same command", async () => {
  await submitted();
  desk.state.pending = 3;
  await as(client, "judge 1 --result @result.txt --send");
  expect(job().hold.stage).toBe("decided");
  await as(client, "appeal 1 --send");
  desk.state.pending = 1000;
  await expect(as(client, "judge 1 --ruling --result @result.txt --send", { waitMs: 5 })).rejects.toThrow("not paid for twice");
  desk.state.pending = 0;
  await as(client, "judge 1 --ruling --result @result.txt --send");
  expect(desk.charged).toHaveLength(2);
  expect(job().status).toBe("completed");
});

test("a grade that signed nothing says why", async () => {
  await submitted();
  desk.state.voided = "The job expires too soon.";
  await expect(as(client, "judge 1 --result @result.txt --send")).rejects.toThrow("signed no decision: The job expires too soon.");
});

test.each([
  ["another payee", { payTo: stranger.address }],
  ["a higher price", { amount: "250001" }],
  ["another token", { asset: stranger.address }],
  ["another chain", { network: "eip155:1" }],
  ["a long authorization", { maxTimeoutSeconds: 601 }],
  ["Permit2", { extra: { name: "USD Coin", version: "2", assetTransferMethod: "permit2" } }],
])("an offer with %s is not signed", async (_, offer) => {
  await submitted();
  desk.state.offer = offer;
  await expect(as(client, "judge 1 --result @result.txt --send")).rejects.toThrow("Nothing was paid");
  expect(desk.state.paidPosts).toBe(0);
});

test.each([
  ["another job", { jobId: "2" }],
  ["another contract", { jobContract: stranger.address }],
  ["another deliverable", { deliverable: keccak256("0x01") }],
  ["a ruling in place of a decision", { appeal: true }],
])("a decision about %s is not submitted", async (_, forge) => {
  await submitted();
  desk.state.forge = forge;
  await expect(as(client, "judge 1 --result @result.txt --send")).rejects.toThrow("something other than this job");
  expect(chain.sent).not.toContain("decide");
});

test("a decision from any key but the evaluator's is not submitted", async () => {
  await submitted();
  desk.state.signer = stranger;
  await expect(as(client, "judge 1 --result @result.txt --send")).rejects.toThrow(`signed by ${stranger.address}`);
  expect(chain.sent).not.toContain("decide");
});

test("only the two parties act on a job, each on its own steps", async () => {
  await as(client, `open --provider ${provider.address} --brief @brief.txt --hours 24 --send`);
  await expect(as(client, "price 1 --budget 1 --send")).rejects.toThrow("Only the provider");
  await expect(as(provider, "price 1 --budget 25.000001 --send")).rejects.toThrow("up to 25 USDC");
  await as(provider, "price 1 --budget 10 --send");
  await expect(as(provider, "fund 1 --max 10 --send")).rejects.toThrow("Only the client");
  await as(client, "fund 1 --max 10 --send");
  await expect(as(client, "submit 1 --result @result.txt --send")).rejects.toThrow("Only the provider");
  await as(provider, "submit 1 --result @result.txt --send");
  job().client = stranger.address;
  await expect(as(client, "judge 1 --result @result.txt --send")).rejects.toThrow("neither the client nor the provider");
});

test("show names the next step at each stage", async () => {
  const shown = async () => {
    lines = [];
    await as(undefined, "show 1");
    return text();
  };
  await as(client, `open --provider ${provider.address} --brief @brief.txt --hours 24 --send`);
  expect(await shown()).toContain("price 1 --budget");
  await as(provider, "price 1 --budget 10 --send");
  expect(await shown()).toContain("fund 1 --max 10");
  await as(client, "fund 1 --max 10 --send");
  expect(await shown()).toContain("submit 1 --result");
  await as(provider, "submit 1 --result @result.txt --send");
  expect(await shown()).toContain("judge 1 --result");
  await as(provider, "judge 1 --result @result.txt --send");
  expect(await shown()).toMatch(/The client can appeal until .*finalize 1/);
  await as(client, "appeal 1 --send");
  expect(await shown()).toContain("judge 1 --ruling");
  chain.pass(2 * DAY + 1);
  expect(await shown()).toContain("the first decision stands");
  await as(client, "finalize 1 --send");
  expect(await shown()).toContain("the provider was paid");
});

test("files and keys are checked before anything is sent", async () => {
  await funded();
  writeFileSync(join(dir, "result.txt"), `my key is ${providerKey.slice(2).toUpperCase()}`);
  await expect(as(provider, "submit 1 --result @result.txt --send")).rejects.toThrow("holds this wallet's private key");
  writeFileSync(join(dir, "result.txt"), Buffer.from([0xff, 0xfe, 0x41]));
  await expect(as(provider, "submit 1 --result @result.txt --send")).rejects.toThrow("could not be read as UTF-8");
  writeFileSync(join(dir, "result.txt"), " \n");
  await expect(as(provider, "submit 1 --result @result.txt --send")).rejects.toThrow("The result is empty");
  writeFileSync(join(dir, "result.txt"), "é".repeat(50_001));
  await expect(as(provider, "submit 1 --result @result.txt --send")).rejects.toThrow("at most 100,000 bytes");
  writeFileSync(join(dir, "result.txt"), "\uFEFFhello");
  await as(provider, "submit 1 --result @result.txt --send");
  expect(job().hold.deliverable).toBe(keccak256(toBytes("\uFEFFhello")));
  writeFileSync(join(dir, "open.key"), providerKey, { mode: 0o644 });
  await expect(run(["price", "1", "--budget", "1"], { JOB_KEY_FILE: join(dir, "open.key") }, { chain: chain.as() })).rejects.toThrow("chmod 600");
});

test.each([
  ["price 1 --budget 1e3", "takes an amount in USDC"],
  ["price 1 --budget 0", "must be more than 0"],
  ["price 0 --budget 1", "Name the job by its number"],
  ["judge 1", "Name the result's file"],
  ["pay 1", "There is no command pay"],
  ["price 1 2 --budget 1", "Unexpected argument 2"],
])("%s is refused", async (command, message) => {
  await as(client, `open --provider ${provider.address} --brief @brief.txt --hours 24 --send`);
  await expect(as(provider, command)).rejects.toThrow(message);
});
