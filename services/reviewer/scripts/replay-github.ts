/**
 * Shared GitHub fetchers for the offline replay scripts.
 *
 * Imports only `@octokit/rest` (plus the reviewer's own prior-review-summary
 * constants); the replay scripts under this directory share these instead of
 * each carrying a copy. Sibling to harness-auth.ts.
 */

import type { Octokit } from "@octokit/rest";
import { ALLOWED_REVIEWER_BOT_LOGINS, CHINESE_WALL_MARKER } from "../src/prior-review-summary";

export interface PriorReviewRecord {
  id: number;
  state: string;
  submittedAt: string;
  commitId: string;
  userLogin: string;
  body: string;
}

/**
 * Fetch all bot reviews on a PR (oldest-first), including DISMISSED.
 */
export async function fetchBotReviews(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number
): Promise<PriorReviewRecord[]> {
  const allReviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
    owner,
    repo,
    pull_number: prNumber,
    per_page: 100,
  });

  return allReviews
    .map(
      (r): PriorReviewRecord => ({
        id: r.id,
        state: r.state,
        submittedAt: r.submitted_at ?? new Date(0).toISOString(),
        commitId: r.commit_id ?? "",
        userLogin: r.user?.login ?? "",
        body: r.body ?? "",
      })
    )
    .filter((r) => {
      if (r.state === "PENDING") return false;
      if (!ALLOWED_REVIEWER_BOT_LOGINS.has(r.userLogin)) return false;
      return r.body.includes(CHINESE_WALL_MARKER);
    })
    .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
}

export interface PrContext {
  prNumber: number;
  title: string;
  body: string;
  branchName: string;
  baseBranch: string;
  headSha: string;
  /**
   * Repo the head SHA lives in. For a fork PR this differs from the base repo, and
   * reading file content at that SHA under the BASE coordinates is not reliable —
   * so content reads use these, while the PR/diff fetch uses the base coordinates.
   * Falls back to the base repo when the head repo is gone (deleted fork).
   */
  headOwner: string;
  headRepo: string;
  diff: string;
}

export async function fetchPr(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number
): Promise<PrContext> {
  const [prResponse, diffResponse] = await Promise.all([
    octokit.rest.pulls.get({ owner, repo, pull_number: prNumber }),
    octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
      owner,
      repo,
      pull_number: prNumber,
      mediaType: { format: "diff" },
    }),
  ]);

  const pr = prResponse.data;

  return {
    prNumber,
    title: pr.title,
    body: pr.body ?? "",
    branchName: pr.head.ref,
    baseBranch: pr.base.ref,
    headSha: pr.head.sha,
    headOwner: pr.head.repo?.owner?.login ?? owner,
    headRepo: pr.head.repo?.name ?? repo,
    diff: String(diffResponse.data),
  };
}
