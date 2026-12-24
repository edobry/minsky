/**
 * Reviews of a commit that fail before a verdict can be posted: how many tries a commit gets,
 * what kind of failure it was, and what the pull request is told once the reviewer stops.
 *
 * `runReview` counts such a failure (`recordFailedReview` in `submission-failure-tracker.ts`),
 * and `startMissingReviews` in `sweeper.ts` reads the count before it starts a review.
 */

import { safeTruncate } from "@minsky/shared/safe-truncate";
import { SubscriptionSignInError, SubscriptionUsageLimitError } from "./subscription-limit-error";
import { TimeoutError } from "./with-timeout";

/**
 * Failed tries of one commit after which the sweeper stops starting its review.
 *
 * From the reviewer's own records, read on 2026-12-24 for the 60 days before: `review_timing`
 * rows without token usage that precede the commit's first row in `reviewer_convergence_metrics`.
 * 29 commits had two such rows, and 27 of them got their review later. Five had three and two had
 * five, and all seven got it. None had more. So 6 is the lowest limit that gives up none of those
 * seven, and a limit of 3 gives up all of them. Their failed tries ended within a minute each and
 * came within an hour, on several pull requests at once: a fault of the provider, not of the
 * commit. A try that falls back to a second provider writes two rows, so the figures are upper
 * bounds for tries.
 */
export const FAILED_REVIEW_LIMIT = 6;

/** What `error_class` holds for a failed review. A refused posting has another class. */
export const FAILED_REVIEW_CLASSES = [
  "review_timed_out",
  "review_usage_limit",
  "review_sign_in_refused",
  "review_no_usable_output",
  "review_error",
] as const;

export type FailedReviewClass = (typeof FAILED_REVIEW_CLASSES)[number];

export function isFailedReviewClass(errorClass: string): errorClass is FailedReviewClass {
  return (FAILED_REVIEW_CLASSES as readonly string[]).includes(errorClass);
}

export function classifyFailedReview(failure: unknown): FailedReviewClass {
  if (failure instanceof SubscriptionUsageLimitError) return "review_usage_limit";
  if (failure instanceof SubscriptionSignInError) return "review_sign_in_refused";
  if (
    failure instanceof TimeoutError ||
    (failure instanceof Error && /tim(?:e|ed)[ -]?out/i.test(`${failure.name} ${failure.message}`))
  )
    return "review_timed_out";
  return "review_error";
}

/** For the pull request, which anybody can read: no error text is passed on. */
const PUBLIC_WORDS: Record<FailedReviewClass, string> = {
  review_timed_out: "it ran out of time",
  review_usage_limit: "the plan that pays for the model had no usage left",
  review_sign_in_refused: "the model provider did not accept the reviewer's sign-in",
  review_no_usable_output: "the model returned no usable review",
  review_error: "it stopped with an error, which the reviewer's log holds",
};

/** Marks the comment that says the reviewer stopped, so that a pull request carries only one. */
export const REVIEW_STOPPED_MARKER = "<!-- minsky-reviewer-review-stopped -->";

const SHORT_SHA_CHARS = 7;

/** The comment posted when the reviewer stops trying to review a commit. */
export function buildReviewStoppedNote(
  headSha: string,
  tries: number,
  lastFailure: FailedReviewClass
): string {
  const commit = `\`${safeTruncate(headSha, SHORT_SHA_CHARS, "head")}\``;
  return [
    REVIEW_STOPPED_MARKER,
    "## The reviewer stopped trying to review this commit",
    "",
    `The automatic review of commit ${commit} failed ${tries} times, so the reviewer does not start it again by itself. The last time, ${PUBLIC_WORDS[lastFailure]}. When this comment was written, no review of this commit had been posted.`,
    "",
    "**To start it again,** someone with write access to this repository can post a comment that says only `/review`. That starts one more try. A new commit is reviewed as usual.",
  ].join("\n");
}
