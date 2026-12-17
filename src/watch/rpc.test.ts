import { describe, expect, it } from "vitest";

import { Requests } from "./http.js";
import { chainReader, PIECES_AT_ONCE, privateReader, redactor, rpcSetting, splitting } from "./rpc.js";
import { describe as described } from "./watcher.js";

describe("the RPC setting", () => {
  it("takes https, or http on this machine, since it can hold a key, and never repeats the value", () => {
    expect(rpcSetting(" https://rh.example.com/key12345 ").map(({ host }) => host)).toEqual(["rh.example.com"]);
    expect(rpcSetting("http://127.0.0.1:8545")[0]!.port).toBe("8545");
    expect(rpcSetting(undefined)).toEqual([]);
    expect(rpcSetting(" , ")).toEqual([]);
    for (const value of ["http://rh.example.com/key12345", "ftp://rh.example.com", "rh.example.com/key12345", "https://ok.example.com, http://rh.example.com/key12345"]) {
      const error = (() => {
        try {
          rpcSetting(value);
        } catch (thrown) {
          return (thrown as Error).message;
        }
      })();
      expect(error, value).toMatch(/^BRAINCHAIN_WATCH_RPC must be an https URL/);
      expect(error).not.toContain("key12345");
    }
  });

  it("takes several, separated by commas, in order, and drops the public endpoint and repeats, which come last anyway", () => {
    const urls = rpcSetting("https://robinhood.api.pocket.network, https://rh.example.com/key12345 ,https://rpc.mainnet.chain.robinhood.com,https://robinhood.api.pocket.network");
    expect(urls.map(({ href }) => href)).toEqual(["https://robinhood.api.pocket.network/", "https://rh.example.com/key12345"]);
    expect(rpcSetting("https://rpc.mainnet.chain.robinhood.com")).toEqual([]);
  });
});

describe("the redactor", () => {
  it("cuts a node's address down to its host in every form, and takes out its key wherever it stands alone", () => {
    const redact = redactor([new URL("https://user:pa55word99@rh.example.com:8443/abcdef123456?apikey=zz99xx88yy"), new URL("https://robinhood.api.pocket.network")]);
    for (const [text, expected] of [
      ["URL: https://rh.example.com:8443/abcdef123456 failed", "URL: rh.example.com:8443 failed"],
      ["at https://user:pa55word99@rh.example.com:8443/abcdef123456?apikey=zz99xx88yy.", "at rh.example.com:8443"],
      ["rh.example.com answered 429", "rh.example.com answered 429"],
      ["through rh.example.com, robinhood.api.pocket.network", "through rh.example.com, robinhood.api.pocket.network"],
      ["RH.EXAMPLE.COM/abcdef123456 down", "rh.example.com down"],
      ['{"url":"https://rh.example.com/abcdef123456?apikey=zz99xx88yy"}', '{"url":"rh.example.com"}'],
      ["key abcdef123456 or zz99xx88yy or pa55word99 alone", "key [redacted] or [redacted] or [redacted] alone"],
      ["URL: https://robinhood.api.pocket.network/ and https://rpc.mainnet.chain.robinhood.com/", "URL: robinhood.api.pocket.network and https://rpc.mainnet.chain.robinhood.com/"],
    ])
      expect(redact(text!), text).toBe(expected);
    expect(redactor([])("https://rh.example.com/x")).toBe("https://rh.example.com/x");
  });

  it("leaves nothing of the key in a viem error as the watcher logs it, whole or as one line", async () => {
    const rpc = new URL("https://rh.example.com/abcdef123456?apikey=zz99xx88yy");
    const reader = privateReader((async () => new Response("quota spent", { status: 403 })) as typeof fetch, [rpc]);
    const error = await reader.getBlockNumber().catch((thrown: unknown) => thrown as Error & { url: string });
    expect(error.message).toContain("abcdef123456");
    const redact = redactor([rpc]);
    for (const text of [error.message, String(error.stack), JSON.stringify({ url: error.url }), described(error)]) {
      expect(redact(text)).not.toMatch(/abcdef123456|zz99xx88yy/);
    }
    expect(redact(error.message)).toContain("URL: rh.example.com");
  });
});

describe("the chain reader", () => {
  it("tries each RPC in order, each held back on its own after a refusal, and then the public endpoint", async () => {
    const hosts: string[] = [];
    let now = 1_000_000;
    const answers: Record<string, number> = { "first.example.com": 403, "second.example.com": 429 };
    const requests = new Requests({
      clock: () => now,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const host = new URL(String(input)).host;
        hosts.push(host);
        const { id } = JSON.parse(init!.body as string) as { id: number };
        if (answers[host]) return new Response("refused", { status: answers[host] });
        return Response.json({ jsonrpc: "2.0", id, result: "0x2a" });
      }) as typeof fetch,
    });
    const reader = chainReader(requests, rpcSetting("https://first.example.com/k1, https://second.example.com/k2"));
    expect(await reader.getBlockNumber()).toBe(42n);
    // One request each: a refused host is held back, so the transport's own retries never reach it again.
    expect(hosts).toEqual(["first.example.com", "second.example.com", "rpc.mainnet.chain.robinhood.com"]);
    expect(Object.keys(requests.waiting())).toEqual(["first.example.com", "second.example.com"]);
    // Once the first's wait is over it is tried first again, while the second is still held back.
    hosts.length = 0;
    delete answers["first.example.com"];
    now += 61_000;
    expect(await reader.getBlockNumber({ cacheTime: 0 })).toBe(42n);
    expect(hosts).toEqual(["first.example.com"]);
  }, 20_000);
});

describe("a log search on the private endpoint", () => {
  const RPC = "https://rh.example.com/key";
  const search = (from: number, to: number) => JSON.stringify({ jsonrpc: "2.0", id: 7, method: "eth_getLogs", params: [{ address: "0xabc", fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }] });
  function endpoint(logsPerPiece = 2, refuseAt?: number) {
    const asked: [number, number][] = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const { id, params } = JSON.parse(init!.body as string) as { id: number; params: [{ fromBlock: string; toBlock: string }] };
      const range: [number, number] = [Number(params[0].fromBlock), Number(params[0].toBlock)];
      asked.push(range);
      if (range[1] - range[0] + 1 > 10_000) return Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "Block range limit exceeded." } });
      if (refuseAt !== undefined && range[0] === refuseAt) return new Response("busy", { status: 429 });
      return Response.json({ jsonrpc: "2.0", id, result: Array.from({ length: logsPerPiece }, (_, i) => ({ blockNumber: `0x${(range[0] + i).toString(16)}` })) });
    }) as typeof fetch;
    return { asked, fetchImpl };
  }

  it("is sent in pieces of 10,000 blocks and answered as one, up to 200,000 blocks", async () => {
    const { asked, fetchImpl } = endpoint();
    const answer = (await (await splitting(fetchImpl)(RPC, { method: "POST", body: search(100_000, 129_999) })).json()) as { id: number; result: unknown[] };
    expect([answer.id, answer.result.length]).toEqual([7, 6]);
    expect(asked).toEqual([[100_000, 109_999], [110_000, 119_999], [120_000, 129_999]]);
  });

  it("has a few pieces in flight at once and joins them in block order, whichever answers first", async () => {
    let inFlight = 0;
    let most = 0;
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const { id, params } = JSON.parse(init!.body as string) as { id: number; params: [{ fromBlock: string }] };
      const from = Number(params[0].fromBlock);
      inFlight++;
      most = Math.max(most, inFlight);
      // Later pieces answer sooner, so order comes only from where each piece is put.
      await new Promise((resolve) => setTimeout(resolve, 30 - (from / 10_000) * 2));
      inFlight--;
      return Response.json({ jsonrpc: "2.0", id, result: [{ blockNumber: `0x${from.toString(16)}` }] });
    }) as typeof fetch;
    const answer = (await (await splitting(fetchImpl)(RPC, { method: "POST", body: search(0, 99_999) })).json()) as { result: { blockNumber: string }[] };
    expect(answer.result.map(({ blockNumber }) => Number(blockNumber))).toEqual(Array.from({ length: 10 }, (_, i) => i * 10_000));
    expect(most).toBe(PIECES_AT_ONCE);
  });

  it("passes a short search, a long one and anything else through as it is, for the fallback to take", async () => {
    const { asked, fetchImpl } = endpoint();
    await splitting(fetchImpl)(RPC, { method: "POST", body: search(0, 9_999) });
    const long = (await (await splitting(fetchImpl)(RPC, { method: "POST", body: search(0, 9_999_999) })).json()) as { error?: unknown };
    expect(long.error).toBeDefined();
    expect(asked).toEqual([[0, 9_999], [0, 9_999_999]]);
  });

  it("answers as the public endpoint does when the pieces hold too many logs, and fails whole when a piece fails", async () => {
    const full = (await (await splitting(endpoint(6_000).fetchImpl)(RPC, { method: "POST", body: search(0, 19_999) })).json()) as { error: { message: string } };
    expect(full.error.message).toBe("logs matched by query exceeds limit of 10000");
    expect((await splitting(endpoint(1, 10_000).fetchImpl)(RPC, { method: "POST", body: search(0, 19_999) })).status).toBe(429);
  });
});
