/**
 * Prior-review ingestion (mt#2731).
 *
 * Fetches prior bot reviews on the PR, sanitizes each body (SC-2 mt#1189 — a
 * CoT leak in a prior review must not contaminate this iteration's prompt),
 * summarizes them, and extracts the flat findings the monotonicity-recovery
 * layer (mt#1496) consumes. Non-blocking: any fetch error yields an empty
 * ingestion with the error recorded, and the review proceeds without prior
 * context.
 *
 * Extracted verbatim from runReviewBody; behavior-preserving.
 */

import { fetchPriorReviews } from "./github-client";
import { sanitizeReviewBody } from "./sanitize";
import { summarizePriorReviews, countBlockingFindings } from "./prior-review-summary";
import { parsePriorReviewFindings, type FlatPriorFinding } from "./severity-recovery";
import { secondReviewOutcomeAt, type SecondReviewOutcome } from "./second-review";
import { log } from "./logger";
import type { PriorReviewFetcherFn, PriorReviewIngestionResult } from "./review-worker";

export interface IngestPriorReviewsInput {
  /** Test seam; defaults to fetchPriorReviews from github-client. */
  fetcher?: PriorReviewFetcherFn;
  octokit: Parameters<PriorReviewFetcherFn>[0];
  owner: string;
  repo: string;
  prNumber: number;
  timeoutMs?: number;
  /** PR HEAD sha — used to mark prior reviews stale (posted against an older commit). */
  headSha: string;
}

export interface IngestPriorReviewsResult {
  ingestion: PriorReviewIngestionResult;
  /** Rendered prior-reviews markdown for the prompt ("" when none / on error). */
  markdown: string;
  /** Flat prior findings for the monotonicity-recovery layer ([] when none / on error). */
  flatFindings: FlatPriorFinding[];
  /**
   * Sanitized prior review bodies, oldest-first ([] when none / on error).
   * mt#2836: feeds the refutation-recovery pass, which needs each round's
   * FULL body text (not just the flattened file/severity/line shape
   * `flatFindings` provides) to compute per-round finding-identity matches
   * and re-assertion counts.
   */
  sanitizedBodies: string[];
  /**
   * `submittedAt` of the most recent prior review (undefined when none / on
   * error). mt#2836: used as the lower bound for fetching commit messages
   * pushed since the last review (see fetchCommitMessagesSince).
   */
  latestSubmittedAt?: string;
  /**
   * Reviewed commit of the most recent prior review (`reviewedCommit`) — the SHA the reviewer actually
   * looked at (undefined when none / on error, or when GitHub omitted it).
   * mt#3471: the base for the incremental diff-since-last-review fetch. Kept
   * separate from `latestSubmittedAt` deliberately: a SHA survives a rebase
   * that rewrites commit dates, so scoping by SHA fails loudly (404 → full-diff
   * fallback) where scoping by date would fail silently into a wrong range.
   */
  latestCommitId?: string;
  /**
   * What the last second review of the head commit found, read from the marker that begins
   * such a review's body (`second-review.ts`). Null or absent: none is recorded, which is
   * also the answer when the reviews could not be fetched, so that the second review runs.
   */
  secondReviewAtHead?: SecondReviewOutcome | null;
}

/**
 * Fetch + sanitize + summarize prior reviews. Never throws — a fetch error is
 * caught and reported as an empty ingestion (with `error` set).
 */
export async function ingestPriorReviews(
  input: IngestPriorReviewsInput
): Promise<IngestPriorReviewsResult> {
  const { fetcher, octokit, owner, repo, prNumber, timeoutMs, headSha } = input;
  const priorReviewFetcherFn = fetcher ?? fetchPriorReviews;

  try {
    const rawPriorReviews = await priorReviewFetcherFn(octokit, owner, repo, prNumber, timeoutMs);
    // SC-2 (mt#1189): sanitize each prior review body before ingestion so that
    // CoT scratch leaked into a prior review cannot contaminate this iteration's
    // prompt. sanitizeReviewBody is non-throwing — it always returns a result.
    const priorReviews = rawPriorReviews.map((r) => ({
      ...r,
      body: sanitizeReviewBody(r.body).body,
    }));
    const summary = summarizePriorReviews(priorReviews, headSha);
    // priorReviews is already sorted ascending by submittedAt (oldest first;
    // see fetchPriorReviews), so the last element is the most recent.
    const latest = priorReviews[priorReviews.length - 1];
    return {
      ingestion: {
        iterationCount: summary.iterationCount,
        staleCount: summary.reviews.filter((r) => r.isStale).length,
        priorBlockingCounts: priorReviews.map((r) => countBlockingFindings(r.body)),
      },
      markdown: summary.markdown,
      // mt#1496: extract flat findings from prior bodies for the monotonicity-
      // recovery layer. Always computed (cheap) regardless of the feature flag,
      // so the wiring is symmetric across flag states.
      flatFindings: parsePriorReviewFindings(priorReviews.map((r) => r.body)),
      // mt#2836: sanitized bodies (oldest-first) for the refutation-recovery
      // pass, and the latest review's submittedAt to bound the commit-message
      // fetch.
      sanitizedBodies: priorReviews.map((r) => r.body),
      ...(latest !== undefined ? { latestSubmittedAt: latest.submittedAt } : {}),
      // mt#3471: fetchPriorReviews coalesces a missing commit_id to "", which is
      // not a usable compare base — surface it as absent rather than as an empty
      // SHA the caller would have to re-check.
      ...(latest !== undefined && latest.commitId ? { latestCommitId: latest.commitId } : {}),
      // Read from the bodies as GitHub returned them: the marker is at the start, behind the
      // reviewed-commit line where the submit wrote one, and the sanitizer above may take
      // lines off the start of a body.
      secondReviewAtHead: secondReviewOutcomeAt(
        rawPriorReviews.map((r) => r.body),
        headSha
      ),
    };
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    log.warn(`[mt#1189] Prior-review fetch failed, continuing without context: ${errorMessage}`);
    return {
      ingestion: {
        iterationCount: 0,
        staleCount: 0,
        priorBlockingCounts: [],
        error: errorMessage,
      },
      markdown: "",
      flatFindings: [],
      sanitizedBodies: [],
    };
  }
}
