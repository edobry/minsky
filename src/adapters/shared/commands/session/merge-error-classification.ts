/**
 * Shared GitHub-failure classification for session PR commands (mt#2890,
 * extended mt#2888).
 *
 * `classifyMergeError` originated in `workflow-commands.ts` scoped to
 * `session.pr.merge` (mt#2890 — distinguishing a real merge conflict from a
 * transient GitHub rate-limit/5xx degradation that had been mislabeled as a
 * conflict). mt#2888 extends its use to the OTHER GitHub-read command
 * surfaces that can hit the same rate-limit/degraded failure classes —
 * `session.pr.checks`, `session.pr.wait-for-review`, `forge.check_runs_list`
 * — so this module was extracted out of `workflow-commands.ts` to break the
 * circular import that would otherwise result (`workflow-commands.ts`
 * re-exports `createSessionPrChecksCommand` from `pr-checks-command.ts`,
 * which needs to import the classifier).
 *
 * `workflow-commands.ts` re-exports everything from here unchanged, so the
 * pre-existing `workflow-commands-merge-error-classification.test.ts`
 * (importing from `"./workflow-commands"`) keeps working without
 * modification.
 */
import { SessionConflictError } from "@minsky/domain/errors/index";
import { GitHubApiError } from "@minsky/domain/repository/index";
import { McpErrorCode } from "@minsky/domain/errors/mcp-error-codes";
import { mcpStructuredError } from "@minsky/domain/errors/mcp-structured-errors";
import { MergeRefusedError } from "@minsky/domain/session/merge-turn/patience";
import { safeTruncate } from "@minsky/shared/safe-truncate";

/**
 * Cap (chars) on the flattened original-error excerpt folded into a
 * structured merge error's `summary` (mt#2890). `buildWireMessage` in
 * mcp-structured-errors.ts only reads `details.tail` / `subprocessOutput` —
 * an arbitrary `details.originalMessage` field is NEVER rendered on the
 * wire — so the excerpt has to live in `summary` itself for operators to
 * see the true failure.
 */
export const MERGE_ERROR_SUMMARY_EXCERPT_LIMIT = 200;

/**
 * Phrases that specifically indicate a REAL, resolved merge conflict —
 * either Minsky's own `mergeable === false` pre-check (github-pr-
 * operations.ts) or GitHub's 405/422 "cannot be merged" diagnosis.
 * Deliberately excludes the bare word "mergeable": mt#2890's
 * unknown-mergeability error ("merge readiness could not be determined...")
 * must NOT be classified as a conflict, and a bare "mergeable" substring
 * match previously caught it.
 */
const MERGE_CONFLICT_PHRASES = [
  "merge conflict",
  "cannot merge",
  "cannot be merged automatically",
  "pull request cannot be merged",
];

/** Discriminated classification of a GitHub-backed command failure (mt#2890, generalized mt#2888). */
export type MergeErrorClass =
  | { kind: "conflict" }
  | { kind: "rate-limit" }
  | { kind: "degraded"; status?: string }
  | { kind: "other" };

/** Flatten an unknown thrown value to a message string. Exported for reuse at call sites that need the original message alongside the classification (e.g. `session.pr.merge`'s catch block). */
export function mergeErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "");
}

/**
 * Read the classification the DOMAIN layer already computed, when the error
 * carries one (mt#3249).
 *
 * `handleOctokitError` knows exactly what a failure was at the moment it
 * throws. Historically it discarded that and encoded the answer in prose,
 * which both classifiers below then reconstructed by matching the prose — a
 * class → string → class round-trip that made operator-facing wording a parsed
 * API. `GitHubApiError` carries the answer directly, so when it is present
 * there is nothing to reconstruct.
 *
 * Returns null for anything not carrying a classification — errors from other
 * origins, and any call path not yet migrated — so the string matching below
 * remains the fallback rather than being replaced.
 */
function domainClassification(err: unknown): GitHubApiError["classification"] | null {
  return err instanceof GitHubApiError ? err.classification : null;
}

/**
 * Classify a GitHub-backed command failure into conflict / rate-limit /
 * degraded(5xx) / other. Narrowed replacement for the prior
 * `isMergeConflictError`, whose bare "mergeable" / "conflict" substring
 * checks mislabeled GitHub's *unknown* mergeability state (surfaced by
 * `pollForMergeableStatus`'s poll-exhausted error) as a false merge
 * conflict — sending operators down the wrong remediation path (rebase)
 * during a rate-limited/degraded GitHub window (mt#2890 root cause).
 *
 * The "conflict" branch is only reachable from `session.pr.merge` (the only
 * caller that can produce a `SessionConflictError` or a merge-conflict-
 * phrase message) — non-merge callers (`session.pr.checks`,
 * `session.pr.wait-for-review`, `forge.check_runs_list`) simply never hit
 * it, since their underlying failures are read errors, not merge-conflict
 * diagnoses.
 *
 * Exported for direct unit testing — see
 * workflow-commands-merge-error-classification.test.ts.
 */
export function classifyMergeError(err: unknown): MergeErrorClass {
  if (err instanceof SessionConflictError) return { kind: "conflict" };

  // Structured first (mt#3249): when the domain layer told us what this was,
  // believe it rather than re-deriving the same answer from its own prose.
  const domain = domainClassification(err);
  if (domain) {
    switch (domain.kind) {
      case "merge-blocked":
        return { kind: "conflict" };
      case "rate-limit":
        return { kind: "rate-limit" };
      case "degraded":
        return {
          kind: "degraded",
          ...(typeof domain.status === "number" ? { status: String(domain.status) } : {}),
        };
      default:
        return { kind: "other" };
    }
  }

  const rawMessage = mergeErrorMessage(err);
  const msgLower = rawMessage.toLowerCase();

  if (MERGE_CONFLICT_PHRASES.some((phrase) => msgLower.includes(phrase))) {
    return { kind: "conflict" };
  }
  if (msgLower.includes("rate limit")) {
    return { kind: "rate-limit" };
  }
  const degradedMatch = rawMessage.match(/\(HTTP (5\d\d)\)/);
  if (degradedMatch) {
    return { kind: "degraded", status: degradedMatch[1] };
  }
  return { kind: "other" };
}

/**
 * Fold the original error message (flattened to one line, truncated) onto a
 * headline so operators see the true failure instead of just a generic
 * label (mt#2890 — see MERGE_ERROR_SUMMARY_EXCERPT_LIMIT doc above for why
 * this can't just live in `details`).
 *
 * Exported for direct unit testing — see
 * workflow-commands-merge-error-classification.test.ts.
 */
export function withOriginalMessage(headline: string, originalMessage: string): string {
  const flattened = originalMessage.replace(/\s+/g, " ").trim();
  if (!flattened || headline.includes(flattened)) return headline;
  const excerpt = safeTruncate(flattened, MERGE_ERROR_SUMMARY_EXCERPT_LIMIT);
  return `${headline}: ${excerpt}`;
}

/**
 * What `session.pr.merge` throws for `err`. A refusal comes back as it is: it says itself what
 * happened, and may quote test names or program output that read like a conflict or an outage.
 */
export function toMergeError(err: unknown): unknown {
  if (err instanceof MergeRefusedError) return err;
  const errorClass = classifyMergeError(err);
  if (errorClass.kind === "other") return err;

  const originalMessage = mergeErrorMessage(err);
  const describe = (
    code: (typeof McpErrorCode)[keyof typeof McpErrorCode],
    headline: string
  ): Error =>
    mcpStructuredError({
      code,
      summary: withOriginalMessage(headline, originalMessage),
      details: { originalMessage },
    });
  switch (errorClass.kind) {
    case "conflict":
      return describe(McpErrorCode.CONFLICT, "Merge conflict prevented PR from merging");
    case "rate-limit":
      return describe(
        McpErrorCode.RATE_LIMITED,
        "GitHub API rate limit exceeded — wait a few minutes before retrying the merge"
      );
    case "degraded":
      return describe(
        McpErrorCode.SERVICE_DEGRADED,
        `GitHub API degraded/unavailable${errorClass.status ? ` (HTTP ${errorClass.status})` : ""}`
      );
  }
}

// ── Read-path classification (mt#2888, tightened per PR #2018 R1) ────────
//
// `classifyMergeError`'s "rate limit" / "(HTTP 5xx)" matching is a broad
// substring/regex test, tuned for `session.pr.merge`'s narrow job:
// discriminating a REAL merge conflict from a GitHub degradation that had
// been mislabeled as one (mt#2890). Reusing it as-is at the three read-path
// sites (`session.pr.checks`, `session.pr.wait-for-review`,
// `forge.check_runs_list`) creates a DIFFERENT risk those sites didn't have
// before: an already domain-typed error (e.g. `ResourceNotFoundError`,
// `ValidationError`, or a generic wrap from the subcommand's own catch-all)
// whose message merely happens to CONTAIN the substring "rate limit" would
// get silently reclassified into a transport-error shape, discarding its
// original type/message (PR #2018 R1 finding).
//
// `classifyOctokitOriginReadError` closes that gap by matching ONLY the
// EXACT headline text `handleOctokitError` (github-error-handler.ts)
// itself produces for its rate-limit and 5xx-degraded branches — not a
// loose substring. Every read-path failure that is GENUINELY Octokit-
// origin (routed through `handleOctokitError` in the domain repository
// layer) carries one of these two headlines verbatim at the start of its
// message; nothing else plausibly does. This is strictly narrower than
// `classifyMergeError` and is used ONLY at the three read-path sites —
// `classifyMergeError`/`session.pr.merge` are UNCHANGED (mt#2890 behavior
// stays byte-identical).
const OCTOKIT_RATE_LIMIT_HEADLINE = "GitHub Rate Limit Exceeded";
const OCTOKIT_DEGRADED_HEADLINE_PREFIX = "GitHub API degraded/unavailable";

/** Discriminated classification for the read-path sites — narrower than {@link MergeErrorClass} (no "conflict" kind; these sites never produce merge-conflict diagnoses). */
export type ReadErrorClass =
  | { kind: "rate-limit" }
  | { kind: "degraded"; status?: string }
  | { kind: "other" };

/**
 * Classify a read-path (`session.pr.checks` / `session.pr.wait-for-review` /
 * `forge.check_runs_list`) failure into rate-limit / degraded(5xx) / other,
 * matching ONLY `handleOctokitError`'s exact headline text — see the module
 * doc above for why this is deliberately tighter than `classifyMergeError`.
 * `kind: "other"` covers every already domain-typed error (ResourceNotFoundError,
 * ValidationError, a generic subcommand-level wrap, etc.) — callers must
 * preserve/rethrow those unchanged, not reclassify them.
 *
 * Exported for direct unit testing.
 */
export function classifyOctokitOriginReadError(err: unknown): ReadErrorClass {
  // Structured first (mt#3249) — same reasoning as classifyMergeError. This
  // path additionally stops depending on the headline being matched
  // byte-for-byte, which is what made rewording it a breaking change.
  const domain = domainClassification(err);
  if (domain) {
    if (domain.kind === "rate-limit") return { kind: "rate-limit" };
    if (domain.kind === "degraded") {
      return {
        kind: "degraded",
        ...(typeof domain.status === "number" ? { status: String(domain.status) } : {}),
      };
    }
    return { kind: "other" };
  }

  const message = mergeErrorMessage(err);
  if (message.startsWith(OCTOKIT_RATE_LIMIT_HEADLINE)) {
    return { kind: "rate-limit" };
  }
  if (message.startsWith(OCTOKIT_DEGRADED_HEADLINE_PREFIX)) {
    const match = message.match(/\(HTTP (5\d\d)\)/);
    return { kind: "degraded", status: match?.[1] };
  }
  return { kind: "other" };
}

/**
 * Throw the structured MCP error for an Octokit-origin `rate-limit` or
 * `degraded` read failure; return normally for anything else (mt#5312).
 *
 * Shared by the three read-path sites (`session.pr.checks`,
 * `session.pr.wait-for-review`, `forge.check_runs_list`), which previously
 * carried this block verbatim apart from the activity phrase. `activity` is
 * the gerund phrase completing "while ..." in the operator-facing summary
 * (e.g. "fetching PR checks"). Callers keep their own pre-checks (typed
 * domain errors) before calling this and their own tail after it — those
 * differ deliberately per site.
 */
export function throwIfOctokitTransportError(error: unknown, activity: string): void {
  const errorClass = classifyOctokitOriginReadError(error);
  const originalMessage = error instanceof Error ? error.message : String(error);

  if (errorClass.kind === "rate-limit") {
    throw mcpStructuredError({
      code: McpErrorCode.RATE_LIMITED,
      summary: withOriginalMessage(
        `GitHub API rate limit exceeded while ${activity} — wait a few minutes before retrying`,
        originalMessage
      ),
      details: { originalMessage },
    });
  }
  if (errorClass.kind === "degraded") {
    const statusSuffix = errorClass.status ? ` (HTTP ${errorClass.status})` : "";
    throw mcpStructuredError({
      code: McpErrorCode.SERVICE_DEGRADED,
      summary: withOriginalMessage(
        `GitHub API degraded/unavailable while ${activity}${statusSuffix}`,
        originalMessage
      ),
      details: { originalMessage },
    });
  }
}
