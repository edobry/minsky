import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PRIMARY_THRESHOLD,
  DEFAULT_SENSITIVITY_THRESHOLDS,
  ReviewRoutingValidationError,
  evaluateReviewRouting,
  type PullRequestReviewHistory,
  type SubmittedBotReview,
} from "./replay-review-routing";

const DECISIONS = {
  changesRequested: "CHANGES_REQUESTED",
  approved: "APPROVED",
} as const;

function makeReview(
  reviewId: string,
  submittedAt: string,
  decision: SubmittedBotReview["decision"],
  blockerCount?: number | null
): SubmittedBotReview {
  return blockerCount === undefined
    ? { reviewId, submittedAt, decision }
    : { reviewId, submittedAt, decision, blockerCount };
}

describe("evaluateReviewRouting", () => {
  const request = makeReview("first", "2026-01-10T10:00:00Z", DECISIONS.changesRequested, 3);
  const approval = makeReview("ok", "2026-01-10T11:00:00Z", DECISIONS.approved);
  const later = makeReview("late", "2026-01-10T12:00:00Z", DECISIONS.changesRequested, 1);

  test("rejects ambiguous timezone, impossible dates and precision beyond milliseconds", () => {
    for (const submittedAt of [
      "2026-01-10T10:00:00",
      "2026-01-10",
      "2026-02-29T09:01:12Z",
      "2026-01-10T24:00:00Z",
      "2026-01-10T10:00:00.0001Z",
      "2026-01-10T10:00:00+01:60",
    ]) {
      expect(() =>
        evaluateReviewRouting([
          { prId: "invalid", reviews: [{ ...request, submittedAt }, approval] },
        ])
      ).toThrow(ReviewRoutingValidationError);
    }
  });

  test("orders explicit offsets across days using the instant of submission", () => {
    const earlier = { ...request, submittedAt: "2026-01-09T23:03:00.75-11:00" };
    const report = evaluateReviewRouting([{ prId: "offset", reviews: [approval, earlier] }]);
    expect(report.primary.confusion).toEqual({ tp: 0, fp: 1, fn: 0, tn: 0 });
  });

  test("keeps tied initial decisions out of scoring in either input order", () => {
    const simultaneous = { ...approval, submittedAt: "2026-01-10T05:00:00.000-05:00" };
    const score = (reviews: SubmittedBotReview[]) =>
      evaluateReviewRouting([{ prId: "tie", reviews }]);
    const report = score([request, simultaneous, later]);

    expect(score([later, simultaneous, request])).toEqual(report);
    expect(report.accounting.inadequateHistories.ambiguousChronologies).toBe(1);
    expect(report.accounting.inadequateHistories.total).toBe(1);
    expect(report.accounting.eligiblePrs).toBe(0);
    expect(report.accounting.immediateApprovals).toBe(0);
    expect(report.prRecords[0]).toMatchObject({
      status: "ambiguous_chronology",
      firstBlockerCount: null,
      firstDecision: null,
      laterChangeRequestsBeforeApproval: null,
      hasLaterChangeRequestBeforeApproval: null,
      postApprovalReviewCount: 1,
    });
  });

  test("does not order a request tied with the approval, or discard the known first review", () => {
    const tied = { ...later, submittedAt: approval.submittedAt };
    const history = [request, tied, approval];
    const result = evaluateReviewRouting([{ prId: "bound", reviews: history }]);
    expect(result).toEqual(
      evaluateReviewRouting([{ prId: "bound", reviews: [...history].reverse() }])
    );
    expect(result.prRecords[0]).toMatchObject({
      status: "ambiguous_chronology",
      firstDecision: request.decision,
      firstBlockerCount: 3,
      postApprovalReviewCount: 0,
      laterChangeRequestsBeforeApproval: null,
    });
  });

  test("retains the approval boundary when only later posts tie", () => {
    const report = evaluateReviewRouting([
      { prId: "final", reviews: [request, approval, later, { ...later, reviewId: "also" }] },
    ]);
    expect(report.accounting.eligiblePrs).toBe(1);
    expect(report.accounting.postApprovalReviews).toEqual({ reviewCount: 2, affectedPrs: 1 });
    expect(report.primary.confusion.fp).toBe(1);
  });

  test("retains observed activity without scoring incomplete histories as negatives", () => {
    const report = evaluateReviewRouting([
      { prId: "missing", reviews: [] },
      { prId: "pending", reviews: [request, later] },
      { prId: "partial", observationComplete: false, reviews: [later, approval, request] },
    ]);
    expect(report.accounting.inadequateHistories.total).toBe(3);
    expect(report.accounting.postApprovalReviews).toEqual({ reviewCount: 1, affectedPrs: 1 });
    expect(report.eligibleBaseline.negativePrCount).toBe(0);
    expect(report.accounting.eligiblePrs).toBe(0);
    for (const pr of report.prRecords) {
      expect(pr.hasLaterChangeRequestBeforeApproval).toBeNull();
      expect(pr.laterChangeRequestsBeforeApproval).toBeNull();
    }
    expect(report.prRecords.map((pr) => pr.observedLaterRequests)).toEqual([0, 1, 0]);
  });

  test("rejects duplicate identifiers hidden behind padding and sparse review arrays", () => {
    for (const histories of [
      [{ prId: "duplicate", reviews: [request, { ...approval, reviewId: " first " }] }],
      [{ prId: "sparse", reviews: new Array<SubmittedBotReview>(1) }],
      [
        { prId: "same", reviews: [request] },
        { prId: "same ", reviews: [approval] },
      ],
    ]) {
      expect(() => evaluateReviewRouting(histories)).toThrow(ReviewRoutingValidationError);
    }
  });

  test("triggers at exactly 3 blockers, counts pre-approval follow-ups as positive, and excludes post-approval changes", () => {
    const cohort: PullRequestReviewHistory[] = [
      // Initial CR with exactly 3 blockers, followed by 2 more CRs before first approval -> TP at >=3, volume = 2
      {
        prId: "syn#101",
        reviews: [
          makeReview("r-101-1", "2026-01-10T10:00:00Z", DECISIONS.changesRequested, 3),
          makeReview("r-101-2", "2026-01-10T11:00:00Z", DECISIONS.changesRequested, 1),
          makeReview("r-101-3", "2026-01-10T12:00:00Z", DECISIONS.changesRequested, 1),
          makeReview("r-101-4", "2026-01-10T13:00:00Z", DECISIONS.approved, 0),
        ],
      },
      // Initial CR with 4 blockers, approved on second round, then a post-approval CR -> FP at >=3 (not positive)
      {
        prId: "syn#102",
        reviews: [
          makeReview("r-102-1", "2026-01-10T10:00:00Z", DECISIONS.changesRequested, 4),
          makeReview("r-102-2", "2026-01-10T11:00:00Z", DECISIONS.approved, 0),
          makeReview("r-102-3", "2026-01-10T12:00:00Z", DECISIONS.changesRequested, 2),
        ],
      },
      // Initial CR with 2 blockers, one follow-up CR before approval -> FN at >=3, TP at >=2, volume = 1
      {
        prId: "syn#103",
        reviews: [
          makeReview("r-103-1", "2026-01-10T10:00:00Z", DECISIONS.changesRequested, 2),
          makeReview("r-103-2", "2026-01-10T11:00:00Z", DECISIONS.changesRequested, 1),
          makeReview("r-103-3", "2026-01-10T12:00:00Z", DECISIONS.approved, 0),
        ],
      },
      // Initial CR with 1 blocker, approved immediately on next round -> TN at >=2, >=3, >=4
      {
        prId: "syn#104",
        reviews: [
          makeReview("r-104-1", "2026-01-10T10:00:00Z", DECISIONS.changesRequested, 1),
          makeReview("r-104-2", "2026-01-10T11:00:00Z", DECISIONS.approved, 0),
        ],
      },
    ];

    const report = evaluateReviewRouting(cohort);

    expect(report.primaryThreshold).toBe(DEFAULT_PRIMARY_THRESHOLD);
    expect(report.thresholds.map((t) => t.threshold)).toEqual([...DEFAULT_SENSITIVITY_THRESHOLDS]);

    expect(report.accounting).toEqual({
      totalPrs: 4,
      eligiblePrs: 4,
      immediateApprovals: 0,
      inadequateHistories: {
        noReviews: 0,
        unobservedOutcomes: 0,
        ambiguousChronologies: 0,
        total: 0,
      },
      missingBlockerCounts: 0,
      postApprovalReviews: {
        reviewCount: 1,
        affectedPrs: 1,
      },
    });

    expect(report.eligibleBaseline).toEqual({
      eligiblePrCount: 4,
      positivePrCount: 2,
      negativePrCount: 2,
      baseRate: 0.5,
      totalLaterChangeRequests: 3,
      meanLaterChangeRequestsPerEligiblePr: 0.75,
    });

    // Primary threshold (>= 3): flagged = [syn#101 (pos, vol 2), syn#102 (neg, vol 0)]
    const t3 = report.primary;
    expect(t3.threshold).toBe(3);
    expect(t3.confusion).toEqual({ tp: 1, fp: 1, fn: 1, tn: 1 });
    expect(t3.alertCount).toBe(2);
    expect(t3.alertRate).toBe(0.5);
    expect(t3.unflaggedCount).toBe(2);
    expect(t3.precision).toBe(0.5);
    expect(t3.recall).toBe(0.5);
    expect(t3.flaggedPositiveRate).toBe(0.5);
    expect(t3.unflaggedPositiveRate).toBe(0.5);
    expect(t3.relativeRisk).toBe(1);
    expect(t3.laterChangeRequestsInFlagged).toBe(2);
    expect(t3.laterChangeRequestsInUnflagged).toBe(1);
    expect(t3.laterChangeRequestVolumeShare).toBeCloseTo(2 / 3, 10);
    expect(t3.equalBudgetRandom.budgetPrs).toBe(2);
    expect(t3.equalBudgetRandom.expectedPositivePrs).toBe(1);
    expect(t3.equalBudgetRandom.expectedPrecision).toBe(0.5);
    expect(t3.equalBudgetRandom.expectedRecall).toBe(0.5);
    expect(t3.equalBudgetRandom.expectedLaterChangeRequests).toBe(1.5);
    expect(t3.equalBudgetRandom.positivePrLiftOverRandom).toBe(0);
    expect(t3.equalBudgetRandom.laterChangeRequestLiftOverRandom).toBe(0.5);

    // Sensitivity threshold (>= 2): flagged = [syn#101, syn#102, syn#103]
    const t2 = report.thresholds.find((t) => t.threshold === 2);
    expect(t2?.confusion).toEqual({ tp: 2, fp: 1, fn: 0, tn: 1 });
    expect(t2?.precision).toBeCloseTo(2 / 3, 10);
    expect(t2?.recall).toBe(1);
    expect(t2?.laterChangeRequestsInFlagged).toBe(3);
    expect(t2?.laterChangeRequestsInUnflagged).toBe(0);
    expect(t2?.laterChangeRequestVolumeShare).toBe(1);

    // Sensitivity threshold (>= 4): flagged = [syn#102 (neg)]
    const t4 = report.thresholds.find((t) => t.threshold === 4);
    expect(t4?.confusion).toEqual({ tp: 0, fp: 1, fn: 2, tn: 1 });
    expect(t4?.precision).toBe(0);
    expect(t4?.recall).toBe(0);
    expect(t4?.laterChangeRequestsInFlagged).toBe(0);
    expect(t4?.laterChangeRequestsInUnflagged).toBe(3);

    // Subgroup rates by exact initial blocker count
    expect(report.subgroups).toEqual([
      {
        blockerCount: 1,
        prCount: 1,
        positivePrCount: 0,
        positiveRate: 0,
        laterChangeRequestCount: 0,
      },
      {
        blockerCount: 2,
        prCount: 1,
        positivePrCount: 1,
        positiveRate: 1,
        laterChangeRequestCount: 1,
      },
      {
        blockerCount: 3,
        prCount: 1,
        positivePrCount: 1,
        positiveRate: 1,
        laterChangeRequestCount: 2,
      },
      {
        blockerCount: 4,
        prCount: 1,
        positivePrCount: 0,
        positiveRate: 0,
        laterChangeRequestCount: 0,
      },
    ]);
  });

  test("sorts unsorted reviews by submittedAt before freezing the first review and approval boundary", () => {
    const cohort: PullRequestReviewHistory[] = [
      {
        prId: "syn#201",
        reviews: [
          // Provided out of chronological order
          makeReview("r-201-3", "2026-01-11T12:00:00Z", DECISIONS.approved, 0),
          makeReview("r-201-4", "2026-01-11T13:00:00Z", DECISIONS.changesRequested, 5),
          makeReview("r-201-2", "2026-01-11T11:00:00Z", DECISIONS.changesRequested, 1),
          makeReview("r-201-1", "2026-01-11T10:00:00Z", DECISIONS.changesRequested, 3),
        ],
      },
    ];

    const report = evaluateReviewRouting(cohort);

    expect(report.accounting.eligiblePrs).toBe(1);
    expect(report.accounting.postApprovalReviews).toEqual({ reviewCount: 1, affectedPrs: 1 });
    expect(report.prRecords[0]).toEqual({
      prId: "syn#201",
      status: "eligible",
      firstDecision: DECISIONS.changesRequested,
      firstBlockerCount: 3,
      observedLaterRequests: 1,
      laterChangeRequestsBeforeApproval: 1,
      hasLaterChangeRequestBeforeApproval: true,
      postApprovalReviewCount: 1,
    });
  });

  test("reports immediate approvals, inadequate histories, absent counts, and explicit zero blockers separately", () => {
    const cohort: PullRequestReviewHistory[] = [
      // Immediate approval with a post-approval CR
      {
        prId: "syn#301",
        reviews: [
          makeReview("r-301-1", "2026-01-12T09:00:00Z", DECISIONS.approved, 0),
          makeReview("r-301-2", "2026-01-12T10:00:00Z", DECISIONS.changesRequested, 4),
        ],
      },
      // Inadequate history: no reviews
      {
        prId: "syn#302",
        reviews: [],
      },
      // Inadequate history: initial CR with no subsequent approval
      {
        prId: "syn#303",
        reviews: [
          makeReview("r-303-1", "2026-01-12T09:00:00Z", DECISIONS.changesRequested, 3),
          makeReview("r-303-2", "2026-01-12T10:00:00Z", DECISIONS.changesRequested, 2),
        ],
      },
      // Inadequate history: explicitly marked incomplete
      {
        prId: "syn#304",
        observationComplete: false,
        reviews: [
          makeReview("r-304-1", "2026-01-12T09:00:00Z", DECISIONS.changesRequested, 3),
          makeReview("r-304-2", "2026-01-12T10:00:00Z", DECISIONS.approved, 0),
        ],
      },
      // Missing blocker count (null) -> NOT imputed to 0
      {
        prId: "syn#305",
        reviews: [
          makeReview("r-305-1", "2026-01-12T09:00:00Z", DECISIONS.changesRequested, null),
          makeReview("r-305-2", "2026-01-12T10:00:00Z", DECISIONS.approved, 0),
        ],
      },
      // Missing blocker count (undefined) -> NOT imputed to 0
      {
        prId: "syn#306",
        reviews: [
          makeReview("r-306-1", "2026-01-12T09:00:00Z", DECISIONS.changesRequested),
          makeReview("r-306-2", "2026-01-12T10:00:00Z", DECISIONS.approved, 0),
        ],
      },
      // Explicit zero blocker count -> eligible, unflagged for thresholds 2/3/4
      {
        prId: "syn#307",
        reviews: [
          makeReview("r-307-1", "2026-01-12T09:00:00Z", DECISIONS.changesRequested, 0),
          makeReview("r-307-2", "2026-01-12T10:00:00Z", DECISIONS.approved, 0),
        ],
      },
    ];

    const report = evaluateReviewRouting(cohort);

    expect(report.accounting).toEqual({
      totalPrs: 7,
      eligiblePrs: 1,
      immediateApprovals: 1,
      inadequateHistories: {
        noReviews: 1,
        unobservedOutcomes: 2,
        ambiguousChronologies: 0,
        total: 3,
      },
      missingBlockerCounts: 2,
      postApprovalReviews: {
        reviewCount: 1,
        affectedPrs: 1,
      },
    });

    expect(report.subgroups).toEqual([
      {
        blockerCount: 0,
        prCount: 1,
        positivePrCount: 0,
        positiveRate: 0,
        laterChangeRequestCount: 0,
      },
    ]);
    expect(report.primary.confusion).toEqual({ tp: 0, fp: 0, fn: 0, tn: 1 });
    expect(report.primary.precision).toBeNull();
    expect(report.primary.recall).toBeNull();
    expect(report.primary.flaggedPositiveRate).toBeNull();
    expect(report.primary.unflaggedPositiveRate).toBe(0);
    expect(report.primary.relativeRisk).toBeNull();
    expect(report.primary.laterChangeRequestVolumeShare).toBeNull();
    expect(report.primary.equalBudgetRandom).toEqual({
      budgetPrs: 0,
      expectedPositivePrs: 0,
      expectedPrecision: null,
      expectedRecall: null,
      expectedLaterChangeRequests: 0,
      positivePrLiftOverRandom: 0,
      laterChangeRequestLiftOverRandom: 0,
    });
  });

  test("treats empty cohort and empty denominators as unavailable (null)", () => {
    const report = evaluateReviewRouting([]);

    expect(report.accounting.totalPrs).toBe(0);
    expect(report.accounting.eligiblePrs).toBe(0);
    expect(report.eligibleBaseline).toEqual({
      eligiblePrCount: 0,
      positivePrCount: 0,
      negativePrCount: 0,
      baseRate: null,
      totalLaterChangeRequests: 0,
      meanLaterChangeRequestsPerEligiblePr: null,
    });
    expect(report.subgroups).toEqual([]);
    expect(report.primary.alertCount).toBe(0);
    expect(report.primary.alertRate).toBeNull();
    expect(report.primary.precision).toBeNull();
    expect(report.primary.recall).toBeNull();
    expect(report.primary.flaggedPositiveRate).toBeNull();
    expect(report.primary.unflaggedPositiveRate).toBeNull();
    expect(report.primary.relativeRisk).toBeNull();
    expect(report.primary.laterChangeRequestVolumeShare).toBeNull();
    expect(report.primary.equalBudgetRandom).toEqual({
      budgetPrs: 0,
      expectedPositivePrs: null,
      expectedPrecision: null,
      expectedRecall: null,
      expectedLaterChangeRequests: null,
      positivePrLiftOverRandom: null,
      laterChangeRequestLiftOverRandom: null,
    });
  });

  test("rejects malformed inputs with typed validation errors", () => {
    const expectCode = (fn: () => unknown, code: ReviewRoutingValidationError["code"]) => {
      try {
        fn();
        throw new Error(`Expected ReviewRoutingValidationError(${code}) but no error was thrown`);
      } catch (err) {
        expect(err).toBeInstanceOf(ReviewRoutingValidationError);
        expect((err as ReviewRoutingValidationError).code).toBe(code);
      }
    };

    // Duplicate PR ID
    expectCode(
      () =>
        evaluateReviewRouting([
          { prId: "syn#dup", reviews: [] },
          { prId: "syn#dup", reviews: [] },
        ]),
      "DUPLICATE_PR_ID"
    );

    // Blank PR ID
    expectCode(() => evaluateReviewRouting([{ prId: "   ", reviews: [] }]), "INVALID_PR_ID");

    // Duplicate review ID within a PR
    expectCode(
      () =>
        evaluateReviewRouting([
          {
            prId: "syn#401",
            reviews: [
              makeReview("dup-r", "2026-01-13T09:00:00Z", DECISIONS.changesRequested, 3),
              makeReview("dup-r", "2026-01-13T10:00:00Z", DECISIONS.approved, 0),
            ],
          },
        ]),
      "DUPLICATE_REVIEW_ID"
    );

    // Invalid timestamp
    expectCode(
      () =>
        evaluateReviewRouting([
          {
            prId: "syn#402",
            reviews: [makeReview("r-402", "not-a-timestamp", DECISIONS.approved, 0)],
          },
        ]),
      "INVALID_TIMESTAMP"
    );

    // Invalid decision (e.g. COMMENTED or draft)
    expectCode(
      () =>
        evaluateReviewRouting([
          {
            prId: "syn#403",
            reviews: [
              {
                reviewId: "r-403",
                submittedAt: "2026-01-13T09:00:00Z",
                decision: "COMMENTED" as unknown as SubmittedBotReview["decision"],
                blockerCount: 1,
              },
            ],
          },
        ]),
      "INVALID_DECISION"
    );

    // Negative or non-integer blocker count
    expectCode(
      () =>
        evaluateReviewRouting([
          {
            prId: "syn#404",
            reviews: [makeReview("r-404", "2026-01-13T09:00:00Z", DECISIONS.changesRequested, -1)],
          },
        ]),
      "INVALID_BLOCKER_COUNT"
    );
    expectCode(
      () =>
        evaluateReviewRouting([
          {
            prId: "syn#405",
            reviews: [makeReview("r-405", "2026-01-13T09:00:00Z", DECISIONS.changesRequested, 2.5)],
          },
        ]),
      "INVALID_BLOCKER_COUNT"
    );

    // Invalid threshold options
    const invalidThresholdsCode = "INVALID_THRESHOLDS" as const;
    expectCode(
      () => evaluateReviewRouting([], { thresholds: [], primaryThreshold: 3 }),
      invalidThresholdsCode
    );
    expectCode(
      () => evaluateReviewRouting([], { thresholds: [2, 4], primaryThreshold: 3 }),
      invalidThresholdsCode
    );
    expectCode(
      () => evaluateReviewRouting([], { thresholds: [2, 2, 3], primaryThreshold: 3 }),
      invalidThresholdsCode
    );
  });
});
