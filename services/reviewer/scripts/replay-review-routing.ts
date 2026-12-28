/**
 * Pure offline backtest for routing extra inspection to PRs whose first
 * submitted bot review requests changes with at least N blockers.
 *
 * Scope and interpretation:
 * - Each input record is one PR with its submitted (non-draft) bot reviews.
 * - One submitted bot decision per round ("CHANGES_REQUESTED" or "APPROVED").
 * - The first submitted change request sets the trigger and freezes the initial
 *   blocker count; the first subsequent approval ends the observation interval.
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

export type BotReviewDecision = "CHANGES_REQUESTED" | "APPROVED";

const DECISION_CHANGES_REQUESTED: BotReviewDecision = "CHANGES_REQUESTED";
const DECISION_APPROVED: BotReviewDecision = "APPROVED";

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

export type PrClassificationStatus =
  | "eligible"
  | "immediate_approval"
  | "no_reviews"
  | "unobserved_outcome"
  | "missing_blocker_count";

export interface PrRoutingRecord {
  readonly prId: string;
  readonly status: PrClassificationStatus;
  readonly firstDecision: BotReviewDecision | null;
  readonly firstBlockerCount: number | null;
  readonly laterChangeRequestsBeforeApproval: number;
  readonly hasLaterChangeRequestBeforeApproval: boolean;
  readonly postApprovalReviewCount: number;
}

export interface CohortAccounting {
  readonly totalPrs: number;
  readonly eligiblePrs: number;
  readonly immediateApprovals: number;
  readonly inadequateHistories: {
    readonly noReviews: number;
    readonly unobservedOutcomes: number;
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

  if (seenIds.has(raw.reviewId)) {
    throw new ReviewRoutingValidationError(
      "DUPLICATE_REVIEW_ID",
      "Duplicate review ID within the same PR.",
      { prId, reviewId: raw.reviewId }
    );
  }
  seenIds.add(raw.reviewId);

  if (typeof raw.submittedAt !== "string" || raw.submittedAt.trim().length === 0) {
    throw new ReviewRoutingValidationError(
      "INVALID_TIMESTAMP",
      "Submitted timestamp must be a non-empty ISO string.",
      { prId, reviewId: raw.reviewId }
    );
  }
  const submittedAtMs = Date.parse(raw.submittedAt);
  if (!Number.isFinite(submittedAtMs)) {
    throw new ReviewRoutingValidationError(
      "INVALID_TIMESTAMP",
      "Submitted timestamp could not be parsed.",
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
  const observationComplete = history.observationComplete ?? true;

  const seenReviewIds = new Set<string>();
  const sorted = history.reviews
    .map((review) => validateReview(prId, review, seenReviewIds))
    .sort((a, b) => a.submittedAtMs - b.submittedAtMs);

  const first = sorted[0];
  if (first === undefined) {
    return {
      prId,
      status: "no_reviews",
      firstDecision: null,
      firstBlockerCount: null,
      laterChangeRequestsBeforeApproval: 0,
      hasLaterChangeRequestBeforeApproval: false,
      postApprovalReviewCount: 0,
    };
  }

  if (!observationComplete) {
    return {
      prId,
      status: "unobserved_outcome",
      firstDecision: first.decision,
      firstBlockerCount: first.blockerCount,
      laterChangeRequestsBeforeApproval: 0,
      hasLaterChangeRequestBeforeApproval: false,
      postApprovalReviewCount: 0,
    };
  }

  const firstApprovalIndex = sorted.findIndex((r) => r.decision === DECISION_APPROVED);
  const postApprovalReviewCount =
    firstApprovalIndex === -1 ? 0 : sorted.length - firstApprovalIndex - 1;

  if (first.decision === DECISION_APPROVED) {
    return {
      prId,
      status: "immediate_approval",
      firstDecision: DECISION_APPROVED,
      firstBlockerCount: first.blockerCount,
      laterChangeRequestsBeforeApproval: 0,
      hasLaterChangeRequestBeforeApproval: false,
      postApprovalReviewCount,
    };
  }

  if (firstApprovalIndex === -1) {
    return {
      prId,
      status: "unobserved_outcome",
      firstDecision: DECISION_CHANGES_REQUESTED,
      firstBlockerCount: first.blockerCount,
      laterChangeRequestsBeforeApproval: 0,
      hasLaterChangeRequestBeforeApproval: false,
      postApprovalReviewCount: 0,
    };
  }

  let laterChangeRequestsBeforeApproval = 0;
  for (let i = 1; i < firstApprovalIndex; i++) {
    if (sorted[i]?.decision === DECISION_CHANGES_REQUESTED) {
      laterChangeRequestsBeforeApproval++;
    }
  }

  const hasLaterChangeRequestBeforeApproval = laterChangeRequestsBeforeApproval > 0;
  if (first.blockerCount === null) {
    return {
      prId,
      status: "missing_blocker_count",
      firstDecision: DECISION_CHANGES_REQUESTED,
      firstBlockerCount: null,
      laterChangeRequestsBeforeApproval,
      hasLaterChangeRequestBeforeApproval,
      postApprovalReviewCount,
    };
  }

  return {
    prId,
    status: "eligible",
    firstDecision: DECISION_CHANGES_REQUESTED,
    firstBlockerCount: first.blockerCount,
    laterChangeRequestsBeforeApproval,
    hasLaterChangeRequestBeforeApproval,
    postApprovalReviewCount,
  };
}

function evaluateThreshold(
  threshold: number,
  eligibleRecords: readonly PrRoutingRecord[],
  baseline: EligibleBaseline
): ThresholdEvaluation {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let laterChangeRequestsInFlagged = 0;
  let laterChangeRequestsInUnflagged = 0;

  for (const record of eligibleRecords) {
    const flagged = (record.firstBlockerCount ?? -1) >= threshold;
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
  eligibleRecords: readonly PrRoutingRecord[]
): readonly BlockerCountSubgroup[] {
  const byCount = new Map<
    number,
    { prCount: number; positivePrCount: number; laterChangeRequestCount: number }
  >();

  for (const record of eligibleRecords) {
    const count = record.firstBlockerCount;
    if (count === null) {
      continue;
    }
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
    if (seenPrIds.has(history.prId)) {
      throw new ReviewRoutingValidationError("DUPLICATE_PR_ID", "Duplicate PR ID in cohort.", {
        prId: history.prId,
      });
    }
    seenPrIds.add(history.prId);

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

  const eligibleRecords: PrRoutingRecord[] = [];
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
        total: noReviews + unobservedOutcomes,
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
