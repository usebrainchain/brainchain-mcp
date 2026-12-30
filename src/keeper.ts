// `brainchain-mcp budget`: the owner's side of one budget for several agents. The record is on the owner's machine, and
// each agent's server reaches it over HTTP with a token of its own.
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";

import { closes, leftIn, readEntry, sum, type Entry, type Outcome } from "./budgets.js";
import { DECIMALS, formatUnits, REPOST_AFTER_MINUTES, resolveConfig } from "./config.js";
import { locked, replaceFile } from "./daily.js";
import { BUYS, type Buys, type SharedTotals } from "./shared.js";

const DEFAULT_PORT = 8788;
const WHAT = "shared budget's record";

export const KEEPER_USAGE = `Usage: brainchain-mcp budget [set <limit> | add <agent> | remove <agent> | serve [[host:]<port>]]

One budget for several agents. Run it from an account or a machine the agents cannot write to. Each agent's server asks it
for room before a payment is signed, and signs nothing when the payment does not fit or the budget cannot be reached.

  budget                       Print what is spent, held and left, and how much of it is each agent's.
  budget set <limit>           Set the most the agents may pay in all, in USDC and USDG counted together, such as 25.
                               What is already counted stays counted.
  budget add <agent>           Let an agent draw on the budget. Prints the two settings for its server; the token is shown
                               once. Adding the same name again replaces its token.
  budget remove <agent>        Stop an agent's token. What it spent and holds stays counted.
  budget serve [[host:]<port>] Answer the agents, on 127.0.0.1:${DEFAULT_PORT} unless another address is given. Agents on other
                               machines need an https address in front of it.

BRAINCHAIN_NETWORK chooses the mainnet or testnet budget, and BRAINCHAIN_STATE_DIR the folder it is kept in.
`;

export class KeeperUsageError extends Error {}

export interface AgentEntry extends Entry {
  agent: string;
  buys?: Buys;
}

interface Kept {
  limit: bigint;
  /** Only a hash of each token is kept. */
  agents: { name: string; token: string }[];
  entries: AgentEntry[];
}

/** Why the keeper turned a request down, with the status it answers. */
class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export function totalsOf(kept: Pick<Kept, "limit" | "entries">): SharedTotals {
  const { limit, entries } = kept;
  return { limit, spent: sum(entries, "spent"), held: sum(entries, "held"), returned: sum(entries, "returned"), left: leftIn(kept) };
}

export type Keeper = ReturnType<typeof keeper>;

export function keeper(path: string, now: () => number = Date.now) {
  async function read(): Promise<Kept | undefined> {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const { limit, agents, entries } = JSON.parse(raw) as { limit: string; agents: Kept["agents"]; entries: AgentEntry[] };
      if (!/^\d+$/.test(limit) || !agents.every(({ name, token }) => typeof name === "string" && typeof token === "string")) throw new Error("not a budget");
      return { limit: BigInt(limit), agents, entries: entries.map(readEntry) };
    } catch {
      // An unreadable record must not read as money unspent.
      throw new Error(`The ${WHAT} at ${path} cannot be read; fix or delete it to use the budget again.`);
    }
  }

  const write = (kept: Kept) => replaceFile(path, JSON.stringify(kept, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)));

  /** Runs `work` on the record and keeps what it changed. */
  const change = <T>(work: (kept: Kept) => T): Promise<T> =>
    locked(path, WHAT, async () => {
      const kept = await read();
      if (!kept) throw new Refused(503, "No budget is set. Its owner sets one with `brainchain-mcp budget set <limit>`.");
      // An agent names a payment's order before it sends the payment, so one that never did was never sent.
      kept.entries = kept.entries.filter((entry) => entry.order !== undefined || now() - entry.at < REPOST_AFTER_MINUTES * 60_000);
      const result = work(kept);
      await write(kept);
      return result;
    });

  const own = (kept: Kept, agent: string, id: string) => kept.entries.find((entry) => entry.id === id && entry.agent === agent);

  return {
    set: (limit: bigint) => locked(path, WHAT, async () => write({ ...((await read()) ?? { agents: [], entries: [] }), limit })),
    /** Returns the agent's new token, which is not kept. */
    add: (name: string) =>
      change((kept) => {
        const token = `bcb_${randomBytes(32).toString("base64url")}`;
        kept.agents = [...kept.agents.filter((agent) => agent.name !== name), { name, token: hash(token) }];
        return token;
      }),
    remove: (name: string) =>
      change((kept) => {
        const known = kept.agents.some((agent) => agent.name === name);
        kept.agents = kept.agents.filter((agent) => agent.name !== name);
        return known;
      }),
    get: () => change((kept) => structuredClone(kept)),
    async agentOf(token: string): Promise<string | undefined> {
      const digest = hash(token);
      return (await read())?.agents.find((agent) => agent.token === digest)?.name;
    },
    /** Holds `amount` for the agent, once for each id. */
    hold: (agent: string, id: string, { amount, network, desk }: Pick<Entry, "amount" | "network" | "desk">) =>
      change((kept) => {
        const known = kept.entries.find((entry) => entry.id === id);
        if (known) {
          if (known.agent !== agent || known.amount !== amount || known.state !== "held") throw new Refused(400, "That id was used for another payment.");
          return true;
        }
        if (amount > leftIn(kept)) return false;
        kept.entries.push({ id, agent, amount, at: now(), network, desk, state: "held" });
        return true;
      }),
    signed: (agent: string, id: string, order: string, buys: Buys) =>
      change((kept) => {
        const entry = own(kept, agent, id);
        if (entry?.state !== "held" || (entry.order !== undefined && entry.order !== order)) return false;
        if (kept.entries.some((other) => other !== entry && other.order === order)) return false;
        Object.assign(entry, { order, buys });
        return true;
      }),
    settle: (agent: string, id: string, outcome: Outcome) =>
      change((kept) => {
        const entry = own(kept, agent, id);
        if (entry?.state !== "held") return false;
        if (outcome.state !== "uncharged") return closes(entry, outcome, kept.entries);
        kept.entries.splice(kept.entries.indexOf(entry), 1);
        return true;
      }),
  };
}

const BODY_LIMIT = 4_096;

async function bodyOf(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    if ((size += chunk.length) > BODY_LIMIT) throw new Refused(413, "The request is too long.");
    chunks.push(chunk);
  }
  try {
    return Object(JSON.parse(Buffer.concat(chunks).toString("utf8"))) as Record<string, unknown>;
  } catch {
    throw new Refused(400, "The request is not JSON.");
  }
}

function field(body: Record<string, unknown>, name: string, shape: RegExp): string {
  const value = body[name];
  if (typeof value !== "string" || !shape.test(value)) throw new Refused(400, `${name} is missing or malformed.`);
  return value;
}

const AMOUNT = /^[1-9]\d{0,14}$/;

function outcomeIn(body: Record<string, unknown>): Outcome {
  const state = field(body, "state", /^(spent|uncharged|returned)$/) as Outcome["state"];
  if (state !== "returned") return { state };
  return { state, refundTx: field(body, "refundTx", /^0x[0-9a-f]{64}$/), received: BigInt(field(body, "received", /^\d{1,30}$/)) };
}

export function serveBudget(kept: Keeper, network: string, now: () => number = Date.now): Server {
  async function answer(request: IncomingMessage): Promise<[number, unknown]> {
    const token = /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1];
    const agent = token && (await kept.agentOf(token));
    if (!agent) throw new Refused(401, "Its token is not one this budget knows. The budget's owner makes a new one with `brainchain-mcp budget add`.");
    const [, asked, what, id, step] = (request.url ?? "").split("/");
    if (asked !== network) throw new Refused(404, `This is a ${network} budget.`);
    const route = `${request.method} ${what}${id === undefined ? "" : "/:id"}${step === undefined ? "" : `/${step}`}`;
    if (route === "GET budget") {
      const budget = await kept.get();
      const holds = budget.entries.filter((entry) => entry.agent === agent && entry.state === "held");
      return [200, { agent, ...totalsOf(budget), holds: holds.map(({ at, agent: _agent, state: _state, ...hold }) => ({ ...hold, age: now() - at })) }];
    }
    if (id === undefined || !/^[0-9a-f-]{36}$/.test(id)) throw new Refused(404, "Not found.");
    if (route === "PUT holds/:id") {
      const body = await bodyOf(request);
      const payment = { amount: BigInt(field(body, "amount", AMOUNT)), network: field(body, "network", /^eip155:\d{1,20}$/), desk: field(body, "desk", /^https?:\/\/\S{1,300}$/) };
      return (await kept.hold(agent, id, payment)) ? [200, { held: id }] : [409, { refused: true }];
    }
    if (route === "POST holds/:id/order") {
      const body = await bodyOf(request);
      const order = field(body, "order", /^[\w:-]{1,100}$/);
      const buys = BUYS.find((one) => one === body.buys);
      if (!buys) throw new Refused(400, "buys is missing or malformed.");
      return (await kept.signed(agent, id, order, buys)) ? [200, { order }] : [409, { error: "This payment is no longer held." }];
    }
    if (route === "POST holds/:id/outcome") return [200, { settled: await kept.settle(agent, id, outcomeIn(await bodyOf(request))) }];
    throw new Refused(404, "Not found.");
  }

  return createServer((request, response) => {
    answer(request)
      .catch((error: unknown): [number, unknown] => [error instanceof Refused ? error.status : 500, { error: error instanceof Refused ? error.message : "The budget's record could not be used. Its owner can see why with `brainchain-mcp budget`." }])
      .then(([status, body]) => {
        response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify(body, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)));
      });
  });
}

/** The budget as its owner reads it. */
export function budgetReport({ limit, agents, entries }: Kept): string {
  const { spent, held, returned, left } = totalsOf({ limit, entries });
  const names = [...new Set([...agents.map(({ name }) => name), ...entries.map(({ agent }) => agent)])];
  const lines = [`${formatUnits(left)} left of ${formatUnits(limit)}: ${formatUnits(spent)} spent, ${formatUnits(held)} held, ${formatUnits(returned)} returned.`];
  if (names.length === 0) lines.push("No agent draws on it yet. Add one with `brainchain-mcp budget add <agent>`.");
  for (const name of names) {
    const theirs = entries.filter(({ agent }) => agent === name);
    const removed = agents.some((agent) => agent.name === name) ? "" : " (removed)";
    lines.push(`  ${name}${removed}: ${formatUnits(sum(theirs, "spent"))} spent, ${formatUnits(sum(theirs, "held"))} held, ${formatUnits(sum(theirs, "returned"))} returned`);
  }
  return lines.join("\n");
}

function limitOf(given: string | undefined): bigint {
  const [, whole, fraction = ""] = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(given ?? "") ?? [];
  if (whole === undefined) throw new KeeperUsageError("set takes one amount with up to 6 decimals, such as 25 or 2.5.");
  return BigInt(whole + fraction.padEnd(DECIMALS, "0"));
}

function agentName(given: string | undefined, command: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(given ?? "")) throw new KeeperUsageError(`${command} takes one name: up to 64 letters, digits, dots, dashes and underscores, starting with a letter or digit.`);
  return given!;
}

function addressOf(given: string | undefined): { host: string; port: number } {
  if (given === undefined) return { host: "127.0.0.1", port: DEFAULT_PORT };
  const [, host = "127.0.0.1", port] = /^(?:([\w.-]+|\[[0-9a-fA-F:]+\]):)?(\d{1,5})$/.exec(given) ?? [];
  if (!port || Number(port) < 1 || Number(port) > 65_535) throw new KeeperUsageError(`serve takes a port, such as ${DEFAULT_PORT}, or a host and a port, such as 0.0.0.0:${DEFAULT_PORT}.`);
  return { host: host.replace(/^\[|\]$/g, ""), port: Number(port) };
}

export async function runKeeper(argv: readonly string[], { env, log }: { env: Record<string, string | undefined>; log: (line: string) => void }): Promise<Server | undefined> {
  const [command, given, ...rest] = argv;
  if (rest.length > 0) throw new KeeperUsageError(`Unexpected argument ${rest[0]}.`);
  const config = resolveConfig(env);
  const kept = keeper(join(config.stateDir, `shared-budget-${config.name}.json`));

  if (command === undefined) {
    log(budgetReport(await kept.get()));
  } else if (command === "set") {
    await kept.set(limitOf(given));
    log(budgetReport(await kept.get()));
  } else if (command === "add") {
    const name = agentName(given, command);
    const token = await kept.add(name);
    log(`${name} can draw on the budget. Give its server these two settings; the token is not shown again.`);
    log(`BRAINCHAIN_SHARED_BUDGET_URL=http://127.0.0.1:${DEFAULT_PORT}`);
    log(`BRAINCHAIN_SHARED_BUDGET_TOKEN=${token}`);
    log("Change the address if the agent runs on another machine or the budget is served on another port.");
  } else if (command === "remove") {
    const name = agentName(given, command);
    if (!(await kept.remove(name))) throw new Error(`No agent named ${name} draws on the budget.`);
    log(`${name}'s token no longer works. What it spent and holds stays counted.`);
  } else if (command === "serve") {
    const { host, port } = addressOf(given);
    const report = budgetReport(await kept.get());
    const server = serveBudget(kept, config.name);
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, host, resolve));
    log(`Answering agents for the ${config.name} budget on http://${host.includes(":") ? `[${host}]` : host}:${port}.\n${report}`);
    return server;
  } else throw new KeeperUsageError(`Unknown command budget ${command}.`);
  return undefined;
}
