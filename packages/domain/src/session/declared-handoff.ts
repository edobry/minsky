/**
 * Finds the handoff note a task spec asks for outside the session workspace
 * (mt#5610).
 *
 * A research or verification task can direct its worker to keep every artifact
 * in a directory of its own and to end with a handoff note there. Its workspace
 * then stays clean by design, and the note is the only sign that the work was
 * done. This module reads the note's path from the spec and its modification
 * time from disk. It never opens the note.
 *
 * It sees files on the machine it runs on. A server on another machine finds
 * nothing, which leaves the classification as it was without this evidence.
 */
import * as path from "path";

/** A handoff note, named in the task spec, that was written after the dispatch started. */
export interface DeclaredHandoff {
  path: string;
  writtenAtMs: number;
}

/** `mt<your numeric task id>` in a spec stands for the task's own number. */
const TASK_ID_PLACEHOLDER = /<[^<>\n]*\btask[ -]?id\b[^<>\n]*>/gi;

/** An absolute or home-relative path that ends in `handoff.md`. */
const HANDOFF_PATH = /(?<![\w./~-])~?\/[^\s`'"()<>[\]]*handoff\.md\b/gi;

/** A task number inside a path, as in `mt5573/` or `mt-5573-handoff.md`. */
const TASK_NUMBER = /(?<![a-z0-9])mt[-#]?(\d+)/gi;

function namesAnotherTask(candidate: string, taskNumber: string): boolean {
  const numbers = [...candidate.matchAll(TASK_NUMBER)].map((match) => match[1]);
  return numbers.length > 0 && !numbers.includes(taskNumber);
}

/**
 * The handoff paths a spec declares for its own task, absolute and without
 * duplicates. A path that carries only other tasks' numbers is a note to read,
 * not the one this dispatch was asked to write.
 */
export function declaredHandoffPaths(spec: string, taskId: string, homeDir: string): string[] {
  const taskNumber = taskId.replace(/^.*#/, "");
  const text = spec.replace(TASK_ID_PLACEHOLDER, taskNumber);
  const paths = [...text.matchAll(HANDOFF_PATH)]
    .map((match) => match[0])
    .filter((candidate) => !namesAnotherTask(candidate, taskNumber))
    .map((candidate) =>
      path.resolve(candidate.startsWith("~") ? path.join(homeDir, candidate.slice(1)) : candidate)
    );
  return [...new Set(paths)];
}

/**
 * The most recently written declared handoff, or null when none was written
 * since `startedAtMs`. An older file belongs to earlier work.
 */
export async function findDeclaredHandoff(input: {
  spec: string;
  taskId: string;
  startedAtMs: number;
  homeDir: string;
  /** Modification time of a file, or null when it does not exist. */
  modifiedAtMs: (filePath: string) => Promise<number | null>;
}): Promise<DeclaredHandoff | null> {
  const paths = declaredHandoffPaths(input.spec, input.taskId, input.homeDir);
  const found = await Promise.all(
    paths.map(async (filePath) => ({
      path: filePath,
      writtenAtMs: await input.modifiedAtMs(filePath),
    }))
  );
  let latest: DeclaredHandoff | null = null;
  for (const { path: filePath, writtenAtMs } of found) {
    if (writtenAtMs === null || writtenAtMs < input.startedAtMs) continue;
    if (latest === null || writtenAtMs > latest.writtenAtMs) {
      latest = { path: filePath, writtenAtMs };
    }
  }
  return latest;
}
