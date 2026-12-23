#!/usr/bin/env bun
/**
 * The quick check: what a change can break, within seconds, on a machine that is already running.
 *
 * It runs the tests that reach a changed file (in both time zones of CI), all type checks, and lint
 * and format for the changed files, side by side, and prints one verdict with the time of each
 * part. Where the selection of tests cannot be sure, it runs every test and says why. What it is
 * and is not good for, and the trial beside CI: docs/push-check.md.
 *
 *   bun scripts/check-push.ts                  the files here, against origin/main
 *   bun scripts/check-push.ts --head <commit>  a pushed commit, in a work tree of its own
 *   bun scripts/check-push.ts --head <commit> --against <commit>
 *                                              a commit that is merged, against the one before it
 *
 * Exit code: 0 passed, 1 something fails, 2 no result.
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
  type CommitCheck,
  type Settings,
} from "./push-check/commit";

/** The most programs at once, when nobody says otherwise. Other chats work on this machine. */
export const MOST_PROCESSES = Math.max(2, Math.min(6, Math.floor(availableParallelism() / 2)));

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

export function describe(check: CommitCheck): string {
  const { selection, parts, failures, notes } = check;
  const tests = `${selection.tests.length} test files`;
  const why =
    selection.everything.length > 0
      ? `every test, because ${selection.everything.join("; ")}`
      : `${tests}: ${selection.reached} reach the change, ${selection.always} run always`;
  return [
    `${check.verdict} for ${check.head.slice(0, 9)}`,
    ...(check.problem === undefined ? [] : [`  no result: ${check.problem}`]),
    ...failures.map(({ check: name, file, details }) => `  ${name} ${file}: ${details[0] ?? ""}`),
    ...notes.map((note) => `  note: ${note}`),
    `  ${why}; lint ${selection.lint}, format ${selection.format} files`,
    ...parts.map(({ part, ms, busyMs, programs }) => {
      const sideBySide = programs > 1 ? ` (${programs} programs, ${seconds(busyMs)} together)` : "";
      return `  ${seconds(ms).padStart(8)}  ${part}${sideBySide}`;
    }),
  ].join("\n");
}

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
    },
  });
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
  const check =
    values.head === undefined
      ? await checkHere(settings, programs, process.cwd(), values.base ?? "origin/main")
      : await checkCommit(settings, programs, values.head, {
          url: values.repository,
          baseBranch: values.base,
          against: values.against,
        });
  console.log(describe(check));
  console.log(`  ${seconds(performance.now() - startedAt).padStart(8)}  in all`);
  if (values.json !== undefined) writeFileSync(values.json, JSON.stringify(check, null, 2));
  return { pass: 0, fail: 1, "no-result": 2 }[check.verdict];
}

if (import.meta.main) process.exit(await main());
