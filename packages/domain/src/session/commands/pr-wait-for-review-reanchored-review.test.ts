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

const SINCE = 0;

interface ScriptOptions {
  /** Reviews returned on each poll; the last entry repeats. */
  reviewsScript: ReviewListEntry[][];
  /** Omit to model a backend that cannot say when the head was pushed. */
  headSince?: () => Promise<PullRequestHeadSince>;
}

function makeDeps(opts: ScriptOptions): {
  deps: SessionPrWaitForReviewDependencies;
  headSinceCalls: () => number;
} {
  let listIdx = 0;
  let clock = 1_000_000;
  let headSinceCalls = 0;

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
      getPullRequestHeadSha: async () => HEAD,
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
    // One lookup for the one head sha, however many polls it took.
    expect(headSinceCalls()).toBe(1);
  });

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
