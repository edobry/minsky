/**
 * Pure offline backtest for routing extra inspection to PRs whose first
 * submitted bot review requests changes with at least N blockers.
 *
 * Use one history per PR and one row per submitted bot decision. Supply ISO
 * timestamps with seconds, up to three fractional digits and Z or ±HH:mm.
 * A tie at the first submission or a request simultaneous with the first
 * approval leaves the outcome unscored. Count only strictly later activity.
 * The initial decision and count are fixed before evaluating follow-ups.
 * - Reports affected PRs (binary positive) and later pre-approval change-request
 *   volume separately, alongside an equal-budget random baseline.
 * - Measures predictive risk and alert coverage only; a later change request is
 *   not equated with a missed defect or causal savings.
 *
 * Minimal example (synthetic fixtures):
 * ```ts
 * import { evaluateReviewRouting } from "./replay-review-routing";
 *
 * const report = evaluateReviewRouting([
 *   {
 *     prId: "syn#1",
 *     reviews: [
 *       { reviewId: "r1", submittedAt: "2026-01-01T10:00:00Z", decision: "CHANGES_REQUESTED", blockerCount: 3 },
 *       { reviewId: "r2", submittedAt: "2026-01-01T11:00:00Z", decision: "CHANGES_REQUESTED", blockerCount: 1 },
 *       { reviewId: "r3", submittedAt: "2026-01-01T12:00:00Z", decision: "APPROVED", blockerCount: 0 },
 *     ],
 *   },
 * ]);
 * // report.primary.confusion -> { tp: 1, fp: 0, fn: 0, tn: 0 }
 * ```
 */

export const DEFAULT_PRIMARY_THRESHOLD = 3;
export const DEFAULT_SENSITIVITY_THRESHOLDS = [2, 3, 4] as const;

const DECISION_CHANGES_REQUESTED = "CHANGES_REQUESTED";
const DECISION_APPROVED = "APPROVED";

export type BotReviewDecision = typeof DECISION_CHANGES_REQUESTED | typeof DECISION_APPROVED;

export type ReviewRoutingValidationErrorCode =
  | "INVALID_INPUT"
  | "INVALID_PR_ID"
  | "DUPLICATE_PR_ID"
  | "INVALID_REVIEWS"
  | "INVALID_REVIEW_ID"
  | "DUPLICATE_REVIEW_ID"
  | "INVALID_TIMESTAMP"
  | "INVALID_DECISION"
  | "INVALID_BLOCKER_COUNT"
  | "INVALID_THRESHOLDS";

export class ReviewRoutingValidationError extends Error {
  readonly code: ReviewRoutingValidationErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ReviewRoutingValidationErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "ReviewRoutingValidationError";
    this.code = code;
    this.details = details;
  }
}

export interface SubmittedBotReview {
  readonly reviewId: string;
  readonly submittedAt: string;
  readonly decision: BotReviewDecision;
  readonly blockerCount?: number | null;
}

export interface PullRequestReviewHistory {
  readonly prId: string;
  readonly reviews: readonly SubmittedBotReview[];
  readonly observationComplete?: boolean;
}

export interface ReplayReviewRoutingOptions {
  readonly primaryThreshold?: number;
  readonly thresholds?: readonly number[];
}

interface ObservedHistory {
  readonly prId: string;
  readonly firstDecision: BotReviewDecision | null;
  readonly firstBlockerCount: number | null;
  /** Requests strictly between the first observed submission and first observed approval
   * (or through the last observed submission if approval is still missing). */
  readonly observedLaterRequests: number;
  /** Observed submissions strictly after the first observed approval, including partial histories. */
  readonly postApprovalReviewCount: number;
}

interface EligibleRecord extends ObservedHistory {
  readonly status: "eligible";
  readonly firstDecision: typeof DECISION_CHANGES_REQUESTED;
  readonly firstBlockerCount: number;
  readonly laterChangeRequestsBeforeApproval: number;
  readonly hasLaterChangeRequestBeforeApproval: boolean;
}

export type PrRoutingRecord =
  | EligibleRecord
  | (ObservedHistory & {
      readonly status: "immediate_approval" | "missing_blocker_count";
      readonly laterChangeRequestsBeforeApproval: number;
      readonly hasLaterChangeRequestBeforeApproval: boolean;
    })
  | (ObservedHistory & {
      readonly status: "no_reviews" | "unobserved_outcome" | "ambiguous_chronology";
      readonly laterChangeRequestsBeforeApproval: null;
      readonly hasLaterChangeRequestBeforeApproval: null;
    });

export type PrClassificationStatus = PrRoutingRecord["status"];

export interface CohortAccounting {
  readonly totalPrs: number;
  readonly eligiblePrs: number;
  readonly immediateApprovals: number;
  readonly inadequateHistories: {
    readonly noReviews: number;
    readonly unobservedOutcomes: number;
    readonly ambiguousChronologies: number;
    readonly total: number;
  };
  readonly missingBlockerCounts: number;
  readonly postApprovalReviews: {
    readonly reviewCount: number;
    readonly affectedPrs: number;
  };
}

export interface EligibleBaseline {
  readonly eligiblePrCount: number;
  readonly positivePrCount: number;
  readonly negativePrCount: number;
  readonly baseRate: number | null;
  readonly totalLaterChangeRequests: number;
  readonly meanLaterChangeRequestsPerEligiblePr: number | null;
}

export interface ConfusionCounts {
  readonly tp: number;
  readonly fp: number;
  readonly fn: number;
  readonly tn: number;
}

export interface EqualBudgetRandomExpectation {
  readonly budgetPrs: number;
  readonly expectedPositivePrs: number | null;
  readonly expectedPrecision: number | null;
  readonly expectedRecall: number | null;
  readonly expectedLaterChangeRequests: number | null;
  readonly positivePrLiftOverRandom: number | null;
  readonly laterChangeRequestLiftOverRandom: number | null;
}

export interface ThresholdEvaluation {
  readonly threshold: number;
  readonly confusion: ConfusionCounts;
  readonly alertCount: number;
  readonly alertRate: number | null;
  readonly unflaggedCount: number;
  readonly precision: number | null;
  readonly recall: number | null;
  readonly flaggedPositiveRate: number | null;
  readonly unflaggedPositiveRate: number | null;
  readonly relativeRisk: number | null;
  readonly laterChangeRequestsInFlagged: number;
  readonly laterChangeRequestsInUnflagged: number;
  readonly laterChangeRequestVolumeShare: number | null;
  readonly equalBudgetRandom: EqualBudgetRandomExpectation;
}

export interface BlockerCountSubgroup {
  readonly blockerCount: number;
  readonly prCount: number;
  readonly positivePrCount: number;
  readonly positiveRate: number | null;
  readonly laterChangeRequestCount: number;
}

export interface ReviewRoutingReport {
  readonly primaryThreshold: number;
  readonly primary: ThresholdEvaluation;
  readonly thresholds: readonly ThresholdEvaluation[];
  readonly accounting: CohortAccounting;
  readonly eligibleBaseline: EligibleBaseline;
  readonly subgroups: readonly BlockerCountSubgroup[];
  readonly prRecords: readonly PrRoutingRecord[];
}

interface ValidatedReview {
  readonly reviewId: string;
  readonly submittedAtMs: number;
  readonly decision: BotReviewDecision;
  readonly blockerCount: number | null;
}

function safeDivide(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function validateOptions(options?: ReplayReviewRoutingOptions): {
  primaryThreshold: number;
  thresholds: readonly number[];
} {
  if (options !== undefined && (typeof options !== "object" || options === null)) {
    throw new ReviewRoutingValidationError("INVALID_INPUT", "Options must be an object.");
  }

  const thresholds = options?.thresholds ?? DEFAULT_SENSITIVITY_THRESHOLDS;
  const primaryThreshold = options?.primaryThreshold ?? DEFAULT_PRIMARY_THRESHOLD;

  if (!Array.isArray(thresholds) || thresholds.length === 0) {
    throw new ReviewRoutingValidationError(
      "INVALID_THRESHOLDS",
      "Thresholds must be a non-empty array of positive integers."
    );
  }

  const seen = new Set<number>();
  for (const t of thresholds) {
    if (typeof t !== "number" || !Number.isInteger(t) || t < 1) {
      throw new ReviewRoutingValidationError(
        "INVALID_THRESHOLDS",
        "Each threshold must be an integer >= 1.",
        { threshold: t }
      );
    }
    if (seen.has(t)) {
      throw new ReviewRoutingValidationError(
        "INVALID_THRESHOLDS",
        "Thresholds must not contain duplicates.",
        { threshold: t }
      );
    }
    seen.add(t);
  }

  if (!seen.has(primaryThreshold)) {
    throw new ReviewRoutingValidationError(
      "INVALID_THRESHOLDS",
      "Primary threshold must be included in thresholds.",
      { primaryThreshold, thresholds: [...thresholds] }
    );
  }

  return { primaryThreshold, thresholds: [...thresholds] };
}

// Date.parse alone accepts local time, normalizes impossible calendar dates and drops
// fractional precision. All three can move or merge the boundaries being measured.
const SUBMISSION_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function parseSubmission(value: string): number {
  const day = SUBMISSION_TIMESTAMP.exec(value)?.[1];
  if (!day) return Number.NaN;
  const midnight = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(midnight) || !new Date(midnight).toISOString().startsWith(day)) {
    return Number.NaN;
  }
  return Date.parse(value);
}

function validateReview(
  prId: string,
  raw: SubmittedBotReview,
  seenIds: Set<string>
): ValidatedReview {
  if (typeof raw !== "object" || raw === null) {
    throw new ReviewRoutingValidationError("INVALID_REVIEWS", "Review entry must be an object.", {
      prId,
    });
  }

  if (typeof raw.reviewId !== "string" || raw.reviewId.trim().length === 0) {
    throw new ReviewRoutingValidationError(
      "INVALID_REVIEW_ID",
      "Review ID must be a non-empty string.",
      { prId }
    );
  }

  if (seenIds.has(raw.reviewId.trim())) {
    throw new ReviewRoutingValidationError(
      "DUPLICATE_REVIEW_ID",
      "Duplicate review ID within the same PR.",
      { prId, reviewId: raw.reviewId }
    );
  }
  seenIds.add(raw.reviewId.trim());

  if (typeof raw.submittedAt !== "string" || raw.submittedAt.trim().length === 0) {
    throw new ReviewRoutingValidationError(
      "INVALID_TIMESTAMP",
      "Submitted timestamp must be a non-empty ISO string.",
      { prId, reviewId: raw.reviewId }
    );
  }
  const submittedAtMs = parseSubmission(raw.submittedAt);
  if (!Number.isFinite(submittedAtMs)) {
    throw new ReviewRoutingValidationError(
      "INVALID_TIMESTAMP",
      "Expected a valid ISO timestamp with seconds, at most millisecond precision and an explicit zone.",
      { prId, reviewId: raw.reviewId, submittedAt: raw.submittedAt }
    );
  }

  if (raw.decision !== DECISION_CHANGES_REQUESTED && raw.decision !== DECISION_APPROVED) {
    throw new ReviewRoutingValidationError(
      "INVALID_DECISION",
      "Decision must be CHANGES_REQUESTED or APPROVED.",
      { prId, reviewId: raw.reviewId, decision: raw.decision }
    );
  }

  let blockerCount: number | null = null;
  if (raw.blockerCount !== undefined && raw.blockerCount !== null) {
    if (
      typeof raw.blockerCount !== "number" ||
      !Number.isInteger(raw.blockerCount) ||
      raw.blockerCount < 0
    ) {
      throw new ReviewRoutingValidationError(
        "INVALID_BLOCKER_COUNT",
        "Blocker count must be a non-negative integer, null, or undefined.",
        { prId, reviewId: raw.reviewId, blockerCount: raw.blockerCount }
      );
    }
    blockerCount = raw.blockerCount;
  }

  return {
    reviewId: raw.reviewId,
    submittedAtMs,
    decision: raw.decision,
    blockerCount,
  };
}

function classifyPullRequest(history: PullRequestReviewHistory): PrRoutingRecord {
  const { prId } = history;
  const seenReviewIds = new Set<string>();
  const sorted = Array.from(history.reviews, (review) =>
    validateReview(prId, review, seenReviewIds)
  ).sort((a, b) => a.submittedAtMs - b.submittedAtMs);

  const first = sorted[0];
  const approvalMs = sorted.find((review) => review.decision === DECISION_APPROVED)?.submittedAtMs;
  const firstTied = first !== undefined && sorted[1]?.submittedAtMs === first.submittedAtMs;
  // Submission IDs are opaque. Only strict temporal comparisons establish which side
  // of an approval a request landed on. Order within either side does not affect counts.
  const boundaryTied =
    approvalMs !== undefined &&
    sorted.some((r) => r.submittedAtMs === approvalMs && r.decision === DECISION_CHANGES_REQUESTED);
  const observedLaterRequests = sorted.filter(
    (r) =>
      first !== undefined &&
      r.submittedAtMs > first.submittedAtMs &&
      (approvalMs === undefined || r.submittedAtMs < approvalMs) &&
      r.decision === DECISION_CHANGES_REQUESTED
  ).length;
  const observed = {
    prId,
    firstDecision: firstTied ? null : (first?.decision ?? null),
    firstBlockerCount: firstTied ? null : (first?.blockerCount ?? null),
    observedLaterRequests,
    postApprovalReviewCount: sorted.filter(
      (r) => approvalMs !== undefined && r.submittedAtMs > approvalMs
    ).length,
  };
  const incomplete = {
    ...observed,
    laterChangeRequestsBeforeApproval: null,
    hasLaterChangeRequestBeforeApproval: null,
  };
  if (!first) return { ...incomplete, status: "no_reviews" };
  if (firstTied || boundaryTied) return { ...incomplete, status: "ambiguous_chronology" };
  if (history.observationComplete === false || approvalMs === undefined) {
    return { ...incomplete, status: "unobserved_outcome" };
  }

  const complete = {
    ...observed,
    laterChangeRequestsBeforeApproval: observedLaterRequests,
    hasLaterChangeRequestBeforeApproval: observedLaterRequests > 0,
  };
  if (first.decision === DECISION_APPROVED) return { ...complete, status: "immediate_approval" };
  if (first.blockerCount === null) return { ...complete, status: "missing_blocker_count" };
  return {
    ...complete,
    status: "eligible",
    firstDecision: first.decision,
    firstBlockerCount: first.blockerCount,
  };
}

function evaluateThreshold(
  threshold: number,
  eligibleRecords: readonly EligibleRecord[],
  baseline: EligibleBaseline
): ThresholdEvaluation {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let laterChangeRequestsInFlagged = 0;
  let laterChangeRequestsInUnflagged = 0;

  for (const record of eligibleRecords) {
    const flagged = record.firstBlockerCount >= threshold;
    if (flagged) {
      laterChangeRequestsInFlagged += record.laterChangeRequestsBeforeApproval;
      if (record.hasLaterChangeRequestBeforeApproval) {
        tp++;
      } else {
        fp++;
      }
    } else {
      laterChangeRequestsInUnflagged += record.laterChangeRequestsBeforeApproval;
      if (record.hasLaterChangeRequestBeforeApproval) {
        fn++;
      } else {
        tn++;
      }
    }
  }

  const n = baseline.eligiblePrCount;
  const p = baseline.positivePrCount;
  const v = baseline.totalLaterChangeRequests;
  const alertCount = tp + fp;
  const unflaggedCount = fn + tn;

  const precision = safeDivide(tp, alertCount);
  const recall = safeDivide(tp, tp + fn);
  const flaggedPositiveRate = precision;
  const unflaggedPositiveRate = safeDivide(fn, unflaggedCount);
  const relativeRisk =
    flaggedPositiveRate === null || unflaggedPositiveRate === null || unflaggedPositiveRate === 0
      ? null
      : flaggedPositiveRate / unflaggedPositiveRate;

  const expectedPositivePrs = n === 0 ? null : (alertCount * p) / n;
  const expectedPrecision = n === 0 || alertCount === 0 ? null : p / n;
  const expectedRecall = n === 0 || p === 0 ? null : alertCount / n;
  const expectedLaterChangeRequests = n === 0 ? null : (alertCount * v) / n;

  return {
    threshold,
    confusion: { tp, fp, fn, tn },
    alertCount,
    alertRate: safeDivide(alertCount, n),
    unflaggedCount,
    precision,
    recall,
    flaggedPositiveRate,
    unflaggedPositiveRate,
    relativeRisk,
    laterChangeRequestsInFlagged,
    laterChangeRequestsInUnflagged,
    laterChangeRequestVolumeShare: safeDivide(laterChangeRequestsInFlagged, v),
    equalBudgetRandom: {
      budgetPrs: alertCount,
      expectedPositivePrs,
      expectedPrecision,
      expectedRecall,
      expectedLaterChangeRequests,
      positivePrLiftOverRandom: expectedPositivePrs === null ? null : tp - expectedPositivePrs,
      laterChangeRequestLiftOverRandom:
        expectedLaterChangeRequests === null
          ? null
          : laterChangeRequestsInFlagged - expectedLaterChangeRequests,
    },
  };
}

function buildSubgroups(
  eligibleRecords: readonly EligibleRecord[]
): readonly BlockerCountSubgroup[] {
  const byCount = new Map<
    number,
    { prCount: number; positivePrCount: number; laterChangeRequestCount: number }
  >();

  for (const record of eligibleRecords) {
    const count = record.firstBlockerCount;
    const current = byCount.get(count) ?? {
      prCount: 0,
      positivePrCount: 0,
      laterChangeRequestCount: 0,
    };
    current.prCount++;
    if (record.hasLaterChangeRequestBeforeApproval) {
      current.positivePrCount++;
    }
    current.laterChangeRequestCount += record.laterChangeRequestsBeforeApproval;
    byCount.set(count, current);
  }

  return [...byCount.entries()]
    .sort(([a], [b]) => a - b)
    .map(([blockerCount, stats]) => ({
      blockerCount,
      prCount: stats.prCount,
      positivePrCount: stats.positivePrCount,
      positiveRate: safeDivide(stats.positivePrCount, stats.prCount),
      laterChangeRequestCount: stats.laterChangeRequestCount,
    }));
}

export function evaluateReviewRouting(
  histories: readonly PullRequestReviewHistory[],
  options?: ReplayReviewRoutingOptions
): ReviewRoutingReport {
  if (!Array.isArray(histories)) {
    throw new ReviewRoutingValidationError("INVALID_INPUT", "Histories must be an array.");
  }

  const { primaryThreshold, thresholds } = validateOptions(options);
  const seenPrIds = new Set<string>();
  const prRecords: PrRoutingRecord[] = [];

  for (const history of histories) {
    if (typeof history !== "object" || history === null) {
      throw new ReviewRoutingValidationError(
        "INVALID_INPUT",
        "PR history entry must be an object."
      );
    }
    if (typeof history.prId !== "string" || history.prId.trim().length === 0) {
      throw new ReviewRoutingValidationError("INVALID_PR_ID", "PR ID must be a non-empty string.");
    }
    if (seenPrIds.has(history.prId.trim())) {
      throw new ReviewRoutingValidationError("DUPLICATE_PR_ID", "Duplicate PR ID in cohort.", {
        prId: history.prId,
      });
    }
    seenPrIds.add(history.prId.trim());

    if (
      history.observationComplete !== undefined &&
      typeof history.observationComplete !== "boolean"
    ) {
      throw new ReviewRoutingValidationError(
        "INVALID_INPUT",
        "observationComplete must be a boolean when provided.",
        { prId: history.prId }
      );
    }
    if (!Array.isArray(history.reviews)) {
      throw new ReviewRoutingValidationError("INVALID_REVIEWS", "Reviews must be an array.", {
        prId: history.prId,
      });
    }

    prRecords.push(classifyPullRequest(history));
  }

  const eligibleRecords: EligibleRecord[] = [];
  let ambiguousChronologies = 0;
  let immediateApprovals = 0;
  let noReviews = 0;
  let unobservedOutcomes = 0;
  let missingBlockerCounts = 0;
  let postApprovalReviewCount = 0;
  let postApprovalAffectedPrs = 0;

  for (const record of prRecords) {
    if (record.postApprovalReviewCount > 0) {
      postApprovalReviewCount += record.postApprovalReviewCount;
      postApprovalAffectedPrs++;
    }
    switch (record.status) {
      case "eligible":
        eligibleRecords.push(record);
        break;
      case "immediate_approval":
        immediateApprovals++;
        break;
      case "no_reviews":
        noReviews++;
        break;
      case "unobserved_outcome":
        unobservedOutcomes++;
        break;
      case "ambiguous_chronology":
        ambiguousChronologies++;
        break;
      case "missing_blocker_count":
        missingBlockerCounts++;
        break;
    }
  }

  const eligiblePrCount = eligibleRecords.length;
  let positivePrCount = 0;
  let totalLaterChangeRequests = 0;
  for (const record of eligibleRecords) {
    if (record.hasLaterChangeRequestBeforeApproval) {
      positivePrCount++;
    }
    totalLaterChangeRequests += record.laterChangeRequestsBeforeApproval;
  }

  const eligibleBaseline: EligibleBaseline = {
    eligiblePrCount,
    positivePrCount,
    negativePrCount: eligiblePrCount - positivePrCount,
    baseRate: safeDivide(positivePrCount, eligiblePrCount),
    totalLaterChangeRequests,
    meanLaterChangeRequestsPerEligiblePr: safeDivide(totalLaterChangeRequests, eligiblePrCount),
  };

  const thresholdResults = thresholds.map((threshold) =>
    evaluateThreshold(threshold, eligibleRecords, eligibleBaseline)
  );
  const primary = thresholdResults.find((result) => result.threshold === primaryThreshold);
  if (primary === undefined) {
    throw new ReviewRoutingValidationError(
      "INVALID_THRESHOLDS",
      "Primary threshold result missing.",
      { primaryThreshold }
    );
  }

  return {
    primaryThreshold,
    primary,
    thresholds: thresholdResults,
    accounting: {
      totalPrs: prRecords.length,
      eligiblePrs: eligiblePrCount,
      immediateApprovals,
      inadequateHistories: {
        noReviews,
        unobservedOutcomes,
        ambiguousChronologies,
        total: noReviews + unobservedOutcomes + ambiguousChronologies,
      },
      missingBlockerCounts,
      postApprovalReviews: {
        reviewCount: postApprovalReviewCount,
        affectedPrs: postApprovalAffectedPrs,
      },
    },
    eligibleBaseline,
    subgroups: buildSubgroups(eligibleRecords),
    prRecords,
  };
}
