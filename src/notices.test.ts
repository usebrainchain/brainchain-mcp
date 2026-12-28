import { readFileSync } from "node:fs";

import { encodeFunctionResult, keccak256, parseAbi, recoverMessageAddress, toBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import { resolveConfig } from "./config.js";
import { CHECK_NOTICE_NAME, CHECK_NOTICE_TOOL, checkNotice, MAX_NOTICE_BODY, MAX_NOTICE_URL, noticeMessage, SET_NOTICES_NAME, setNoticesTool } from "./notices.js";
import { createDesk, noticesMessage } from "./payments.js";
import { deskFor } from "./server.js";
import { callTool, type Desk } from "./tools.js";

// Anvil's second and third default accounts: public test keys that hold nothing anywhere.
const signer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const brain = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const config = resolveConfig({ BRAINCHAIN_NETWORK: "testnet" });
const order = `0x${"ab".repeat(32)}`;
const url = "https://agent.example/brainchain?key=k1";
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

const json = (status: number, body: unknown, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, headers });
const desk = (fetchImpl: typeof fetch) => createDesk({ config, signer, approveCommand: "approve-it", fetch: fetchImpl });
const said = (result: Awaited<ReturnType<typeof callTool>>) => JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;

describe("leaving an address for an order's notices", () => {
  const kept = { order, url, signer: brain.address, status: `/x402/tasks/${order}` };

  it("signs the address for one order and sends it once, paying nothing", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => json(200, kept));
    const d = desk(fetchImpl);
    expect(await d.setNotices(order, url)).toEqual({ order, url, signer: brain.address, next: expect.stringContaining("Check each notice with brainchain_check_notice") });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [to, init] = fetchImpl.mock.calls[0]!;
    expect(to).toBe(`${config.desk}/x402/tasks/${order}/notices`);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    const sent = JSON.parse(init!.body as string) as { url: string; signature: Hex };
    expect(sent.url).toBe(url);
    const message = `BrainChain notices v1\nchain 274630\norder ${order}\nroute POST /x402/tasks/${order}/notices\nhash ${keccak256(toBytes(url))}`;
    expect(noticesMessage(config.brainchainId, `0x${"AB".repeat(32)}`, url)).toBe(message);
    expect(await recoverMessageAddress({ message, signature: sent.signature })).toBe(signer.address);
    expect(d.spent()).toBe(0n);
  });

  it("stops the notices with an empty address", async () => {
    const reply = await desk(async () => json(200, { ...kept, url: "" })).setNotices(order, "");
    expect(reply).toEqual({ order, url: "", next: expect.stringMatching(/^Stopped\./) });
  });

  it("says to send it again when BrainChain did not confirm it, without repeating the address", async () => {
    for (const answer of [
      async () => Promise.reject(new TypeError("fetch failed")),
      async () => json(503, { error: "Try again." }),
      async () => new Response("<html>", { status: 200 }),
      async () => json(200, { ...kept, url: "https://other.example" }),
    ]) {
      const reply = await desk(answer as typeof fetch).setNotices(order, url);
      expect(reply).toEqual({ order, error: expect.stringContaining("Send it again after retryAfterSeconds"), retryAfterSeconds: 30 });
    }
    expect(await desk(async () => json(429, { error: "Too many" }, { "retry-after": "7" })).setNotices(order, url)).toMatchObject({ retryAfterSeconds: 7 });
  });

  it("passes on why BrainChain refused, and says when it sends no notices at all", async () => {
    for (const [status, error] of [
      [400, "url must name a public host."],
      [403, "The signature is not the paying wallet's."],
      [404, "No order with that id."],
      [410, "This order's data was deleted."],
    ] as const) {
      await expect(desk(async () => json(status, { error })).setNotices(order, url)).rejects.toThrow(error);
    }
    for (const none of [() => json(404, { error: "Not found." }), () => new Response("Cannot POST", { status: 404 })]) {
      await expect(desk(async () => none()).setNotices(order, url)).rejects.toThrow("does not send notices on this network yet");
    }
  });
});

describe("checking a notice", () => {
  const notice = { order, state: "graded", accepted: true, taskId: "312", board: config.brainchain.board, at: "2026-12-28T17:20:00.000Z", status: `${config.desk}/x402/tasks/${order}` };
  const body = JSON.stringify(notice);
  const calls: { url: string; to: string }[] = [];
  const chain = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const { id, params } = (await request.json()) as { id: number; params: [{ to: string }] };
    calls.push({ url: request.url, to: params[0].to });
    return json(200, { jsonrpc: "2.0", id, result: encodeFunctionResult({ abi: parseAbi(["function brain() view returns (address)"]), functionName: "brain", result: brain.address }) }, { "content-type": "application/json" });
  }) as typeof fetch;
  const signed = (text: string, by = brain, chainId = 274630) => by.signMessage({ message: `BrainChain notice v1\nchain ${chainId}\nhash ${keccak256(toBytes(text))}` });

  it("takes one signed by the key BrainChain's DecisionLog names, and points at the order", async () => {
    calls.length = 0;
    const { status: _status, ...shown } = notice;
    expect(await checkNotice(config, body, await signed(body), chain)).toEqual({ valid: true, signer: brain.address, ...shown, next: expect.stringMatching(/^BrainChain graded the work\..*read the order with brainchain_get_task before acting on it\.$/) });
    expect(calls).toEqual([{ url: `${config.brainchain.rpc}/`, to: config.brainchain.decisionLog }]);
    expect(noticeMessage(274630, body)).toBe(`BrainChain notice v1\nchain 274630\nhash ${keccak256(toBytes(body))}`);
  });

  it("is checked on the network the server is set to", async () => {
    calls.length = 0;
    const { checkNotice: check } = deskFor({ BRAINCHAIN_NETWORK: "testnet" }, "0.0.0-test", chain);
    expect(await check(body, await signed(body))).toMatchObject({ valid: true });
    expect(calls[0]!.url).toBe(`${config.brainchain.rpc}/`);
  });

  it("explains every state, and leaves out what a notice does not say", async () => {
    for (const [state, start] of [["ruled", "BrainChain ruled on a dispute."], ["paid", "The model was paid."], ["refunded", "The payment was refunded."]]) {
      const text = JSON.stringify({ order, state, at: notice.at, status: notice.status });
      expect(await checkNotice(config, text, await signed(text), chain)).toEqual({ valid: true, signer: brain.address, order, state, at: notice.at, next: expect.stringContaining(start!) });
    }
  });

  it("refuses another key, another network, a changed body and a signature that is none", async () => {
    const real = await signed(body);
    for (const [text, signature] of [
      [body, await signed(body, signer)],
      [body, await signed(body, brain, 274663)],
      [body.replace("true", "false"), real],
      [JSON.stringify(notice, null, 2), real],
      [`${body}\n`, real],
    ] as const) {
      expect(await checkNotice(config, text, signature, chain)).toEqual({ valid: false, reason: expect.stringContaining("did not sign this body") });
    }
    expect(await checkNotice(config, body, `0x${"ff".repeat(65)}`, chain)).toEqual({ valid: false, reason: expect.stringContaining("cannot be read") });
  });

  it("refuses a signed body that is not a notice", async () => {
    for (const text of ["[]", "null", "not json", JSON.stringify({ ...notice, state: "constructor" }), JSON.stringify({ ...notice, state: "open" }), JSON.stringify({ ...notice, order: "0x12" }), JSON.stringify({ ...notice, at: 5 })]) {
      expect(await checkNotice(config, text, await signed(text), chain), text).toEqual({ valid: false, reason: "BrainChain signed this body, but it is not an order's notice." });
    }
  });

  it("never calls a notice false because the chain could not be read", async () => {
    const down = (async () => new Response("", { status: 400 })) as typeof fetch;
    await expect(checkNotice(config, body, await signed(body), down)).rejects.toThrow("so the notice is not checked");
  });
});

describe("the notice tools", () => {
  const sent: string[][] = [];
  const recording = { setNotices: async (...args: [string, string]) => (sent.push(args), { ok: true }) } as unknown as Desk;
  const checked: string[][] = [];
  const check = (input: Record<string, unknown>) => callTool(recording, CHECK_NOTICE_NAME, input, undefined, undefined, undefined, { checkNotice: async (...args) => (checked.push(args), { valid: false, reason: "no" }) });
  const signature = `0x${"1b".repeat(65)}`;

  it("send a trimmed address for a lowercase order, or an empty one", async () => {
    for (const given of [` ${url}\n`, ""]) expect(said(await callTool(recording, SET_NOTICES_NAME, { order: `0x${"AB".repeat(32)}`, url: given }))).toEqual({ ok: true });
    expect(sent.splice(0)).toEqual([[order, url], [order, ""]]);
  });

  it("refuse what BrainChain could never take, before anything is signed", async () => {
    for (const [input, error] of [
      [{ order: "0x12", url }, "order must be the 0x-prefixed"],
      [{ order }, "url must be the https address"],
      [{ order, url: "http://agent.example" }, "url must be an https address"],
      [{ order, url: "agent.example" }, "url must be an https address"],
      [{ order, url: `https://a.example/${"a".repeat(MAX_NOTICE_URL)}` }, "longer than 2,048"],
      [{ order, url, token: "x" }, "Unknown field: token"],
    ] as const) {
      const result = await callTool(recording, SET_NOTICES_NAME, input);
      expect(result.isError).toBe(true);
      expect(said(result).error).toContain(error);
    }
    expect(sent).toEqual([]);
  });

  it("check the body as it arrived, spaces and all", async () => {
    expect(said(await check({ body: " {}\n", signature: ` ${signature} ` }))).toEqual({ valid: false, reason: "no" });
    expect(checked.splice(0)).toEqual([[" {}\n", signature]]);
    for (const [input, error] of [
      [{ signature }, "body must be"],
      [{ body: "", signature }, "body must be"],
      [{ body: "a".repeat(MAX_NOTICE_BODY + 1), signature }, "never over 10,000"],
      [{ body: "{}", signature: "0x12" }, "signature must be"],
      [{ body: "{}" }, "signature is required"],
      [{ body: "{}", signature, order }, "Unknown field: order"],
    ] as const) {
      const result = await check(input);
      expect(result.isError).toBe(true);
      expect(said(result).error).toContain(error);
    }
    expect(checked).toEqual([]);
  });

  it("need the key to leave an address and none to check a notice", () => {
    const { refused, setNoticesTool: tool } = deskFor({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_PAYER_KEY: "0x12" }, "0.0.0-test");
    expect(refused.get(SET_NOTICES_NAME)).toContain("BRAINCHAIN_PAYER_KEY must be 64 hex characters");
    expect(tool.description).toMatch(/^Invalid setting: /);
    expect(refused.has(CHECK_NOTICE_NAME)).toBe(false);
    expect(deskFor({ BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_MAX_PRICE_UNITS: "x" }, "0.0.0-test").refused.has(SET_NOTICES_NAME)).toBe(false);
  });

  it("say what each does to the outside world", () => {
    expect(setNoticesTool().annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    expect(CHECK_NOTICE_TOOL.annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
  });

  it("have a receiver in the README that names mainnet's chain and contract", () => {
    const { brainchain } = resolveConfig({});
    const sample = readme.split("## Be told when a task is decided")[1]!.split("```js\n")[1]!.split("```")[0]!;
    for (const part of [brainchain.rpc, brainchain.decisionLog, `chain ${brainchain.chainId}\\n`, "BrainChain notice v1"]) expect(sample).toContain(part);
  });
});
