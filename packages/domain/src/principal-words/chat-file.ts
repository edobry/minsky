/**
 * Where a Claude chat keeps its lines on this machine.
 *
 * A chat is `<Claude home>/projects/<project>/<chat id>.jsonl`. Only that level
 * is searched: the files in a chat's `subagents/` folder are written by the
 * chat for its helpers and never hold what a person typed.
 */
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { parseJsonlLine } from "../transcripts/transcript-line-fields";

/** The file access the lookup needs. Injected, so a test reads no real chat. */
export interface ChatFileIo {
  /** The names in a folder; none when it is no folder. */
  list(dir: string): string[];
  /** The text of a file, or null when it cannot be read. */
  read(path: string): string | null;
  env: Record<string, string | undefined>;
  home: string;
}

/** A chat id is a file name. Anything that could leave the folder is no id. */
const CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,}$/;

/** The files of a Claude chat. Several when the same chat exists under more than one project. */
export function claudeChatFiles(chat: string, io: Pick<ChatFileIo, "list" | "env" | "home">) {
  if (!CHAT_ID.test(chat)) return [];
  const projects = join(io.env["CLAUDE_CONFIG_DIR"] ?? join(io.home, ".claude"), "projects");
  return io
    .list(projects)
    .filter((project) => io.list(join(projects, project)).includes(`${chat}.jsonl`))
    .map((project) => join(projects, project, `${chat}.jsonl`));
}

/**
 * The parsed lines of each file of a Claude chat, or null when it has no file.
 *
 * @throws when a file exists and cannot be read: a caller must not take that for "not there".
 */
export function readClaudeChat(chat: string, io: ChatFileIo): unknown[][] | null {
  const files = claudeChatFiles(chat, io);
  if (files.length === 0) return null;
  return files.map((path) => {
    const text = io.read(path);
    if (text === null) throw new Error(`Cannot read the chat file ${path}`);
    return text
      .split("\n")
      .filter((line) => line.trim())
      .map(parseJsonlLine);
  });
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
    read: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        // intentional-swallow: the caller turns null into its own error.
        return null;
      }
    },
    env: process.env,
    home: homedir(),
  };
}
