/**
 * Tests for session.pr.review_context's checks projection (mt#5791).
 */
import { describe, expect, test } from "bun:test";
import { sessionPrReviewContext } from "./pr-review-context-subcommand";
import type { ChecksResult, RepositoryBackend } from "../../repository/index";
import type { SessionProviderInterface, SessionRecord } from "../types";

const SESSION_ID = "test-session";

function contextFor(checks: ChecksResult) {
  const sessionRecord = {
    session: SESSION_ID,
    repoName: "local-repo",
    // Not a GitHub URL, so the review-thread fetch is skipped.
    repoUrl: "/fake/repo",
    createdAt: "2026-12-22T00:00:00Z",
    pullRequest: { number: 4242, branch: "task/mt-5791", baseBranch: "main" },
  } as unknown as SessionRecord;

  return sessionPrReviewContext(
    { sessionId: SESSION_ID },
    {
      sessionDB: { getSession: async () => sessionRecord } as unknown as SessionProviderInterface,
      createBackend: async () =>
        ({
          pr: { get: async () => ({ number: 4242 }), getDiff: async () => ({ diff: "" }) },
          ci: { getChecksForPR: async () => checks },
        }) as unknown as RepositoryBackend,
    }
  );
}

const ALL_LISTED_PASSED: ChecksResult = {
  allPassed: true,
  summary: { total: 1, passed: 1, failed: 0, pending: 0 },
  checks: [{ name: "build", status: "completed", conclusion: "success", url: null }],
};

describe("sessionPrReviewContext — unreadable workflow runs (mt#5791)", () => {
  test("says the runs could not be read", async () => {
    const reason = "Could not read the workflow runs of this commit: Forbidden";

    const result = await contextFor({
      ...ALL_LISTED_PASSED,
      allPassed: false,
      workflowRunsUnreadable: reason,
    });

    expect(result.checks.workflowRunsUnreadable).toBe(reason);
  });

  test("adds no field when the runs were read", async () => {
    const result = await contextFor(ALL_LISTED_PASSED);
    expect("workflowRunsUnreadable" in result.checks).toBe(false);
  });
});
