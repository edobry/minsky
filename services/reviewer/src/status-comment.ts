import type { Octokit } from "@octokit/rest";
import { withTimeout } from "./with-timeout";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import type { ReviewResult } from "./review-worker";
import { UnavailableDiffError } from "./diff-reconstruction";
import {
  OPENAI_OVERLOAD,
  OPENAI_OVERLOAD_REASON,
  OpenAIStreamError,
} from "./subscription-limit-error";

const STATUS_MARKER = "<!-- minsky-reviewer-status -->";

const DEFAULT_TIMEOUT_MS = 15_000;

export interface StatusCommentRef {
  commentId: number;
}

export async function findBotStatusComment(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number,
  botLogin: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  /** Which of the reviewer's comments to find. The status comment unless another is named. */
  marker: string = STATUS_MARKER
): Promise<StatusCommentRef | null> {
  const PER_PAGE = 100;
  const MAX_PAGES = 10;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data: comments } = await withTimeout(
      "github.issues.listComments",
      timeoutMs,
      (signal) =>
        octokit.rest.issues.listComments({
          owner,
          repo,
          issue_number: prNumber,
          per_page: PER_PAGE,
          page,
          request: { signal },
        })
    );

    for (const c of comments) {
      if (c.user?.login === botLogin && c.body?.includes(marker)) {
        return { commentId: c.id };
      }
    }

    if (comments.length < PER_PAGE) break;
  }

  return null;
}

export async function upsertStatusComment(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
  botLogin: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  /** The marker `body` carries. The status comment's unless another comment is meant. */
  marker: string = STATUS_MARKER
): Promise<StatusCommentRef> {
  const existing = await findBotStatusComment(
    octokit,
    owner,
    repo,
    prNumber,
    botLogin,
    timeoutMs,
    marker
  );

  if (existing) {
    await withTimeout("github.issues.updateComment", timeoutMs, (signal) =>
      octokit.rest.issues.updateComment({
        owner,
        repo,
        comment_id: existing.commentId,
        body,
        request: { signal },
      })
    );
    return existing;
  }

  const { data } = await withTimeout("github.issues.createComment", timeoutMs, (signal) =>
    octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: prNumber,
      body,
      request: { signal },
    })
  );

  return { commentId: data.id };
}

/**
 * Replaces the body of the reviewer's comment that carries `marker`, when there is one.
 * Never creates a comment. Returns whether one was found.
 */
export async function updateStatusCommentIfPresent(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
  botLogin: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  marker: string = STATUS_MARKER
): Promise<boolean> {
  const existing = await findBotStatusComment(
    octokit,
    owner,
    repo,
    prNumber,
    botLogin,
    timeoutMs,
    marker
  );
  if (existing === null) return false;
  await withTimeout("github.issues.updateComment", timeoutMs, (signal) =>
    octokit.rest.issues.updateComment({
      owner,
      repo,
      comment_id: existing.commentId,
      body,
      request: { signal },
    })
  );
  return true;
}

// ---------------------------------------------------------------------------
// Body builders
// ---------------------------------------------------------------------------

export function buildPendingBody(): string {
  return [
    STATUS_MARKER,
    "",
    "## Minsky Reviewer Status",
    "",
    "Review requested — awaiting processing",
  ].join("\n");
}

export function buildInProgressBody(chunkInfo?: { current: number; total: number }): string {
  const progress = chunkInfo
    ? `Reviewing chunk ${chunkInfo.current}/${chunkInfo.total}...`
    : "Review in progress...";

  return [STATUS_MARKER, "", "## Minsky Reviewer Status", "", progress].join("\n");
}

export function buildCompletedBody(result: ReviewResult, durationMs?: number): string {
  const lines = [STATUS_MARKER, "", "## Minsky Reviewer Status", ""];

  const isApproved = result.blockingCount == null || result.blockingCount === 0;
  if (isApproved) {
    lines.push("**Verdict:** APPROVED — no blocking findings");
  } else {
    lines.push(`**Verdict:** CHANGES_REQUESTED — ${result.blockingCount} blocking finding(s)`);
  }

  if (result.review?.htmlUrl) {
    lines.push(`**Review:** [View review](${result.review.htmlUrl})`);
  }

  const metaParts: string[] = [];
  if (result.providerUsed && result.providerModel) {
    metaParts.push(`**Model:** ${result.providerUsed}/${result.providerModel}`);
  }
  if (result.usage) {
    const { promptTokens, completionTokens } = result.usage;
    if (promptTokens != null && completionTokens != null) {
      metaParts.push(
        `**Tokens:** ${formatTokenCount(promptTokens)} prompt, ${formatTokenCount(completionTokens)} completion`
      );
    }
  }
  if (durationMs != null) {
    metaParts.push(`**Duration:** ${Math.round(durationMs / 1000)}s`);
  }
  if (metaParts.length > 0) {
    lines.push(metaParts.join(" | "));
  }

  if (result.scope) {
    lines.push(`**Mode:** ${result.scope}`);
  }

  lines.push("", "### Commands", "- `/review` — request a fresh review");

  return lines.join("\n");
}

const INTERNAL_ERROR = "an internal error occurred. Use `/review` to retry.";
const OVERLOAD_ADVICE = `${OPENAI_OVERLOAD_REASON}. Use \`/review\` to try again later.`;

/** Only typed failures select specific advice. Thrown text is never public, even with a familiar prefix. */
export function publicFailureReason(error: unknown): string {
  if (error instanceof OpenAIStreamError && error.category === OPENAI_OVERLOAD)
    return OVERLOAD_ADVICE;
  if (error instanceof UnavailableDiffError) return UnavailableDiffError.advice;
  return INTERNAL_ERROR;
}

export function buildThrownFailure(error: unknown): { body: string; detail: string } {
  const detail = publicFailureReason(error);
  if (error instanceof UnavailableDiffError) {
    return { body: buildSkippedBody(detail), detail };
  }
  return { body: renderErrorBody(detail), detail };
}

/** Only reviewer-authored results use the existing reason allowlist. */
export function buildErrorBody(
  result: string | Pick<ReviewResult, "reason" | "providerFailure">
): string {
  if (typeof result !== "string" && result.providerFailure === OPENAI_OVERLOAD) {
    return renderErrorBody(OVERLOAD_ADVICE);
  }
  return renderErrorBody(sanitizeReason(typeof result === "string" ? result : result.reason));
}

function renderErrorBody(detail: string): string {
  return [
    STATUS_MARKER,
    "",
    "## Minsky Reviewer Status",
    "",
    `Review failed — ${detail}`,
    "",
    "### Commands",
    "- `/review` — request a fresh review",
  ].join("\n");
}

export function buildSkippedBody(reason: string): string {
  return [
    STATUS_MARKER,
    "",
    "## Minsky Reviewer Status",
    "",
    `Review skipped — ${sanitizeReason(reason)}`,
  ].join("\n");
}

export function buildResolvedBody(stats: {
  threadsResolved: number;
  reviewsDismissed: number;
}): string {
  const { threadsResolved, reviewsDismissed } = stats;
  const parts: string[] = [];
  if (threadsResolved > 0) {
    parts.push(`${threadsResolved} ${threadsResolved === 1 ? "thread" : "threads"} resolved`);
  }
  if (reviewsDismissed > 0) {
    parts.push(
      `${reviewsDismissed} stale ${reviewsDismissed === 1 ? "review" : "reviews"} dismissed`
    );
  }
  const detail = parts.length > 0 ? parts.join(", ") : "nothing to resolve";

  return [
    STATUS_MARKER,
    "",
    "## Minsky Reviewer Status",
    "",
    `Findings resolved — ${detail}.`,
    "",
    "### Commands",
    "- `/review` — request a fresh review",
  ].join("\n");
}

const SAFE_REASON_PATTERNS = [
  /^tier \d/i,
  /^draft/i,
  /^timeout/i,
  /^routing/i,
  /^Posted/,
  /^skipped/i,
  /^concurrent/i,
  // mt#4434: a size refusal is deterministic in the PR's dimensions, so the
  // generic fallback's "Use `/review` to retry" is advice that cannot work —
  // four delivery paths retried PR #3253 and all four failed identically. The
  // real reason names what to do instead (split the PR, or review locally).
  /^too large/i,
];

function sanitizeReason(reason: string): string {
  const short = safeTruncate(reason, 200, "head");
  if (SAFE_REASON_PATTERNS.some((p) => p.test(short))) return short;
  return INTERNAL_ERROR;
}

function formatTokenCount(n: number): string {
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}
