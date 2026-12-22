/**
 * Regression tests for mt#5447: a review GitHub lists under the current head
 * although it was written before that head existed.
 *
 * GitHub moves a review's `commit_id` to a new head whose diff is unchanged (a
 * merge of the base branch, an empty commit). On PR #3974 an APPROVED review
 * submitted at 2026-12-18T17:59:41Z was listed under a merge commit pushed at
 * 2026-12-19T03:01:14Z, and `session_pr_wait-for-review` returned it in 1.4s as
 * the review of that head. The sha comparison cannot catch this, because the
 * field it compares is the one that moved. The timestamps below are the ones
 * from that pull request.
 */
import { describe, expect, test } from "bun:test";
import {
  explainReviewRejection,
  findMatchingReview,
  sessionPrWaitForReview,
  type SessionPrWaitForReviewDependencies,
} from "./pr-wait-for-review-subcommand";
import type {
  PullRequestHeadSince,
  ReviewListEntry,
  RepositoryBackend,
} from "../../repository/index";
import type { SessionProviderInterface, SessionRecord } from "../types";

const REVIEWER_BOT = "minsky-reviewer[bot]";
const APPROVED_STATE = "APPROVED" as const;

/** The merge-of-main commit that became the head nine hours after the review. */
const HEAD = "7df8b7f0c68601e42c43d5b0750b2f92fa3aa03a";
const HEAD_PUSHED_AT = "2026-12-19T03:01:14Z";
const HEAD_PUSHED_MS = Date.parse(HEAD_PUSHED_AT);

/** Written against the previous head; GitHub now lists it under HEAD. */
const reanchoredReview: ReviewListEntry = {
  reviewId: 6415572551,
  state: APPROVED_STATE,
  submittedAt: "2026-12-18T17:59:41Z",
  reviewerLogin: REVIEWER_BOT,
  body: "",
  commitId: HEAD,
};

/** The real review of HEAD, submitted after it was pushed. */
const realReview: ReviewListEntry = {
  reviewId: 6421159421,
  state: APPROVED_STATE,
  submittedAt: "2026-12-19T03:02:08Z",
  reviewerLogin: REVIEWER_BOT,
  body: "",
  commitId: HEAD,
};

/**
 * Passes every filter but the head's time. The wait reads that time only when
 * some listed review could match (mt#4021), so a test that depends on the read
 * happening on a given poll lists this one.
 */
const olderThanAnyPush: ReviewListEntry = {
  ...reanchoredReview,
  reviewId: 1,
  submittedAt: "2026-12-18T00:00:00Z",
};

const SINCE = 0;

interface ScriptOptions {
  /** Reviews returned on each poll; the last entry repeats. */
  reviewsScript: ReviewListEntry[][];
  /** Omit to model a backend that cannot say when the head was pushed. */
  headSince?: () => Promise<PullRequestHeadSince>;
  /** Fake-clock ms the FIRST head-sha read consumes (a slow read). */
  firstHeadReadTakesMs?: number;
  /** Real-timer budget for the final check, so a stalled read ends fast. */
  finalCheckDeadlineMs?: number;
}

function makeDeps(opts: ScriptOptions): {
  deps: SessionPrWaitForReviewDependencies;
  headSinceCalls: () => number;
} {
  let listIdx = 0;
  let clock = 1_000_000;
  let headSinceCalls = 0;
  let headReads = 0;

  const sessionRecord = {
    session: "s",
    repoName: "edobry-minsky",
    repoUrl: "https://github.com/edobry/minsky.git",
    createdAt: new Date(0).toISOString(),
    pullRequest: { number: 3974, branch: "task/mt-test", baseBranch: "main" },
    taskId: "mt#5447",
  } as unknown as SessionRecord;

  const headSince = opts.headSince;
  const backend = {
    review: {
      listReviews: async () =>
        opts.reviewsScript[Math.min(listIdx++, opts.reviewsScript.length - 1)],
      getPullRequestCreatedAt: async () => new Date(0).toISOString(),
      getPullRequestHeadSha: async () => {
        if (headReads++ === 0) clock += opts.firstHeadReadTakesMs ?? 0;
        return HEAD;
      },
      ...(headSince
        ? {
            getPullRequestHeadSince: async () => {
              headSinceCalls += 1;
              return headSince();
            },
          }
        : {}),
    },
  } as unknown as RepositoryBackend;

  const deps = {
    sessionDB: { getSession: async () => sessionRecord } as unknown as SessionProviderInterface,
    createBackend: async () => backend,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
    ...(opts.finalCheckDeadlineMs !== undefined
      ? { finalCheckDeadlineMs: opts.finalCheckDeadlineMs }
      : {}),
  } as unknown as SessionPrWaitForReviewDependencies;

  return { deps, headSinceCalls: () => headSinceCalls };
}

const pushedAt = async (): Promise<PullRequestHeadSince> => ({
  at: HEAD_PUSHED_AT,
  source: "push",
});

describe("explainReviewRejection — a review that predates its head (mt#5447)", () => {
  test("rejects a review listed under HEAD but submitted before HEAD was pushed", () => {
    const reason = explainReviewRejection(
      reanchoredReview,
      SINCE,
      REVIEWER_BOT,
      HEAD,
      HEAD_PUSHED_MS
    );
    expect(reason).toMatch(/^predates-head:/);
    expect(reason).toContain(reanchoredReview.submittedAt as string);
    expect(reason).toContain(HEAD);
  });

  test("admits a review submitted after HEAD was pushed", () => {
    expect(
      explainReviewRejection(realReview, SINCE, REVIEWER_BOT, HEAD, HEAD_PUSHED_MS)
    ).toBeNull();
  });

  test("admits a review submitted in the same second HEAD was pushed", () => {
    const sameSecond: ReviewListEntry = { ...realReview, submittedAt: HEAD_PUSHED_AT };
    expect(
      explainReviewRejection(sameSecond, SINCE, REVIEWER_BOT, HEAD, HEAD_PUSHED_MS)
    ).toBeNull();
  });

  test("without a head-since time the sha comparison stands alone, as before", () => {
    expect(explainReviewRejection(reanchoredReview, SINCE, REVIEWER_BOT, HEAD)).toBeNull();
  });

  test("with no head filter the head-since time is not applied", () => {
    // requireCurrentHead: false resolves no head sha; the caller asked for any
    // review regardless of commit, so time-of-head must not filter either.
    expect(
      explainReviewRejection(reanchoredReview, SINCE, REVIEWER_BOT, undefined, HEAD_PUSHED_MS)
    ).toBeNull();
  });

  test("a review of another commit is still reported as stale-head, not predates-head", () => {
    const other: ReviewListEntry = { ...reanchoredReview, commitId: "a".repeat(40) };
    expect(explainReviewRejection(other, SINCE, REVIEWER_BOT, HEAD, HEAD_PUSHED_MS)).toMatch(
      /^stale-head:/
    );
  });
});

describe("findMatchingReview — a review that predates its head (mt#5447)", () => {
  test("returns the review of the head, not the older one listed under it", () => {
    const found = findMatchingReview(
      [reanchoredReview, realReview],
      SINCE,
      REVIEWER_BOT,
      HEAD,
      HEAD_PUSHED_MS
    );
    expect(found?.reviewId).toBe(realReview.reviewId);
  });

  test("returns nothing when the only review under the head predates it", () => {
    expect(
      findMatchingReview([reanchoredReview], SINCE, REVIEWER_BOT, HEAD, HEAD_PUSHED_MS)
    ).toBeUndefined();
  });
});

describe("sessionPrWaitForReview — a review that predates its head (mt#5447)", () => {
  test("keeps polling past the older review and returns the real review of the head", async () => {
    const { deps, headSinceCalls } = makeDeps({
      reviewsScript: [[reanchoredReview], [reanchoredReview], [reanchoredReview, realReview]],
      headSince: pushedAt,
    });

    const result = await sessionPrWaitForReview(
      { sessionId: "s", intervalSeconds: 5, timeoutSeconds: 60, expectedHeadSha: HEAD },
      deps
    );

    expect(result.matched).toBe(true);
    if (result.matched) {
      expect(result.review.reviewId).toBe(realReview.reviewId);
      expect(result.pollCount).toBe(3);
    }
    // Asked on every poll: the answer for one sha can change between polls.
    expect(headSinceCalls()).toBe(3);
  });

  test("a head that left and came back is measured from its return, not its first push", async () => {
    // The ref goes A -> B (empty child) -> A between two polls. An approval
    // submitted while B was the head is moved by GitHub to A. Poll 1 sees A's
    // first push time; poll 2 sees the reset. An answer cached from poll 1
    // would admit the approval.
    const FIRST_PUSH_OF_A = "2026-12-18T17:58:50Z";
    const RESET_TO_A = "2026-12-19T05:00:00Z";
    const approvalWrittenOnB: ReviewListEntry = {
      ...reanchoredReview,
      reviewId: 77,
      submittedAt: "2026-12-19T03:30:00Z",
    };
    let call = 0;
    const { deps, headSinceCalls } = makeDeps({
      reviewsScript: [[olderThanAnyPush], [approvalWrittenOnB]],
      headSince: async () => ({
        at: call++ === 0 ? FIRST_PUSH_OF_A : RESET_TO_A,
        source: "push",
      }),
    });

    const result = await sessionPrWaitForReview(
      { sessionId: "s", intervalSeconds: 5, timeoutSeconds: 10 },
      deps
    );

    expect(result.matched).toBe(false);
    if (!result.matched) {
      expect(result.lastSeenReviews[0]?.rejectionReason).toMatch(/^predates-head:/);
      expect(result.lastSeenReviews[0]?.rejectionReason).toContain("2026-12-19T05:00:00.000Z");
    }
    expect(headSinceCalls()).toBeGreaterThanOrEqual(2);
  });

  test("a slow head read leaves the head-since lookup only what remains of the timeout", async () => {
    // The head read spends the whole 10s budget on the fake clock. The
    // head-since lookup then never settles. Given what REMAINS of the budget
    // (nothing) it is abandoned at once; given the figure taken before the
    // head read (10s on a real timer) this test would hang until its own 3s limit
    // kills it.
    const { deps } = makeDeps({
      reviewsScript: [[reanchoredReview]],
      headSince: () => new Promise<PullRequestHeadSince>(() => {}),
      firstHeadReadTakesMs: 10_000,
      finalCheckDeadlineMs: 50,
    });
    const result = await sessionPrWaitForReview(
      { sessionId: "s", intervalSeconds: 5, timeoutSeconds: 10 },
      deps
    );

    expect(result.matched).toBe(false);
    if (!result.matched) {
      expect(result.pollCount).toBe(1);
      // The final check could not establish the head's time either, so the
      // review is reported as unmatched for that reason, never as matched.
      expect(result.lastSeenReviews[0]?.rejectionReason).toMatch(/^head-since-unresolved:/);
    }
  }, 3_000);

  test("times out rather than return the older review, and says why it was skipped", async () => {
    const { deps } = makeDeps({ reviewsScript: [[reanchoredReview]], headSince: pushedAt });

    const result = await sessionPrWaitForReview(
      { sessionId: "s", intervalSeconds: 5, timeoutSeconds: 10 },
      deps
    );

    expect(result.matched).toBe(false);
    if (!result.matched) {
      const [annotated] = result.lastSeenReviews;
      expect(annotated?.reviewId).toBe(reanchoredReview.reviewId);
      expect(annotated?.rejectionReason).toMatch(/^predates-head:/);
      // The reported commit is still the forge's own value, not a substitute.
      expect(annotated?.commitId).toBe(HEAD);
    }
  });

  test("uses a commit-date answer the same way as a push time", async () => {
    const { deps } = makeDeps({
      reviewsScript: [[reanchoredReview]],
      headSince: async () => ({ at: "2026-12-19T03:01:07Z", source: "commit-date" }),
    });

    const result = await sessionPrWaitForReview(
      { sessionId: "s", intervalSeconds: 5, timeoutSeconds: 10 },
      deps
    );

    expect(result.matched).toBe(false);
  });

  test("a backend that cannot say when the head was pushed behaves as before", async () => {
    // Negative control for the mechanism: without the head-since read the same
    // script returns the older review on the first poll, which is the defect.
    const { deps } = makeDeps({ reviewsScript: [[reanchoredReview]] });

    const result = await sessionPrWaitForReview(
      { sessionId: "s", intervalSeconds: 5, timeoutSeconds: 10 },
      deps
    );

    expect(result.matched).toBe(true);
    if (result.matched) {
      expect(result.review.reviewId).toBe(reanchoredReview.reviewId);
      expect(result.pollCount).toBe(1);
    }
  });

  test("requireCurrentHead: false never asks when the head was pushed", async () => {
    const { deps, headSinceCalls } = makeDeps({
      reviewsScript: [[reanchoredReview]],
      headSince: pushedAt,
    });

    const result = await sessionPrWaitForReview(
      { sessionId: "s", intervalSeconds: 5, timeoutSeconds: 10, requireCurrentHead: false },
      deps
    );

    expect(result.matched).toBe(true);
    expect(headSinceCalls()).toBe(0);
  });

  test("an unparseable head-since time fails the wait instead of matching", async () => {
    const { deps } = makeDeps({
      reviewsScript: [[reanchoredReview]],
      headSince: async () => ({ at: "not-a-time", source: "push" }),
    });

    await expect(
      sessionPrWaitForReview({ sessionId: "s", intervalSeconds: 5, timeoutSeconds: 10 }, deps)
    ).rejects.toThrow(/unparseable time/);
  });
});

/**
 * A small model of the forge for the reset-during-a-read cases. Every backend
 * read is one tick. `beforeCall[n]` runs just before the n-th read (counted
 * from 1), so a test can move the ref and submit a review in the gap between
 * two reads of the same poll, whichever reads those happen to be.
 *
 * `A` and `B` have the same diff, so the forge lists every review under
 * whatever the ref currently points at, as GitHub does.
 */
function makeForge(
  beforeCall: Record<number, (forge: Forge) => void>,
  initialReviews: ReviewListEntry[] = []
): {
  deps: SessionPrWaitForReviewDependencies;
  forge: Forge;
} {
  const forge: Forge = {
    head: SHA_A,
    pushes: [{ sha: SHA_A, at: "2026-12-19T01:00:00Z" }],
    reviews: [...initialReviews],
    calls: 0,
  };
  let clock = 1_000_000;

  const tick = (): void => {
    forge.calls += 1;
    beforeCall[forge.calls]?.(forge);
  };

  const sessionRecord = {
    session: "s",
    repoName: "edobry-minsky",
    repoUrl: "https://github.com/edobry/minsky.git",
    createdAt: new Date(0).toISOString(),
    pullRequest: { number: 3974, branch: "task/mt-test", baseBranch: "main" },
    taskId: "mt#5447",
  } as unknown as SessionRecord;

  const backend = {
    review: {
      listReviews: async () => {
        tick();
        return forge.reviews.map((review) => ({ ...review, commitId: forge.head }));
      },
      getPullRequestCreatedAt: async () => new Date(0).toISOString(),
      getPullRequestHeadSha: async () => {
        tick();
        return forge.head;
      },
      getPullRequestHeadSince: async (_pr: number, sha: string) => {
        tick();
        const latest = forge.pushes.filter((push) => push.sha === sha).at(-1);
        return { at: latest?.at ?? "1970-01-01T00:00:00Z", source: "push" as const };
      },
    },
  } as unknown as RepositoryBackend;

  const deps = {
    sessionDB: { getSession: async () => sessionRecord } as unknown as SessionProviderInterface,
    createBackend: async () => backend,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  } as unknown as SessionPrWaitForReviewDependencies;

  return { deps, forge };
}

interface Forge {
  head: string;
  pushes: { sha: string; at: string }[];
  reviews: ReviewListEntry[];
  calls: number;
}

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/** The ref goes A -> B, a review is approved on B, and the ref is reset to A. */
function leaveApproveAndReturn(forge: Forge): void {
  forge.head = SHA_B;
  forge.pushes.push({ sha: SHA_B, at: "2026-12-19T02:00:00Z" });
  forge.reviews.push({
    reviewId: 501,
    state: APPROVED_STATE,
    submittedAt: "2026-12-19T02:00:30Z",
    reviewerLogin: REVIEWER_BOT,
    body: "",
  });
  forge.head = SHA_A;
  forge.pushes.push({ sha: SHA_A, at: "2026-12-19T02:01:00Z" });
}

describe("sessionPrWaitForReview — the head leaves and returns during one read (mt#5447)", () => {
  // Each read sequence is three backend reads. The round trip is placed in
  // both gaps of the sequence: whichever read comes last must still not see an
  // approval from the intervening head paired with an out-of-date push time.
  for (const gap of [2, 3]) {
    test(`a round trip before read ${gap} of the first poll does not admit the approval written on the other head`, async () => {
      const { deps } = makeForge({ [gap]: leaveApproveAndReturn });

      const result = await sessionPrWaitForReview(
        { sessionId: "s", intervalSeconds: 5, timeoutSeconds: 10 },
        deps
      );

      expect(result.matched).toBe(false);
      if (!result.matched) {
        expect(result.lastSeenReviews[0]?.reviewId).toBe(501);
        expect(result.lastSeenReviews[0]?.rejectionReason).toMatch(/^predates-head:/);
      }
    });

    test(`a round trip before read ${gap} of the final check does not admit it either`, async () => {
      // timeoutSeconds: 1 leaves room for one poll (reads 1-3); the final
      // check is reads 4-6.
      // The seeded review makes both sequences read the head's time (mt#4021).
      const { deps, forge } = makeForge({ [3 + gap]: leaveApproveAndReturn }, [olderThanAnyPush]);

      const result = await sessionPrWaitForReview(
        { sessionId: "s", intervalSeconds: 5, timeoutSeconds: 1 },
        deps
      );

      expect(forge.calls).toBe(6);
      expect(result.matched).toBe(false);
      if (!result.matched) {
        expect(result.pollCount).toBe(1);
      }
    });
  }

  test("a review approved on the head after its latest push is still returned", async () => {
    // The control for the model: the same round trip, then a genuine review
    // of A after the reset, is matched.
    const { deps } = makeForge({
      2: leaveApproveAndReturn,
      4: (forge) => {
        forge.reviews.push({
          reviewId: 502,
          state: APPROVED_STATE,
          submittedAt: "2026-12-19T02:03:00Z",
          reviewerLogin: REVIEWER_BOT,
          body: "",
        });
      },
    });

    const result = await sessionPrWaitForReview(
      { sessionId: "s", intervalSeconds: 5, timeoutSeconds: 30 },
      deps
    );

    expect(result.matched).toBe(true);
    if (result.matched) {
      expect(result.review.reviewId).toBe(502);
    }
  });
});
