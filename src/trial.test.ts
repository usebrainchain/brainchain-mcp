import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { resolveConfig } from "./config.js";
import { HOSTED_TOOLS } from "./hosted.js";
import { BODY_LIMIT, createDesk, trialGuidance, wrongGuidance } from "./payments.js";
import { createServer } from "./server.js";
import { callTool, POST_TASK_NAME, TRY_CHECKS_NAME } from "./tools.js";

const config = resolveConfig({ BRAINCHAIN_NETWORK: "testnet" });
const brief = 'Write week_start(text).\n\n```python checks\nassert 2 + 2 == 4\n```\n\n```python checks\nassert week_start("2026-W44")\n```';
const PASSED = { passes: true, outcome: "passed" };
const STOPPED = { passes: false, outcome: "failed", exception: "NameError" };
const trial = { language: "python", answer: "pass", passes: false, checks: [PASSED, STOPPED] };

function deskWith(answer: (request: Request) => Response | Promise<Response>, trialTimeoutMs?: number) {
  const seen: Request[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push(request.clone());
    return answer(request);
  }) as typeof fetch;
  const signer = () => {
    throw new Error("a trial signs nothing");
  };
  return { desk: createDesk({ config, signer, approveCommand: "approve", fetch: fetchImpl, ...(trialTimeoutMs ? { trialTimeoutMs } : {}) }), seen };
}

const read = (result: Awaited<ReturnType<typeof callTool>>) => JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;

describe("trying a brief's checks", () => {
  it("sends the brief alone, signs nothing and names the block the empty answer passed", async () => {
    const { desk, seen } = deskWith(() => Response.json(trial));
    const result = await callTool(desk, TRY_CHECKS_NAME, { brief });
    expect(result.isError).toBe(false);
    expect(read(result)).toEqual({
      tried: true,
      ...trial,
      next: "Checks block 1 let an answer with no work in it through. That is expected of a block that only defines helpers; rewrite one meant to test the work.",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://brain.testnet.usebrainchain.com/checks/trial");
    expect(seen[0]!.method).toBe("POST");
    expect(await seen[0]!.json()).toEqual({ brief });
    expect([...seen[0]!.headers.keys()]).toEqual(["content-type"]);
    expect(desk.spent()).toBe(0n);
  });

  it("sends wrong answers with the brief and says first which got through", async () => {
    const wrongAnswers = ["```python\ndef week_start(t): return ''\n```", "```python\ndef week_start(t): return t\n```"];
    const outcomes = [{ passes: false, outcome: "failed", exception: "AssertionError" }, PASSED];
    const { desk, seen } = deskWith(() => Response.json({ ...trial, checks: [STOPPED], wrongAnswers: outcomes }));
    const result = await callTool(desk, TRY_CHECKS_NAME, { brief, wrongAnswers });
    expect(result.isError).toBe(false);
    expect(read(result)).toMatchObject({
      tried: true,
      wrongAnswers: outcomes,
      next: "Wrong answer 2 got through every check. Add a check that fails on what is wrong there before you post the task. Every checks block stops an answer with no work in it.",
    });
    expect(await seen[0]!.json()).toEqual({ brief, wrongAnswers });
  });

  it("never says a wrong answer was stopped when the desk did not say so", async () => {
    const old = (await deskWith(() => Response.json(trial)).desk.tryChecks(brief, ["x"])) as { tried: boolean; next: string };
    expect(old.tried).toBe(true);
    expect(old.next).toMatch(/The desk did not run your wrong answers, so nothing was learned about them\.$/);
    for (const wrongAnswers of [null, [], [STOPPED, STOPPED], [{ outcome: "failed" }]]) {
      expect(await deskWith(() => Response.json({ ...trial, wrongAnswers })).desk.tryChecks(brief, ["x"])).toMatchObject({ tried: false, error: "The desk's reply could not be read." });
    }
  });

  it("refuses wrong answers it cannot send, a credential in one included", async () => {
    const { desk, seen } = deskWith(() => Response.json(trial));
    for (const [wrongAnswers, said] of [
      ["x", /^wrongAnswers must be a list of one to three texts/],
      [[], /^wrongAnswers must be a list/],
      [["a", "b", "c", "d"], /^wrongAnswers must be a list/],
      [["a", 1], /^wrongAnswers\[1\] must be/],
      [["a", " "], /^wrongAnswers\[1\] is empty/],
      [["x".repeat(20_001)], /the limit is 20,000/],
      [["a", `key ${["AKIA", "IOSFODNN7EXAMPLE"].join("")}`], /^wrongAnswers\[1\] contains an AWS access key id/],
    ] as const) {
      const result = await callTool(desk, TRY_CHECKS_NAME, { brief, wrongAnswers });
      expect(result.isError).toBe(true);
      expect(read(result).error).toMatch(said);
    }
    expect(seen).toHaveLength(0);
  });

  it("refuses a credential, an unknown field and an empty or oversized brief before anything is sent", async () => {
    const { desk, seen } = deskWith(() => Response.json(trial));
    for (const [args, said] of [
      [{ brief: `${brief}\nkey ${["AKIA", "IOSFODNN7EXAMPLE"].join("")}` }, /^brief contains an AWS access key id/],
      [{ brief, title: "Week start" }, /^Unknown field: title/],
      [{ brief: " " }, /^brief is empty/],
      [{}, /^brief is required/],
      [{ brief: "x".repeat(32_001) }, /the limit is 32,000/],
    ] as const) {
      const result = await callTool(desk, TRY_CHECKS_NAME, args);
      expect(result.isError).toBe(true);
      expect(read(result).error).toMatch(said);
    }
    expect(seen).toHaveLength(0);
  });

  it("passes on the desk's reason for a brief it cannot try, and says when the desk has no trials", async () => {
    const error = "brief has no checks: a block fenced as python checks or javascript checks, with code in it.";
    await expect(deskWith(() => Response.json({ error }, { status: 400 })).desk.tryChecks("Write a haiku.")).rejects.toThrow(error);
    await expect(deskWith(() => new Response("Cannot POST /checks/trial", { status: 404 })).desk.tryChecks(brief)).rejects.toThrow(
      "The desk at https://brain.testnet.usebrainchain.com does not run checks before a task is paid for. The task can still be posted, and its checks run on the delivered work.",
    );
  });

  it("never reads a trial that did not run as a result", async () => {
    const busy = "Another brief's checks are being tried. Try again in a few seconds.";
    for (const [answer, error, seconds] of [
      [() => Response.json({ error: busy }, { status: 503, headers: { "retry-after": "15" } }), busy, 15],
      [() => Response.json({ error: "Too many requests. Try again in a minute." }, { status: 429 }), "Too many requests. Try again in a minute.", 60],
      [() => new Response("<html>bad gateway</html>", { status: 502 }), "The desk answered 502.", 60],
      [() => Promise.reject(new TypeError("fetch failed")), "The desk did not answer the trial (fetch failed).", 60],
      [() => new Response("<html></html>"), "The desk's reply could not be read.", 60],
      [() => Response.json({ ...trial, checks: [] }), "The desk's reply could not be read.", 60],
      [() => Response.json({ ...trial, checks: [null] }), "The desk's reply could not be read.", 60],
      [() => Response.json({ ...trial, checks: [PASSED, { outcome: "failed" }] }), "The desk's reply could not be read.", 60],
      [() => new Response(`"${"x".repeat(BODY_LIMIT)}"`), "The desk's reply could not be read.", 60],
    ] as const) {
      expect(await deskWith(answer).desk.tryChecks(brief)).toEqual({
        tried: false,
        error,
        next: "Nothing was learned about the checks. Try again after retryAfterSeconds, or post the task without a trial.",
        retryAfterSeconds: seconds,
      });
    }
  });

  it("gives up by its deadline, whether the desk is silent or stalls its body, and at once when the call is cancelled", async () => {
    const silent = (request: Request) => new Promise<Response>((_, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason as Error)));
    const stalled = () => new Response(new ReadableStream({ start() {} }));
    for (const answer of [silent, stalled]) {
      const started = Date.now();
      expect(await deskWith(answer, 100).desk.tryChecks(brief)).toMatchObject({ tried: false, retryAfterSeconds: 60 });
      expect(Date.now() - started).toBeLessThan(2_000);
    }
    const call = new AbortController();
    const pending = deskWith(silent).desk.tryChecks(brief, undefined, call.signal);
    call.abort();
    expect(await pending).toMatchObject({ tried: false });
  });
});

describe("what a trial means", () => {
  it("tells checks that stop nothing from checks that stop too much", () => {
    expect(trialGuidance([PASSED, PASSED])).toBe("An answer with no work in it passes every check in this brief, so the checks would stop no work that runs. Rewrite them before you post the task.");
    expect(trialGuidance([PASSED, PASSED, STOPPED])).toMatch(/^Checks blocks 1 and 2 let /);
    expect(trialGuidance([PASSED, PASSED, PASSED, STOPPED])).toMatch(/^Checks blocks 1, 2 and 3 let /);
    expect(trialGuidance([STOPPED])).toBe("Every checks block stops an answer with no work in it. A check can do that and still miss bad work, so also send answers you know are wrong in wrongAnswers.");
    expect(trialGuidance([STOPPED], true)).toBe("Every checks block stops an answer with no work in it.");
    expect(trialGuidance([STOPPED, { passes: false, outcome: "failed", exception: "SyntaxError" }])).toBe("Checks block 2 stopped with a SyntaxError, which usually means the checks do not parse and would refuse correct work too.");
    expect(trialGuidance([{ passes: false, outcome: "timed out" }])).toBe("Checks block 1 ran out of time on an answer with no work in it, and may do so on correct work too.");
  });
});

describe("what the checks did with wrong answers", () => {
  const wrong = { passes: false, outcome: "failed", exception: "AssertionError" };

  it("tells an answer that was caught from one that broke before it was tested", () => {
    expect(wrongGuidance([wrong, wrong], 2)).toBe("The checks let none of your wrong answers through.");
    expect(wrongGuidance([PASSED, wrong, PASSED], 3)).toMatch(/^Wrong answers 1 and 3 got through every check\./);
    expect(wrongGuidance([wrong, STOPPED], 2)).toBe(
      "The checks let none of your wrong answers through. Wrong answer 2 stopped with an error that code raises when it cannot run, so what is wrong there may not have been tested. Make sure it defines what the checks call.",
    );
    expect(wrongGuidance([{ passes: false, outcome: "timed out" }], 1)).toMatch(/Wrong answer 1 ran out of time/);
  });
});

describe("the tool in a server", () => {
  it("runs without a key, is named by the tool that pays, and stays off the hosted server", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const fetchImpl = (async () => Response.json(trial)) as unknown as typeof fetch;
    await createServer({ BRAINCHAIN_NETWORK: "testnet" }, "0.0.0-test", { log: () => {}, fetch: fetchImpl }).connect(serverSide);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    const named = (name: string) => tools.find((tool) => tool.name === name)!;
    expect(named(TRY_CHECKS_NAME).annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
    expect(named(POST_TASK_NAME).description).toContain(`send the brief to ${TRY_CHECKS_NAME}`);
    expect(read((await client.callTool({ name: TRY_CHECKS_NAME, arguments: { brief } })) as Awaited<ReturnType<typeof callTool>>)).toMatchObject({ tried: true, passes: false });
    expect(HOSTED_TOOLS.has(TRY_CHECKS_NAME)).toBe(false);
  });
});
