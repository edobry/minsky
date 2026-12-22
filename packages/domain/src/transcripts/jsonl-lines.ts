/**
 * Reads a JSONL file line by line, holding one piece of it at a time (mt#5909).
 *
 * Chat files grow to tens of megabytes. Read whole, one costs twice its size: a
 * single character above U+00FF makes JavaScript keep the entire string at two
 * bytes per character. Reading in pieces also gives the thread back between them.
 */
import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";

const NEWLINE = 0x0a;
const DEFAULT_CHUNK_BYTES = 256 * 1024;
/** Enough bytes to tell a rewritten file from one that only grew. */
const TAIL_BYTES = 64;

/**
 * Yields every line up to the size the file had when the read began, without the
 * newline. Lines that are appended meanwhile belong to the next read. A last line
 * without a newline is yielded as it is: it may be half-written.
 *
 * A file that cannot be opened has no lines. A file that is replaced, cut short or
 * rewritten during the read makes the read THROW, after its last line at the latest,
 * so a caller must not store anything before the loop has ended.
 */
export async function* readJsonlLines(
  path: string,
  chunkBytes: number = DEFAULT_CHUNK_BYTES
): AsyncGenerator<string, void, undefined> {
  let handle: FileHandle;
  try {
    handle = await fs.open(path, "r");
  } catch {
    // intentional-swallow: the file is gone or unreadable; the next event or sweep retries it
    return;
  }

  try {
    const { size, ino } = await handle.stat();
    const tail = await readTail(handle, size);
    const chunk = new Uint8Array(Math.max(1, Math.min(chunkBytes, size)));
    /** The start of a line that goes on in the next piece. Copies, because `chunk` is reused. */
    let unfinished: Uint8Array[] = [];

    for (let position = 0; position < size; ) {
      // A read can be over before the event loop has turned, so ask for the turn (mt#6012).
      if (position > 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const wanted = Math.min(chunk.length, size - position);
      const { bytesRead } = await handle.read(chunk, 0, wanted, position);
      if (bytesRead === 0) throw new TranscriptChangedDuringReadError(path);
      position += bytesRead;

      const bytes = chunk.subarray(0, bytesRead);
      let start = 0;
      for (;;) {
        const end = bytes.indexOf(NEWLINE, start);
        if (end === -1) break;
        const parts = [...unfinished, bytes.subarray(start, end)];
        unfinished = [];
        start = end + 1;
        yield decode(parts);
      }
      if (start < bytes.length) unfinished.push(bytes.slice(start));
    }
    if (unfinished.length > 0) yield decode(unfinished);

    // Deleted is fine: the open file was complete. Another file, or other bytes, is not.
    const current = await fs.stat(path).catch(() => null);
    const replaced = current !== null && current.ino !== ino;
    if (replaced || !sameBytes(tail, await readTail(handle, size)))
      throw new TranscriptChangedDuringReadError(path);
  } finally {
    await handle.close();
  }
}

export class TranscriptChangedDuringReadError extends Error {
  constructor(path: string) {
    super(`${path} was replaced, cut short or rewritten while it was read`);
    this.name = "TranscriptChangedDuringReadError";
  }
}

async function readTail(handle: FileHandle, size: number): Promise<Uint8Array> {
  const tail = new Uint8Array(Math.min(TAIL_BYTES, size));
  const { bytesRead } = await handle.read(tail, 0, tail.length, size - tail.length);
  return tail.subarray(0, bytesRead);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** Decodes a whole line at once, so a multi-byte character is never cut in two. */
function decode(parts: Uint8Array[]): string {
  const [only] = parts;
  if (parts.length === 1 && only) return new TextDecoder().decode(only);
  const line = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    line.set(part, offset);
    offset += part.length;
  }
  return new TextDecoder().decode(line);
}
