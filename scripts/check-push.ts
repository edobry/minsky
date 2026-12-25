#!/usr/bin/env bun
/**
 * The quick check: what a change can break, within seconds, on a machine that is already running.
 *
 * It runs the tests that reach a changed file (in both time zones of CI), all type checks, and lint
 * and format for the changed files, side by side, and prints one verdict with the time of each
 * part. Where the selection of tests cannot be sure, it runs every test and says why. What it is
 * and is not good for, and the trial beside CI: docs/push-check.md.
 *
 * It answers in two steps. The tests that load a changed file start first, beside the type checks,
 * lint and format, and a first verdict is printed as soon as those are done. The other tests run
 * after it, for the final verdict. A failing test is printed when it fails.
 *
 *   bun scripts/check-push.ts                  the files here, against origin/main
 *   bun scripts/check-push.ts --first-only     the first verdict, and nothing after it
 *   bun scripts/check-push.ts --head <commit>  a pushed commit, in a work tree of its own
 *   bun scripts/check-push.ts --head <commit> --against <commit>
 *                                              a commit that is merged, against the one before it
 *
 * Exit code: 0 passed, 1 something fails, 2 no result. With --first-only: 3 the first verdict is a
 * pass, 4 it is a fail, 2 no result. Never 0 or 1 then, because the other tests did not run.
 */
import { availableParallelism } from "node:os";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  checkCommit,
  checkHere,
  defaultState,
  programsFor,
  REPOSITORY,
  type Options,
  type Settings,
} from "./push-check/commit";
import { describe, exitCode, sayEvent } from "./push-check/say";
import { FIRST_STEP } from "./push-check/steps";

/** The most programs at once, when nobody says otherwise. Other chats work on this machine. */
export const MOST_PROCESSES = Math.max(2, Math.min(6, Math.floor(availableParallelism() / 2)));

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      head: { type: "string" },
      base: { type: "string" },
      against: { type: "string" },
      repository: { type: "string", default: REPOSITORY },
      state: { type: "string", default: defaultState() },
      processes: { type: "string", default: String(MOST_PROCESSES) },
      types: { type: "string", default: "tsgo" },
      nice: { type: "string", default: "0" },
      json: { type: "string" },
      "first-only": { type: "boolean", default: false },
      // To measure what step 1 can take beside the tests that load a changed file in the first
      // zone: `folder-tests`, `second-zone`, both with a comma, or `nothing`.
      "first-with": { type: "string" },
    },
  });
  const withFirst = (values["first-with"] ?? "nothing").split(",");
  if (!withFirst.every((name) => ["folder-tests", "second-zone", "nothing"].includes(name))) {
    console.error("--first-with is folder-tests, second-zone, both with a comma, or nothing");
    return 2;
  }
  if (values.types !== "tsgo" && values.types !== "bun") {
    console.error("--types is tsgo (as CI) or bun (Bun's own checker with saved results)");
    return 2;
  }
  const settings: Settings = {
    state: values.state,
    processes: Math.max(1, Number(values.processes) || 1),
    types: values.types,
    niceness: Number(values.nice) || 0,
  };
  const programs = programsFor(settings);
  // Stopped by hand: its programs end with it, and it says that there is no result.
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => programs.stopAll());
  const startedAt = performance.now();
  const options: Options = {
    firstOnly: values["first-only"],
    firstStep:
      values["first-with"] === undefined
        ? FIRST_STEP
        : {
            folderTests: withFirst.includes("folder-tests"),
            secondZone: withFirst.includes("second-zone"),
          },
    onEvent: (event) => console.log(sayEvent(event)),
  };
  const check =
    values.head === undefined
      ? await checkHere(settings, programs, process.cwd(), values.base ?? "origin/main", options)
      : await checkCommit(
          settings,
          programs,
          values.head,
          { url: values.repository, baseBranch: values.base, against: values.against },
          options
        );
  console.log(describe(check, performance.now() - startedAt));
  if (values.json !== undefined) writeFileSync(values.json, JSON.stringify(check, null, 2));
  return exitCode(check);
}

if (import.meta.main) process.exit(await main());
