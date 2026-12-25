/**
 * Dispatcher: a guard with more than one side gets one calibration record per
 * side (mt#6190).
 *
 * In its own file because `dispatcher.test.ts` sits at the `max-lines` limit.
 * Same harness and the same isolation as that file.
 */
import { describe, test, expect } from "bun:test";
import { runDispatcher } from "./dispatcher";
import type { GuardOutcome, GuardRegistration } from "./registry";
import {
  DISPATCH_HOOK_FILENAME,
  baseInput,
  stubContext,
  useIsolatedStateDir,
} from "./test-support/dispatcher-harness";

// runDispatcher's default fire log writes through MINSKY_STATE_DIR. Without
// this, every run here would append to the developer's real state folder.
useIsolatedStateDir("mt6190-extra-calibration-");

const LOG_NAME = "detector-log";

function detector(outcome: GuardOutcome, calibrationLog?: string): GuardRegistration {
  return {
    name: "detector",
    event: "PreToolUse",
    matcher: "Bash",
    module: () => Promise.resolve({ run: () => outcome }),
    timeoutMs: 1000,
    denyCapable: false,
    effects: [
      {
        effect: "deny",
        verdictShape: "validator",
        failurePolicy: { failurePolicy: "closed", degradedPolicy: "closed" },
      },
    ],
    ...(calibrationLog !== undefined ? { calibrationLog } : {}),
  };
}

async function recordsWritten(
  registration: GuardRegistration
): Promise<Array<{ name: string; record: Record<string, unknown> }>> {
  const logged: Array<{ name: string; record: Record<string, unknown> }> = [];
  await runDispatcher("PreToolUse", {
    hookFilename: DISPATCH_HOOK_FILENAME,
    registrations: [registration],
    readInputFn: () => Promise.resolve(baseInput()),
    writeOutputFn: () => {},
    logCalibrationRecordFn: (name, record) => logged.push({ name, record }),
    resolveDispatchContextFn: () => stubContext(),
  });
  return logged;
}

describe("runDispatcher: extraCalibration", () => {
  test("each side's record is written as its own line, the main one first", async () => {
    const logged = await recordsWritten(
      detector(
        {
          calibration: { side: "first" },
          extraCalibration: [{ side: "second" }, { side: "third" }],
        },
        LOG_NAME
      )
    );
    expect(logged).toEqual([
      { name: LOG_NAME, record: { side: "first" } },
      { name: LOG_NAME, record: { side: "second" } },
      { name: LOG_NAME, record: { side: "third" } },
    ]);
  });

  test("extra records are written also when there is no main record", async () => {
    const logged = await recordsWritten(
      detector({ extraCalibration: [{ side: "only" }] }, LOG_NAME)
    );
    expect(logged).toEqual([{ name: LOG_NAME, record: { side: "only" } }]);
  });

  test("without a registered calibrationLog nothing is written", async () => {
    const logged = await recordsWritten(
      detector({ calibration: { side: "first" }, extraCalibration: [{ side: "second" }] })
    );
    expect(logged).toEqual([]);
  });
});
