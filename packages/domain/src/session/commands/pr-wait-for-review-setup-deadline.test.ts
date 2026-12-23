/**
 * The calls `sessionPrWaitForReview` makes BEFORE its poll loop are bounded by
 * `timeoutSeconds` too (mt#4021; mt#4020 did the same for `sessionPrChecks`),
 * and how much of GitHub's hourly request limit a waiting caller spends.
 *
 * Each hang test stalls one setup call forever. `within` turns "still waiting" into
 * a failure with a message, so against unbounded code these tests fail instead
 * of hanging until the runner's own timeout.
 *
 * Separate file: `pr-wait-for-review-subcommand.test.ts` is at the max-lines limit.
 */
import { describe, expect, test } from "bun:test";
import {
  sessionPrWaitForReview,
  type SessionPrWaitForReviewDependencies,
} from "./pr-wait-for-review-subcommand";
import { sessionPrDrive } from "./pr-drive-subcommand";
import type { RepositoryBackend } from "../../repository/index";
import type { SessionProviderInterface, SessionRecord } from "../types";
import type { TokenProvider } from "../../auth/token-provider";
import { GitHubApiError } from "../../repository/github-error-handler";

const SESSION_ID = "test-session";
const REVIEWER_LOGIN = "minsky-reviewer[bot]";
/** The smallest budget the subcommand accepts (it clamps to at least 1s). */
const TIMEOUT_SECONDS = 1;
/** Real-time allowance over that budget before a call counts as unbounded. */
const PATIENCE_MS = 3_000;

const PARAMS = { sessionId: SESSION_ID, timeoutSeconds: TIMEOUT_SECONDS };

const sessionRecord = {
  session: SESSION_ID,
  repoName: "edobry-minsky",
  repoUrl: "https://github.com/edobry/minsky.git",
  createdAt: "2026-04-24T00:00:00.000Z",
  pullRequest: { number: 123, branch: "task/mt-4021", baseBranch: "main" },
  taskId: "mt#4021",
} as unknown as SessionRecord;

function never<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`still pending after ${PATIENCE_MS}ms: the call is not bounded`)),
      PATIENCE_MS
    );
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function makeDeps(
  overrides: Partial<SessionPrWaitForReviewDependencies> = {},
  review: Record<string, unknown> = { listReviews: async () => [] }
): SessionPrWaitForReviewDependencies {
  return {
    sessionDB: {
      getSession: async () => sessionRecord,
    } as unknown as SessionProviderInterface,
    createBackend: async () => ({ review }) as unknown as RepositoryBackend,
    ...overrides,
  };
}

const stalledSessionDB = {
  getSession: () => never<SessionRecord | null>(),
} as unknown as SessionProviderInterface;

/** The part of a result every setup-phase timeout shares. */
const SETUP_TIMEOUT = {
  matched: false as const,
  pollCount: 0,
  lastSeenReviews: [],
  finalCheckPerformed: false,
  reviewerCheckRunState: null,
};

describe("sessionPrWaitForReview — setup-phase deadline (mt#4021)", () => {
  test("a stalled session lookup is bounded by timeoutSeconds", async () => {
    const result = await within(
      sessionPrWaitForReview(PARAMS, makeDeps({ sessionDB: stalledSessionDB }))
    );

    expect(result).toMatchObject({
      ...SETUP_TIMEOUT,
      setupStalledAt: "session-record",
      sinceUsed: "unresolved",
    });
  });

  test("a stalled backend construction is bounded", async () => {
    const result = await within(
      sessionPrWaitForReview(PARAMS, makeDeps({ createBackend: () => never<RepositoryBackend>() }))
    );

    expect(result).toMatchObject({ ...SETUP_TIMEOUT, setupStalledAt: "repository-backend" });
  });

  test("a stalled PR created_at lookup is bounded", async () => {
    const deps = makeDeps(
      {},
      { listReviews: async () => [], getPullRequestCreatedAt: () => never<string>() }
    );

    const result = await within(sessionPrWaitForReview(PARAMS, deps));

    expect(result).toMatchObject({ ...SETUP_TIMEOUT, setupStalledAt: "pr-created-at" });
  });

  test("a stalled reviewer-role lookup is bounded", async () => {
    const tokenProvider = {
      isRoleConfigured: () => true,
      getServiceIdentity: () => never(),
    } as unknown as TokenProvider;

    const result = await within(
      sessionPrWaitForReview(
        { ...PARAMS, reviewer: "reviewer" },
        makeDeps({ getTokenProvider: async () => tokenProvider })
      )
    );

    expect(result).toMatchObject({ ...SETUP_TIMEOUT, setupStalledAt: "reviewer-identity" });
  });

  test("an explicit since is still reported when setup times out", async () => {
    const result = await within(
      sessionPrWaitForReview(
        { ...PARAMS, since: "2026-04-24T01:00:00Z" },
        makeDeps({ sessionDB: stalledSessionDB })
      )
    );

    expect(result).toMatchObject({ sinceUsed: "2026-04-24T01:00:00.000Z" });
  });

  test("onProgress fires while setup is still stalled", async () => {
    const messages: string[] = [];

    await within(
      sessionPrWaitForReview(
        PARAMS,
        makeDeps({ sessionDB: stalledSessionDB, onProgress: (m) => messages.push(m) })
      )
    );

    expect(messages).toEqual(["Resolving session and repository backend..."]);
  });

  test("a setup call that fails still throws its own error", async () => {
    const sessionDB = {
      getSession: async () => null,
    } as unknown as SessionProviderInterface;

    await expect(sessionPrWaitForReview(PARAMS, makeDeps({ sessionDB }))).rejects.toThrow(
      `Session '${SESSION_ID}' not found`
    );
  });
});

describe("sessionPrDrive — setup-phase deadline (mt#4021)", () => {
  test("a stalled session lookup ends as REVIEW_TIMEOUT and names where it stalled", async () => {
    const result = await within(
      sessionPrDrive(
        { sessionId: SESSION_ID, reviewTimeoutSeconds: TIMEOUT_SECONDS },
        makeDeps({ sessionDB: stalledSessionDB })
      )
    );

    expect(result).toMatchObject({ state: "REVIEW_TIMEOUT", setupStalledAt: "session-record" });
  });
});

/** A fake clock the fake sleep advances, so a whole wait runs instantly. */
function fakeClock() {
  let clock = Date.parse("2026-04-24T02:00:00Z");
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => clock,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    },
  };
}

function countingReview(reviews: Record<string, unknown>[]) {
  const calls = { list: 0, headSha: 0, headSince: 0 };
  const review = {
    listReviews: async () => {
      calls.list++;
      return reviews;
    },
    getPullRequestHeadSha: async () => {
      calls.headSha++;
      return "a".repeat(40);
    },
    getPullRequestHeadSince: async () => {
      calls.headSince++;
      return { at: "2026-04-24T00:00:00Z", source: "push" };
    },
  };
  return { calls, review };
}

const RATE_LIMIT_HEADLINE = "GitHub Rate Limit Exceeded (resets 2026-04-24T03:00:00.000Z)";

function rateLimitError(): GitHubApiError {
  return new GitHubApiError(`${RATE_LIMIT_HEADLINE}\n\nDetails`, {
    kind: "rate-limit",
    status: 403,
    respondedByServer: true,
  });
}

describe("sessionPrWaitForReview — GitHub requests (mt#4021)", () => {
  test("polls every 30s by default", async () => {
    const clock = fakeClock();
    const { calls, review } = countingReview([]);

    await sessionPrWaitForReview(
      { sessionId: SESSION_ID, timeoutSeconds: 90 },
      {
        ...makeDeps({}, review),
        ...clock,
      }
    );

    expect(clock.sleeps).toEqual([30_000, 30_000, 30_000]);
    // Three polls and the final re-read.
    expect(calls.list).toBe(4);
  });

  test("does not ask when the head became the head while no review could match", async () => {
    const clock = fakeClock();
    const staleReview = {
      reviewId: 1,
      state: "APPROVED",
      submittedAt: "2026-04-24T01:00:00Z",
      reviewerLogin: REVIEWER_LOGIN,
      commitId: "b".repeat(40),
      body: "",
    };
    const { calls, review } = countingReview([staleReview]);

    await sessionPrWaitForReview(
      { sessionId: SESSION_ID, timeoutSeconds: 90 },
      { ...makeDeps({}, review), ...clock }
    );

    expect(calls.headSha).toBe(4);
    expect(calls.headSince).toBe(0);
  });

  test("asks when a review of the current head could match", async () => {
    const { calls, review } = countingReview([
      {
        reviewId: 2,
        state: "APPROVED",
        submittedAt: "2026-04-24T01:00:00Z",
        reviewerLogin: REVIEWER_LOGIN,
        commitId: "a".repeat(40),
        body: "",
      },
    ]);

    const result = await sessionPrWaitForReview(
      { ...PARAMS, since: "2026-04-24T00:00:00Z" },
      makeDeps({}, review)
    );

    expect(result.matched).toBe(true);
    expect(calls.headSince).toBe(1);
  });

  test("a rate limit during a poll ends the wait with GitHub's reset time", async () => {
    const review = {
      listReviews: async () => {
        throw rateLimitError();
      },
    };

    await expect(sessionPrWaitForReview(PARAMS, makeDeps({}, review))).rejects.toThrow(
      RATE_LIMIT_HEADLINE
    );
  });

  test("a rate limit on the final re-read is reported, not read as silence", async () => {
    let reads = 0;
    const review = {
      listReviews: async () => {
        if (reads++ > 0) throw rateLimitError();
        return [];
      },
    };

    const result = await sessionPrWaitForReview(
      { sessionId: SESSION_ID, timeoutSeconds: 30 },
      { ...makeDeps({}, review), ...fakeClock() }
    );

    expect(result).toMatchObject({
      matched: false,
      finalCheckPerformed: false,
      githubRateLimit: RATE_LIMIT_HEADLINE,
    });
  });

  test("a rate limit on the final head-time lookup is reported too (mt#6055)", async () => {
    const clock = fakeClock();
    const { review } = countingReview([]);
    const candidate = {
      reviewId: 3,
      state: "APPROVED",
      submittedAt: "2026-04-24T01:00:00Z",
      reviewerLogin: REVIEWER_LOGIN,
      commitId: "a".repeat(40),
      body: "",
    };
    const startedAt = clock.now();
    const result = await sessionPrWaitForReview(
      { sessionId: SESSION_ID, timeoutSeconds: 30, since: "2026-04-24T00:00:00Z" },
      {
        ...makeDeps(
          {},
          {
            ...review,
            // Posted as the wait ran out, so only the final re-read lists it.
            listReviews: async () => (clock.now() - startedAt >= 30_000 ? [candidate] : []),
            getPullRequestHeadSince: async () => {
              throw rateLimitError();
            },
          }
        ),
        ...clock,
      }
    );

    expect(result).toMatchObject({
      matched: false,
      finalCheckPerformed: true,
      githubRateLimit: RATE_LIMIT_HEADLINE,
    });
  });
});
