import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it } from "vitest";

import { partsIn } from "./brief-parts.js";
import { resolveConfig, type Config } from "./config.js";
import { createDesk, orderIdOf } from "./payments.js";
import { recordPath, savedPayments } from "./record.js";
import { runStatement } from "./statement.js";
import { callTool, checkBrief, gradeInput, GET_TASK_NAME, GRADE_NAME, POST_TASK_NAME, type Desk, type TaskRequest } from "./tools.js";

// Anvil's second default account: a public test key that holds nothing anywhere.
const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const PARTS = ["Checklist", "Sign-off note"];
const task = { title: "Release review", brief: "Review release 2.4.", levels: ["Complete", "Usable", "Poor"] };
const LISTED = `${task.brief}\n\n\`\`\`parts\nChecklist\nSign-off note\n\`\`\``;
const text = (result: Awaited<ReturnType<typeof callTool>>) => JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown> & { error?: string; next?: string; statement?: string; task?: Record<string, unknown> };

describe("parts on a post", () => {
  it("writes the list into the brief, where the worker and BrainChain read it", () => {
    const { brief, ...rest } = checkBrief({ ...task, parts: [" Checklist ", "Sign-off note"] });
    expect(rest).toEqual({ title: task.title, levels: task.levels });
    expect(brief.startsWith(`${task.brief}\n\nDeliver every part listed below, each under a heading line that is its name`)).toBe(true);
    expect(brief.endsWith("\n\n```parts\nChecklist\nSign-off note\n```")).toBe(true);
    expect(partsIn(brief)).toEqual(PARTS);
    expect(checkBrief(task).brief).toBe(task.brief);
    expect(checkBrief({ ...task, brief: LISTED }).brief).toBe(LISTED);
  });

  it("refuses a list that could not be read back, before anything is paid", async () => {
    const never: Desk = { post: async () => Promise.reject(new Error("posted")), get: async () => ({}) } as unknown as Desk;
    const cases: [Record<string, unknown>, string][] = [
      [{ parts: "Checklist" }, "parts must be an array of names, each a string."],
      [{ parts: ["Checklist", 2] }, "parts must be an array of names, each a string."],
      [{ parts: ["Checklist"] }, "parts: a list of parts has 2 to 20 names; this one has 1."],
      [{ parts: ["Sign off", "sign_off"] }, 'parts: "sign_off" is listed twice.'],
      [{ parts: ["a", "b\n```"] }, "parts: a part's name is one line of plain text, with no backticks."],
      [{ parts: PARTS, brief: LISTED }, "The brief has a parts block already. Leave parts out, or take the block out of the brief."],
      [{ brief: "x\n```parts\nonly\n```" }, "brief: a list of parts has 2 to 20 names; this one has 1."],
      [{ brief: "x\n```parts\na\nb" }, "brief: the parts block is not closed."],
    ];
    for (const [extra, error] of cases) expect(text(await callTool(never, POST_TASK_NAME, { ...task, ...extra }))).toEqual({ error });
    expect(() => checkBrief({ ...task, brief: "x".repeat(31_900), parts: PARTS })).toThrow(/^brief is 32,\d{3} UTF-16 units with its list of parts; the limit is 32,000\.$/);
  });
});

describe("parts on a grade", () => {
  const work = { brief: task.brief, result: "## Checklist\nAll tests pass." };

  it("stops a result that lacks one before it is sent, and says which", async () => {
    const never: Desk = { grade: async () => Promise.reject(new Error("graded")) } as unknown as Desk;
    const { error } = text(await callTool(never, GRADE_NAME, { ...work, parts: PARTS }));
    expect(error).toMatch(/^The result has no part named "Sign-off note", so it was not sent for a grade and nothing was charged\. It has "Checklist"\. /);
    expect(text(await callTool(never, GRADE_NAME, { ...work, result: "Done.", parts: PARTS })).error).toMatch(/^The result has no part named any of "Checklist", "Sign-off note", so it was not sent for a grade and nothing was charged\. A part counts/);
    expect(text(await callTool(never, GRADE_NAME, { ...work, parts: [] })).error).toMatch(/^parts: /);
  });

  it("sends a whole one on as it was given, without the list", () => {
    const whole = { ...work, result: `${work.result}\n\n## Sign-off note\nApproved.` };
    expect(gradeInput({ ...whole, parts: PARTS })).toEqual(whole);
    expect(gradeInput(work)).toEqual(work);
  });
});

describe("parts on an order", () => {
  let config: Config;
  let view: Record<string, unknown>;
  let result: string;
  beforeEach(async () => {
    config = { ...resolveConfig({}), stateDir: await mkdtemp(join(tmpdir(), "brainchain-mcp-parts-")) };
    result = "";
  });

  /** A desk that takes payment for one order and answers a read of it with `view`. */
  async function posted(sent: Partial<TaskRequest> & { parts?: string[] } = { parts: PARTS }) {
    const terms = { scheme: "exact", network: config.network, amount: "1000000", asset: config.asset, payTo: config.payTo, maxTimeoutSeconds: 300, extra: { assetTransferMethod: "permit2" } };
    const challenge = Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: `${config.desk}/x402/tasks` }, accepts: [terms] })).toString("base64");
    let order = "";
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.includes("/records/")) return new Response(result);
      if (request.method === "GET") return new Response(JSON.stringify({ order, state: "posted", network: config.network, taskId: "7", ...view }));
      const header = request.headers.get("payment-signature");
      if (!header) return new Response("{}", { status: 402, headers: { "payment-required": challenge } });
      order = orderIdOf(JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { payload: unknown });
      return new Response(JSON.stringify({ order }), { status: 202 });
    }) as typeof fetch;
    const make = () => createDesk({ config, signer, approveCommand: "approve-it", fetch: fetchImpl, charged: async () => 1_000_000n, refunded: async () => 1_000_000n });
    const reply = text(await callTool(make(), POST_TASK_NAME, { ...task, ...sent }));
    expect(reply.error).toBeUndefined();
    // A new desk, as after a restart: what it knows of the order is on disk.
    return { order, read: async () => text(await callTool(make(), GET_TASK_NAME, { order })), desk: make() };
  }

  it("says what is missing while the work waits for its grade", async () => {
    const { read } = await posted();
    view = { task: { status: "delivered", parts: { arrived: ["Checklist"], missing: ["Sign-off note"] } } };
    const { next, statement } = await read();
    expect(next).toMatch(/^The model delivered; BrainChain is grading the work\. The delivery has no part named "Sign-off note"\. BrainChain grades it as it is\.$/);
    expect(statement).toBeUndefined();
    view = { task: { status: "delivered", parts: { arrived: PARTS, missing: [] } } };
    expect((await read()).next).toMatch(/ Every part the brief lists arrived\.$/);
    view = { task: { status: "delivered" } };
    expect((await read()).next).toBe("The model delivered; BrainChain is grading the work.");
  });

  it("keeps it beside a refusal and in the owner's statement", async () => {
    const { order, read, desk } = await posted();
    view = { state: "refunded", paymentTx: `0x${"3f".repeat(32)}`, refundTx: `0x${"ab".repeat(32)}`, refundReason: "BrainChain did not accept the work.", task: { status: "refunded", accepted: false, parts: { arrived: [], missing: PARTS } } };
    const { next, statement } = await read();
    expect(next).toMatch(/The delivery has no part named any of "Checklist", "Sign-off note"\. Give your owner/);
    expect(statement!.split("\n").slice(1, 3)).toEqual(["Outcome: BrainChain did not accept the work.", "Parts: 0 of 2 arrived. Missing: Checklist, Sign-off note"]);
    const printed: string[] = [];
    await runStatement(order, { path: recordPath(config, signer.address), read: (id) => desk.get(id), log: (line) => printed.push(line) });
    expect(printed).toEqual([statement]);
  });

  it("reads accepted work itself where BrainChain gave no report", async () => {
    const { read } = await posted();
    const accepted = { task: { status: "graded", accepted: true }, result: `${config.desk}/records/0x1.txt` };
    result = "## Checklist\nyes";
    view = accepted;
    const one = await read();
    expect(one.task!.parts).toEqual({ arrived: ["Checklist"], missing: ["Sign-off note"] });
    expect(one.next).toContain('The delivery has no part named "Sign-off note". Tell your owner, since the work was accepted without it.');
    expect(one.statement).toContain("\nParts: 1 of 2 arrived. Missing: Sign-off note\n");
    result += "\n## Sign-off note\nok";
    const both = await read();
    expect(both.task!.parts).toEqual({ arrived: PARTS, missing: [] });
    expect(both.next).not.toContain("part");
    expect(both.statement).toContain("\nParts: 2 of 2 arrived\n");
    // BrainChain's own report stands.
    view = { ...accepted, task: { ...accepted.task, parts: { arrived: ["Sign-off note"], missing: ["Checklist"] } } };
    expect((await read()).task!.parts).toEqual({ arrived: ["Sign-off note"], missing: ["Checklist"] });
  });

  it("says nothing of parts for work too long to read whole, a brief without a list or a report it cannot read", async () => {
    const accepted = { task: { status: "graded", accepted: true }, result: `${config.desk}/records/0x1.txt` };
    view = accepted;
    result = `## Checklist\n${"x".repeat(1_100_000)}`;
    const listed = await posted();
    expect(await listed.read()).not.toHaveProperty("task.parts");
    result = "## Checklist\nyes";
    const plain = await posted({});
    expect(await plain.read()).not.toHaveProperty("task.parts");
    view = { task: { status: "delivered", parts: { arrived: "Checklist", missing: [1] } } };
    const { next } = await plain.read();
    expect(next).toBe("The model delivered; BrainChain is grading the work.");
  });

  it("keeps the names on this machine's record, from the argument or the brief's own block", async () => {
    view = {};
    await posted();
    await posted({ brief: LISTED });
    await posted({});
    const lines = (await readFile(recordPath(config, signer.address), "utf8")).split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { parts?: string[] }).parts);
    expect(lines).toEqual([PARTS, PARTS, undefined]);

    const path = recordPath(config, signer.address);
    const [first] = (await savedPayments(path))!.payments;
    await writeFile(path, [first, { ...first, parts: "Checklist" }, { ...first, parts: [1, 2] }].map((line) => JSON.stringify(line)).join("\n"));
    expect(await savedPayments(path)).toEqual({ payments: [first], damaged: 2 });
  });
});
