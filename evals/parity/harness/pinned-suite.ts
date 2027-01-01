/**
 * The pinned task suite, for tests that read real task folders.
 *
 * It is a checkout of its own and not in version control: `evals/suite`, or the folder that
 * `PARITY_SUITE` names. (The benchmark's own variable for it, `MINSKY_EVALS_SUITE`, does not reach
 * a test: `tests/setup.ts` removes the settings of the machine.) A test over the suite runs only
 * live. Without the suite it is registered as skipped, with what it needs in its name.
 */
import { test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LIVE_TIMEOUT_MS } from "./live";
import { liveRequested } from "./oracle";

const TASKS = join(
  process.env.PARITY_SUITE ?? resolve(import.meta.dir, "..", "..", "suite"),
  "v2",
  "tasks"
);
const NEEDS = "needs PARITY_LIVE=1, uv and the pinned task suite: evals/suite, or PARITY_SUITE";

export interface TaskFile {
  readonly task: string;
  readonly text: string;
}

/** The file of that name in every task folder that has it, in the order of the folders' names. */
export function taskFiles(name: string): TaskFile[] {
  return readdirSync(TASKS)
    .sort()
    .map((task) => ({ task, path: join(TASKS, task, name) }))
    .filter(({ path }) => existsSync(path))
    .map(({ task, path }) => ({ task, text: readFileSync(path, "utf8") }));
}

/** The folder of the task folders, and their names in order. */
export function suiteTasks(): { folder: string; names: string[] } {
  return { folder: TASKS, names: readdirSync(TASKS).sort() };
}

const RECORDS = resolve(import.meta.dir, "..", "..", "pilot", "preflight");

/** The preflight records that lie in the repository, in the order of their names. */
export function preflightRecords(): { name: string; text: string }[] {
  return readdirSync(RECORDS)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(RECORDS, name), "utf8") }));
}

/** The SHA-256 of a text, as hex digits. */
export function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function suiteTest(name: string, run: () => Promise<void>): void {
  if (liveRequested() && existsSync(TASKS)) test(name, run, LIVE_TIMEOUT_MS);
  else test.skip(`${name} (${NEEDS})`, () => {});
}
