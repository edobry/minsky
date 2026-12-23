/**
 * Tests for session.pr.review_context's checks projection (mt#5791).
 */
import { describe, expect, test } from "bun:test";
import { toChecksSummary } from "./pr-review-context-subcommand";
import type { ChecksResult } from "../../repository/index";

const ALL_LISTED_PASSED: ChecksResult = {
  allPassed: true,
  summary: { total: 1, passed: 1, failed: 0, pending: 0 },
  checks: [{ name: "build", status: "completed", conclusion: "success", url: null }],
};

describe("toChecksSummary (mt#5791)", () => {
  test("says the workflow runs could not be read", () => {
    const reason = "Could not read the workflow runs of this commit: Forbidden";

    const summary = toChecksSummary({
      ...ALL_LISTED_PASSED,
      allPassed: false,
      workflowRunsUnreadable: reason,
    });

    expect(summary.workflowRunsUnreadable).toBe(reason);
  });

  test("copies the counts and each check, adding no field when the runs were read", () => {
    expect(toChecksSummary(ALL_LISTED_PASSED)).toStrictEqual({
      total: 1,
      passed: 1,
      failed: 0,
      pending: 0,
      details: [{ name: "build", status: "completed", conclusion: "success", url: null }],
    });
  });
});
