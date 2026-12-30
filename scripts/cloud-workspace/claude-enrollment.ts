#!/usr/bin/env bun
/**
 * Answer, by hand, the Claude cloud machines that ask for a Tailnet key. The
 * cockpit does the same by itself when `tailscale.claudeEnrollment.enabled` is
 * true; this command does not need that setting.
 *
 *   bun scripts/cloud-workspace/claude-enrollment.ts [--only <suffix>]
 *   bun scripts/cloud-workspace/claude-enrollment.ts --execute [--watch <seconds>] [--only <suffix>]
 *
 * Without `--execute` it lists the waiting requests and what a pass would do with
 * each: it creates, publishes and deletes nothing. `--execute` runs one pass,
 * with `--watch` one every 10 seconds for that long. Run it from the
 * repository's root. Exit codes: 0 = done, 1 = something failed.
 */

import "reflect-metadata";
import { parseArgs } from "node:util";
import { CustomConfigFactory, initializeConfiguration } from "@minsky/domain/configuration";
import {
  createEnrollmentState,
  ENROLL_SWEEP_MS,
  reportLines,
} from "@minsky/domain/session/cloud/enrollment";
import {
  createEnrollmentPass,
  type EnrollmentPassOptions,
  type EnrollmentPassOutcome,
  realEnrollmentEnvironment,
} from "../../src/cockpit/claude-enrollment-deps";

const USAGE =
  "Usage: claude-enrollment.ts [--only <suffix>] to list, or " +
  "claude-enrollment.ts --execute [--watch <seconds>] [--only <suffix>]";

export interface ClaudeEnrollmentDeps {
  pass(options: EnrollmentPassOptions): Promise<EnrollmentPassOutcome>;
  now(): number;
  sleep(ms: number): Promise<void>;
  print(line: string): void;
  printError(line: string): void;
}

interface Command {
  execute: boolean;
  watchMs: number;
  only?: string;
}

/** Null for arguments that are not understood; they are not repeated. */
function parseCommand(args: readonly string[]): Command | null {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        execute: { type: "boolean" },
        watch: { type: "string" },
        only: { type: "string" },
      },
    }));
  } catch {
    // intentional-swallow: the error quotes the argument.
    return null;
  }
  const { execute = false, watch, only } = values;
  if (watch !== undefined && (!execute || !/^[1-9]\d{0,5}$/.test(watch))) return null;
  if (only !== undefined && !/^[0-9a-f]{8}$/.test(only)) return null;
  return { execute, watchMs: Number(watch ?? 0) * 1000, only };
}

/** Returns the exit code. */
export async function runClaudeEnrollment(
  args: readonly string[],
  deps: ClaudeEnrollmentDeps
): Promise<number> {
  const command = parseCommand(args);
  if (command === null) {
    deps.printError(USAGE);
    return 1;
  }
  const { execute, watchMs, only } = command;
  const state = createEnrollmentState();
  const deadline = deps.now() + watchMs;
  if (!execute) deps.print("Listing only; nothing is created, published or deleted.");
  let failed = false;
  let lastProblem = "";
  for (;;) {
    const outcome = await deps.pass({ state, dryRun: !execute, only });
    if (!outcome.ran) {
      failed = true;
      if (outcome.problem !== lastProblem) deps.printError(outcome.problem);
      lastProblem = outcome.problem;
    } else {
      lastProblem = "";
      if (outcome.warning) deps.printError(`A pass would stop here: ${outcome.warning}`);
      const lines = reportLines(outcome.report);
      lines.forEach((line) => deps.print(line));
      if (outcome.report.failed.length > 0) failed = true;
      if (lines.length === 0 && watchMs === 0) deps.print("No request is waiting.");
    }
    if (deps.now() + ENROLL_SWEEP_MS > deadline) return failed ? 1 : 0;
    await deps.sleep(ENROLL_SWEEP_MS);
  }
}

if (import.meta.main) {
  await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });
  const code = await runClaudeEnrollment(process.argv.slice(2), {
    pass: createEnrollmentPass(realEnrollmentEnvironment(process.cwd())),
    now: Date.now,
    sleep: (ms) => Bun.sleep(ms),
    print: (line) => console.log(line),
    printError: (line) => console.error(line),
  });
  process.exit(code);
}
