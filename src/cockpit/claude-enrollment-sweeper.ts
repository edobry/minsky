/**
 * The cockpit answering Claude cloud machines that ask for a Tailnet key.
 *
 * Invocation path: `startClaudeEnrollmentSweeper()` is called from
 * `src/commands/cockpit/start-command.ts` with the other sweeps. It does nothing
 * unless `tailscale.claudeEnrollment.enabled` is true at that moment. Then
 * `createIntervalSweeper` runs one pass at start and one every
 * `ENROLL_SWEEP_MS`, and `/api/sweeps` lists it.
 *
 * A pass that cannot run (no credential, no tag, no origin) reports a failed
 * tick and logs what is missing once, until that changes.
 *
 * ### Covers
 * - A machine that asks while the cockpit runs, or shortly before it started.
 * - A credential or tag stored after the start: the next pass finds it.
 *
 * ### Does NOT cover
 * - A cockpit that is not running, a Mac that sleeps, or the setting off: nobody
 *   answers, and only the machine's own status file says so.
 */

import { getConfiguration } from "@minsky/domain/configuration";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import {
  createEnrollmentState,
  ENROLL_SWEEP_MS,
  reportLines,
} from "@minsky/domain/session/cloud/enrollment";
import { log } from "@minsky/shared/logger";
import {
  createEnrollmentPass,
  type EnrollmentPassOptions,
  type EnrollmentPassOutcome,
  realEnrollmentEnvironment,
} from "./claude-enrollment-deps";
import { createIntervalSweeper, type SweepTickResult } from "./sweepers";

const NAME = "claude enrollment";

export interface EnrollmentSweeperDeps {
  /** Read once, at the start. */
  enabled(): boolean;
  pass(options: EnrollmentPassOptions): Promise<EnrollmentPassOutcome>;
  say(line: string): void;
  warn(line: string): void;
  register: typeof createIntervalSweeper;
}

function realSweeperDeps(): EnrollmentSweeperDeps {
  return {
    enabled: () => {
      try {
        return getConfiguration().tailscale?.claudeEnrollment?.enabled === true;
      } catch (error) {
        log.warn(`cockpit: ${NAME}: the configuration could not be read`, {
          error: getLoggableErrorSummary(error),
        });
        return false;
      }
    },
    pass: createEnrollmentPass(realEnrollmentEnvironment(process.cwd())),
    say: (line) => log.cli(line),
    warn: (line) => log.warn(line),
    register: createIntervalSweeper,
  };
}

/** The ticks of one sweeper. Never throws. */
export function createEnrollmentTick(
  deps: Pick<EnrollmentSweeperDeps, "pass" | "say" | "warn">
): () => Promise<SweepTickResult> {
  const state = createEnrollmentState();
  let lastProblem = "";
  const tell = (problem: string) => {
    if (problem !== "" && problem !== lastProblem) deps.warn(`cockpit: ${NAME}: ${problem}`);
    lastProblem = problem;
  };
  return async () => {
    let outcome: EnrollmentPassOutcome;
    try {
      outcome = await deps.pass({ state });
    } catch (error) {
      tell(`the pass broke off: ${getLoggableErrorSummary(error)}`);
      return { ok: false };
    }
    if (!outcome.ran) {
      tell(outcome.problem);
      return { ok: false };
    }
    for (const line of reportLines(outcome.report)) deps.say(`${NAME}: ${line}`);
    tell("");
    return { ok: outcome.report.failed.length === 0 };
  };
}

/** Start answering in this cockpit process. Returns the stop function. */
export function startClaudeEnrollmentSweeper(
  deps: EnrollmentSweeperDeps = realSweeperDeps()
): () => void {
  if (!deps.enabled()) {
    deps.say(`${NAME} is off (tailscale.claudeEnrollment.enabled)`);
    return () => {};
  }
  return deps.register({
    name: NAME,
    intervalMs: ENROLL_SWEEP_MS,
    tick: createEnrollmentTick(deps),
  });
}
