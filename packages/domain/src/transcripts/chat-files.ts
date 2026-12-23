/**
 * Reads of chat files for the checks of mt#6099: the list of all files, and the lines of a
 * piece of one. A line counts as the ingest counts it, which is when it parses
 * (`ClaudeCodeTranscriptSource.readSessionRaw`). Otherwise the places would not agree.
 *
 * Every function throws when the read fails. An unreadable folder is not an empty one.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";

import type { ChatFile, ReadLines } from "./save-delay";
import { parseJsonlLine } from "./transcript-line-fields";

const JSONL_EXT = ".jsonl";
/**
 * Files that are no chats: the Workflow tool's run journals. The ingest leaves them out
 * (`NON_CONVERSATION_BASENAMES` in `claude-code-transcript-source.ts`), and all of them
 * would share the one id `journal`.
 */
const NOT_A_CHAT = new Set(["journal.jsonl"]);
const NEWLINE = 0x0a;

/** The first read for the end of a file, and how much larger each further one is. */
const END_BYTES = 64 * 1024;
const END_GROWTH = 16;
/** Beyond this the end is taken as it is. Lines without a `uuid` are short. */
const MAX_END_BYTES = 16 * 1024 * 1024;

const isGone = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/**
 * Every chat file below `root`. Folders are read side by side: one after the other took
 * 4 s for 2,880 files on a busy machine, side by side 0.3 s (22 December 2026).
 */
export async function listChatFiles(root: string): Promise<ChatFile[]> {
  const files: ChatFile[] = [];
  const walk = async (dir: string, isRoot: boolean): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      // A folder that was removed since its parent was read holds no chats. The root must exist.
      if (!isRoot && isGone(error)) return;
      throw error;
    }
    await Promise.all(
      entries.map(async (entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return walk(path, false);
        if (!entry.isFile() || !entry.name.endsWith(JSONL_EXT)) return;
        if (NOT_A_CHAT.has(entry.name)) return;
        const file = await statChatFile(path);
        if (file) files.push(file);
      })
    );
  };
  await walk(root, true);
  return files;
}

/** Null when the file is gone. */
export async function statChatFile(path: string): Promise<ChatFile | null> {
  try {
    const { size, ino, mtimeMs } = await fs.stat(path);
    return { path, size, ino, mtimeMs };
  } catch (error) {
    if (isGone(error)) return null;
    throw error;
  }
}

async function readBytes(path: string, from: number, to: number): Promise<Uint8Array> {
  const handle = await fs.open(path, "r");
  try {
    const bytes = new Uint8Array(Math.max(0, to - from));
    let done = 0;
    while (done < bytes.length) {
      const { bytesRead } = await handle.read(bytes, done, bytes.length - done, from + done);
      if (bytesRead === 0) break;
      done += bytesRead;
    }
    return bytes.subarray(0, done);
  } finally {
    await handle.close();
  }
}

function uuidsOf(bytes: Uint8Array): Array<string | null> {
  return new TextDecoder()
    .decode(bytes)
    .split("\n")
    .flatMap((line) => {
      const parsed = parseJsonlLine(line.trim());
      if (!parsed) return [];
      return [typeof parsed.uuid === "string" ? parsed.uuid : null];
    });
}

/** The complete lines between two places of a file. `from` must be the start of a line. */
export async function readChatLines(path: string, from: number, to: number): Promise<ReadLines> {
  const bytes = await readBytes(path, from, to);
  const lastNewline = bytes.lastIndexOf(NEWLINE);
  if (lastNewline === -1) return { uuids: [], end: from };
  return { uuids: uuidsOf(bytes.subarray(0, lastNewline)), end: from + lastNewline + 1 };
}

/**
 * The last complete lines of a file up to `size`, reaching back to one with a `uuid`.
 * `whole` says that these are all lines of the file.
 */
export async function readChatEnd(
  path: string,
  size: number
): Promise<ReadLines & { whole: boolean }> {
  for (let wanted = END_BYTES; ; wanted *= END_GROWTH) {
    const start = Math.max(0, size - wanted);
    const bytes = await readBytes(path, start, size);
    const lastNewline = bytes.lastIndexOf(NEWLINE);
    // From the middle of the file the first line is cut, so the lines begin behind it.
    const firstLine = start === 0 ? 0 : bytes.indexOf(NEWLINE) + 1;
    const isLast = start === 0 || wanted >= MAX_END_BYTES;
    if (lastNewline === -1) {
      // No line ends here. Later lines are still counted right: the rest of this one does not parse.
      if (isLast) return { uuids: [], end: start === 0 ? 0 : size, whole: start === 0 };
      continue;
    }
    const uuids = firstLine > lastNewline ? [] : uuidsOf(bytes.subarray(firstLine, lastNewline));
    if (isLast || uuids.some((uuid) => uuid !== null)) {
      return { uuids, end: start + lastNewline + 1, whole: start === 0 };
    }
  }
}
