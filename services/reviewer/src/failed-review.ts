/**
 * Reviews of a commit that fail before a verdict can be posted: how many tries a commit gets,
 * what kind of failure it was, and what the pull request is told once the reviewer stops.
 *
 * `runReview` counts such a failure (`recordFailedReview` in `submission-failure-tracker.ts`),
 * and `startMissingReviews` in `sweeper.ts` reads the count before it starts a review.
 */

import { APIError as AnthropicError } from "@anthropic-ai/sdk";
import { GoogleGenerativeAIFetchError } from "@google/generative-ai";
import { APIError as OpenAIError } from "openai";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { isPlanOrSignInRefusal } from "./subscription-limit-error";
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
 * commit. The figures are upper bounds for counted tries: one that falls back to a second provider
 * writes two rows, and one that a used-up plan refuses writes a row but is not counted.
 */
export const FAILED_REVIEW_LIMIT = 6;

/** What `error_class` holds for a failed review. A refused posting has another class. */
export const FAILED_REVIEW_CLASSES = [
  "review_timed_out",
  "review_no_usable_output",
  "review_error",
] as const;

export type FailedReviewClass = (typeof FAILED_REVIEW_CLASSES)[number];

export function isFailedReviewClass(errorClass: string): errorClass is FailedReviewClass {
  return (FAILED_REVIEW_CLASSES as readonly string[]).includes(errorClass);
}

/**
 * True when a head is stopped because its tries failed, and not only because GitHub refused two
 * postings in a row. After FAILED_REVIEW_LIMIT tries of mixed kinds the last one can be either.
 */
export function stoppedByFailedReviews(stop: {
  errorClass: string;
  consecutiveCount: number;
}): boolean {
  return isFailedReviewClass(stop.errorClass) || stop.consecutiveCount >= FAILED_REVIEW_LIMIT;
}

// Subscription routing and replay keep their own rules.
function isAccountRefusal(error: Error): boolean {
  if (error instanceof GoogleGenerativeAIFetchError) {
    return (
      error.status === 401 ||
      error.status === 402 ||
      (Array.isArray(error.errorDetails) &&
        error.errorDetails.some(
          (detail) => detail?.reason === "API_KEY_INVALID" || detail?.reason === "API_KEY_EXPIRED"
        ))
    );
  }
  if (error instanceof OpenAIError) {
    return (
      error.status === 401 ||
      (error.status === 429 &&
        (error.code === "insufficient_quota" || error.type === "insufficient_quota"))
    );
  }
  if (error instanceof AnthropicError) {
    if (error.status === 401 || error.status === 402) return true;
    // Older low-credit responses share HTTP 400 with invalid requests. The SDK keeps
    // the entire envelope, so match only the provider's nested message.
    const body = error.error;
    if (!body || typeof body !== "object" || !("error" in body)) return false;
    const detail = body.error;
    return (
      error.status === 400 &&
      typeof detail === "object" &&
      detail !== null &&
      "message" in detail &&
      typeof detail.message === "string" &&
      detail.message.startsWith("Your credit balance is too low")
    );
  }
  return false;
}

/** A refused API key or exhausted account credit, including a wrapped SDK error. */
export function isApiKeyAccountRefusal(failure: unknown): boolean {
  let current = failure;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (isAccountRefusal(current)) return true;
    current = current.cause;
  }
  return false;
}

/**
 * What a review failed of, or null when the try does not count: the account ran out of credit or the
 * sign-in refused. That costs next to nothing, hits every open pull request at once and ends
 * without anything being done to the commit.
 */
export function classifyFailedReview(failure: unknown): FailedReviewClass | null {
  if (isPlanOrSignInRefusal(failure)) return null;
  if (isApiKeyAccountRefusal(failure)) return null;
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
  review_no_usable_output: "the model returned no usable review",
  review_error: "it stopped with an error, which the reviewer's log holds",
};
const POSTING_REFUSED_WORDS = "GitHub did not accept the finished review";

/** Marks the comment that says the reviewer stopped, so that a pull request carries only one. */
export const REVIEW_STOPPED_MARKER = "<!-- minsky-reviewer-review-stopped -->";

/** Names the commit the comment speaks of, so that a sweep can tell whether it was told yet. */
export function reviewStoppedHeadMarker(headSha: string): string {
  return `<!-- minsky-reviewer-review-stopped head=${headSha} -->`;
}

const SHORT_SHA_CHARS = 7;

/** The comment posted when the reviewer stops trying to review a commit. */
export function buildReviewStoppedNote(
  headSha: string,
  tries: number,
  lastErrorClass: string
): string {
  const commit = `\`${safeTruncate(headSha, SHORT_SHA_CHARS, "head")}\``;
  const lastTime = isFailedReviewClass(lastErrorClass)
    ? PUBLIC_WORDS[lastErrorClass]
    : POSTING_REFUSED_WORDS;
  return [
    REVIEW_STOPPED_MARKER,
    reviewStoppedHeadMarker(headSha),
    "## The reviewer stopped trying to review this commit",
    "",
    `The automatic review of commit ${commit} failed ${tries} times, so the reviewer does not start it again by itself. The last time, ${lastTime}. When this comment was written, no review of this commit had been posted.`,
    "",
    "**To start it again,** an owner, member or collaborator of this repository can post a comment that says only `/review`. That starts one more try. A new commit is reviewed as usual.",
  ].join("\n");
}
