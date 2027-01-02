import { closeSync, existsSync, openSync, readSync, truncateSync, writeSync } from "node:fs";

/** How much of a file is read at a time. */
export const CHUNK_BYTES = 1 << 20;

export interface JsonLinesOptions {
  /** Cuts a last line a crash left without its newline from the file too, which the next append would otherwise run into. */
  truncate?: boolean;
  /** Bytes read at a time; a test passes a few to cut lines and characters across reads. */
  chunk?: number;
}

/** A row of a file of JSON lines, and where its line is: the byte it starts at and its length, without the newline. */
export interface JsonSpan {
  value: unknown;
  offset: number;
  length: number;
}

/**
 * The rows of a file of JSON lines, parsed one line at a time, so loading a file of any size holds one chunk of it and
 * the line that chunk ends in, never the whole text. A last line without its newline is one a crash cut short and is
 * left out; blank lines are skipped; a missing file has no rows. Lines are split on the byte for a newline, which UTF-8
 * never uses inside a character, so a character a chunk cuts in two is put back together before it is read.
 */
export function* jsonLines(path: string, options: JsonLinesOptions = {}): Generator<unknown, void, undefined> {
  for (const { value } of jsonSpans(path, options)) yield value;
}

/** The rows of a file of JSON lines as `jsonLines` reads them, each with where its line is, so it can be read again alone. */
export function* jsonSpans(path: string, { truncate = false, chunk = CHUNK_BYTES }: JsonLinesOptions = {}): Generator<JsonSpan, void, undefined> {
  if (!existsSync(path)) return;
  const fd = openSync(path, "r");
  const buffer = Buffer.alloc(chunk);
  // The start of a line the last read ended inside, copied, since the buffer is read into again.
  let carried: Buffer[] = [];
  let offset = 0;
  // Where the last whole line ends: the file is cut back to it when it ends in a line with no newline.
  let whole = 0;
  try {
    for (let read = readSync(fd, buffer, 0, chunk, offset); read > 0; read = readSync(fd, buffer, 0, chunk, offset)) {
      const part = buffer.subarray(0, read);
      let start = 0;
      for (let end = part.indexOf(0x0a); end !== -1; end = part.indexOf(0x0a, start)) {
        const bytes = carried.length ? Buffer.concat([...carried, part.subarray(start, end)]) : part.subarray(start, end);
        carried = [];
        const begins = whole;
        start = end + 1;
        whole = offset + start;
        const line = bytes.toString("utf8");
        if (line.trim()) yield { value: JSON.parse(line) as unknown, offset: begins, length: bytes.length };
      }
      if (start < read) carried.push(Buffer.from(part.subarray(start)));
      offset += read;
    }
  } finally {
    closeSync(fd);
  }
  if (truncate && whole < offset) truncateSync(path, whole);
}

/** The row on one line of a file, read alone from where `jsonSpans` found it. */
export function readSpan(fd: number, offset: number, length: number): unknown {
  const bytes = Buffer.allocUnsafe(length);
  for (let done = 0; done < length; ) {
    const read = readSync(fd, bytes, done, length - done, offset + done);
    if (read === 0) throw new Error(`A line ends before its ${length} bytes: the file is shorter than its index says.`);
    done += read;
  }
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

/** Writes all of `bytes` at the end of a file opened to append, however many writes that takes. */
export function writeAll(fd: number, bytes: Buffer): void {
  for (let done = 0; done < bytes.length; ) done += writeSync(fd, bytes, done, bytes.length - done);
}
