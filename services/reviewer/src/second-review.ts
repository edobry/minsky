/**
 * The second, fresh review that stands between an approving review and the posted approval.
 *
 * When the review of a pull request is about to approve and `assessDiffRisk` names the diff,
 * the same commit is reviewed once more as if it were the first round: no earlier reviews in
 * the prompt, the whole diff. Only that second review's verdict is posted. `review-worker.ts`
 * runs it (`runSecondReview`); this file holds what can be decided and worded without running
 * anything.
 *
 * What a commit's second review found is remembered where the sweeper already looks for "was
 * this commit reviewed": in the reviewer's own posted reviews. The review's own text begins
 * with a marker line that names the commit and the outcome. On a repository whose merges need
 * the reviewer's approval, `submitReviewWithGuards` puts one line before it: the commit the
 * review read.
 */

import { reviewedHeadFromBody } from "@minsky/domain/repository/review-verdict";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { assessDiffRisk, describeDiffRisk, type DiffRisk } from "./diff-risk";
import { FAILED_REVIEW_LIMIT, classifyFailedReview } from "./failed-review";
import {
  OPENAI_OVERLOAD,
  OPENAI_OVERLOAD_REASON,
  OpenAIStreamError,
  SubscriptionSignInError,
  SubscriptionUsageLimitError,
} from "./subscription-limit-error";

export type SecondReviewOutcome = "approved" | "changes-requested" | "comment";

const MARKER_START = "<!-- minsky-reviewer:second-review";
const MARKER_AT_BODY_START =
  /^<!-- minsky-reviewer:second-review head=([0-9a-f]{7,64}) outcome=(approved|changes-requested|comment) -->/;

/** Marks the comment that says a second review could not run, so that a retry updates it. */
export const SECOND_REVIEW_NOTE_MARKER = "<!-- minsky-reviewer-second-review-note -->";

const SHORT_SHA_CHARS = 7;

export function outcomeOfEvent(event: string): SecondReviewOutcome {
  if (event === "APPROVE") return "approved";
  return event === "REQUEST_CHANGES" ? "changes-requested" : "comment";
}

/**
 * What the last second review of `headSha` found, or null when none is recorded.
 *
 * `bodies` are the reviewer's own posted reviews, oldest first, as GitHub returned them. A
 * marker counts in one place only: at the start of the body, or right behind the one line
 * `submitReviewWithGuards` puts first, which names the reviewed commit. Both are written by
 * the reviewer's code and by nothing else, while the rest of a body holds text the model wrote
 * about the author's change. The two lines are written from the same commit, so a marker
 * behind a line that names another commit is not believed.
 */
export function secondReviewOutcomeAt(
  bodies: ReadonlyArray<string>,
  headSha: string
): SecondReviewOutcome | null {
  let found: SecondReviewOutcome | null = null;
  for (const body of bodies) {
    const reviewedHead = reviewedHeadFromBody(body);
    const ownText = reviewedHead === null ? body : body.slice(body.indexOf("\n") + 1);
    const match = MARKER_AT_BODY_START.exec(ownText);
    if (match === null || match[1] !== headSha) continue;
    if (reviewedHead !== null && reviewedHead !== headSha) continue;
    found = match[2] as SecondReviewOutcome;
  }
  return found;
}

export type SecondReviewDecision =
  | { run: true; risk: DiffRisk }
  | {
      run: false;
      why:
        | "is-the-second-review"
        | "not-approving"
        | "off"
        | "not-named"
        | "passed-for-this-commit";
    };

export interface SecondReviewQuestion {
  /** The setting. False switches the second review off for every pull request. */
  enabled: boolean;
  /** True while the second review itself runs: it is never followed by a third. */
  isSecondReview: boolean;
  /** The verdict about to be posted. */
  event: string;
  /** The whole diff of the pull request, not the part a later round was shown. */
  diff: string;
  /** `secondReviewOutcomeAt` for the head commit. */
  outcomeAtHead: SecondReviewOutcome | null;
}

/**
 * Whether the verdict about to be posted needs a second review first.
 *
 * Only an approval does: a review that already asks for changes is posted as it is. A commit
 * whose second review approved is not reviewed a second time again. One whose second review
 * objected is, when a later review of the same commit approves: that approval counts no more
 * than the first one did.
 */
export function decideSecondReview(question: SecondReviewQuestion): SecondReviewDecision {
  if (question.isSecondReview) return { run: false, why: "is-the-second-review" };
  if (question.event !== "APPROVE") return { run: false, why: "not-approving" };
  if (!question.enabled) return { run: false, why: "off" };
  const risk = assessDiffRisk(question.diff);
  if (risk.reasons.length === 0) return { run: false, why: "not-named" };
  if (question.outcomeAtHead === "approved") return { run: false, why: "passed-for-this-commit" };
  return { run: true, risk };
}

function shortSha(headSha: string): string {
  return safeTruncate(headSha, SHORT_SHA_CHARS, "head");
}

/** The first lines of the one review that is posted after a second review ran. */
export function secondReviewHeader(
  headSha: string,
  outcome: SecondReviewOutcome,
  risk: DiffRisk
): string {
  return [
    `${MARKER_START} head=${headSha} outcome=${outcome} -->`,
    `> **Second review.** This change has ${describeDiffRisk(risk)}. The first review of commit \`${shortSha(headSha)}\` approved it, so the commit was reviewed once more as if for the first time: no earlier reviews in the prompt, the whole diff. The verdict below is the second review's.`,
  ].join("\n");
}

/** The line on a review of a commit whose second review already approved. */
export function secondReviewAlreadyPassedLine(headSha: string): string {
  return `> **Second review.** A second, fresh review of commit \`${shortSha(headSha)}\` already ran and found nothing blocking. It was not run again.`;
}

/**
 * Puts `header` before a review body. Text in the body that looks like the marker is always
 * made harmless, with or without a header, so that only this function can write one.
 */
export function withSecondReviewHeader(body: string, header: string | null): string {
  const clean = body.replaceAll(MARKER_START, "<!-- (removed)");
  return header === null ? clean : `${header}\n\n${clean}`;
}

/** Why a second review could not run, in words for the pull request. No error text is passed on. */
export function secondReviewFailureWords(failure: unknown): string {
  if (failure instanceof OpenAIStreamError && failure.category === OPENAI_OVERLOAD)
    return OPENAI_OVERLOAD_REASON;
  if (failure instanceof SubscriptionUsageLimitError)
    return `the ${failure.provider} plan has no usage left`;
  if (failure instanceof SubscriptionSignInError)
    return `${failure.provider} did not accept the reviewer's sign-in`;
  if (classifyFailedReview(failure) === "review_timed_out") return "it ran out of time";
  return "it stopped with an error, which the reviewer's log holds";
}

/** Said when the second review returned, but with nothing that can be posted as a review. */
export const SECOND_REVIEW_NO_USABLE_OUTPUT = "the model returned no usable review";

/** The comment posted when a second review could not run. */
export function buildSecondReviewFailureNote(
  headSha: string,
  risk: DiffRisk,
  failureWords: string
): string {
  return [
    SECOND_REVIEW_NOTE_MARKER,
    "## Second review did not run",
    "",
    `This change has ${describeDiffRisk(risk)}. Such a change is approved only after a second, fresh review of the same commit. The first review of commit \`${shortSha(headSha)}\` approved it, but the second review could not run: ${failureWords}.`,
    "",
    // Said of the commit, so that it stays true under whatever is posted for a later one.
    `**Commit \`${shortSha(headSha)}\` is not approved.** No review was posted for it, so the pull request stays without the reviewer's approval until one is. The reviewer starts again with its next sweep, or when a new commit is pushed. After ${FAILED_REVIEW_LIMIT} failed tries for one commit it stops and says so here. A used-up plan or a refused sign-in does not count as one.`,
  ].join("\n");
}

const VERDICT_WORDS: Record<SecondReviewOutcome, string> = {
  approved: "approved it",
  "changes-requested": "asked for changes",
  comment: "commented on it without a verdict",
};

/**
 * What the comment of `buildSecondReviewFailureNote` is changed to once a review has been
 * posted after all. Left as it was, it would go on saying that the pull request is not
 * approved and that the reviewer will start again, under a review that says otherwise.
 */
export function buildSecondReviewSettledNote(
  headSha: string,
  outcome: SecondReviewOutcome,
  afterSecondReview: boolean
): string {
  const how = afterSecondReview ? ", after a second, fresh review of that commit" : "";
  return [
    SECOND_REVIEW_NOTE_MARKER,
    "## Second review: no longer pending",
    "",
    `Earlier, a second review of this pull request could not run, and this comment said so. Since then the reviewer has reviewed commit \`${shortSha(headSha)}\`${how} and ${VERDICT_WORDS[outcome]}. That posted review is the reviewer's verdict.`,
  ].join("\n");
}

/** The reason on the error result and on the failed check. */
export function secondReviewFailureReason(headSha: string, failureWords: string): string {
  return `The second review of commit ${shortSha(headSha)} did not run: ${failureWords}. The pull request is not approved, and the next sweep starts the review again unless ${FAILED_REVIEW_LIMIT} tries for this commit have failed.`;
}
