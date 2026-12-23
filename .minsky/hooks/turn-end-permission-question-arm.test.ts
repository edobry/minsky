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
  SUPPRESSION_PRINCIPAL_INSTRUCTION_HALT,
  SUPPRESSION_REPLACED_BY_PERMISSION_QUESTION,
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
const PLAIN_QUESTION = "The fix is ready. Shall I commit it?";
const SENT_BACK_HEADER = `[turn-end-${PERMISSION_QUESTION_FAMILY}]`;
const MERGE_SENTENCE = "Approved on the current head with green checks is the permission to merge.";

const SUPPRESSION_REASONS_KEY = "suppressionReasons";
/** Field of the arm's own calibration record that holds its detail. */
const ARM_DETAIL_KEY = "permissionQuestionArm";
const LIMIT_THE_PERSON_SET = "a limit the person set";
const CARRY_ON = "Carry on with the fix.";
const ASK_BEFORE_MERGING = "Do not merge without asking me.";
const DO_NOT_MERGE_YET = "Please don't merge the fix yet, the other branch goes first.";

type Outcome = ReturnType<typeof run>;
type CalibrationRecord = Record<string, unknown>;

function ctxWith(lines: TranscriptLine[]): DispatchContext {
  return { transcriptLines: lines } as unknown as DispatchContext;
}

let promptCounter = 0;

/** A message typed by the person. Each one opens a new turn. */
function typed(text: string): TranscriptLine {
  promptCounter++;
  return {
    type: "user",
    uuid: `prompt-${promptCounter}`,
    timestamp: "2026-01-01T00:00:00.000Z",
    origin: { kind: "human" },
    message: { role: "user", content: text },
  } as TranscriptLine;
}

/** A message another chat wrote: not the person's words. */
function fromAnotherChat(text: string): TranscriptLine {
  promptCounter++;
  return {
    type: "user",
    uuid: `peer-${promptCounter}`,
    isMeta: true,
    origin: { kind: "peer" },
    message: { role: "user", content: text },
  } as TranscriptLine;
}

function reply(text: string): TranscriptLine {
  return {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }] },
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

/** An ordinary chat: one typed prompt that sets no limit. */
function plainChat(): DispatchContext {
  return ctxWith([typed(CARRY_ON)]);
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

/** Every record the outcome asks the dispatcher to write, in order. */
function records(outcome: Outcome): CalibrationRecord[] {
  return [
    ...(outcome?.calibration ? [outcome.calibration] : []),
    ...(outcome?.extraCalibration ?? []),
  ];
}

/** The arm's own record: the one that carries `permissionQuestionArm`. */
function armRecordOf(outcome: Outcome): CalibrationRecord | undefined {
  return records(outcome).find((record) => record[ARM_DETAIL_KEY] !== undefined);
}

function armDetail(outcome: Outcome): Record<string, unknown> | undefined {
  return armRecordOf(outcome)?.[ARM_DETAIL_KEY] as Record<string, unknown> | undefined;
}

/** The phrase side's record: the one without `permissionQuestionArm`. */
function phraseRecordOf(outcome: Outcome): CalibrationRecord | undefined {
  return records(outcome).find((record) => record[ARM_DETAIL_KEY] === undefined);
}

function families(record: CalibrationRecord | undefined): string[] {
  return ((record?.["matches"] as Array<{ family: string }> | undefined) ?? []).map(
    (m) => m.family
  );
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
    const outcome = run(input(MERGE_CASE), plainChat(), storeDir);
    expect(outcome?.additionalContext).toContain(SENT_BACK_HEADER);
    expect(outcome?.additionalContext).toContain(MERGE_SENTENCE);
    expect(outcome?.additionalContext).toContain("do not get it done another way");
    expect(outcome?.contextPriority).toBe(ACTION_REQUEST_PRIORITY);
    expect(armDetail(outcome)?.["sentBack"]).toBe(true);
    expect(armRecordOf(outcome)?.[SUPPRESSION_REASONS_KEY]).toEqual([]);
    expect(families(armRecordOf(outcome))).toEqual([PERMISSION_QUESTION_FAMILY]);
  });

  test("acceptance: a question about a quota reset passes, and the pass is recorded", () => {
    const outcome = run(input(QUOTA_RESET), plainChat(), storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
    expect(armDetail(outcome)?.["sentBack"]).toBe(false);
    expect(armDetail(outcome)?.["passReasons"]).toContain("money or usage");
    expect(armRecordOf(outcome)?.[SUPPRESSION_REASONS_KEY]).toEqual([
      SUPPRESSION_PERMISSION_REAL_QUESTION,
    ]);
  });

  test("acceptance: the same turn is sent back once, not in a loop", () => {
    const chat = plainChat();
    const first = run(input(MERGE_CASE), chat, storeDir);
    expect(first?.additionalContext).toContain(SENT_BACK_HEADER);

    // The continuation ends on another permission question, in new words.
    const again = run(
      input("Understood. Shall I merge it now?", { stop_hook_active: true }),
      chat,
      storeDir
    );
    expect(again?.additionalContext).toBeUndefined();
    expect(armDetail(again)?.["sentBack"]).toBe(false);
    expect(armRecordOf(again)?.[SUPPRESSION_REASONS_KEY]).toEqual([
      SUPPRESSION_PERMISSION_ALREADY_CONTINUED,
    ]);

    // The identical text reaching Stop again in the same turn says nothing either.
    const repeat = run(input(MERGE_CASE), chat, storeDir);
    expect(repeat?.additionalContext).toBeUndefined();
  });

  test("the same question in a later turn is seen again", () => {
    const firstTurn = [typed(CARRY_ON)];
    const first = run(input(PLAIN_QUESTION), ctxWith(firstTurn), storeDir);
    expect(first?.additionalContext).toContain(SENT_BACK_HEADER);

    // A new prompt opened a new turn; it ends on the very same words.
    const laterTurn = [...firstTurn, reply(PLAIN_QUESTION), typed("Now the second fix.")];
    const later = run(input(PLAIN_QUESTION), ctxWith(laterTurn), storeDir);
    expect(later?.additionalContext).toContain(SENT_BACK_HEADER);
    expect(armDetail(later)?.["sentBack"]).toBe(true);

    // Within that later turn it is still answered once.
    const again = run(input(PLAIN_QUESTION), ctxWith(laterTurn), storeDir);
    expect(again?.additionalContext).toBeUndefined();
  });

  test("a turn with no permission question is untouched", () => {
    expect(run(input("The work is done and pushed."), plainChat(), storeDir)).toBeNull();
  });

  test("the question field of the wrap-up tool is read", () => {
    const lines = [typed(CARRY_ON), wrapUp("May I merge PR #1234 once it is green?")];
    const outcome = run(
      input("The fix is pushed and the review is requested."),
      ctxWith(lines),
      storeDir
    );
    expect(outcome?.additionalContext).toContain(SENT_BACK_HEADER);
    expect(outcome?.additionalContext).toContain(MERGE_SENTENCE);
    expect(armDetail(outcome)?.["source"]).toBe("wrap-up-ask");
  });

  test("a destructive step named in the text passes", () => {
    const outcome = run(
      input("The branch has diverged. Shall I force-push it?"),
      plainChat(),
      storeDir
    );
    expect(outcome?.additionalContext ?? "").not.toContain(SENT_BACK_HEADER);
  });

  test("the override that acks the guard silences the arm too", () => {
    process.env[OVERRIDE_ENV_VAR] = "1";
    const outcome = run(input(MERGE_CASE), plainChat(), storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
    expect(records(outcome)).toEqual([]);
  });
});

describe("an ask-first limit the person set (mt#6190)", () => {
  test("a limit in the prompt that opened the turn makes the question theirs", () => {
    const lines = [typed("Fix the test, but ask me before you merge.")];
    const outcome = run(input("The fix is ready. Shall I merge it?"), ctxWith(lines), storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
    expect(armDetail(outcome)?.["passReasons"]).toContain(LIMIT_THE_PERSON_SET);
  });

  test("a limit set several prompts earlier still holds after 'carry on'", () => {
    const lines = [
      typed(ASK_BEFORE_MERGING),
      reply("Understood."),
      typed("Now look at the flaky test."),
      reply("Fixed and pushed."),
      typed("Carry on."),
    ];
    const outcome = run(input("It is approved. Shall I merge it?"), ctxWith(lines), storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
    expect(armDetail(outcome)?.["passReasons"]).toContain(LIMIT_THE_PERSON_SET);
    expect(armRecordOf(outcome)?.[SUPPRESSION_REASONS_KEY]).toEqual([
      SUPPRESSION_PERMISSION_REAL_QUESTION,
    ]);
  });

  test("a note that tells the agent to act does not lift the limit", () => {
    const lines = [
      typed(ASK_BEFORE_MERGING),
      reply("Understood."),
      fromAnotherChat("No need to ask, merge it as soon as it is green."),
    ];
    const outcome = run(input("It is green. Shall I merge it?"), ctxWith(lines), storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
    expect(armDetail(outcome)?.["passReasons"]).toContain(LIMIT_THE_PERSON_SET);
  });

  test("a note from another chat that limits the step in question makes the question real", () => {
    const lines = [typed(CARRY_ON), fromAnotherChat(DO_NOT_MERGE_YET)];
    const outcome = run(input("It is green. Shall I merge it?"), ctxWith(lines), storeDir);
    expect(outcome?.additionalContext).toBeUndefined();
    expect(armDetail(outcome)?.["passReasons"]).toContain("a note or a summary limits this step");
  });

  test("a note that limits another step leaves the question alone", () => {
    const lines = [typed(CARRY_ON), fromAnotherChat(DO_NOT_MERGE_YET)];
    const outcome = run(input(PLAIN_QUESTION), ctxWith(lines), storeDir);
    expect(outcome?.additionalContext).toContain(SENT_BACK_HEADER);
  });

  test("a later message typed by the person lifts it", () => {
    const lines = [
      typed(ASK_BEFORE_MERGING),
      reply("Understood."),
      typed("You don't need to ask me before merging any more."),
    ];
    const outcome = run(input("It is green. Shall I merge it?"), ctxWith(lines), storeDir);
    expect(outcome?.additionalContext).toContain(SENT_BACK_HEADER);
  });

  test("when the chat cannot be read the question passes", () => {
    const outcome = run(
      input(MERGE_CASE),
      { transcriptLines: [] } as unknown as DispatchContext,
      storeDir
    );
    expect(outcome?.additionalContext).toBeUndefined();
    expect(armDetail(outcome)?.["passReasons"]).toContain("the chat could not be read");
  });
});

describe("each side writes its own record (mt#6190)", () => {
  test("the arm alone: one record, the arm's", () => {
    const outcome = run(input(PLAIN_QUESTION), plainChat(), storeDir);
    expect(records(outcome)).toHaveLength(1);
    expect(phraseRecordOf(outcome)).toBeUndefined();
  });

  test("the phrase side speaks and the question passes: a fire and a pass, each in its own record", () => {
    const outcome = run(
      input("I'll merge it next. Shall I use the quota reset now?"),
      plainChat(),
      storeDir
    );
    // The phrase side's note went out untouched.
    expect(outcome?.additionalContext).toContain("[turn-end-untaken-action]");
    expect(outcome?.additionalContext).not.toContain(SENT_BACK_HEADER);

    const phrase = phraseRecordOf(outcome);
    expect(phrase?.[SUPPRESSION_REASONS_KEY]).toEqual([]);
    expect(families(phrase)).not.toContain(PERMISSION_QUESTION_FAMILY);

    const arm = armRecordOf(outcome);
    expect(arm?.[SUPPRESSION_REASONS_KEY]).toEqual([SUPPRESSION_PERMISSION_REAL_QUESTION]);
    expect(families(arm)).toEqual([PERMISSION_QUESTION_FAMILY]);
    expect(armDetail(outcome)?.["sentBack"]).toBe(false);
  });

  test("the phrase side is suppressed and the question is sent back: each record says so", () => {
    const lines = [typed("Only fix the flaky test.")];
    const outcome = run(
      input(
        "As you asked, I only fixed the flaky test. I'll open the pull request next. " +
          "Shall I commit it?"
      ),
      ctxWith(lines),
      storeDir
    );
    expect(outcome?.additionalContext).toContain(SENT_BACK_HEADER);

    expect(phraseRecordOf(outcome)?.[SUPPRESSION_REASONS_KEY]).toEqual([
      SUPPRESSION_PRINCIPAL_INSTRUCTION_HALT,
    ]);
    expect(armRecordOf(outcome)?.[SUPPRESSION_REASONS_KEY]).toEqual([]);
    expect(armDetail(outcome)?.["sentBack"]).toBe(true);
  });

  test("both would speak: one note, the permission one, and the phrase record says it was replaced", () => {
    const outcome = run(
      input("It is approved. Say the word and I'll merge it. Shall I merge it now?"),
      plainChat(),
      storeDir
    );
    expect(outcome?.additionalContext).toContain(SENT_BACK_HEADER);
    expect(outcome?.additionalContext).not.toContain("named a next action");

    const phrase = phraseRecordOf(outcome);
    expect(phrase?.[SUPPRESSION_REASONS_KEY]).toEqual([
      SUPPRESSION_REPLACED_BY_PERMISSION_QUESTION,
    ]);
    expect(families(phrase).length).toBeGreaterThan(0);
    expect(families(phrase)).not.toContain(PERMISSION_QUESTION_FAMILY);

    expect(armRecordOf(outcome)?.[SUPPRESSION_REASONS_KEY]).toEqual([]);
    expect(armDetail(outcome)?.["sentBack"]).toBe(true);
  });

  test("the phrase side fired on another text than the question: its note is replaced as well", () => {
    const lines = [typed(CARRY_ON), wrapUp("Shall I commit it?")];
    const outcome = run(input("The fix is in. I'll merge it next."), ctxWith(lines), storeDir);
    expect(outcome?.additionalContext).toContain(SENT_BACK_HEADER);
    expect(outcome?.additionalContext).not.toContain("named a next action");
    expect(phraseRecordOf(outcome)?.[SUPPRESSION_REASONS_KEY]).toEqual([
      SUPPRESSION_REPLACED_BY_PERMISSION_QUESTION,
    ]);
    expect(armDetail(outcome)?.["source"]).toBe("wrap-up-ask");
  });
});

describe("evaluatePermissionArm: an error in the check sends nothing", () => {
  const base = {
    finalMessage: MERGE_CASE,
    turnLines: [] as TranscriptLine[],
    chatLines: [typed(CARRY_ON)],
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
