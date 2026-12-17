import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { guardProcess } from "./cli.js";
import { redactor } from "./rpc.js";

const KEY = "k3yInThePath0123456789";
const QUERY = "qu3rySecret7788";
const RPC = `https://rpc.example.com/${KEY}?apikey=${QUERY}`;
const SECOND_KEY = "s3condKey0123456789";
const RPCS = `${RPC}, https://rpc2.example.com/v1/${SECOND_KEY}, https://rpc.mainnet.chain.robinhood.com`;

describe("the last resort", () => {
  it("logs a rejection nothing waited for in one line, without the node's key, and keeps going", () => {
    const target = Object.assign(new EventEmitter(), { exit: (code: number) => void exits.push(code) });
    const exits: number[] = [];
    const said: string[] = [];
    guardProcess((line) => said.push(redactor([new URL(RPC)])(line)), target as unknown as Pick<NodeJS.Process, "on" | "exit">);
    const refused = Object.assign(new Error(`HTTP request failed.\n\nURL: ${RPC}\nRequest body: {"method":"eth_blockNumber"}`), { shortMessage: "HTTP request failed.", details: "rpc.example.com answered 429", url: RPC });
    target.emit("unhandledRejection", refused);
    expect(exits).toEqual([]);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^A read failed with nothing waiting for it; the watcher goes on\. HTTP request failed\./);
    expect(said[0]).not.toContain("\n");
    target.emit("uncaughtException", new TypeError(`state half written at ${RPC}`));
    expect(exits).toEqual([1]);
    expect(said[1]).toMatch(/^Stopping on an error nothing caught: state half written at /);
    expect(said.join(" ")).not.toMatch(new RegExp(`${KEY}|${QUERY}`));
  });
});

/** The watcher built from this checkout into a folder of its own, run with every fetch answered by a stand-in. */
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
let built: string;

// Every Robinhood Chain endpoint refuses in the way the case names; every other host answers 503. Errors carry the
// address they were sent to, as viem's do, so a log line that repeats one shows up.
const RUNNER = `
const refusal = process.env.STUB_REFUSAL;
const chain = new Set(["rpc.example.com", "rpc2.example.com", "rpc.mainnet.chain.robinhood.com"]);
globalThis.fetch = async (input) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (!chain.has(url.host)) return new Response("unavailable", { status: 503 });
  if (refusal === "network") throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED " + url.href) });
  if (refusal === "timeout") throw new DOMException("The operation was aborted due to timeout " + url.href, "TimeoutError");
  return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "refused at " + url.href } }, { status: Number(refusal) });
};
const { runWatch } = await import("./watch/cli.js");
await runWatch(process.argv.slice(2), process.env, "test");
`;

beforeAll(() => {
  // Inside node_modules, so the build finds the checkout's packages.
  built = mkdtempSync(join(root, "node_modules", ".watch-test-"));
  execFileSync(join(root, "node_modules", ".bin", "tsc"), ["-p", join(root, "tsconfig.json"), "--outDir", built], { stdio: "pipe" });
  writeFileSync(join(built, "runner.mjs"), RUNNER);
});

afterAll(() => {
  if (built) rmSync(built, { recursive: true, force: true });
});

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

/** Starts the watcher against endpoints that refuse with `refusal`, lets it run `ms`, and answers what it served and logged. */
async function refusedFor(refusal: string, ms: number) {
  const state = mkdtempSync(join(tmpdir(), "watch-refused-"));
  const port = await freePort();
  const child = spawn(process.execPath, [join(built, "runner.mjs"), "--state", state, "--serve", `127.0.0.1:${port}`], {
    env: { PATH: process.env.PATH, HOME: state, BRAINCHAIN_WATCH_RPC: RPCS, GITHUB_CLIENT_ID: "Ov23liTestClient01", STUB_REFUSAL: refusal },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  child.stderr.on("data", (chunk: Buffer) => (log += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  try {
    const started = Date.now();
    while (!log.includes("Serving the events")) {
      if (child.exitCode !== null || Date.now() - started > 15_000) throw new Error(`The watcher did not start:\n${log}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await new Promise((resolve) => setTimeout(resolve, ms));
    const running = child.exitCode === null;
    const answers = running ? await Promise.all(["/health", "/claims"].map(async (path) => (await fetch(`http://127.0.0.1:${port}${path}`)).status)) : [];
    child.kill("SIGTERM");
    return { running, answers, code: await exited, log };
  } finally {
    child.kill("SIGKILL");
    rmSync(state, { recursive: true, force: true });
  }
}

describe("a watcher whose RPC endpoints all refuse", () => {
  for (const refusal of ["403", "429", "503", "network", "timeout"]) {
    it.concurrent(`keeps serving /health and /claims when they answer ${refusal}, and logs no more of an RPC than its host`, async () => {
      const { running, answers, code, log } = await refusedFor(refusal, 6_000);
      expect(running, log).toBe(true);
      expect(answers).toEqual([200, 200]);
      expect(code, log).toBe(0);
      // Each path caught its own failure: the last resort had nothing to catch.
      expect(log).not.toContain("nothing waiting for it");
      expect(log).toContain("pool index: the chain's newest block could not be read");
      expect(log).toContain("Robinhood Chain is read through rpc.example.com, rpc2.example.com from BRAINCHAIN_WATCH_RPC");
      for (const secret of [KEY, QUERY, SECOND_KEY]) expect(log).not.toContain(secret);
    }, 40_000);
  }
});
