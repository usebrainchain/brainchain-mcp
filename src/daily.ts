// The daily limit is kept on disk, so restarting the server, or a second server
// paying from the same wallet, does not reset what the wallet may spend today.
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readlinkSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";

/** A lock that names no holder this machine can ask about is judged abandoned at this age. */
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 5_000;
/** Clearing a lock takes a few system calls, so a marker older than this was left by a crash. */
const TAKEOVER_STALE_MS = 5_000;

/** Where a pid names one process: this machine and, on Linux, this container's process namespace. */
function pidSpace(): string {
  try {
    return `${hostname()} ${readlinkSync("/proc/self/ns/pid")}`;
  } catch {
    return hostname();
  }
}

/** Written into each lock this process takes. The id tells it apart from an earlier process that had the same pid. */
const self = { pid: process.pid, space: pidSpace(), id: randomUUID() };
/** The locks this process holds right now. */
const holding = new Set<string>();

export interface Reservation {
  day: string;
  amount: bigint;
}

export interface DailyLedger {
  /** Reserves `amount` against today's limit, or returns undefined when it would pass it. */
  reserve(amount: bigint): Promise<Reservation | undefined>;
  /** Returns a reservation that was never charged; one from an earlier day is already spent. */
  release(reservation: Reservation): Promise<void>;
  spentToday(): Promise<bigint>;
}

/** The UTC date, which is when the limit resets. */
export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function stateDirMessage(dir: string, error: unknown, what = "daily limit's record"): string {
  const { code } = error as NodeJS.ErrnoException;
  const which =
    code === "EEXIST" || code === "ENOTDIR"
      ? "is not a folder"
      : code === "EACCES" || code === "EPERM"
        ? "this account cannot write to"
        : code === "EROFS"
          ? "is on a read-only disk"
          : `cannot be used (${code ?? String(error)})`;
  return `BRAINCHAIN_STATE_DIR is ${dir}, which ${which}, so the ${what} cannot be kept there. Set it to a folder this account can write, then restart the server.`;
}

/** Why `what` cannot be kept in `dir`, creating the folder if it is missing; undefined when it can. */
export function stateDirProblem(dir: string, what = "daily limit's record"): string | undefined {
  const full = resolve(dir);
  // Kernel folders accept odd writes or block on them; no record belongs there.
  if (/^\/(proc|sys|dev)(\/|$)/.test(full)) return `BRAINCHAIN_STATE_DIR is ${dir}, which is a system folder, so the ${what} cannot be kept there. Set it to a folder this account can write, then restart the server.`;
  let existing = full;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  try {
    accessSync(existing, constants.W_OK);
    mkdirSync(full, { recursive: true });
    accessSync(dir, constants.W_OK);
    return undefined;
  } catch (error) {
    return stateDirMessage(dir, error, what);
  }
}

/** How long ago a file was last written, or 0 when it is gone. */
const ageOf = (file: string) => stat(file).then((s) => Date.now() - s.mtimeMs, () => 0);

async function claim(file: string): Promise<void> {
  const handle = await open(file, "wx");
  holding.add(resolve(file));
  try {
    await handle.writeFile(JSON.stringify(self));
  } catch (error) {
    await handle.close();
    await free(file);
    throw error;
  }
  await handle.close();
}

async function free(file: string): Promise<void> {
  holding.delete(resolve(file));
  await rm(file, { force: true });
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process runs under another account.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Whether the process that took a lock has gone without removing it. A live holder keeps its lock however long it
 * takes. A lock that names no holder, from an older version or still being written, or one taken on another machine
 * or in another container, whose processes cannot be asked about, goes by its age.
 */
async function abandoned(file: string, staleMs: number): Promise<boolean> {
  let holder: { pid?: unknown; space?: unknown; id?: unknown } | undefined;
  try {
    holder = JSON.parse(await readFile(file, "utf8")) as typeof holder;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
  }
  const pid = holder?.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || holder?.space !== self.space) return (await ageOf(file)) > staleMs;
  if (pid === self.pid) return holder.id !== self.id || !holding.has(resolve(file));
  return !running(pid);
}

/**
 * Removes a lock its holder left behind. The marker lets one process at a time judge and remove it, since removing a
 * lock another process has just taken would give the lock to both.
 */
async function clearAbandoned(lockPath: string): Promise<boolean> {
  if (!(await abandoned(lockPath, LOCK_STALE_MS))) return false;
  const marker = `${lockPath}.takeover`;
  try {
    await claim(marker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (await abandoned(marker, TAKEOVER_STALE_MS)) await rm(marker, { force: true });
    return false;
  }
  try {
    if (!(await abandoned(lockPath, LOCK_STALE_MS))) return false;
    await rm(lockPath, { force: true });
    return true;
  } finally {
    await free(marker);
  }
}

/** Runs `work` while no other call or server that takes the same lock can touch the file at `path`. */
export async function locked<T>(path: string, what: string, work: () => Promise<T>): Promise<T> {
  const lockPath = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true }).catch((error: unknown) => {
    throw new Error(stateDirMessage(dirname(path), error, what));
  });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await claim(lockPath);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error(stateDirMessage(dirname(path), error, what));
    }
    if (await clearAbandoned(lockPath)) continue;
    if (Date.now() > deadline) throw new Error(`The ${what} at ${path} is locked by another process; try again`);
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    return await work();
  } finally {
    await free(lockPath);
  }
}

/** Writes the whole file or nothing; the caller holds its lock. */
export async function replaceFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, path);
}

export function dailyLedger(path: string, limit: bigint, now: () => number = Date.now): DailyLedger {
  const inFile = <T>(work: () => Promise<T>) => locked(path, "daily limit's record", work);

  async function read(): Promise<bigint> {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0n;
      throw error;
    }
    // An unreadable record must not reset the limit to zero.
    const record = (() => {
      try {
        return JSON.parse(raw) as { day?: unknown; units?: unknown };
      } catch {
        return undefined;
      }
    })();
    if (typeof record?.day !== "string" || typeof record.units !== "string" || !/^\d+$/.test(record.units)) {
      throw new Error(`The daily spending record at ${path} cannot be read; fix or delete it to pay again`);
    }
    return record.day === utcDay(now()) ? BigInt(record.units) : 0n;
  }

  const write = (units: bigint) => replaceFile(path, JSON.stringify({ day: utcDay(now()), units: units.toString() }));

  return {
    reserve: (amount) =>
      inFile(async () => {
        const spent = await read();
        if (spent + amount > limit) return undefined;
        await write(spent + amount);
        return { day: utcDay(now()), amount };
      }),
    release: (reservation) =>
      inFile(async () => {
        if (reservation.day !== utcDay(now())) return;
        const spent = await read();
        await write(spent > reservation.amount ? spent - reservation.amount : 0n);
      }),
    spentToday: () => inFile(read),
  };
}
