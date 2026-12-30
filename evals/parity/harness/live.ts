/**
 * Tests that need live Python.
 *
 * Without `PARITY_LIVE=1` such a test is registered as skipped, with what it needs in its name,
 * so a run without Python says what it did not check. With `PARITY_LIVE=1` it runs, and a
 * missing `uv` then fails it: a live run that quietly skipped would read as a pass.
 */
import { test } from "bun:test";
import { delimiter } from "node:path";
import { liveRequested } from "./oracle";

export const LIVE_TIMEOUT_MS = 300_000;

const NEEDS = "needs PARITY_LIVE=1, uv and the locked Python of evals/";

export function liveTest(name: string, run: () => Promise<void>): void {
  if (liveRequested()) test(name, run, LIVE_TIMEOUT_MS);
  else test.skip(`${name} (${NEEDS})`, () => {});
}

const NEEDS_RECORDS = `${NEEDS}, and PARITY_RECORDS: the folders that hold trial records`;

/**
 * A test over real trial records. It runs only live, and only when `PARITY_RECORDS` names the
 * folders to read, separated like `PATH`; it is handed those folders. No record is part of the
 * repository, so without them it is registered as skipped.
 */
export function recordsTest(name: string, run: (folders: string[]) => Promise<void>): void {
  const folders = (process.env.PARITY_RECORDS ?? "").split(delimiter).filter((it) => it !== "");
  if (liveRequested() && folders.length > 0) test(name, () => run(folders), LIVE_TIMEOUT_MS);
  else test.skip(`${name} (${NEEDS_RECORDS})`, () => {});
}
