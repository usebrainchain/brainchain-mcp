import { existsSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseJsonl } from "../dataset/format.js";
import { jsonLines } from "./jsonl.js";

const dir = () => mkdtempSync(join(tmpdir(), "brainchain-jsonl-"));

/** The event log's reader before 0.29.2, which read the whole file: the new one must give what it gave. */
function wholeLines(path: string): unknown[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  const end = text.lastIndexOf("\n") + 1;
  if (end < text.length) truncateSync(path, Buffer.byteLength(text.slice(0, end)));
  return text
    .slice(0, end)
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as unknown);
}

/** The call index's reader before 0.29.2, which left the file as it was. */
const wholeCalls = (path: string) => (existsSync(path) ? parseJsonl<unknown>(readFileSync(path, "utf8")) : []);

const row = (id: number, more: Record<string, unknown> = {}) => JSON.stringify({ id, kind: "bitgo.merged", token: { address: null, symbol: "猫", name: "Cash Cat 🐈" }, ...more });

const FILES: Record<string, string> = {
  empty: "",
  "one newline": "\n",
  "whole lines": `${row(1)}\n${row(2)}\n${row(3)}\n`,
  "a last line cut short": `${row(1)}\n${row(2)}\n{"id":3,"kind":"bitgo.mer`,
  "a cut line only": '{"id":1,"kin',
  "no newline at the end": `${row(1)}\n${row(2)}`,
  "blank and whitespace lines": `\n${row(1)}\n   \n\t\n${row(2)}\n\n`,
  "CRLF line ends": `${row(1)}\r\n${row(2)}\r\n\r\n${row(3)}\r\n`,
  "CRLF with a cut last line": `${row(1)}\r\n${row(2)}\r`,
  "a cut line of multibyte characters": `${row(1)}\n{"name":"猫🐈猫`,
  "a long line": `${row(1, { detail: { text: "ş".repeat(5000) } })}\n${row(2)}\n`,
  "a file that ends in a newline and a space": `${row(1)}\n `,
};
// Chunks that cut lines, newlines and characters at every place, and the size the watcher reads with.
const CHUNKS = [1, 2, 3, 5, 7, 64, 1 << 20];

describe("reading a file of JSON lines a chunk at a time", () => {
  for (const [name, text] of Object.entries(FILES)) {
    it(`gives the rows and leaves the file as reading it whole did: ${name}`, () => {
      const where = dir();
      const before = join(where, "before.jsonl");
      writeFileSync(before, text);
      const rows = wholeLines(before);
      const left = readFileSync(before);
      for (const chunk of CHUNKS) {
        const path = join(where, `after-${chunk}.jsonl`);
        writeFileSync(path, text);
        expect([...jsonLines(path, { truncate: true, chunk })]).toEqual(rows);
        expect(readFileSync(path).equals(left)).toBe(true);
        writeFileSync(path, text);
        expect([...jsonLines(path, { chunk })]).toEqual(wholeCalls(path));
        expect(readFileSync(path, "utf8")).toBe(text);
      }
    });
  }

  it("gives no rows for a missing file, and does not make one", () => {
    const path = join(dir(), "missing.jsonl");
    expect([...jsonLines(path, { truncate: true })]).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  it("throws on a whole line that is not JSON, as reading it whole did", () => {
    const path = join(dir(), "bad.jsonl");
    writeFileSync(path, `${row(1)}\nnot json\n`);
    expect(() => wholeLines(path)).toThrow(SyntaxError);
    expect(() => [...jsonLines(path, { truncate: true, chunk: 4 })]).toThrow(SyntaxError);
  });

  it("reads a file many chunks long line by line", () => {
    const path = join(dir(), "many.jsonl");
    const text = Array.from({ length: 5000 }, (_, i) => `${row(i + 1, { context: { priorEvents: Array.from({ length: i % 40 }, (_, j) => ({ id: j })) } })}\n`).join("");
    writeFileSync(path, `${text}{"id":5001,"cut`);
    const rows = [...jsonLines(path, { truncate: true, chunk: 4096 })] as { id: number }[];
    expect(rows.map(({ id }) => id)).toEqual(Array.from({ length: 5000 }, (_, i) => i + 1));
    expect(readFileSync(path, "utf8")).toBe(text);
  });
});
