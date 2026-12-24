/**
 * Where a Claude chat keeps its lines on this machine.
 *
 * A chat is `<Claude home>/projects/<project>/<chat id>.jsonl`. Only that level
 * is searched: the files in a chat's `subagents/` folder are written by the
 * chat for its helpers and never hold what a person typed.
 */
import { closeSync, fstatSync, openSync, readSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { parseJsonlLine } from "../transcripts/transcript-line-fields";

/** The file access the lookup needs. Injected, so a test reads no real chat. */
export interface ChatFileIo {
  /** The names in a folder; none when it is no folder. */
  list(dir: string): string[];
  /** The text of a file from a byte on, or null when it cannot be read. */
  read(path: string, from?: number): string | null;
  env: Record<string, string | undefined>;
  home: string;
}

/** A chat id is a file name. Anything that could leave the folder is no id. */
const CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** The files of a Claude chat. Several when the same chat exists under more than one project. */
export function claudeChatFiles(chat: string, io: Pick<ChatFileIo, "list" | "env" | "home">) {
  if (!CHAT_ID.test(chat)) return [];
  const projects = join(io.env["CLAUDE_CONFIG_DIR"] ?? join(io.home, ".claude"), "projects");
  return io
    .list(projects)
    .filter((project) => io.list(join(projects, project)).includes(`${chat}.jsonl`))
    .map((project) => join(projects, project, `${chat}.jsonl`));
}

/** The lines of one file read so far, and how far it was read. */
interface ReadSoFar {
  lines: unknown[];
  /** The byte after the last whole line. */
  bytes: number;
}

const parsed = (text: string): unknown[] =>
  text
    .split("\n")
    .filter((line) => line.trim())
    .map(parseJsonlLine);

/**
 * A reader of one Claude chat that reads each file once and after that only
 * what was added to it. A chat's file only grows, and a long chat's file is
 * large; a caller that waits for a message looks many times.
 *
 * Each call gives the parsed lines of each file, or null when the chat has no
 * file. A last line that is still being written is given once it is whole.
 *
 * @throws when a file exists and cannot be read: a caller must not take that for "not there".
 */
export function chatReader(chat: string, io: ChatFileIo): () => unknown[][] | null {
  const soFar = new Map<string, ReadSoFar>();
  return () => {
    const files = claudeChatFiles(chat, io);
    if (files.length === 0) return null;
    return files.map((path) => {
      const had = soFar.get(path) ?? { lines: [], bytes: 0 };
      const added = io.read(path, had.bytes);
      if (added === null) throw new Error(`Cannot read the chat file ${path}`);
      const end = added.lastIndexOf("\n") + 1;
      const whole = added.slice(0, end);
      const now = {
        lines: [...had.lines, ...parsed(whole)],
        bytes: had.bytes + Buffer.byteLength(whole),
      };
      soFar.set(path, now);
      // A file that does not end on a line break: its last line counts when it is whole.
      const last = added.slice(end).trim() ? parseJsonlLine(added.slice(end)) : null;
      return last === null ? now.lines : [...now.lines, last];
    });
  };
}

/** The parsed lines of each file of a Claude chat, read once, or null when it has no file. */
export function readClaudeChat(chat: string, io: ChatFileIo): unknown[][] | null {
  return chatReader(chat, io)();
}

/** The real files of this machine. */
export function machineChatFileIo(): ChatFileIo {
  return {
    list: (dir) => {
      try {
        return readdirSync(dir);
      } catch {
        // intentional-swallow: a missing or unreadable folder holds no chat.
        return [];
      }
    },
    read: (path, from = 0) => {
      let file: number | undefined;
      try {
        file = openSync(path, "r");
        const length = Math.max(0, fstatSync(file).size - from);
        const bytes = Buffer.alloc(length);
        const got = length > 0 ? readSync(file, bytes, 0, length, from) : 0;
        return bytes.subarray(0, got).toString("utf8");
      } catch {
        // intentional-swallow: the caller turns null into its own error.
        return null;
      } finally {
        if (file !== undefined) closeSync(file);
      }
    },
    env: process.env,
    home: homedir(),
  };
}
