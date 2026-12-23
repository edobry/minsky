/**
 * GitHub moves a review's `commit_id` to a newer commit when a push leaves the diff unchanged.
 * The commit that was read stands in the marker on the review's first line (mt#6129).
 */

import { describe, test, expect } from "bun:test";
import { reviewerHeadMarker } from "@minsky/domain/repository/review-verdict";
import { ingestPriorReviews } from "./prior-review-ingestion";
import { readPullRequestSnapshot } from "./boot-recovery";

const OLD = "a".repeat(40);
const HEAD = "b".repeat(40);
const LOGIN = "minsky-reviewer[bot]";
const PULL_REQUEST = { owner: "o", repo: "r", prNumber: 1 };

/** A GitHub that reports one review of the reviewer's on the current head. */
function githubWith(marker: string) {
  const review = {
    id: 1,
    state: "CHANGES_REQUESTED",
    submitted_at: "2026-12-22T12:00:00Z",
    commit_id: HEAD,
    user: { login: LOGIN },
    body: `${marker}**Independent adversarial review (Chinese-wall)**\n\nText.`,
  };
  return {
    paginate: async () => [review],
    rest: {
      pulls: {
        listReviews: {},
        get: async () => ({ data: { state: "open", draft: false, head: { sha: HEAD } } }),
      },
    },
  } as unknown as Parameters<typeof readPullRequestSnapshot>[0];
}

const moved = () => githubWith(`${reviewerHeadMarker(OLD)}\n`);
const unmarked = () => githubWith("");

const ingest = (octokit: ReturnType<typeof moved>) =>
  ingestPriorReviews({ octokit, ...PULL_REQUEST, timeoutMs: 1000, headSha: HEAD });

describe("an earlier review that GitHub moved to the current commit", () => {
  test("counts as one of an older commit in the summary", async () => {
    const result = await ingest(moved());
    expect(result.ingestion.staleCount).toBe(1);
    expect(result.markdown).toContain(OLD.slice(0, 8));
  });

  test("is compared from the commit that was read", async () => {
    const result = await ingest(moved());
    expect(result.latestCommitId).toBe(OLD);
  });

  test("does not count as a review of the head in boot recovery", async () => {
    const snapshot = await readPullRequestSnapshot(moved(), LOGIN, PULL_REQUEST);
    expect(snapshot.lastOwnReviewAtHead).toBeNull();
  });
});

describe("an earlier review without a marker", () => {
  test("counts by commit_id", async () => {
    const result = await ingest(unmarked());
    const snapshot = await readPullRequestSnapshot(unmarked(), LOGIN, PULL_REQUEST);
    expect(result.ingestion.staleCount).toBe(0);
    expect(result.latestCommitId).toBe(HEAD);
    expect(snapshot.lastOwnReviewAtHead).not.toBeNull();
  });
});
