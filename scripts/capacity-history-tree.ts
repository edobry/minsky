import { lstat, opendir } from "node:fs/promises";
import type { EntryKind, FileTree } from "../packages/domain/src/capacity/history-preview";
export const MAX_CODEX_FILES = 100_000;
const kindOf = (entry: {
  isSymbolicLink(): boolean;
  isFile(): boolean;
  isDirectory(): boolean;
}): EntryKind =>
  entry.isSymbolicLink()
    ? "other"
    : entry.isFile()
      ? "file"
      : entry.isDirectory()
        ? "directory"
        : "other";

/** Local filesystem, read incrementally: `opendir` yields one entry at a time. */
export const localTree: FileTree = {
  kind: async (path) => kindOf(await lstat(path)),
  async *entries(dir) {
    for await (const entry of await opendir(dir)) yield { name: entry.name, kind: kindOf(entry) };
  },
};
