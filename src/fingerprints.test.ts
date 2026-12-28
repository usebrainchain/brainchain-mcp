import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { compareTools, fingerprint, runTools, toolList, ToolsUsageError, type ToolList } from "./fingerprints.js";
import { wire } from "./server.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
const home = () => mkdtempSync(join(tmpdir(), "tools-"));
const TOOL: Tool = { name: "pay", title: "Pay", description: "Pays. Run `npx -y brainchain-mcp@1.2.3 init` first.", inputSchema: { type: "object", properties: { to: { type: "string" }, units: { type: "string" } }, required: ["to"] }, annotations: { readOnlyHint: false } };

function run(args: string[], at: string, as = version) {
  const lines: string[] = [];
  const code = runTools(args, as, (line) => lines.push(line), at);
  return { code, text: lines.join("\n") };
}

afterEach(() => vi.unstubAllEnvs());

describe("a tool's fingerprint", () => {
  const print = (tool: Tool, as = "1.2.3") => fingerprint([tool], as);

  it("moves with its name, title, description, inputs and hints", () => {
    const edits: Partial<Tool>[] = [
      { name: "pay2" },
      { title: "Pay now" },
      { description: `${TOOL.description} ` },
      { inputSchema: { ...TOOL.inputSchema, required: [] } },
      { inputSchema: { ...TOOL.inputSchema, properties: { ...TOOL.inputSchema.properties, bcc: { type: "string" } } } },
      { annotations: { readOnlyHint: true } },
    ];
    const prints = [TOOL, ...edits.map((edit) => ({ ...TOOL, ...edit }))].map((tool) => print(tool));
    expect(new Set(prints).size).toBe(edits.length + 1);
  });

  it("stays the same when only the order of keys or the release it names moves", () => {
    const { name, ...rest } = TOOL;
    expect(print({ ...rest, name } as Tool)).toBe(print(TOOL));
    expect(print({ ...TOOL, description: TOOL.description!.replace("1.2.3", "1.3.0") }, "1.3.0")).toBe(print(TOOL));
    expect(print({ ...TOOL, description: TOOL.description!.replace("1.2.3", "6.6.6") })).not.toBe(print(TOOL));
    expect(print({ ...TOOL, inputSchema: { ...TOOL.inputSchema, required: ["to", "units"] } })).not.toBe(print({ ...TOOL, inputSchema: { ...TOOL.inputSchema, required: ["units", "to"] } }));
  });
});

describe("the list of a release", () => {
  it("is the one in tools.json; run npm run tools after changing a tool", () => {
    expect(JSON.parse(readFileSync(join(root, "tools.json"), "utf8"))).toEqual(toolList(version));
  });

  it("ships in the npm package", () => {
    expect((JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files: string[] }).files).toContain("tools.json");
  });

  it("has every tool the server lists, in its order", () => {
    expect(Object.keys(toolList(version).tools)).toEqual(wire({}, version, { log: () => {} }, true).tools.map((tool) => tool.name));
  });

  it("does not depend on the release number, the settings or the platform", () => {
    const { tools } = toolList(version);
    expect(toolList("99.0.0").tools).toEqual(tools);
    vi.stubEnv("BRAINCHAIN_NETWORK", "testnet");
    vi.stubEnv("BRAINCHAIN_PAYER_KEY", "not a key");
    vi.stubEnv("BRAINCHAIN_MAKER_WALLETS", "broken");
    expect(toolList(version).tools).toEqual(tools);
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: platform.value === "win32" ? "linux" : "win32" });
    try {
      expect(toolList(version).tools).toEqual(tools);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("covers the wording a wallet sees on each network and payment chain", () => {
    const KEY = { BRAINCHAIN_PAYER_KEY: "1".padStart(64, "0") };
    const setups = [{}, KEY, { ...KEY, BRAINCHAIN_PAY_ON: "robinhood" }, { ...KEY, BRAINCHAIN_NETWORK: "testnet" }, { ...KEY, BRAINCHAIN_NETWORK: "testnet", BRAINCHAIN_PAY_ON: "robinhood" }];
    const posts = setups.map((env) => wire(env, version, { log: () => {} }, true).tools.find((tool) => tool.name === "brainchain_post_task")!);
    expect(new Set(posts.map((tool) => tool.description)).size).toBe(5);
    expect(toolList(version).tools.brainchain_post_task).toBe(fingerprint(posts, version));
  });
});

describe("brainchain-mcp tools", () => {
  const change = (path: string, edit: (list: ToolList) => void) => {
    const list = JSON.parse(readFileSync(path, "utf8")) as ToolList;
    edit(list);
    writeFileSync(path, JSON.stringify(list));
  };
  const at = (dir: string) => join(dir, ".brainchain", "approved-tools.json");

  it("prints each tool with its fingerprint", () => {
    const { code, text } = run([], home());
    expect(code).toBe(0);
    for (const [name, hash] of Object.entries(toolList(version).tools)) expect(text).toMatch(new RegExp(`^${name} +${hash}$`, "m"));
  });

  it("saves the tools and finds none changed in a later release that left them alone", () => {
    const dir = home();
    expect(run(["--save"], dir).code).toBe(0);
    expect(JSON.parse(readFileSync(at(dir), "utf8"))).toEqual(toolList(version));
    const { code, text } = run(["--check"], dir, "99.0.0");
    expect(code).toBe(0);
    expect(text).toBe(`No tool changed: the 28 tools of brainchain-mcp 99.0.0 match the ones you saved from ${version}.`);
  });

  it("names each tool that changed, was added or was removed, and exits 1", () => {
    const dir = home();
    run(["--save"], dir);
    change(at(dir), ({ tools }) => {
      tools.brainchain_grade = "0".repeat(64);
      delete tools.brainchain_call;
      tools.brainchain_gone = "1".repeat(64);
    });
    const { code, text } = run(["--check"], dir);
    expect(code).toBe(1);
    expect(text).toMatch(/^3 tools differ /);
    expect(text.split("\n").slice(2, 5)).toEqual(["changed  brainchain_grade", "added    brainchain_call", "removed  brainchain_gone"]);
    expect(run(["--save"], dir).code).toBe(0);
    expect(run(["--check"], dir).code).toBe(0);
  });

  it("counts one tool as one", () => {
    const dir = home();
    run(["--save"], dir);
    change(at(dir), ({ tools }) => void (tools.brainchain_grade = "0".repeat(64)));
    expect(run(["--check"], dir).text).toMatch(/^1 tool differs between /);
  });

  it("exits 2 with no list, a broken one, or one made another way", () => {
    const dir = home();
    const file = join(dir, "list.json");
    expect(run(["--check", file], dir)).toMatchObject({ code: 2, text: expect.stringContaining("no saved list") });
    for (const text of ["", "null", "[]", "{}", '{"format":1,"version":"1.0.0","tools":null}', '{"format":1,"version":"1.0.0","tools":{"a":"b"}}']) {
      writeFileSync(file, text);
      expect(run(["--check", file], dir), text).toMatchObject({ code: 2, text: expect.stringContaining("nothing was compared") });
    }
    run(["--save", join(dir, "other.json")], dir);
    writeFileSync(file, readFileSync(join(dir, "other.json"), "utf8"));
    change(file, (list) => void (list.format = 2));
    expect(run(["--check", file], dir)).toMatchObject({ code: 2, text: expect.stringContaining("another way") });
    expect(run(["--check", dir], dir)).toMatchObject({ code: 2, text: expect.stringContaining("could not be read") });
  });

  it("never writes over a file that is not a list of tools", () => {
    const dir = home();
    const file = join(dir, "notes.json");
    writeFileSync(file, '{"mine":true}');
    expect(() => run(["--save", file], dir)).toThrow("left as it is");
    expect(readFileSync(file, "utf8")).toBe('{"mine":true}');
  });

  it("refuses arguments it does not know", () => {
    for (const args of [["--diff"], ["list.json"], ["--save", "a", "b"], ["--check", "--save"]]) expect(() => run(args, home()), args.join(" ")).toThrow(ToolsUsageError);
  });

  it("compares names an object already has as any other", () => {
    const list = (tools: Record<string, string>): ToolList => ({ format: 1, version, tools });
    expect(compareTools(list({}), list({ constructor: "a" }))).toEqual({ changed: [], added: ["constructor"], removed: [] });
  });
});
