/**
 * The changeset page's CI payload, from the real checks reader over a fake
 * GitHub (mt#5852).
 */
import { describe, expect, test } from "bun:test";
import { getCheckRunsForRef } from "@minsky/domain/repository/github-pr-checks";
import { toChangesetChecksSummary } from "./session-detail";
import { fakeChecksOctokit } from "./testing/fake-checks-octokit";

const REPO = { owner: "edobry", repo: "minsky" };
const PASSED = Array.from({ length: 15 }, (_, i) => ({
  name: `job-${i}`,
  status: "completed",
  conclusion: "success",
}));

async function summaryFor(opts: Omit<Parameters<typeof fakeChecksOctokit>[0], "jobs">) {
  const octokit = fakeChecksOctokit({ jobs: PASSED, ...opts });
  return toChangesetChecksSummary(await getCheckRunsForRef(REPO, "abc123", octokit));
}

describe("toChangesetChecksSummary (mt#5852)", () => {
  test("a waiting run is named and the result is not all passed", async () => {
    const summary = await summaryFor({
      runs: [
        { name: "CI", status: "completed", conclusion: "success" },
        { name: "Docker Build Smoke", status: "waiting", conclusion: null },
      ],
    });

    expect(summary.allPassed).toBe(false);
    expect(summary.pending).toBe(1);
    expect(summary.unfinishedRuns).toMatchObject([
      { name: "Docker Build Smoke", status: "waiting" },
    ]);
  });

  test("a failed run whose listed jobs passed is failed and named", async () => {
    const summary = await summaryFor({
      runs: [{ name: "CI", status: "completed", conclusion: "failure" }],
    });

    expect(summary.allPassed).toBe(false);
    expect(summary.failed).toBe(1);
    expect(summary.checks.at(-1)?.name).toBe("CI (workflow run)");
  });

  test("unreadable runs are stated", async () => {
    const summary = await summaryFor({ runsError: new Error("Forbidden") });

    expect(summary.allPassed).toBe(false);
    expect(summary.notConfirmed).toContain("Forbidden");
  });

  test("a finished green commit carries neither field", async () => {
    const summary = await summaryFor({
      runs: [{ name: "CI", status: "completed", conclusion: "success" }],
    });

    expect(summary.allPassed).toBe(true);
    expect(summary.unfinishedRuns).toBeUndefined();
    expect(summary.notConfirmed).toBeUndefined();
  });
});
