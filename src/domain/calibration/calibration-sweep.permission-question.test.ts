/**
 * mt#6201 — the review knows the record of the permission-question arm.
 *
 * `turn-end-untaken-action-scan` writes one record for each permission question
 * a turn ends on, into the same log as its phrase side, and marks it with
 * `permissionQuestionArm`. A question that was sent back and a question that
 * passed as a real one are opposite outcomes, and a review of the arm rates
 * them differently: a wrong send-back told an agent to act, a wrong pass cost
 * one question. Until this field was read here the two could only be told
 * apart through the general columns, where a sent-back question sits among the
 * phrase side's injected fires and a passed one among everything suppressed.
 *
 * Every record here is made up; the shape follows `permissionArmRecord` in
 * `.minsky/hooks/turn-end-untaken-action-scan.ts`. A separate file because
 * `calibration-sweep.test.ts` is at the `max-lines` ceiling. All in-memory.
 */

import { describe, test, expect } from "bun:test";
import {
  computeLogResult,
  parseCalibrationLines,
  parseCalibrationRecord,
  type CalibrationLogEntry,
} from "./calibration-sweep";
import { countPermissionQuestions } from "./permission-questions";

const UNTAKEN_ACTION = "untaken-action";

const ENTRY: CalibrationLogEntry = {
  path: ".minsky/untaken-action-calibration.jsonl",
  name: UNTAKEN_ACTION,
  kind: UNTAKEN_ACTION,
};

const BASE = "2026-12-01T00:00:00.000Z";

function isoAt(i: number): string {
  return new Date(Date.parse(BASE) + i * 1000).toISOString();
}

const SENT_BACK = "sent-back";
const REAL_QUESTION = "real-question";
const ALREADY_CONTINUED = "already-continued";

type Disposition = typeof SENT_BACK | typeof REAL_QUESTION | typeof ALREADY_CONTINUED;

const SUPPRESSION_BY_DISPOSITION: Record<Disposition, string[]> = {
  [SENT_BACK]: [],
  [REAL_QUESTION]: ["permission-question-real"],
  [ALREADY_CONTINUED]: ["permission-question-already-continued"],
};
const ARM_FIELD = "permissionQuestionArm";

/** The arm's record for one question. `logOnly`: the arm matched and was not allowed to speak. */
function armRecord(i: number, disposition: Disposition, logOnly = false): string {
  return JSON.stringify({
    source: "live",
    channel: "stop",
    timestamp: isoAt(i),
    session_id: `made-up-chat-${i}`,
    stop_hook_active: disposition === ALREADY_CONTINUED,
    matches: [
      { family: "permission-question", phrase: "Shall I", ...(logOnly ? { logOnly } : {}) },
    ],
    final_message_tail: "The patch is ready. Shall I commit it?",
    deferralOverlap: false,
    suppressionReasons: SUPPRESSION_BY_DISPOSITION[disposition],
    [ARM_FIELD]: {
      source: "closing-text",
      phrase: "Shall I",
      question: "Shall I commit it?",
      passReasons: disposition === REAL_QUESTION ? ["scope"] : [],
      aboutPullRequest: false,
      disposition,
      sentBack: disposition === SENT_BACK && !logOnly,
    },
  });
}

/** A record of the guard's phrase side: the same log, no arm field. */
function phraseRecord(i: number): string {
  return JSON.stringify({
    source: "live",
    channel: "stop",
    timestamp: isoAt(i),
    session_id: `made-up-chat-${i}`,
    stop_hook_active: false,
    matches: [{ family: "taking-forward", phrase: "I'm taking it forward" }],
    final_message_tail: "The report is filed, and I'm taking it forward from here.",
    deferralOverlap: false,
    suppressionReasons: [],
  });
}

function log(...lines: string[]): string {
  return `${lines.join("\n")}\n`;
}

describe("the arm's field is read as its own field", () => {
  test("it is lifted to the record, with what a reviewer needs to rate it", () => {
    const record = parseCalibrationRecord(armRecord(0, REAL_QUESTION), UNTAKEN_ACTION);
    expect(record?.permissionQuestionArm).toEqual({
      source: "closing-text",
      phrase: "Shall I",
      question: "Shall I commit it?",
      passReasons: ["scope"],
      aboutPullRequest: false,
      disposition: REAL_QUESTION,
      sentBack: false,
    });
  });

  test("a field the count reads does not also ride in the passthrough", () => {
    const record = parseCalibrationRecord(armRecord(0, SENT_BACK), UNTAKEN_ACTION);
    expect(record?.detectorFields?.[ARM_FIELD]).toBeUndefined();
    // The judged text stays where a reviewer already finds it.
    expect(record?.detectorFields?.["final_message_tail"]).toBe(
      "The patch is ready. Shall I commit it?"
    );
  });

  test("a value that is not the arm's shape is left in the passthrough and not counted", () => {
    const malformed = JSON.stringify({
      ...JSON.parse(phraseRecord(0)),
      [ARM_FIELD]: "sent-back",
    });
    const record = parseCalibrationRecord(malformed, UNTAKEN_ACTION);
    expect(record?.permissionQuestionArm).toBeUndefined();
    expect(record?.detectorFields?.[ARM_FIELD]).toBe("sent-back");
    expect(
      countPermissionQuestions(parseCalibrationLines(malformed, UNTAKEN_ACTION))
    ).toBeUndefined();
  });
});

describe("questions sent back are counted apart from questions that passed", () => {
  const content = log(
    armRecord(0, SENT_BACK),
    phraseRecord(1),
    armRecord(2, REAL_QUESTION),
    armRecord(3, REAL_QUESTION),
    armRecord(4, ALREADY_CONTINUED),
    armRecord(5, SENT_BACK),
    phraseRecord(6),
    armRecord(7, REAL_QUESTION)
  );

  test("each outcome has its own count", () => {
    const result = computeLogResult(ENTRY, content, true, undefined);
    expect(result.permissionQuestionsSinceLastReview).toEqual({ sentBack: 2, passed: 3, other: 1 });
  });

  test("the general columns keep their meaning: sent back is injected, passed is suppressed", () => {
    const result = computeLogResult(ENTRY, content, true, undefined);
    expect(result.firesSinceLastReview).toBe(8);
    // Two questions sent back and two fires of the phrase side.
    expect(result.injectedFiresSinceLastReview).toBe(4);
    // Three questions that passed and one already continued.
    expect(result.suppressedSinceLastReview).toBe(4);
  });

  test("only records after the watermark are counted", () => {
    const result = computeLogResult(ENTRY, content, true, {
      lastReviewedCount: 5,
      lastReviewedAt: BASE,
    });
    expect(result.permissionQuestionsSinceLastReview).toEqual({ sentBack: 1, passed: 1, other: 0 });
  });

  test("a question the arm matched and was not allowed to send back is neither", () => {
    const result = computeLogResult(ENTRY, log(armRecord(0, SENT_BACK, true)), true, undefined);
    expect(result.permissionQuestionsSinceLastReview).toEqual({ sentBack: 0, passed: 0, other: 1 });
  });

  test("a window with no record of the arm carries no count", () => {
    const result = computeLogResult(ENTRY, log(phraseRecord(0), phraseRecord(1)), true, undefined);
    expect(result.permissionQuestionsSinceLastReview).toBeUndefined();
    expect(
      computeLogResult(ENTRY, "", false, undefined).permissionQuestionsSinceLastReview
    ).toBeUndefined();
  });
});
