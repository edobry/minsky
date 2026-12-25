#!/usr/bin/env bun
/**
 * Read the retired quick check's trial records and saved CI runs offline by default.
 * The optional --fetch-ci requests GitHub run metadata and replaces ci-runs.json.
 * Neither mode starts a check or watcher. See docs/push-check.md.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { defaultState } from "./push-check/commit";
import { compare, fetchCiRuns, render, unseen, type CiRun } from "./push-check/report";
import { readRecordLines } from "./push-check/watch";

const REQUEST_LIMIT_MS = 30_000;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      state: { type: "string", default: defaultState() },
      "fetch-ci": { type: "boolean", default: false },
      out: { type: "string" },
    },
  });
  const { records, unreadable } = readRecordLines(values.state);
  if (records.length === 0) {
    console.error(`No trial records in this archive: ${values.state}`);
    return 2;
  }
  const runsFile = join(values.state, "ci-runs.json");
  if (values["fetch-ci"]) {
    const [first] = records.map(({ seenAt }) => seenAt).toSorted();
    // A day earlier: the run of a commit can be older than the watcher's first sight of it.
    const since = new Date(new Date(first ?? Date.now()).getTime() - 86_400_000).toISOString();
    const runs = await fetchCiRuns(
      (url) => fetch(url, { signal: AbortSignal.timeout(REQUEST_LIMIT_MS) }),
      since.slice(0, 10)
    );
    writeFileSync(runsFile, JSON.stringify(runs));
  }
  const runs: CiRun[] = existsSync(runsFile) ? JSON.parse(String(readFileSync(runsFile))) : [];
  if (runs.length === 0) console.error("No saved CI runs are available for comparison.");
  const report = render(compare(records, runs), availableParallelism(), {
    unseen: unseen(records, runs).length,
    unreadable,
  });
  if (values.out !== undefined) writeFileSync(values.out, report);
  else console.log(report);
  return 0;
}

if (import.meta.main) process.exit(await main());
