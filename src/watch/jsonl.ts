import { closeSync, existsSync, openSync, readSync, truncateSync } from "node:fs";

/** How much of a file is read at a time. */
export const CHUNK_BYTES = 1 << 20;

export interface JsonLinesOptions {
  /** Cuts a last line a crash left without its newline from the file too, which the next append would otherwise run into. */
  truncate?: boolean;
  /** Bytes read at a time; a test passes a few to cut lines and characters across reads. */
  chunk?: number;
}

/**
 * The rows of a file of JSON lines, parsed one line at a time, so loading a file of any size holds one chunk of it and
 * the line that chunk ends in, never the whole text. A last line without its newline is one a crash cut short and is
 * left out; blank lines are skipped; a missing file has no rows. Lines are split on the byte for a newline, which UTF-8
 * never uses inside a character, so a character a chunk cuts in two is put back together before it is read.
 */
export function* jsonLines(path: string, { truncate = false, chunk = CHUNK_BYTES }: JsonLinesOptions = {}): Generator<unknown, void, undefined> {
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
        start = end + 1;
        whole = offset + start;
        const line = bytes.toString("utf8");
        if (line.trim()) yield JSON.parse(line) as unknown;
      }
      if (start < read) carried.push(Buffer.from(part.subarray(start)));
      offset += read;
    }
  } finally {
    closeSync(fd);
  }
  if (truncate && whole < offset) truncateSync(path, whole);
}
