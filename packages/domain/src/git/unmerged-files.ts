import type { execAsync } from "@minsky/shared/exec";
import { type ConflictFile, FileConflictStatus } from "./conflict-detection-types";

const unmerged = new Map<string, FileConflictStatus>([
  ["UU", FileConflictStatus.MODIFIED_BOTH],
  ["AA", FileConflictStatus.ADDED_BOTH],
  ["DD", FileConflictStatus.DELETED_BOTH],
  ["DU", FileConflictStatus.DELETED_BY_US],
  ["UD", FileConflictStatus.DELETED_BY_THEM],
  ["AU", FileConflictStatus.ADDED_BY_US],
  ["UA", FileConflictStatus.ADDED_BY_THEM],
]);

/** Porcelain v1 with -z leaves names literal, including quotes, arrows and newlines. */
export async function readUnmergedFiles(
  run: typeof execAsync,
  options: Parameters<typeof execAsync>[1]
): Promise<ConflictFile[]> {
  const { stdout } = await run("git status --porcelain -z", options);
  const entries = stdout.split("\0");
  const files: ConflictFile[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    // A rename or copy has a second record with just the original name.
    // That name can itself start with a conflict code.
    if (/[RC]/.test(code)) index++;
    const status = unmerged.get(code);
    if (status && entry[2] === " " && entry.length > 3) {
      files.push({ path: entry.slice(3), status });
    }
  }
  return files;
}
