/**
 * Reads a JSONL file line by line, holding one piece of it at a time (mt#5909).
 *
 * Chat files grow to tens of megabytes. Read whole, one costs twice its size: a
 * single character above U+00FF makes JavaScript keep the entire string at two
 * bytes per character. Reading in pieces also gives the thread back between them.
 */
import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";

import { parseJsonlLine } from "./transcript-line-fields";

const NEWLINE = 0x0a;
const DEFAULT_CHUNK_BYTES = 256 * 1024;
/** Enough bytes to tell a rewritten file from one that only grew: they reach the last line's id. */
const TAIL_BYTES = 1024;

/** A place right behind a line of a file, and what a later read recognizes it by. */
export interface FilePosition {
  offset: number;
  ino: number;
  /** The bytes in front of the place. */
  before: Uint8Array;
}

export interface JsonlOpenOptions {
  open?: typeof fs.open;
  throwOnOpenError?: boolean;
}

/**
 * Yields every line up to the size the file had when the read began, without the
 * newline. Lines that are appended meanwhile belong to the next read. A last line
 * without a newline is yielded as it is: it may be half-written.
 *
 * Returns the place where the next read can go on, which is in front of a half-written
 * line. There is none when the last line is complete but has no newline yet: its place
 * would be read twice.
 *
 * An open error yields no lines unless throwOnOpenError is set. A file that is replaced, cut short or
 * rewritten during the read makes the read THROW, after its last line at the latest,
 * so a caller must not store anything before the loop has ended.
 *
 * @param from - Where an earlier read of the file ended. Throws {@link FilePositionLostError},
 *   before the first line, when the file is not the same up to there.
 */
export async function* readJsonlLines(
  path: string,
  {
    chunkBytes = DEFAULT_CHUNK_BYTES,
    from,
    open = fs.open,
    throwOnOpenError,
  }: JsonlOpenOptions & { chunkBytes?: number; from?: FilePosition } = {}
): AsyncGenerator<string, FilePosition | undefined, undefined> {
  let handle: FileHandle;
  try {
    handle = await open(path, "r");
  } catch (err) {
    if (throwOnOpenError) throw err;
    // intentional-swallow: the file is gone or unreadable; the next event or sweep retries it
    return undefined;
  }

  try {
    const { size, ino } = await handle.stat();
    if (from) {
      const isSame =
        from.ino === ino &&
        from.offset <= size &&
        sameBytes(from.before, await readBefore(handle, from.offset));
      if (!isSame) throw new FilePositionLostError(path);
    }
    const start = from?.offset ?? 0;
    const tail = await readBefore(handle, size);
    const chunk = new Uint8Array(Math.max(1, Math.min(chunkBytes, size - start)));
    let lineEnd = start;
    /** The start of a line that goes on in the next piece. Copies, because `chunk` is reused. */
    let unfinished: Uint8Array[] = [];

    for (let position = start; position < size; ) {
      // A read can be over before the event loop has turned, so ask for the turn (mt#6012).
      if (position > start) await new Promise<void>((resolve) => setImmediate(resolve));
      const wanted = Math.min(chunk.length, size - position);
      const { bytesRead } = await handle.read(chunk, 0, wanted, position);
      if (bytesRead === 0) throw new TranscriptChangedDuringReadError(path);

      const bytes = chunk.subarray(0, bytesRead);
      let lineStart = 0;
      for (;;) {
        const end = bytes.indexOf(NEWLINE, lineStart);
        if (end === -1) break;
        const parts = [...unfinished, bytes.subarray(lineStart, end)];
        unfinished = [];
        lineStart = end + 1;
        lineEnd = position + lineStart;
        yield decode(parts);
      }
      if (lineStart < bytes.length) unfinished.push(bytes.slice(lineStart));
      position += bytesRead;
    }
    const lastLine = unfinished.length > 0 ? decode(unfinished) : undefined;
    if (lastLine !== undefined) yield lastLine;

    // Deleted is fine: the open file was complete. Another file, or other bytes, is not.
    const current = await fs.stat(path).catch(() => null);
    const replaced = current !== null && current.ino !== ino;
    if (replaced || !sameBytes(tail, await readBefore(handle, size)))
      throw new TranscriptChangedDuringReadError(path);

    if (lastLine !== undefined && isCompleteJson(lastLine)) return undefined;
    return { offset: lineEnd, ino, before: await readBefore(handle, lineEnd) };
  } finally {
    await handle.close();
  }
}

/** Like {@link readJsonlLines}, but yields the parsed objects and skips all other lines. */
export async function* readJsonlObjects(
  path: string,
  from?: FilePosition,
  options?: JsonlOpenOptions
): AsyncGenerator<Record<string, unknown>, FilePosition | undefined, undefined> {
  let end: FilePosition | undefined;
  const lines = (async function* () {
    end = yield* readJsonlLines(path, { ...options, from });
  })();
  for await (const line of lines) {
    const parsed = parseJsonlLine(line.trim());
    if (parsed) yield parsed;
  }
  return end;
}

/** The parsed objects that lie completely within the last bytes of a file. */
export async function readLastJsonlObjects(
  path: string,
  bytes: number
): Promise<Array<Record<string, unknown>>> {
  const handle = await fs.open(path, "r");
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes);
    const end = new Uint8Array(size - start);
    const { bytesRead } = await handle.read(end, 0, end.length, start);
    const lines = decode([end.subarray(0, bytesRead)]).split("\n");
    return lines.slice(start === 0 ? 0 : 1).flatMap((line) => {
      const parsed = parseJsonlLine(line.trim());
      return parsed ? [parsed] : [];
    });
  } finally {
    await handle.close();
  }
}

export class FilePositionLostError extends Error {
  constructor(path: string) {
    super(`${path} is not the file any more that was read before`);
    this.name = "FilePositionLostError";
  }
}

export class TranscriptChangedDuringReadError extends Error {
  constructor(path: string) {
    super(`${path} was replaced, cut short or rewritten while it was read`);
    this.name = "TranscriptChangedDuringReadError";
  }
}

async function readBefore(handle: FileHandle, offset: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(Math.min(TAIL_BYTES, offset));
  const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset - bytes.length);
  return bytes.subarray(0, bytesRead);
}

function isCompleteJson(line: string): boolean {
  try {
    JSON.parse(line);
    return true;
  } catch {
    // intentional-swallow: a half-written line is the expected case
    return false;
  }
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
