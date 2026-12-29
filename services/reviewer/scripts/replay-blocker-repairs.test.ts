import { describe, expect, test } from "bun:test";
import {
  ReplayInputError,
  evaluateFileOnlyBaseline,
  evaluatePreReviewChecklist,
  replayBlockerRepairs,
  type ReviewTransitionInput,
} from "./replay-blocker-repairs";

const CR = "CHANGES_REQUESTED" as const;

const verifiedRepair = {
  blockerId: "cache",
  kind: "fix",
  headSha: "after",
  evidence: "expiry now evicts both entries",
  evidenceStatus: "supported",
} as const;

function repeatTransition(overrides: Partial<ReviewTransitionInput> = {}): ReviewTransitionInput {
  return {
    prId: "sample",
    priorReviewId: "first",
    priorVerdict: CR,
    priorHeadSha: "before",
    priorBlockers: [{ id: "cache", file: "cache.ts" }],
    subsequentReviewId: "second",
    subsequentVerdict: CR,
    candidateHeadSha: "after",
    repairOpportunity: true,
    responses: [],
    changedFiles: ["worker.ts"],
    subsequentBlockers: [{ id: "later", origin: "continued", repeatsPriorBlockerId: "cache" }],
    ...overrides,
  };
}

describe("evaluatePreReviewChecklist", () => {
  test("keeps every occurrence of an ambiguous blocker unresolved", () => {
    const result = evaluatePreReviewChecklist({
      candidateHeadSha: "after",
      priorBlockers: [
        { id: "cache", file: "a.ts" },
        { id: " cache ", file: "b.ts" },
      ],
      responses: [verifiedRepair],
    });

    expect(result.unresolvedCount).toBe(2);
    expect(result.unresolvedByReason.invalid_blocker_id).toBe(2);
    expect(result.supportedFixCount).toBe(0);
    expect(result.wouldWarn).toBe(true);
  });

  test("requires an independent evidence assessment for a fix or refutation", () => {
    for (const kind of ["fix", "refutation"]) {
      for (const evidenceStatus of [undefined, "unsupported", "unknown"] as const) {
        const result = evaluatePreReviewChecklist({
          candidateHeadSha: "after",
          priorBlockers: [{ id: "cache" }],
          responses: [{ ...verifiedRepair, kind, evidenceStatus }],
        });

        expect(result.unresolvedByReason.unverified_evidence).toBe(1);
        expect(result.wouldWarn).toBe(true);
      }
    }
  });

  test("leaves one unresolved when two prior findings have one exact fix and one missing response", () => {
    const result = evaluatePreReviewChecklist({
      candidateHeadSha: "sha-200",
      priorBlockers: [
        { id: "B-1", file: "src/auth.ts" },
        { id: "B-2", file: "src/billing.ts" },
      ],
      responses: [
        {
          blockerId: "B-1",
          kind: "fix",
          headSha: "sha-200",
          evidenceStatus: "supported",
          evidence: "commit sha-200 adds null guard on token lookup",
        },
      ],
    });

    expect(result.totalPriorBlockers).toBe(2);
    expect(result.supportedFixCount).toBe(1);
    expect(result.supportedRefutationCount).toBe(0);
    expect(result.unresolvedCount).toBe(1);
    expect(result.wouldWarn).toBe(true);
    expect(result.unresolvedByReason.absent).toBe(1);
    expect(result.anomalies).toEqual([]);
    expect(result.items).toEqual([
      {
        blockerId: "B-1",
        file: "src/auth.ts",
        disposition: "supported_fix",
        reason: "verified_fix",
        matchedResponseCount: 1,
      },
      {
        blockerId: "B-2",
        file: "src/billing.ts",
        disposition: "unresolved",
        reason: "absent",
        matchedResponseCount: 0,
      },
    ]);
  });

  test("never clears findings silently on wrong-head, missing-identifier, duplicate, or contradictory records", () => {
    const result = evaluatePreReviewChecklist({
      candidateHeadSha: "sha-current",
      priorBlockers: [
        { id: "B-wrong-head", file: "src/a.ts" },
        { id: "B-dup", file: "src/b.ts" },
        { id: "B-contra", file: "src/c.ts" },
        { id: "B-no-evidence", file: "src/d.ts" },
      ],
      responses: [
        {
          blockerId: "B-wrong-head",
          kind: "fix",
          headSha: "sha-stale",
          evidence: "fixed earlier on stale head",
        },
        {
          blockerId: "B-dup",
          kind: "fix",
          headSha: "sha-current",
          evidence: "duplicate entry",
        },
        {
          blockerId: "B-dup",
          kind: "fix",
          headSha: "sha-current",
          evidence: "duplicate entry",
        },
        {
          blockerId: "B-contra",
          kind: "fix",
          headSha: "sha-current",
          evidence: "patched branch",
        },
        {
          blockerId: "B-contra",
          kind: "refutation",
          headSha: "sha-current",
          evidence: "not a bug",
        },
        {
          blockerId: "B-no-evidence",
          kind: "fix",
          headSha: "sha-current",
          evidence: "   ",
        },
        {
          blockerId: "  ",
          kind: "fix",
          headSha: "sha-current",
          evidence: "missing identifier",
        },
        {
          blockerId: "B-unknown",
          kind: "fix",
          headSha: "sha-current",
          evidence: "orphan response",
        },
      ],
    });

    expect(result.supportedFixCount).toBe(0);
    expect(result.supportedRefutationCount).toBe(0);
    expect(result.unresolvedCount).toBe(4);
    expect(result.wouldWarn).toBe(true);
    expect(result.unresolvedByReason.wrong_head).toBe(1);
    expect(result.unresolvedByReason.duplicate).toBe(1);
    expect(result.unresolvedByReason.contradictory).toBe(1);
    expect(result.unresolvedByReason.missing_evidence).toBe(1);
    expect(result.anomalies).toEqual([
      { index: 6, reason: "missing_identifier", blockerId: null },
      { index: 7, reason: "unmatched_blocker_id", blockerId: "B-unknown" },
    ]);
  });

  test("gives a supported refutation on the current revision its own disposition", () => {
    const result = evaluatePreReviewChecklist({
      candidateHeadSha: "sha-300",
      priorBlockers: [{ id: "B-refute", file: "src/parser.ts" }],
      responses: [
        {
          blockerId: "B-refute",
          kind: "refutation",
          headSha: "sha-300",
          evidenceStatus: "supported",
          evidence: "invariant already guaranteed by upstream schema validation",
        },
      ],
    });

    expect(result.supportedFixCount).toBe(0);
    expect(result.supportedRefutationCount).toBe(1);
    expect(result.unresolvedCount).toBe(0);
    expect(result.wouldWarn).toBe(false);
    expect(result.items[0]).toEqual({
      blockerId: "B-refute",
      file: "src/parser.ts",
      disposition: "supported_refutation",
      reason: "verified_refutation",
      matchedResponseCount: 1,
    });
  });

  test("treats missing candidate head, missing response head, or invalid kind as unresolved", () => {
    const missingCandidate = evaluatePreReviewChecklist({
      candidateHeadSha: "  ",
      priorBlockers: [{ id: "B-1", file: "src/x.ts" }],
      responses: [
        {
          blockerId: "B-1",
          kind: "fix",
          headSha: "sha-1",
          evidence: "patched",
        },
      ],
    });

    expect(missingCandidate.candidateHeadSha).toBeNull();
    expect(missingCandidate.unresolvedCount).toBe(1);
    expect(missingCandidate.unresolvedByReason.missing_candidate_head).toBe(1);

    const badFields = evaluatePreReviewChecklist({
      candidateHeadSha: "sha-1",
      priorBlockers: [
        { id: "B-no-head", file: "src/x.ts" },
        { id: "B-bad-kind", file: "src/y.ts" },
      ],
      responses: [
        {
          blockerId: "B-no-head",
          kind: "fix",
          headSha: "",
          evidence: "patched",
        },
        {
          blockerId: "B-bad-kind",
          kind: "deferred",
          headSha: "sha-1",
          evidence: "later",
        },
      ],
    });

    expect(badFields.unresolvedCount).toBe(2);
    expect(badFields.unresolvedByReason.missing_head).toBe(1);
    expect(badFields.unresolvedByReason.invalid_kind).toBe(1);
  });
});

describe("evaluateFileOnlyBaseline", () => {
  test("counts missing changed-file data and missing cited files separately from unchanged code", () => {
    const missingDiff = evaluateFileOnlyBaseline({
      priorBlockers: [{ id: "B-1", file: "src/app.ts" }],
      changedFiles: null,
    });

    expect(missingDiff.unchangedCitedFileCount).toBe(0);
    expect(missingDiff.missingChangedFilesCount).toBe(1);
    expect(missingDiff.wouldWarn).toBe(false);
    expect(missingDiff.hasMissingData).toBe(true);

    const mixed = evaluateFileOnlyBaseline({
      priorBlockers: [
        { id: "B-changed", file: "./src/changed.ts" },
        { id: "B-unchanged", file: "src/untouched.ts" },
        { id: "B-no-file", file: null },
      ],
      changedFiles: ["src/changed.ts"],
    });

    expect(mixed.changedCitedFileCount).toBe(1);
    expect(mixed.unchangedCitedFileCount).toBe(1);
    expect(mixed.missingCitedFileCount).toBe(1);
    expect(mixed.missingChangedFilesCount).toBe(0);
    expect(mixed.wouldWarn).toBe(true);
    expect(mixed.hasMissingData).toBe(true);
  });
});

describe("replayBlockerRepairs", () => {
  test("keeps overlapping gaps out of the file comparison denominator", () => {
    const report = replayBlockerRepairs([
      repeatTransition({ priorBlockers: [{ id: "cache" }], changedFiles: null }),
      repeatTransition({ prId: "other", priorBlockers: [{ id: "cache" }] }),
    ]);

    expect(report.qualityLimits.blockersWithMissingCitedFile).toBe(2);
    expect(report.qualityLimits.transitionsWithMissingChangedFiles).toBe(1);
    expect(report.fileBaseline.unknownRepeatBlockers).toBe(2);
    expect(report.fileBaseline.missedRepeatBlockers).toBe(0);
    expect(report.fileBaseline.caughtRepeatBlockers).toBe(0);
    expect(report.fileBaseline.potentialAvoidableRounds).toBe(0);
  });

  test("does not turn incomplete path lists into evidence of an untouched file", () => {
    for (const changedFiles of [["./"], [" "], new Array<string>(1)]) {
      const report = replayBlockerRepairs([repeatTransition({ changedFiles })]);

      expect(report.qualityLimits.transitionsWithMissingChangedFiles).toBe(1);
      expect(report.fileBaseline.unknownRepeatBlockers).toBe(1);
      expect(report.fileBaseline.warnedRounds).toBe(0);
    }
  });

  test("reserves a review identity only for the first eligible submitted record", () => {
    const valid = repeatTransition();
    const report = replayBlockerRepairs([
      { ...valid, subsequentSubmitted: false },
      { ...valid, afterFirstApproval: true },
      { ...valid, candidateHeadSha: "before" },
      { ...valid, priorBlockers: [{ id: "cache" }, { id: "cache" }] },
      valid,
      valid,
    ]);

    expect(report.denominators.evaluatedAdjacentTransitions).toBe(1);
    expect(report.exclusionsByReason.duplicate_review_identity).toBe(1);
    expect(report.exclusionsByReason.invalid_prior_blockers).toBe(1);
    expect(report.denominators.sameRevisionRepeatCount).toBe(1);
    expect(report.checklist.potentialAvoidableRounds).toBe(1);
  });

  test("keeps IDs containing delimiters distinct and excludes self-pairing", () => {
    const report = replayBlockerRepairs([
      repeatTransition({ prId: "a::b", subsequentReviewId: "c" }),
      repeatTransition({ prId: "a", subsequentReviewId: "b::c" }),
      repeatTransition({ priorReviewId: "second" }),
    ]);

    expect(report.denominators.evaluatedAdjacentTransitions).toBe(2);
    expect(report.exclusionsByReason.duplicate_review_identity).toBe(0);
    expect(report.exclusionsByReason.incomplete_identity).toBe(1);
  });

  test("a missing or ambiguous later ID prevents credit without inventing false alarms", () => {
    const repeat = { id: "later", origin: "continued", repeatsPriorBlockerId: "cache" } as const;
    for (const subsequentBlockers of [
      [{ ...repeat, id: "" }],
      [repeat, { ...repeat, id: " later " }],
    ]) {
      const report = replayBlockerRepairs([repeatTransition({ subsequentBlockers })]);

      expect(report.denominators.totalContinuedRepeatBlockers).toBe(0);
      expect(report.denominators.totalUnknownSubsequentBlockers).toBe(subsequentBlockers.length);
      for (const score of [report.fileBaseline, report.checklist]) {
        expect(score.potentialAvoidableRounds).toBe(0);
        expect(score.unsupportedWarningsOnChangeRequest).toBe(0);
        expect(score.unknownWarningsOnChangeRequest).toBe(1);
      }
    }
  });

  test("preserves negative controls and counts known repeats once per prior obligation", () => {
    const repeated = {
      id: "first-item",
      origin: "continued",
      repeatsPriorBlockerId: "cache",
    } as const;
    const report = replayBlockerRepairs([
      repeatTransition({ subsequentBlockers: [repeated, { ...repeated, id: "second-item" }] }),
      repeatTransition({ prId: "new", subsequentBlockers: [{ id: "n", origin: "new" }] }),
      repeatTransition({ prId: "gap", subsequentBlockers: null }),
    ]);

    for (const score of [report.fileBaseline, report.checklist]) {
      expect(score.caughtRepeatBlockers).toBe(1);
      expect(score.potentialAvoidableRounds).toBe(1);
      expect(score.unsupportedWarningsOnChangeRequest).toBe(1);
      expect(score.unknownWarningsOnChangeRequest).toBe(1);
    }
  });

  test("withholds whole-round credit when the patch could not have used the feedback", () => {
    const report = replayBlockerRepairs([
      repeatTransition({ repairOpportunity: false }),
      repeatTransition({ prId: "unknown", repairOpportunity: undefined }),
      repeatTransition({ prId: "empty", changedFiles: [] }),
    ]);

    expect(report.qualityLimits.unconfirmedRepairOpportunities).toBe(3);
    for (const score of [report.fileBaseline, report.checklist]) {
      expect(score.warnedRounds).toBe(3);
      expect(score.potentialAvoidableRounds).toBe(0);
    }
  });

  test("scores CR->CR and CR->APPROVED transitions, separates file-only misleading cases, and credits rounds at most once", () => {
    const transitions: ReviewTransitionInput[] = [
      // 1. CR -> CR where all subsequent blockers are continued repeats caught by checklist,
      //    but file-only rule is MISLED by file churn (file changed, yet blocker unresolved & repeated).
      {
        prId: "SYN-101",
        priorReviewId: "rev-1",
        priorVerdict: CR,
        priorHeadSha: "sha-1a",
        priorBlockers: [
          { id: "F-1", file: "src/engine.ts" },
          { id: "F-2", file: "src/engine.ts" },
        ],
        subsequentReviewId: "rev-2",
        subsequentVerdict: CR,
        candidateHeadSha: "sha-1b",
        repairOpportunity: true,
        responses: [
          {
            blockerId: "F-1",
            kind: "fix",
            headSha: "sha-1b",
            evidenceStatus: "supported",
            evidence: "fixed F-1 in sha-1b",
          },
        ],
        changedFiles: ["src/engine.ts"],
        subsequentBlockers: [
          { id: "F-2-repeat", origin: "continued", repeatsPriorBlockerId: "F-2" },
        ],
      },
      // 2. CR -> CR where checklist catches a continued repeat, BUT there is also a genuinely NEW blocker.
      //    Must count as actionable repeat, yet NOT credit as an avoidable round (preserve new blockers).
      {
        prId: "SYN-102",
        priorReviewId: "rev-10",
        priorVerdict: CR,
        priorHeadSha: "sha-2a",
        priorBlockers: [{ id: "G-1", file: "src/cache.ts" }],
        subsequentReviewId: "rev-11",
        subsequentVerdict: CR,
        candidateHeadSha: "sha-2b",
        responses: [],
        changedFiles: [],
        subsequentBlockers: [
          { id: "G-1-repeat", origin: "continued", repeatsPriorBlockerId: "G-1" },
          { id: "G-new", origin: "new" },
        ],
      },
      // 3. CR -> APPROVED (alert burden control) where implementer provided a supported refutation
      //    without changing the file. Checklist stays quiet; file-only baseline produces a false alarm.
      {
        prId: "SYN-103",
        priorReviewId: "rev-20",
        priorVerdict: CR,
        priorHeadSha: "sha-3a",
        priorBlockers: [{ id: "H-1", file: "src/schema.ts" }],
        subsequentReviewId: "rev-21",
        subsequentVerdict: "APPROVED",
        candidateHeadSha: "sha-3b",
        responses: [
          {
            blockerId: "H-1",
            kind: "refutation",
            headSha: "sha-3b",
            evidenceStatus: "supported",
            evidence: "caller already enforces non-empty invariant",
          },
        ],
        changedFiles: [],
      },
      // 4. CR -> APPROVED (alert burden control) where implementer fixed the code without recording
      //    a checklist response. Checklist produces an unsupported warning on an accepted repair.
      {
        prId: "SYN-104",
        priorReviewId: "rev-30",
        priorVerdict: CR,
        priorHeadSha: "sha-4a",
        priorBlockers: [{ id: "J-1", file: "src/worker.ts" }],
        subsequentReviewId: "rev-31",
        subsequentVerdict: "APPROVED",
        candidateHeadSha: "sha-4b",
        responses: [],
        changedFiles: ["src/worker.ts"],
      },
      // 5. Repeated submitted review on the SAME revision (priorHeadSha === candidateHeadSha).
      //    Accounted separately and excluded from adjacent-revision transitions.
      {
        prId: "SYN-105",
        priorReviewId: "rev-40",
        priorVerdict: CR,
        priorHeadSha: "sha-5a",
        priorBlockers: [{ id: "K-1", file: "src/router.ts" }],
        subsequentReviewId: "rev-41",
        subsequentVerdict: CR,
        candidateHeadSha: "sha-5a",
        responses: [],
        changedFiles: [],
        subsequentBlockers: [
          { id: "K-1-repeat", origin: "continued", repeatsPriorBlockerId: "K-1" },
        ],
      },
      // 6. Duplicate PR + subsequentReviewId of transition #1 — must be excluded, never double-credited.
      {
        prId: "SYN-101",
        priorReviewId: "rev-1",
        priorVerdict: CR,
        priorHeadSha: "sha-1a",
        priorBlockers: [
          { id: "F-1", file: "src/engine.ts" },
          { id: "F-2", file: "src/engine.ts" },
        ],
        subsequentReviewId: "rev-2",
        subsequentVerdict: CR,
        candidateHeadSha: "sha-1b",
        repairOpportunity: true,
        responses: [
          {
            blockerId: "F-1",
            kind: "fix",
            headSha: "sha-1b",
            evidenceStatus: "supported",
            evidence: "fixed F-1 in sha-1b",
          },
        ],
        changedFiles: ["src/engine.ts"],
        subsequentBlockers: [
          { id: "F-2-repeat", origin: "continued", repeatsPriorBlockerId: "F-2" },
        ],
      },
    ];

    const report = replayBlockerRepairs(transitions);

    expect(report.denominators.totalInputRecords).toBe(6);
    expect(report.denominators.evaluatedAdjacentTransitions).toBe(4);
    expect(report.denominators.changeRequestToChangeRequestCount).toBe(2);
    expect(report.denominators.changeRequestToApprovalCount).toBe(2);
    expect(report.denominators.sameRevisionRepeatCount).toBe(1);
    expect(report.denominators.excludedCount).toBe(2);
    expect(report.exclusionsByReason.same_revision_repeat_review).toBe(1);
    expect(report.exclusionsByReason.duplicate_review_identity).toBe(1);

    // Checklist results
    expect(report.checklist.warnedRounds).toBe(3); // SYN-101, SYN-102, SYN-104
    expect(report.checklist.actionableRepeatRounds).toBe(2); // SYN-101, SYN-102
    expect(report.checklist.potentialAvoidableRounds).toBe(1); // ONLY SYN-101 (SYN-102 has new blocker)
    expect(report.checklist.unsupportedWarningsOnApproved).toBe(1); // SYN-104
    expect(report.checklist.unsupportedWarningsOnChangeRequest).toBe(0);
    expect(report.checklist.caughtRepeatBlockers).toBe(2);
    expect(report.checklist.missedRepeatBlockers).toBe(0);

    // File-only baseline results
    expect(report.fileBaseline.warnedRounds).toBe(2); // SYN-102, SYN-103
    expect(report.fileBaseline.actionableRepeatRounds).toBe(1); // SYN-102
    expect(report.fileBaseline.potentialAvoidableRounds).toBe(0); // SYN-101 missed due to file churn; SYN-102 has new blocker
    expect(report.fileBaseline.unsupportedWarningsOnApproved).toBe(1); // SYN-103 false alarm on supported refutation
    expect(report.fileBaseline.caughtRepeatBlockers).toBe(1);
    expect(report.fileBaseline.missedRepeatBlockers).toBe(1); // SYN-101 F-2 missed by file churn

    // Per-round overlap and file-only misleading counters
    expect(report.overlap).toEqual({
      bothWarned: 1, // SYN-102
      checklistOnlyWarned: 2, // SYN-101, SYN-104
      fileBaselineOnlyWarned: 1, // SYN-103
      neitherWarned: 0,
      fileChurnWithUnresolvedChecklistBlockers: 2, // SYN-101 F-2, SYN-104 J-1
      fileChurnMissedRepeatBlockers: 1, // SYN-101 F-2
      unchangedFileWithSupportedRefutationBlockers: 1, // SYN-103 H-1
    });
  });

  test("treats missing or unknown subsequent blockers as non-creditable and surfaces quality limits", () => {
    const report = replayBlockerRepairs([
      {
        prId: "SYN-201",
        priorReviewId: "r-1",
        priorVerdict: CR,
        priorHeadSha: "sha-a",
        priorBlockers: [{ id: "U-1", file: "src/u.ts" }],
        subsequentReviewId: "r-2",
        subsequentVerdict: CR,
        candidateHeadSha: "sha-b",
        responses: [],
        changedFiles: null,
        subsequentBlockers: [
          // Claims continued, but repeatsPriorBlockerId does not match any prior blocker -> treated as unknown
          { id: "S-1", origin: "continued", repeatsPriorBlockerId: "UNKNOWN-ID" },
        ],
      },
      {
        prId: "SYN-202",
        priorReviewId: "r-3",
        priorVerdict: CR,
        priorHeadSha: "sha-c",
        priorBlockers: [{ id: "U-2", file: null }],
        subsequentReviewId: "r-4",
        subsequentVerdict: CR,
        candidateHeadSha: "sha-d",
        responses: [],
        changedFiles: ["src/other.ts"],
        subsequentBlockers: null,
      },
    ]);

    expect(report.denominators.evaluatedAdjacentTransitions).toBe(2);
    expect(report.checklist.potentialAvoidableRounds).toBe(0);
    expect(report.checklist.actionableRepeatRounds).toBe(0);
    // Both alerts have unknown outcomes, so neither can be classified as unsupported.
    expect(report.checklist.unsupportedWarningsOnChangeRequest).toBe(0);
    expect(report.checklist.unknownWarningsOnChangeRequest).toBe(2);
    expect(report.qualityLimits.transitionsWithMissingChangedFiles).toBe(1);
    expect(report.qualityLimits.blockersWithMissingCitedFile).toBe(1);
    expect(report.qualityLimits.changeRequestTransitionsWithMissingBlockers).toBe(1);
    expect(report.qualityLimits.unknownSubsequentBlockers).toBe(1);
  });

  test("excludes non-qualifying transitions and rejects malformed top-level input", () => {
    const report = replayBlockerRepairs([
      {
        prId: "SYN-301",
        priorReviewId: "r-1",
        priorVerdict: "APPROVED",
        priorHeadSha: "sha-1",
        priorBlockers: [{ id: "X-1", file: "src/x.ts" }],
        subsequentReviewId: "r-2",
        subsequentVerdict: "APPROVED",
        candidateHeadSha: "sha-2",
        responses: [],
      },
      {
        prId: "SYN-302",
        priorReviewId: "r-3",
        priorVerdict: CR,
        priorHeadSha: "sha-1",
        priorBlockers: [{ id: "X-2", file: "src/x.ts" }],
        subsequentReviewId: "r-4",
        subsequentVerdict: "APPROVED",
        candidateHeadSha: "sha-2",
        subsequentSubmitted: false,
        responses: [],
      },
      {
        prId: "SYN-303",
        priorReviewId: "r-5",
        priorVerdict: CR,
        priorHeadSha: "sha-1",
        priorBlockers: [{ id: "X-3", file: "src/x.ts" }],
        subsequentReviewId: "r-6",
        subsequentVerdict: "APPROVED",
        candidateHeadSha: "sha-2",
        afterFirstApproval: true,
        responses: [],
      },
      {
        prId: "SYN-304",
        priorReviewId: "r-7",
        priorVerdict: CR,
        priorHeadSha: "sha-1",
        priorBlockers: [],
        subsequentReviewId: "r-8",
        subsequentVerdict: "APPROVED",
        candidateHeadSha: "sha-2",
        responses: [],
      },
    ]);

    expect(report.denominators.evaluatedAdjacentTransitions).toBe(0);
    expect(report.exclusionsByReason.non_change_request_prior).toBe(1);
    expect(report.exclusionsByReason.unsubmitted_review).toBe(1);
    expect(report.exclusionsByReason.after_first_approval).toBe(1);
    expect(report.exclusionsByReason.no_prior_blockers).toBe(1);

    expect(() => replayBlockerRepairs(null as unknown as readonly ReviewTransitionInput[])).toThrow(
      ReplayInputError
    );
  });

  test("does not credit a round when a continued repeat was missed despite a supported fix, and validates container errors by code", () => {
    const report = replayBlockerRepairs([
      {
        prId: "SYN-401",
        priorReviewId: "r-10",
        priorVerdict: CR,
        priorHeadSha: "sha-10a",
        priorBlockers: [
          { id: "P-1", file: "src/p1.ts" },
          { id: "P-2", file: "src/p2.ts" },
        ],
        subsequentReviewId: "r-11",
        subsequentVerdict: CR,
        candidateHeadSha: "sha-10b",
        responses: [
          {
            blockerId: "P-1",
            kind: "fix",
            headSha: "sha-10b",
            evidenceStatus: "supported",
            evidence: "attempted fix for P-1 on sha-10b",
          },
        ],
        changedFiles: ["src/p1.ts"],
        subsequentBlockers: [
          { id: "S-p1", origin: "continued", repeatsPriorBlockerId: "P-1" },
          { id: "S-p2", origin: "continued", repeatsPriorBlockerId: "P-2" },
        ],
      },
    ]);

    expect(report.checklist.actionableRepeatRounds).toBe(1);
    expect(report.checklist.caughtRepeatBlockers).toBe(1);
    expect(report.checklist.missedRepeatBlockers).toBe(1);
    expect(report.checklist.potentialAvoidableRounds).toBe(0);

    let caughtCode: string | null = null;
    try {
      evaluatePreReviewChecklist({
        candidateHeadSha: "sha-1",
        priorBlockers: null as unknown as [],
        responses: [],
      });
    } catch (err) {
      if (err instanceof ReplayInputError) caughtCode = err.code;
    }
    expect(caughtCode).toBe("INVALID_INPUT_CONTAINER");

    let baselineCode: string | null = null;
    try {
      evaluateFileOnlyBaseline({
        priorBlockers: [],
        changedFiles: "not-an-array" as unknown as string[],
      });
    } catch (err) {
      if (err instanceof ReplayInputError) baselineCode = err.code;
    }
    expect(baselineCode).toBe("INVALID_INPUT_CONTAINER");
  });
});
