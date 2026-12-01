import { spawn, spawnSync } from "node:child_process";
import { readlinkSync } from "node:fs";
import { chmod, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { dailyLedger, stateDirProblem } from "./daily.js";

// Slows chosen reads and writes, so two processes judging the same lock can be lined up at will.
const slow = vi.hoisted(() => ({ lockStatMs: 0, recordReadMs: 0, recordWriteMs: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const later = <T>(ms: number, value: Promise<T>) => (ms ? value.finally(() => new Promise((r) => setTimeout(r, ms))) : value);
  return {
    ...fs,
    stat: ((file: string) => later(file.endsWith(".lock") ? slow.lockStatMs : 0, fs.stat(file))) as typeof fs.stat,
    readFile: ((file: string, options: "utf8") => later(file.endsWith(".json") ? slow.recordReadMs : 0, fs.readFile(file, options))) as typeof fs.readFile,
    writeFile: ((file: string, data: string, options: object) => later(file.endsWith(".tmp") ? slow.recordWriteMs : 0, fs.writeFile(file, data, options))) as typeof fs.writeFile,
  };
});

const DAY = Date.parse("2026-11-02T12:00:00Z");

// What a lock names as where its pid lives, as the ledger writes it on this machine.
const here = (() => {
  try {
    return `${hostname()} ${readlinkSync("/proc/self/ns/pid")}`;
  } catch {
    return hostname();
  }
})();

async function ledgerAt(limit: bigint) {
  const path = join(await mkdtemp(join(tmpdir(), "daily-")), "spend.json");
  const clock = { now: DAY };
  return { path, clock, ledger: dailyLedger(path, limit, () => clock.now) };
}

describe("daily ledger", () => {
  it("says plainly when its folder cannot hold the record, and makes a missing one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "daily-"));
    const file = join(dir, "not-a-folder");
    await writeFile(file, "");
    const notFolder = `BRAINCHAIN_STATE_DIR is ${file}, which is not a folder, so the daily limit's record cannot be kept there.`;
    expect(stateDirProblem(file)).toContain(notFolder);
    await expect(dailyLedger(join(file, "spend.json"), 2n).reserve(1n)).rejects.toThrow(notFolder);
    expect(stateDirProblem(join(dir, "new", "folder"))).toBeUndefined();
    // Root can write anywhere, so only another account sees a folder it cannot write to.
    if (process.getuid?.() !== 0) {
      const locked = join(dir, "read-only");
      expect(stateDirProblem(locked)).toBeUndefined();
      await chmod(locked, 0o500);
      const readOnly = `BRAINCHAIN_STATE_DIR is ${locked}, which this account cannot write to, so the daily limit's record cannot be kept there.`;
      expect(stateDirProblem(locked)).toContain(readOnly);
      await expect(dailyLedger(join(locked, "spend.json"), 2n).reserve(1n)).rejects.toThrow(readOnly);
    }
  });

  it("refuses kernel folders as the state folder without touching them", () => {
    expect(stateDirProblem("/proc/brainchain")).toMatch(/system folder/);
    expect(stateDirProblem("/sys")).toMatch(/system folder/);
  });

  it("refuses what would pass the limit and starts again on the next UTC day", async () => {
    const { path, clock, ledger } = await ledgerAt(2n);
    expect(await ledger.reserve(1n)).toEqual({ day: "2026-11-02", amount: 1n });
    expect(await ledger.reserve(1n)).toBeDefined();
    expect(await ledger.reserve(1n)).toBeUndefined();
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ day: "2026-11-02", units: "2" });
    clock.now += 12 * 3_600_000;
    expect(await ledger.spentToday()).toBe(0n);
    expect(await ledger.reserve(2n)).toBeDefined();
  });

  it("frees a reservation only on the day it was made", async () => {
    const { clock, ledger } = await ledgerAt(5n);
    const kept = (await ledger.reserve(3n))!;
    await ledger.release(kept);
    expect(await ledger.spentToday()).toBe(0n);
    const yesterday = (await ledger.reserve(3n))!;
    clock.now += 24 * 3_600_000;
    await ledger.reserve(4n);
    await ledger.release(yesterday);
    expect(await ledger.spentToday()).toBe(4n);
  });

  it("stops paying when the record cannot be read", async () => {
    const { path, ledger } = await ledgerAt(5n);
    await writeFile(path, "{not json");
    await expect(ledger.reserve(1n)).rejects.toThrow(/cannot be read; fix or delete it/);
  });

  it("clears a lock left by a process that died", async () => {
    const { path, ledger } = await ledgerAt(5n);
    await writeFile(`${path}.lock`, "");
    const old = new Date(Date.now() - 60_000);
    await utimes(`${path}.lock`, old, old);
    expect(await ledger.reserve(1n)).toBeDefined();
  });

  it("gives a lock left by a process that died to one taker, when a second judged it stale just before", async () => {
    const { path, ledger } = await ledgerAt(1n);
    const other = dailyLedger(path, 1n, () => DAY);
    await writeFile(`${path}.lock`, "");
    const old = new Date(Date.now() - 60_000);
    await utimes(`${path}.lock`, old, old);
    // The second taker reads the stale lock's age while the first is about to clear it,
    // and acts on that reading only once the first holds a fresh lock.
    Object.assign(slow, { lockStatMs: 60, recordReadMs: 200 });
    try {
      const first = ledger.reserve(1n);
      await new Promise((r) => setTimeout(r, 30));
      const results = await Promise.all([first, other.reserve(1n)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ day: "2026-11-02", units: "1" });
    } finally {
      Object.assign(slow, { lockStatMs: 0, recordReadMs: 0 });
    }
  });

  it("never takes the lock from a live holder, however long it holds it", async () => {
    const { path, ledger } = await ledgerAt(1n);
    const other = dailyLedger(path, 1n, () => DAY);
    // The holder stalls inside its write until its lock looks twenty seconds old.
    slow.recordWriteMs = 300;
    try {
      const first = ledger.reserve(1n);
      await new Promise((r) => setTimeout(r, 100));
      const old = new Date(Date.now() - 20_000);
      await utimes(`${path}.lock`, old, old);
      const results = await Promise.all([first, other.reserve(1n)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ day: "2026-11-02", units: "1" });
    } finally {
      slow.recordWriteMs = 0;
    }
  });

  it("waits for another live process that holds the lock, and takes it once that process has gone", { timeout: 10_000 }, async () => {
    const { path, ledger } = await ledgerAt(5n);
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
    const gone = new Promise((r) => holder.once("exit", r));
    try {
      await writeFile(`${path}.lock`, JSON.stringify({ pid: holder.pid, space: here, id: "another process" }));
      const old = new Date(Date.now() - 60_000);
      await utimes(`${path}.lock`, old, old);
      let settled = false;
      const reserved = ledger.reserve(1n).finally(() => (settled = true));
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false);
      holder.kill();
      await gone;
      expect(await reserved).toBeDefined();
    } finally {
      holder.kill();
    }
  });

  it.each([
    ["a process that has exited", () => ({ pid: spawnSync(process.execPath, ["-e", ""]).pid, space: here, id: "exited" })],
    ["an earlier process that had this pid", () => ({ pid: process.pid, space: here, id: "earlier" })],
  ])("takes a fresh lock left by %s at once", async (_, holder) => {
    const { path, ledger } = await ledgerAt(5n);
    await writeFile(`${path}.lock`, JSON.stringify(holder()));
    const started = Date.now();
    expect(await ledger.reserve(1n)).toBeDefined();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it.each([
    ["another machine", { pid: process.pid, space: "elsewhere", id: "x" }],
    ["no usable pid", { pid: 0, space: here, id: "x" }],
  ])("judges a lock from %s by its age", async (_, holder) => {
    const { path, ledger } = await ledgerAt(5n);
    await writeFile(`${path}.lock`, JSON.stringify(holder));
    const old = new Date(Date.now() - 60_000);
    await utimes(`${path}.lock`, old, old);
    expect(await ledger.reserve(1n)).toBeDefined();
  });
});
