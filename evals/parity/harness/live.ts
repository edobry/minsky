/**
 * Tests that need live Python.
 *
 * Without `PARITY_LIVE=1` such a test is registered as skipped, with what it needs in its name,
 * so a run without Python says what it did not check. With `PARITY_LIVE=1` it runs, and a
 * missing `uv` then fails it: a live run that quietly skipped would read as a pass.
 */
import { test } from "bun:test";
import { liveRequested } from "./oracle";

export const LIVE_TIMEOUT_MS = 300_000;

const NEEDS = "needs PARITY_LIVE=1, uv and the locked Python of evals/";

export function liveTest(name: string, run: () => Promise<void>): void {
  if (liveRequested()) test(name, run, LIVE_TIMEOUT_MS);
  else test.skip(`${name} (${NEEDS})`, () => {});
}
