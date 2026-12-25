/**
 * The permission-question arm's record, as the review of detector logs reads
 * it (mt#6201).
 *
 * `turn-end-untaken-action-scan` writes one record for each permission question
 * a turn ends on, into the same log as its phrase side, and marks it with
 * `permissionQuestionArm`. The sweep lifts that field onto the parsed record
 * and counts from it: questions sent back apart from questions that passed.
 *
 * A module of its own because `calibration-sweep.ts` is at the `max-lines`
 * ceiling. No I/O.
 *
 * @see .minsky/hooks/turn-end-untaken-action-scan.ts — `permissionArmRecord`, the writer
 * @see docs/architecture/hooks/turn-end-untaken-action-scan.md — "What is recorded"
 */

/**
 * The arm's own detail on a record. The shape is restated rather than imported
 * because domain code does not depend on the hooks tree.
 */
export interface PermissionQuestionArmDetail {
  /** What the arm decided: `sent-back`, `real-question` or `already-continued`. */
  disposition: string;
  /**
   * Whether the note went out. False for a `sent-back` decision made while the
   * arm was not allowed to speak.
   */
  sentBack: boolean;
  /** Why the question passed as a real one. Empty for a question sent back. */
  passReasons: string[];
  /** `closing-text` or `wrap-up-ask`. */
  source?: string;
  /** The permission phrase that matched. */
  phrase?: string;
  /** The question sentence, as far as the record keeps it. */
  question?: string;
  aboutPullRequest?: boolean;
}

/** The disposition the arm records for a question that passed as a real one. */
const PASSED_AS_REAL = "real-question";

/**
 * Read the arm's detail off a raw record value. `undefined` unless it is an
 * object with a `disposition`: a value of another shape is not the arm's
 * record, and the caller leaves it where a reviewer still sees it.
 *
 * `sentBack` is read strictly, so a record that does not say the note went out
 * is never counted as sent back.
 */
export function parsePermissionQuestionArm(
  value: unknown
): PermissionQuestionArmDetail | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const disposition = raw["disposition"];
  if (typeof disposition !== "string") return undefined;
  const passReasons = Array.isArray(raw["passReasons"])
    ? raw["passReasons"].filter((reason): reason is string => typeof reason === "string")
    : [];
  return {
    disposition,
    sentBack: raw["sentBack"] === true,
    passReasons,
    ...(typeof raw["source"] === "string" ? { source: raw["source"] } : {}),
    ...(typeof raw["phrase"] === "string" ? { phrase: raw["phrase"] } : {}),
    ...(typeof raw["question"] === "string" ? { question: raw["question"] } : {}),
    ...(typeof raw["aboutPullRequest"] === "boolean"
      ? { aboutPullRequest: raw["aboutPullRequest"] }
      : {}),
  };
}

/** How the permission questions among some records ended. */
export interface PermissionQuestionCounts {
  /** The note went out: the agent was told to check its question against the rule. */
  sentBack: number;
  /** The question passed as a real one; the record's `passReasons` say why. */
  passed: number;
  /**
   * Neither: a `Stop` hook had already continued the turn, or the arm matched
   * while it was not allowed to speak.
   */
  other: number;
}

/**
 * Count the permission questions among `records` by how they ended.
 *
 * `undefined` when no record carries the arm's detail, so that a log the arm
 * never writes to reports nothing instead of three zeros that read as a
 * measurement.
 */
export function countPermissionQuestions(
  records: ReadonlyArray<{ permissionQuestionArm?: PermissionQuestionArmDetail }>
): PermissionQuestionCounts | undefined {
  const counts: PermissionQuestionCounts = { sentBack: 0, passed: 0, other: 0 };
  let seen = false;
  for (const record of records) {
    const arm = record.permissionQuestionArm;
    if (arm === undefined) continue;
    seen = true;
    if (arm.sentBack) counts.sentBack++;
    else if (arm.disposition === PASSED_AS_REAL) counts.passed++;
    else counts.other++;
  }
  return seen ? counts : undefined;
}
