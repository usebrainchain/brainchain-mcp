import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encodeAbiParameters } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import { resolveConfig } from "./config.js";
import { CHECK_PAYEE_NAME, offersIn, ownDesk, parseRecord, payeeCheck, payeeGuard, payeeOf, PayeeUsageError, recordNames, recordsFor, runPayee, type Payee, type ReadTxt } from "./payee.js";
import { canonicalStringify, createDesk } from "./payments.js";
import { wire } from "./server.js";

// Anvil's public test keys, which hold nothing anywhere.
const brain = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const payer = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");

const config = resolveConfig({});
const OURS = config.payTo;
const STRANGER = "0x1111111111111111111111111111111111111111";
const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SOL = "3dE26QRuereRQWFd8ZTKcoAmNVPxdzJyPUsgarYScCrL";
const BASE = "eip155:8453";
const RH = "eip155:4663";
const PAYEES: Payee[] = [{ network: RH, payTo: OURS }, { network: BASE, payTo: OURS }, { network: SOLANA, payTo: SOL }];
const RECORDS = [`v=x402payto1; a=${OURS}; c=${RH}`, `v=x402payto1; a=${OURS}; c=${BASE}`, `v=x402payto1; a=${SOL}; n=solana; c=${SOLANA}`];
const NOW = Date.parse("2027-01-01T08:00:00Z");
const [HOST_RECORD, ZONE_RECORD] = recordNames("mainnet") as [string, string];

const failing = (code: string) => Object.assign(new Error(`queryTxt ${code}`), { code });
const offer = (network: string, payTo: string) => ({ scheme: "exact", network, payTo, amount: "1000000", asset: network === BASE ? config.asset : "x", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } });
const requestFor = (...offers: Payee[]) => Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: `${config.desk}/x402/tasks` }, accepts: offers.map(({ network, payTo }) => offer(network, payTo)) })).toString("base64");

interface World {
  records?: Record<string, string[] | string[][] | Error>;
  payees?: unknown;
  signer?: typeof brain;
  manifest?: Record<string, unknown>;
  tamper?: (reply: { manifest: unknown; signed: string; signature: string }) => unknown;
  listStatus?: number;
  request?: string | null;
}

function world(given: World = {}) {
  const state = { records: { [HOST_RECORD]: RECORDS } as World["records"], payees: PAYEES as unknown, signer: brain, request: requestFor(...PAYEES) as string | null, ...given, now: NOW, names: [] as string[], asked: [] as string[], paid: 0 };
  const readTxt: ReadTxt = async (name) => {
    state.names.push(name);
    const found = state.records![name];
    if (found === undefined) throw failing("ENODATA");
    if (found instanceof Error) throw found;
    return found.map((one) => (Array.isArray(one) ? one : [one]));
  };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    state.asked.push(request.url);
    if (request.url.endsWith("/network.json")) {
      expect(init?.redirect).toBe("error");
      const manifest = { chainId: 274663, issuedAt: new Date(state.now).toISOString(), payees: state.payees, ...state.manifest };
      const signed = `BrainChain network manifest\n${canonicalStringify(manifest)}`;
      const reply = { manifest, signed, signature: await state.signer.signMessage({ message: signed }) };
      return Response.json(state.tamper ? state.tamper(reply) : reply, { status: state.listStatus ?? 200 });
    }
    if (request.url.startsWith(config.desk)) {
      if (request.headers.get("payment-signature")) {
        state.paid++;
        return Response.json({ order: `0x${"ab".repeat(32)}` }, { status: 202 });
      }
      return new Response("{}", { status: 402, headers: state.request ? { "payment-required": state.request } : {} });
    }
    const { id, method, params } = JSON.parse(await request.text());
    expect(method).toBe("eth_call");
    expect(params[0].to.toLowerCase()).toBe("0x664c6b5fd144b3f6faeaf3a8e61187382dcf6193");
    return Response.json({ jsonrpc: "2.0", id, result: encodeAbiParameters([{ type: "address" }], [brain.address]) });
  }) as typeof fetch;
  return { state, readTxt, fetchImpl, reader: payeeCheck(config, fetchImpl, readTxt, () => state.now) };
}
const base = (payTo: string): Payee[] => [{ network: BASE, payTo }];

describe("a payment record", () => {
  it("names a wallet, and its network or family", () => {
    expect(parseRecord(`v=x402payto1; a=${OURS}`)).toEqual({ payTo: OURS, family: "eip155" });
    expect(parseRecord(` V = x402payto1 ;A= ${OURS};c=${BASE};d=2027-01-01;s=0x62 `)).toEqual({ payTo: OURS, network: BASE, family: "eip155" });
    expect(parseRecord(`v=x402payto1; a=${SOL}; n=solana`)).toEqual({ payTo: SOL, family: "solana" });
    expect(parseRecord(`v=x402payto1; a=${SOL}`)).toEqual({ payTo: SOL });
  });

  it("is left alone when it is for something else, and refused when it cannot be read", () => {
    for (const other of ["", "v=spf1 -all", `v=x402payto2; a=${OURS}`, `a=${OURS}`]) expect(parseRecord(other)).toBeUndefined();
    for (const broken of ["v=x402payto1", "v=x402payto1; a=0x12", `v=x402payto1; a=${OURS}; c=base`, `v=x402payto1; a=${OURS}; n=E`, `v=x402payto1; a=${SOL}; n=eip155`, `v=x402payto1; a=${SOL}; c=${BASE}`, `v=x402payto1; a=${OURS}; n=solana; c=${BASE}`, `v=x402payto1; a=${OURS}; a=${STRANGER}`])
      expect(parseRecord(broken), broken).toBe("malformed");
  });

  it("is looked for at the service's host and each parent, and no higher than BrainChain's domain", () => {
    expect(recordNames("mainnet")).toEqual(["_x402-payto.brain.usebrainchain.com", "_x402-payto.usebrainchain.com"]);
    expect(recordNames("testnet")).toEqual(["_x402-payto.brain.testnet.usebrainchain.com", "_x402-payto.testnet.usebrainchain.com", "_x402-payto.usebrainchain.com"]);
  });
});

describe("the offers in a payment request", () => {
  it("are read from the header or from JSON, each wallet once", () => {
    const header = requestFor(...PAYEES, { network: BASE, payTo: OURS.toLowerCase() });
    expect(offersIn(header)).toEqual(PAYEES);
    expect(offersIn(`PAYMENT-REQUIRED: ${header}`)).toEqual(PAYEES);
    expect(offersIn(Buffer.from(header, "base64").toString("utf8"))).toEqual(PAYEES);
  });

  it("are refused when they cannot be read", () => {
    for (const request of ["%%%", "{", "null", "bnVsbA=="]) expect(() => offersIn(request), request).toThrow(/could not be read|no way to pay/);
    expect(() => offersIn('{"accepts":[]}')).toThrow("no way to pay");
    expect(() => offersIn('{"accepts":[null]}')).toThrow("A network must look like");
    expect(() => offersIn(requestFor(...Array.from({ length: 21 }, () => PAYEES[0]!)))).toThrow("at most 20");
    expect(() => payeeOf(BASE, SOL)).toThrow("not an address on that network");
    expect(() => payeeOf(SOLANA, "a b")).toThrow("not an address on that network");
    expect(() => payeeOf("base", OURS)).toThrow("A network must look like");
  });
});

describe("checking a wallet", () => {
  it("matches when the domain and the signed list both name it, in any case", async () => {
    const { reader, state } = world();
    const found = await reader.compare([...PAYEES, { network: BASE, payTo: OURS.toLowerCase() }]);
    expect(found.answer).toBe("match");
    expect(found.checked.map(({ dns, signedList }) => [dns, signedList])).toEqual(Array(4).fill(["match", "match"]));
    expect(found.next).toContain("not the amount");
    expect(state.names.sort()).toEqual([HOST_RECORD, ZONE_RECORD].sort());
  });

  it("is a mismatch when either place names another", async () => {
    const swapped = await world().reader.compare(base(STRANGER));
    expect(swapped).toMatchObject({ answer: "mismatch", checked: [{ dns: "mismatch", signedList: "mismatch" }] });
    expect(swapped.next).toContain(`Do not pay ${STRANGER} on Base`);
    // A taken-over service can sign a list with its own wallet. The domain still disagrees.
    const taken = await world({ payees: base(STRANGER) }).reader.compare(base(STRANGER));
    expect(taken).toMatchObject({ answer: "mismatch", checked: [{ dns: "mismatch", signedList: "match" }] });
    expect(await world({ records: { [ZONE_RECORD]: [`v=x402payto1; a=${STRANGER}`] } }).reader.compare(base(OURS))).toMatchObject({ answer: "mismatch", checked: [{ dns: "mismatch", signedList: "match" }] });
    // Solana addresses differ by case alone.
    expect((await world().reader.compare([{ network: SOLANA, payTo: SOL.replace("RQ", "Rq") }])).answer).toBe("mismatch");
  });

  it("reads every record before it says so, in pieces or whole", async () => {
    const both = [`v=x402payto1; a=${STRANGER}`, [`v=x402payto1; a=${OURS.slice(0, 20)}`, OURS.slice(20)]] as string[][];
    expect((await world({ records: { [HOST_RECORD]: both.map((one) => (Array.isArray(one) ? one : [one])) } }).reader.compare(base(OURS))).answer).toBe("match");
  });

  it("takes a record for one network as silent about the others", async () => {
    const { reader } = world({ records: { [HOST_RECORD]: [RECORDS[0]!] } });
    const found = await reader.compare([...PAYEES, { network: "eip155:1", payTo: STRANGER }]);
    expect(found.checked.map(({ answer, dns, signedList }) => [answer, dns, signedList])).toEqual([
      ["match", "match", "match"],
      ["not published", "not published", "match"],
      ["not published", "not published", "match"],
      ["not published", "not published", "not published"],
    ]);
    expect(found.answer).toBe("not published");
    expect(found.next).toContain(`Do not pay ${STRANGER} on eip155:1`);
    expect(found.next).toContain("one source and not two");
  });

  it("takes a record with a family as silent about other families, and one with neither as speaking for all", async () => {
    const tagged = world({ records: { [HOST_RECORD]: [`v=x402payto1; a=${OURS}`, `v=x402payto1; a=${SOL}; n=solana`] } });
    expect((await tagged.reader.compare(PAYEES)).answer).toBe("match");
    const solana = world({ records: { [HOST_RECORD]: [`v=x402payto1; a=${SOL}; n=solana`] } });
    expect((await solana.reader.compare(base(OURS))).checked[0]!.dns).toBe("not published");
    const untagged = world({ records: { [HOST_RECORD]: [`v=x402payto1; a=${SOL}`] } });
    expect((await untagged.reader.compare([{ network: SOLANA, payTo: STRANGER.slice(2) }])).checked[0]!.dns).toBe("mismatch");
  });

  it("says a place was not read, rather than silent, when DNS gives no clean answer", async () => {
    for (const code of ["ESERVFAIL", "ETIMEOUT", "ECANCELLED", "EREFUSED"]) {
      const found = await world({ records: { [HOST_RECORD]: RECORDS, [ZONE_RECORD]: failing(code) } }).reader.compare(base(STRANGER));
      expect(found).toMatchObject({ answer: "mismatch", checked: [{ dns: "not read", signedList: "mismatch" }], problems: [expect.stringContaining(code)] });
    }
    for (const code of ["ENODATA", "ENOTFOUND"]) expect((await world({ records: { [HOST_RECORD]: failing(code) } }).reader.compare(base(OURS))).checked[0]!.dns).toBe("not published");
    const typo = await world({ records: { [HOST_RECORD]: [...RECORDS, "v=x402payto1; a=0x12"] } }).reader.compare(base(OURS));
    expect(typo).toMatchObject({ answer: "not read", checked: [{ dns: "not read", signedList: "match" }] });
    expect(typo.next).toContain("not a full check");
  });

  it("uses the list only when the key on BrainChain's chain signed it, for this network, today", async () => {
    const day = 24 * 3_600_000;
    const worlds: [World, string][] = [
      [{ signer: payer }, "not signed with the key"],
      [{ tamper: (reply) => ({ ...reply, signed: reply.signed.replace(OURS, STRANGER) }) }, "not signed with the key"],
      [{ tamper: (reply) => ({ ...reply, signature: "0x12" }) }, "not signed with the key"],
      [{ tamper: () => ({}) }, "answered 200 without one"],
      [{ tamper: (reply) => ({ ...reply, signed: reply.signed.slice(1) }) }, "answered 200 without one"],
      [{ listStatus: 503 }, "answered 503"],
      [{ manifest: { chainId: 274630 } }, "another network"],
      [{ manifest: { issuedAt: new Date(NOW - day - 1).toISOString() } }, "within a day"],
      [{ manifest: { issuedAt: new Date(NOW + day + 1).toISOString() } }, "within a day"],
      [{ manifest: { issuedAt: "soon" } }, "within a day"],
      [{ payees: "none" }, "names no wallets"],
    ];
    for (const [given, why] of worlds) {
      const found = await world(given).reader.compare(base(OURS));
      expect(found, why).toMatchObject({ answer: "not read", checked: [{ dns: "match", signedList: "not read" }] });
      expect(found.problems!.join(" ")).toContain(why);
    }
    // The copy beside the signed text is signed by nobody.
    const copy = await world({ tamper: (reply) => ({ ...reply, manifest: { payees: base(STRANGER) } }) }).reader.compare(base(OURS));
    expect(copy.answer).toBe("match");
  });

  it("keeps an answer for five minutes, never a failure, and reads again before it says mismatch", async () => {
    const { reader, state } = world();
    await reader.compare(base(OURS));
    await reader.compare(base(OURS));
    expect(state.names).toHaveLength(2);
    state.now += 5 * 60_000;
    await reader.compare(base(OURS));
    expect(state.names).toHaveLength(4);

    state.records = { [HOST_RECORD]: [`v=x402payto1; a=${STRANGER}`] };
    state.payees = base(STRANGER);
    expect((await reader.compare(base(STRANGER))).answer).toBe("match");

    const down = world({ records: { [HOST_RECORD]: failing("ESERVFAIL") } });
    expect((await down.reader.compare(base(OURS))).answer).toBe("not read");
    down.state.records = { [HOST_RECORD]: RECORDS };
    expect((await down.reader.compare(base(OURS))).answer).toBe("match");
  });
});

describe("before a payment is signed", () => {
  const task = { title: "Explain a Merkle proof", brief: "In two paragraphs.", levels: ["Accurate and complete", "Accurate", "Wrong"] };
  const post = (given: World) => {
    const { state, reader, fetchImpl } = world({ request: requestFor({ network: BASE, payTo: OURS }), ...given });
    const stateDir = mkdtempSync(join(tmpdir(), "brainchain-payee-"));
    const desk = createDesk({ config: { ...config, stateDir }, signer: payer, approveCommand: "approve", fetch: fetchImpl, stranger: payeeGuard(reader) });
    return { state, desk, sent: desk.post(task) };
  };

  it("stops when the domain or the list names another wallet, with nothing signed or held", async () => {
    for (const [given, where] of [
      [{ records: { [HOST_RECORD]: [`v=x402payto1; a=${STRANGER}; c=${BASE}`] } }, "in the DNS records of its domain, so"],
      [{ payees: base(STRANGER) }, "in the address list its service signs, so"],
    ] as [World, string][]) {
      const { state, desk, sent } = post(given);
      await expect(sent).rejects.toThrow(where);
      await expect(sent).rejects.toThrow("Nothing was charged");
      expect(state.paid).toBe(0);
      expect(desk.spent()).toBe(0n);
    }
  });

  it("goes ahead when both agree, and when a place is silent or cannot be read", async () => {
    for (const given of [{}, { records: {} }, { records: { [HOST_RECORD]: failing("ESERVFAIL") }, listStatus: 503 }] as World[]) {
      const { state, sent } = post(given);
      await sent;
      expect(state.paid).toBe(1);
    }
  });

  it("checks payments to BrainChain's own service, and not to a desk of one's own", async () => {
    expect(ownDesk(config)).toBe(true);
    expect(ownDesk(resolveConfig({ BRAINCHAIN_NETWORK: "testnet" }))).toBe(true);
    expect(ownDesk({ name: "mainnet", desk: "http://127.0.0.1:8080" })).toBe(false);
    expect(ownDesk({ name: "mainnet", desk: "https://brain.usebrainchain.com.example.com" })).toBe(false);

    const { state, fetchImpl, readTxt } = world({ records: { [HOST_RECORD]: [`v=x402payto1; a=${STRANGER}`] }, request: requestFor({ network: BASE, payTo: OURS }) });
    const env = { BRAINCHAIN_PAYER_KEY: "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", BRAINCHAIN_STATE_DIR: mkdtempSync(join(tmpdir(), "brainchain-payee-")) };
    // The list is signed at this test's own time, so only DNS is read here.
    const { call } = wire(env, "0.0.0", { fetch: fetchImpl, readTxt, log: () => {} });
    const refused = await call("brainchain_post_task", task);
    expect(JSON.stringify(refused.content)).toContain("in the DNS records of its domain");
    expect(state.paid).toBe(0);
  });
});

describe("the tool", () => {
  const call = async (args: Record<string, unknown>, given: World = {}) => {
    const { fetchImpl, readTxt, state } = world({ ...given, manifest: { issuedAt: new Date().toISOString() } });
    const result = await wire({}, "0.0.0", { fetch: fetchImpl, readTxt, log: () => {}, walletSaved: () => false }).call(CHECK_PAYEE_NAME, args);
    return { state, body: JSON.parse((result.content[0] as { text: string }).text) };
  };

  it("takes a request, one wallet, or asks BrainChain's service for a request", async () => {
    expect((await call({ paymentRequired: requestFor({ network: BASE, payTo: STRANGER }) })).body).toMatchObject({ answer: "mismatch", checked: [{ network: BASE, payTo: STRANGER }] });
    expect((await call({ network: SOLANA, payTo: SOL })).body).toMatchObject({ answer: "match", checked: [{ network: SOLANA }] });
    const { body, state } = await call({});
    expect(body).toMatchObject({ answer: "match", checked: PAYEES });
    expect(state.asked).toContain("https://brain.usebrainchain.com/x402/tasks");
    expect((await call({}, { request: null })).body.error).toContain("answered 402 without a payment request");
  });

  it("refuses a half-given wallet, both forms at once, and fields it does not know", async () => {
    expect((await call({ network: BASE })).body.error).toContain("not an address");
    expect((await call({ payTo: OURS })).body.error).toContain("A network must look like");
    expect((await call({ paymentRequired: requestFor(...PAYEES), network: BASE })).body.error).toContain("not both");
    expect((await call({ wallet: OURS })).body.error).toContain("wallet");
  });
});

describe("the command", () => {
  const run = async (args: string[], given: World = {}, env = {}) => {
    const lines: string[] = [];
    const code = await runPayee(args, { env, log: (line) => lines.push(line), reader: world(given).reader });
    return { code, text: lines.join("\n") };
  };

  it("exits 0 on a match, 1 on a wallet not to pay, and 2 when the check is not complete", async () => {
    expect(await run([])).toMatchObject({ code: 0, text: expect.stringContaining(`Base  ${OURS}\n  DNS records: match\n  Signed list: match`) });
    expect((await run([requestFor({ network: BASE, payTo: STRANGER })])).code).toBe(1);
    expect((await run([requestFor({ network: "eip155:1", payTo: OURS })])).code).toBe(1);
    expect((await run([], { records: {} })).code).toBe(2);
    const unread = await run([], { records: { [HOST_RECORD]: failing("ESERVFAIL") } });
    expect(unread).toMatchObject({ code: 2, text: expect.stringContaining("(ESERVFAIL)") });
    await expect(run(["a", "b"])).rejects.toBeInstanceOf(PayeeUsageError);
  });

  it("prints records that read back as the wallets on the list, and none for a wallet this version does not pay", async () => {
    const { code, text } = await run(["records"]);
    expect(code).toBe(0);
    expect(text.split("\n")).toEqual(recordsFor(PAYEES, "mainnet"));
    const printed = text.split("\n").map((line) => /^_x402-payto\.brain\.usebrainchain\.com\. 300 IN TXT "(.+)"$/.exec(line)![1]!);
    expect(printed).toEqual(RECORDS);
    expect((await world({ records: { [HOST_RECORD]: printed } }).reader.compare(PAYEES)).answer).toBe("match");
    await expect(run(["records"], { payees: base(STRANGER) })).rejects.toThrow("No records were printed");
    await expect(run(["records"], { signer: payer })).rejects.toThrow("not signed with the key");
  });
});
