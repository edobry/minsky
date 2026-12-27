/**
 * Runs the second review and accounts for it (see `second-review.ts` for when and why).
 *
 * Called by `runReviewBody` in `review-worker.ts` in place of posting an approval. Nothing
 * has been posted for the commit at that point, and nothing is posted here unless the second
 * review itself posts its verdict. That is what lets the sweeper start again after a failure:
 * `detectMissingReview` in `sweeper.ts` looks for a posted review of the head commit, finds
 * none, and `retriggerViaRunReview` runs the review from the start. The error result says what
 * the second review failed of (`failedReview`); `runReview` counts it for the commit, and at
 * FAILED_REVIEW_LIMIT the sweeper stops. It is null when the try does not count here.
 */

import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import type { DiffRisk } from "./diff-risk";
import { classifyFailedReview, isApiKeyAccountRefusal } from "./failed-review";
import type { ReviewThread } from "./github-client";
import { log } from "./logger";
import { finalizeReviewError, writeMainPathTiming, type ReviewRunContext } from "./review-finalize";
import type { PriorReviewIngestionResult, ReviewResult } from "./review-worker";
import { OpenAIStreamError } from "./subscription-limit-error";
import {
  SECOND_REVIEW_NO_USABLE_OUTPUT,
  buildSecondReviewFailureNote,
  secondReviewFailureReason,
  secondReviewFailureWords,
  type SecondReviewOutcome,
} from "./second-review";

/** One line per second review, whatever its end, so that their number and cost can be counted. */
export const SECOND_REVIEW_EVENT = "reviewer.second_review";

/** What the second review is handed by the first, and where it leaves its verdict. */
export interface SecondReviewPass {
  risk: DiffRisk;
  /**
   * The prior reviews as the first review counted them. The second review's prompt has none,
   * but its timing and metric rows belong to the same round of the pull request.
   */
  priorReviewIngestion: PriorReviewIngestionResult;
  /** Threads the first review found settled. Closed when the second review approves as well. */
  threadResolves: ReadonlyArray<{ threadId: string; reason: string }>;
  /** The threads the first review read, which `threadResolves` refers to. */
  reviewThreads: ReadonlyArray<ReviewThread>;
  /**
   * Set right before the second review's verdict is handed to GitHub. A failure after that is a
   * failed posting, which `submitReviewWithGuards` counts itself when it is one that counts.
   */
  postingStarted: boolean;
  /** Set by the second review once its verdict is posted. */
  posted: SecondReviewOutcome | null;
}

export interface SecondReviewRunInput {
  /** The approving first review. Its cost is recorded here, since it posts nothing itself. */
  firstReview: ReviewRunContext;
  pass: SecondReviewPass;
  /** Reviews the same commit as a first round and posts the verdict. */
  review: () => Promise<ReviewResult>;
  /** Posts, or updates, the comment that says the second review could not run. */
  postNote: (body: string) => Promise<void>;
  /** The clock, for the duration in the log line. */
  now?: () => number;
}

/**
 * The second review's posted verdict, or an error result when it could not run.
 *
 * A second review that fails is not "nothing to do": the result is an error, the log line is
 * an error and the check fails. The commit stays unreviewed for the sweeper. The pull request
 * also gets a comment unless the provider refused the API key or account credit.
 *
 * That holds for a failure before the verdict is posted. `pass.posted` tells the two apart:
 * once it is set, the review is on the pull request and what failed is the bookkeeping after
 * it. Then nothing here says "did not run" or "not approved", which would both be false, and
 * which the sweeper would never correct, since it finds a review. The error goes to the
 * caller, as it does for a review that had no second one.
 */
export async function runSecondReview(input: SecondReviewRunInput): Promise<ReviewResult> {
  const { firstReview, pass, now = Date.now } = input;
  const { owner, repo, pr } = firstReview;
  const started = now();
  const logged = {
    event: SECOND_REVIEW_EVENT,
    pr_owner: owner,
    pr_repo: repo,
    pr_number: pr.number,
    head_sha: pr.headSha,
    reasons: pass.risk.reasons,
    first_review_ms: firstReview.totalWallClockMs,
  };

  let shouldPostNote = true;
  let failureWords: string;
  let detail: string;
  let failedReview: NonNullable<ReviewResult["failedReview"]> | null;
  let providerFailure: ReviewResult["providerFailure"];
  try {
    const result = await input.review();
    if (result.status === "reviewed") {
      await writeMainPathTiming(firstReview);
      log.info(SECOND_REVIEW_EVENT, {
        ...logged,
        outcome: pass.posted ?? "comment",
        blocking_count: result.blockingCount ?? null,
        duration_ms: now() - started,
        provider: result.providerUsed,
        model: result.providerModel,
        usage: result.usage,
      });
      return result;
    }
    if (pass.posted !== null) {
      log.error(SECOND_REVIEW_EVENT, {
        ...logged,
        outcome: pass.posted,
        failed_after_posting: result.reason,
        duration_ms: now() - started,
      });
      return result;
    }
    failureWords = SECOND_REVIEW_NO_USABLE_OUTPUT;
    detail = result.reason;
    failedReview = { errorClass: "review_no_usable_output", detail };
  } catch (err: unknown) {
    if (pass.posted !== null) {
      // The first review's timing row is not written on this path: one more write that can
      // fail, in front of an error that must reach the caller. This line holds its duration.
      log.error(SECOND_REVIEW_EVENT, {
        ...logged,
        outcome: pass.posted,
        failed_after_posting: getLoggableErrorSummary(err),
        duration_ms: now() - started,
      });
      throw err;
    }
    if (err instanceof OpenAIStreamError) providerFailure = err.category;
    failureWords = secondReviewFailureWords(err);
    detail = getLoggableErrorSummary(err);
    const errorClass = pass.postingStarted ? null : classifyFailedReview(err);
    shouldPostNote = pass.postingStarted || errorClass !== null || !isApiKeyAccountRefusal(err);
    failedReview = errorClass === null ? null : { errorClass, detail };
  }

  log.error(SECOND_REVIEW_EVENT, {
    ...logged,
    outcome: "failed",
    failure: failureWords,
    detail,
    duration_ms: now() - started,
  });
  if (shouldPostNote) {
    try {
      await input.postNote(buildSecondReviewFailureNote(pr.headSha, pass.risk, failureWords));
    } catch (noteErr: unknown) {
      // The error result and the failed check below still say it. Only the comment is missing.
      log.warn("reviewer.second_review_note_failed", {
        event: "reviewer.second_review_note_failed",
        pr_owner: owner,
        pr_repo: repo,
        pr_number: pr.number,
        head_sha: pr.headSha,
        error: getLoggableErrorSummary(noteErr),
      });
    }
  }
  // Records the first review's timing and publishes a failed check with the reason.
  const result = await finalizeReviewError(
    firstReview,
    secondReviewFailureReason(pr.headSha, failureWords)
  );
  return { ...result, failedReview, ...(providerFailure ? { providerFailure } : {}) };
}
