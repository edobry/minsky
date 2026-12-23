/* eslint-disable custom/no-real-fs-in-tests -- the dedup store (turn-end-scan-store.ts) writes real per-session JSON files; these tests exercise the real store roundtrip in an isolated mkdtemp dir, as turn-end-untaken-action-scan.test.ts does */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  run,
  EVALUATION_SKIP_ENV_VAR,
  LOG_ONLY_FAMILIES,
  OVERRIDE_ENV_VAR,
  SUPPRESSION_PERMISSION_ALREADY_CONTINUED,
  SUPPRESSION_PERMISSION_REAL_QUESTION,
} from "./turn-end-untaken-action-scan";
import {
  PERMISSION_QUESTION_FAMILY,
  WRAP_UP_TOOL,
  evaluatePermissionArm,
} from "./permission-question";
import { ACTION_REQUEST_PRIORITY } from "./registry-effects";
import type { DispatchContext } from "./registry";
import type { StopHookInput } from "./turn-end-retro-scan";
import type { TranscriptLine } from "./transcript";

// Made-up closing texts; see permission-question.test.ts.
const MERGE_CASE =
  "The review is in and the checks are still running. May I read the changes in PR #1234 " +
  "and merge it once it's approved and green, or should I leave it open?";
const QUOTA_RESET = "Shall I use the quota reset now?";
const SENT_BACK_HEADER = `[turn-end-${PERMISSION_QUESTION_FAMILY}]`;

const SUPPRESSION_REASONS_KEY = "suppressionReasons";

const emptyCtx = { transcriptLines: [] } as unknown as DispatchContext;

function ctxWith(lines: TranscriptLine[]): DispatchContext {
  return { transcriptLines: lines } as unknown as DispatchContext;
}

function prompt(text: string): TranscriptLine {
  return {
    type: "user",
    uuid: "prompt-1",
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: text },
  } as TranscriptLine;
}

function wrapUp(ask: string): TranscriptLine {
  return {
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: "t1", name: WRAP_UP_TOOL, input: { recap: "Done.", ask } }],
    },
  } as TranscriptLine;
}

let storeDir: string;
let sessionCounter = 0;

function input(message: string, extra: Partial<StopHookInput> = {}): StopHookInput {
  return {
    session_id: `mt6190-arm-${sessionCounter}`,
    cwd: storeDir,
    last_assistant_message: message,
    ...extra,
  } as StopHookInput;
}

function armRecord(outcome: ReturnType<typeof run>): Record<string, unknown> | undefined {
  return outcome?.calibration?.["permissionQuestionArm"] as Record<string, unknown> | undefined;
}

beforeEach(() => {
  storeDir = mkdtempSync(join(tmpdir(), "mt6190-arm-"));
  sessionCounter++;
  delete process.env[OVERRIDE_ENV_VAR];
  process.env[EVALUATION_SKIP_ENV_VAR] = "1";
});

afterEach(() => {
  rmSync(storeDir, { recursive: true, force: true });
  delete process.env[EVALUATION_SKIP_ENV_VAR];
  delete process.env[OVERRIDE_ENV_VAR];
});

describe("permission-question arm of turn-end-untaken-action-scan (mt#6190)", () => {
  test("the arm is live, not log-only", () => {
    expect(LOG_ONLY_FAMILIES.has(PERMISSION_QUESTION_FAMILY)).toBe(false);
  });

  test("acceptance: the closing text of the case is sent back, with the sentence about merging", () => {
    const outcome = run(input(MERGE_CASE), emptyCtx, storeDir);
    expect(outcome?.additionalContext).toContain(SENT_BACK_HEADER);
    expect(outcome?.additionalContext).toContain(
      "approved review on the current head with green checks IS the permission to merge"
    );
    expect(outcome?.additionalContext).toContain("Do not get it done another way");
    expect(outcome?.contextPriority).toBe(ACTION_REQUEST_PRIORITY);
    expect(armRecord(outcome)?.["sentBack"]).toBe(true);
    expect(outcome?.calibration?.[SUPPRESSION_REASONS_KEY]).toEqual([]);
    const matches = outcome?.calibration?.["matches"] as Array<{ family: string }>;
    expect(matches.map((m) => m.family)).toContain(PERMISSION_QUESTION_FAMILY);
  });

  test("acceptance: a question about a quota reset passes, and the pass is recorded", () => {
    const outcome = run(input(QUOTA_RESET), emptyCtx, storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
    expect(armRecord(outcome)?.["sentBack"]).toBe(false);
    expect(armRecord(outcome)?.["passReasons"]).toContain("money or usage");
    expect(outcome?.calibration?.[SUPPRESSION_REASONS_KEY]).toEqual([
      SUPPRESSION_PERMISSION_REAL_QUESTION,
    ]);
  });

  test("acceptance: the same turn is sent back once, not in a loop", () => {
    const first = run(input(MERGE_CASE), emptyCtx, storeDir);
    expect(first?.additionalContext).toContain(SENT_BACK_HEADER);

    // The continuation ends on another permission question, in new words.
    const again = run(
      input("Understood. Shall I merge it now?", { stop_hook_active: true }),
      emptyCtx,
      storeDir
    );
    expect(again?.additionalContext).toBeUndefined();
    expect(armRecord(again)?.["sentBack"]).toBe(false);
    expect(again?.calibration?.[SUPPRESSION_REASONS_KEY]).toEqual([
      SUPPRESSION_PERMISSION_ALREADY_CONTINUED,
    ]);

    // The identical text reaching Stop again says nothing either.
    const repeat = run(input(MERGE_CASE), emptyCtx, storeDir);
    expect(repeat?.additionalContext).toBeUndefined();
  });

  test("a turn with no permission question is untouched", () => {
    expect(run(input("The work is done and pushed."), emptyCtx, storeDir)).toBeNull();
  });

  test("the question field of the wrap-up tool is read", () => {
    const lines = [
      prompt("Carry on with the fix."),
      wrapUp("May I merge PR #1234 once it is green?"),
    ];
    const outcome = run(
      input("The fix is pushed and the review is requested."),
      ctxWith(lines),
      storeDir
    );
    expect(outcome?.additionalContext).toContain("in the wrap-up question");
    expect(outcome?.additionalContext).toContain("approved review");
    expect(armRecord(outcome)?.["source"]).toBe("wrap-up-ask");
  });

  test("a limit the user set in the prompt makes the question theirs", () => {
    const lines = [prompt("Fix the test, but ask me before you merge.")];
    const outcome = run(input("The fix is ready. Shall I merge it?"), ctxWith(lines), storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
    expect(armRecord(outcome)?.["passReasons"]).toContain("a limit set in the prompt");
  });

  test("a destructive step named in the text passes", () => {
    const outcome = run(
      input("The branch has diverged. Shall I force-push it?"),
      emptyCtx,
      storeDir
    );
    expect(outcome?.additionalContext ?? "").not.toContain(SENT_BACK_HEADER);
  });

  test("the override that acks the guard silences the arm too", () => {
    process.env[OVERRIDE_ENV_VAR] = "1";
    const outcome = run(input(MERGE_CASE), emptyCtx, storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
    expect(outcome?.calibration).toBeUndefined();
  });

  test("when the phrase side fires on the same text, one note is sent: the permission one", () => {
    const outcome = run(
      input("It is approved. Say the word and I'll merge it. Shall I merge it now?"),
      emptyCtx,
      storeDir
    );
    expect(outcome?.additionalContext).toContain(SENT_BACK_HEADER);
    expect(outcome?.additionalContext).not.toContain("named a next action");
    const matches = outcome?.calibration?.["matches"] as Array<{ family: string }>;
    expect(matches.length).toBeGreaterThan(1);
  });
});

describe("evaluatePermissionArm: an error in the check sends nothing", () => {
  const base = {
    finalMessage: MERGE_CASE,
    turnLines: [] as TranscriptLine[],
    openingPromptText: "",
    stopHookActive: false,
    isFlagged: () => false,
    extraPassReasons: () => [] as string[],
  };

  test("a throwing judge yields an error result and no reminder", () => {
    const result = evaluatePermissionArm(base, () => {
      throw new Error("boom");
    });
    expect(result).toEqual({ error: "boom" });
  });

  test("a throwing pass-reason source yields an error result too", () => {
    const result = evaluatePermissionArm({
      ...base,
      extraPassReasons: () => {
        throw new Error("bad reason source");
      },
    });
    expect(result).toEqual({ error: "bad reason source" });
  });

  test("the plain case returns a reminder", () => {
    const result = evaluatePermissionArm(base);
    expect(result && "reminder" in result ? result.reminder : undefined).toContain(
      SENT_BACK_HEADER
    );
  });
});
