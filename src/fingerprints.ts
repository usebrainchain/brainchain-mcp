import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import { expandHome } from "./config.js";
import { wire } from "./server.js";

export const TOOLS_FILE = "~/.brainchain/approved-tools.json";

export const TOOLS_USAGE = `Usage:
  brainchain-mcp tools                 Print the fingerprint of every tool this version gives an agent.
  brainchain-mcp tools --save [file]   Save them as the tools you approve (default ${TOOLS_FILE}).
  brainchain-mcp tools --check [file]  Compare this version's tools with the saved ones, and name each tool that
                                       changed, was added or was removed. Exits 0 when none did, 1 when any did,
                                       and 2 when the saved list could not be read.

A fingerprint is the SHA-256 of a tool's name, title, description, inputs and hints. It shows that a tool's text
changed, not whether the change is harmful, and it does not cover the code behind the tool. The same version prints
the same list on every machine, whatever your settings, and each release carries its own in tools.json.`;

export class ToolsUsageError extends Error {}

/** Raised when what a fingerprint covers changes, since lists made before and after would differ on every tool. */
const FORMAT = 1;

export interface ToolList {
  format: number;
  version: string;
  tools: Record<string, string>;
}

// The descriptions name the wallet, the chain and the price, so one setup would leave the other wordings unwatched.
// The key is the number 1, which anyone can use to list the same tools.
const KEY = { BRAINCHAIN_PAYER_KEY: "1".padStart(64, "0") };
const SETUPS: Record<string, string>[] = [
  {},
  KEY,
  { ...KEY, BRAINCHAIN_PAY_ON: "robinhood" },
  { ...KEY, BRAINCHAIN_NETWORK: "testnet" },
  { ...KEY, BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_PAY_ON: "robinhood" },
];

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, inner]) => [key, sorted(inner)]),
  );
}

/** One tool as listed in each setup. The release a description tells people to run is left out: it moves every time. */
export function fingerprint(listings: readonly Tool[], version: string): string {
  const text = JSON.stringify(sorted(listings)).replaceAll(`brainchain-mcp@${version}`, "brainchain-mcp");
  return createHash("sha256").update(text).digest("hex");
}

export function toolList(version: string): ToolList {
  const listings = new Map<string, Tool[]>();
  for (const env of SETUPS) {
    const { tools } = wire(env, version, { login: () => undefined, walletSaved: () => false }, true);
    for (const tool of tools) listings.set(tool.name, [...(listings.get(tool.name) ?? []), tool]);
  }
  return { format: FORMAT, version, tools: Object.fromEntries([...listings].map(([name, listed]) => [name, fingerprint(listed, version)])) };
}

export interface ToolChanges {
  changed: string[];
  added: string[];
  removed: string[];
}

export function compareTools(saved: ToolList, current: ToolList): ToolChanges {
  const before = new Map(Object.entries(saved.tools));
  const now = new Map(Object.entries(current.tools));
  return {
    changed: [...now.keys()].filter((name) => before.has(name) && before.get(name) !== now.get(name)),
    added: [...now.keys()].filter((name) => !before.has(name)),
    removed: [...before.keys()].filter((name) => !now.has(name)),
  };
}

function parseList(text: string): ToolList | undefined {
  let list: Partial<ToolList> | null;
  try {
    list = JSON.parse(text) as Partial<ToolList> | null;
  } catch {
    return undefined;
  }
  if (typeof list?.format !== "number" || typeof list.version !== "string" || typeof list.tools !== "object" || list.tools === null) return undefined;
  if (!Object.values(list.tools).every((hash) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash))) return undefined;
  return list as ToolList;
}

function readList(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return undefined;
    throw new Error(`${path} could not be read (${code}).`);
  }
}

function save(path: string, list: ToolList): void {
  const kept = readList(path);
  if (kept !== undefined && !parseList(kept)) throw new Error(`${path} holds something other than a list of tools, so it was left as it is. Name another file.`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.next`, `${JSON.stringify(list, null, 2)}\n`);
  renameSync(`${path}.next`, path);
}

const count = (n: number) => `${n} ${n === 1 ? "tool" : "tools"}`;

export function runTools(args: readonly string[], version: string, log: (line: string) => void = console.log, home: string = homedir()): number {
  const [flag, file, extra] = args;
  if (flag !== undefined && flag !== "--save" && flag !== "--check") throw new ToolsUsageError(`tools does not take ${flag}.`);
  if (file?.startsWith("-") || extra !== undefined) throw new ToolsUsageError(`tools ${flag} takes one file.`);
  const current = toolList(version);
  const names = Object.keys(current.tools);
  if (flag === undefined) {
    const width = Math.max(...names.map((name) => name.length));
    log([`brainchain-mcp ${version}, ${count(names.length)}`, "", ...names.map((name) => `${name.padEnd(width)}  ${current.tools[name]}`)].join("\n"));
    return 0;
  }

  const path = file === undefined ? join(home, TOOLS_FILE.slice(2)) : resolve(expandHome(file));
  if (flag === "--save") {
    save(path, current);
    log(`Saved the ${count(names.length)} of brainchain-mcp ${version} in ${path}. After an update, run tools --check to see which ones changed.`);
    return 0;
  }

  let text: string | undefined;
  try {
    text = readList(path);
  } catch (error) {
    log((error as Error).message);
    return 2;
  }
  if (text === undefined) {
    log(`There is no saved list at ${path}. Run tools --save with the version you approve first.`);
    return 2;
  }
  const saved = parseList(text);
  if (!saved) {
    log(`${path} is not a list tools --save wrote, so nothing was compared.`);
    return 2;
  }
  if (saved.format !== FORMAT) {
    log(`${path} was saved by brainchain-mcp ${saved.version}, which made its fingerprints another way, so nothing was compared. Read this version's tools and save them again.`);
    return 2;
  }
  const changes = compareTools(saved, current);
  const lines = (["changed", "added", "removed"] as const).flatMap((kind) => changes[kind].map((name) => `${kind.padEnd(7)}  ${name}`));
  if (lines.length === 0) {
    log(`No tool changed: the ${count(names.length)} of brainchain-mcp ${version} match the ones you saved from ${saved.version}.`);
    return 0;
  }
  log([`${count(lines.length)} differ between brainchain-mcp ${saved.version}, which you saved, and ${version}:`.replace("1 tool differ", "1 tool differs"), "", ...lines, "", "Read them in your client before your agent uses them, then run tools --save to approve this version."].join("\n"));
  return 1;
}
