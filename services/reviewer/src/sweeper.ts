/**
 * Periodic sweeper for minsky-reviewer[bot].
 *
 * Safety-net layer behind the primary webhook path (mt#1258 ack-immediate
 * refactor). Lists open PRs, identifies any whose HEAD SHA has no
 * corresponding minsky-reviewer review, and retriggers via in-process
 * runReview calls.
 *
 * ## Retrigger strategy: in-process runReview (option b)
 *
 * Calls runReview directly from the sweeper rather than using the GitHub App
 * webhook delivery redeliver API. This avoids requiring App-JWT auth scope
 * and eliminates cross-repo PR# ambiguity. The sweeper has all the data
 * needed (owner, repo, prNumber, headSha, prAuthorLogin) from the PR listing
 * step, so it can construct the same arguments runReview would receive from
 * the webhook handler.
 *
 * ## All missing reviews start together (mt#5912)
 *
 * From mt#1969 to mt#5912 a sweep ran its reviews one after the other. After a restart that made
 * every waiting pull request wait for all the reviews before it. The reason was three reviews that
 * ran at once and all reached the 120-second limit on one OpenAI call. For each provider:
 *
 *   - OpenAI, API key: the limit is still 120 seconds per call, but a call that reaches it is now
 *     repeated once (mt#1969 added that as well). Webhook reviews were never limited, and over
 *     about 9,000 reviews 133 of 134 such timeouts recovered. mt#4996 found single calls that hang
 *     rather than calls that slow each other down, and declined a limit on reviews that run at once.
 *   - OpenAI, ChatGPT plan: the same calls and the same repeat. 19 reviews ran at once on
 *     2026-12-16 without an error (mt#5254).
 *   - Claude plan: no limit per call. One run may take 30 minutes. These reviews are not queued
 *     either (mt#5903).
 *   - Anthropic and Google, API key: 120 seconds for the single call. Not measured with several
 *     at once. Webhook reviews and the recovery at boot have never limited them.
 *
 * So nothing remains of the rule. What limits a review is the time limit on its own calls.
 *
 * A sweep ends when its reviews have started, not when they have finished, so a long review does
 * not hold up the next sweep.
 *
 * ## Schedule wiring: in-process setInterval
 *
 * Chosen over a Railway scheduled cron entry-point for simplicity: no second
 * Railway service to provision, no separate entry-point binary, and the
 * sweeper shares the same octokit / config the server already has. The
 * interval (10 min) is configurable via SWEEPER_INTERVAL_MS. To disable the
 * sweeper entirely, set SWEEPER_ENABLED=false.
 *
 * ## Cadence rationale (mt#1898)
 *
 * The 10-minute default was set as the upper bound of mt#1260's spec range
 * ("every 5-10 minutes"), defensively rather than calibrated against measured
 * cost. mt#1898 investigated four candidate cadences (1 / 2 / 5 / 10 min) and
 * recommended keeping 10 min. The binding constraint is NOT GitHub API
 * rate-limit (even 1-min cadence stays under 20% of the 5000 req/hr App
 * installation budget) — it is a sweeper-vs-webhook double-trigger race:
 * `detectMissingReview` cannot distinguish "no review yet because runReview
 * is in-flight from a webhook" from "no review yet because a prior runReview
 * failed". At 1-2 min cadence the race fires on ~75-100% of pushes, paying
 * an OpenAI cycle AND a duplicate review comment per race. Tighter cadence
 * is safe only once mt#1907 lands an in-flight marker. See mt#1898's
 * `## Findings` for the full table and reasoning. Operators who want
 * temporary faster recovery during the mt#1897 (OpenAI timeout) investigation
 * window can set SWEEPER_INTERVAL_MS=300000 (5 min) at the Railway env-var
 * layer; revert after mt#1897 ships.
 *
 * ## Boot catch-up sweep (mt#2660)
 *
 * `setInterval` fires its first tick only after a full `intervalMs` elapses —
 * NOT immediately at boot. This is fine for a long-lived process, but the
 * reviewer service auto-redeploys on every merge to main that touches its own
 * source (mt#2345/mt#2352 scoped `watchPatterns` to the reviewer's own paths,
 * not off entirely), so the process restarts frequently. Each restart resets
 * the `setInterval` clock, so a PR opened during a redeploy window is not
 * caught by the periodic sweep until a FULL `intervalMs` (10 min default)
 * elapses with NO further redeploy in between.
 *
 * ### Diagnosis: why PR #1812 wasn't caught within 25 minutes (mt#2660)
 *
 * `SWEEPER_ENABLED=true` in production (`infra/index.ts`), so the sweeper was
 * running — this was not a disabled-sweeper or predicate bug. The predicate
 * (`detectMissingReview`) and cadence (10 min) both work correctly in
 * isolation; the miss is a property of the STARTUP model: a sequence of
 * closely-spaced merges to main (each retriggering a reviewer redeploy, per
 * `reviewer_auto_deploy_churn_signature`) can restart the process repeatedly,
 * and if a new redeploy lands before the current process's FIRST sweep tick
 * fires (up to 10 min after ITS boot), the sweep is aborted mid-wait and the
 * clock restarts from zero on the new process. A burst of redeploys inside a
 * 10-minute window can therefore push the effective "time until first sweep"
 * arbitrarily high — unbounded by the nominal cadence. This is a boot-timing
 * gap, not a cadence or predicate bug: the fix is to run one sweep cycle
 * IMMEDIATELY at boot (in addition to the periodic interval), so every
 * redeploy — however soon after the last — gets at least one chance to
 * self-heal any review the outgoing process's webhook window swallowed.
 *
 * ### Invocation path
 *
 * Wired into `startSweeper` (this file): when `SWEEPER_ENABLED=true` (gate 1)
 * AND `SWEEPER_BOOT_CATCHUP_ENABLED` resolves true (gate 2; env var, default
 * `"true"` — explicit opt-out via `SWEEPER_BOOT_CATCHUP_ENABLED=false`),
 * `startSweeper` invokes one sweep cycle synchronously at call time (fired
 * from `services/reviewer/src/server.ts`'s boot sequence, AFTER migrations +
 * domain-container boot have already completed), before the `setInterval`
 * handle is created. The immediate cycle and the periodic ticks share the
 * same `runCycle` closure (same reentrancy guard, same cached-deps builder),
 * so the boot catch-up cannot race a periodic tick.
 */

import type { ReviewerConfig } from "./config";
import { parsePositiveIntEnv } from "./config";
import { createOctokit, getAppIdentity, reviewedCommit } from "./github-client";
import { githubAuthHealth } from "./auth-health";
import type { ReviewDrain } from "./review-drain";
import { runReview, type RunReviewDeps } from "./review-worker";
import { decideRouting, extractTierFromPRBody } from "./tier-routing";
import type { Octokit } from "@octokit/rest";
import type { ReviewerDb } from "./db/client";
import { pruneStaleMarkers, listActiveMarkersForPRs, markerKey } from "./inflight-marker";
import { readPullRequestSnapshot, readPullRequestState, staleReviewReason } from "./boot-recovery";
import { withTimeout } from "./with-timeout";
import { UnavailableDiffError } from "./diff-reconstruction";
import {
  publishDiffTooLargeFailureCheckSafe,
  updateSizeSkippedStatusCommentSafe,
  writeStatusCommentWithConfig,
} from "./diff-too-large-notice";
import {
  isDiffTooLargeCircuit,
  listOpenCircuitsForPRs,
  markCircuitAlerted,
  submissionFailureKey,
  type OpenCircuit,
} from "./submission-failure-tracker";
import {
  REVIEW_STOPPED_MARKER,
  buildReviewStoppedNote,
  reviewStoppedHeadMarker,
  stoppedByFailedReviews,
} from "./failed-review";
import { findBotStatusComment, upsertStatusComment } from "./status-comment";
import { log, type ReviewerLogger } from "./logger";
import { reconcileSweptApprovals } from "./approval-check";
import { extractPgErrorContext } from "./webhook-events";
import {
  DomainAskEmitter,
  circuitBreakerAskText,
  makeContainerAskRepoProvider,
  type AskEmitter,
} from "./ask-emitter";
import { buildAlertSink, loadAlertSinkConfig, type AlertSink } from "./alert-sink";
import {
  buildReviewDomainDeps,
  type DomainServices,
  type ReviewDomainDeps,
} from "./domain-container";
import {
  resolveRepoTargets,
  defaultGetInstallationCoverage,
  type RepoTarget,
  type GetInstallationCoverageFn,
} from "./sweeper-repo-targets";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

// ---------------------------------------------------------------------------
// Public configuration interface
// ---------------------------------------------------------------------------

export interface SweeperConfig {
  /**
   * Owner of the EXPLICIT-OVERRIDE / fallback target repo (default: "edobry").
   *
   * mt#4759: this is no longer necessarily THE target — when neither
   * `SWEEPER_REPO_OWNER` nor `SWEEPER_REPO_NAME` is set (both `*Defaulted`
   * flags true), `runSweep` resolves the actual target SET from the reviewer
   * App's installation coverage instead, and this field is used only as the
   * fail-safe fallback pair if that resolution fails. When either env var
   * IS set, this field (paired with `repo`) remains THE sole target, exactly
   * as before mt#4759 — see `sweeper-repo-targets.ts`.
   */
  owner: string;
  /** Name of the EXPLICIT-OVERRIDE / fallback target repo (default: "minsky"). See `owner`. */
  repo: string;
  /** Sweep interval in milliseconds. */
  intervalMs: number;
  /** Whether the sweeper is enabled. */
  enabled: boolean;
  /**
   * True when `owner` was not explicitly set in the env and the default was used.
   * Surfaced in the `sweeper.started` log so operators can audit silent mis-targeting
   * risk in non-Minsky deployments. PR #1116 R1 cascade-defense (mirrors
   * merge-state-sweeper.ts).
   */
  ownerDefaulted: boolean;
  /**
   * True when `repo` was not explicitly set in the env and the default was used.
   * PR #1116 R1 cascade-defense.
   */
  repoDefaulted: boolean;
  /**
   * Whether `startSweeper` runs one sweep cycle immediately at boot, in
   * addition to the periodic `setInterval` ticks (mt#2660 — see module-header
   * "Boot catch-up sweep"). Default true; explicit opt-out via
   * `SWEEPER_BOOT_CATCHUP_ENABLED=false` for operators who want to avoid the
   * extra GitHub API calls on every boot.
   */
  bootCatchupEnabled: boolean;
}

export function loadSweeperConfig(): SweeperConfig {
  const ownerEnv = process.env["SWEEPER_REPO_OWNER"];
  const repoEnv = process.env["SWEEPER_REPO_NAME"];
  return {
    owner: ownerEnv ?? "edobry",
    repo: repoEnv ?? "minsky",
    // Strict-positive parse (mt#1811 cascade-defense): malformed values
    // would feed NaN to setInterval. parsePositiveIntEnv throws at boot
    // time on any non-positive-integer value.
    //
    // 600_000 ms (10 min) default: see module-header "Cadence rationale" and
    // mt#1898's `## Findings`. Do not lower below 5 min without first
    // landing mt#1907 (in-flight marker) — the sweeper-vs-webhook race rate
    // climbs sharply below that cadence.
    intervalMs: parsePositiveIntEnv("SWEEPER_INTERVAL_MS", 600_000),
    enabled: (process.env["SWEEPER_ENABLED"] ?? "false") === "true",
    // PR #1116 R1 cascade-defense: surface when defaults are in effect so silent
    // mis-targeting in non-Minsky deployments produces an operator-visible signal.
    ownerDefaulted: ownerEnv === undefined,
    repoDefaulted: repoEnv === undefined,
    // mt#2660: see module-header "Boot catch-up sweep". Default on so the
    // redeploy-window webhook-miss class is closed by default; explicit
    // opt-out available.
    bootCatchupEnabled: (process.env["SWEEPER_BOOT_CATCHUP_ENABLED"] ?? "true") === "true",
  };
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A PR that is missing a minsky-reviewer review at its current HEAD SHA. */
export interface MissingReviewPR {
  /** PR number. */
  number: number;
  /** Current HEAD commit SHA. */
  headSha: string;
  /** PR author login. */
  authorLogin: string;
  /** Human-readable reason (e.g. "no review by bot" or "commit_id mismatch"). */
  reason: "no_review_by_bot" | "commit_id_mismatch";
  /**
   * Owner/repo this PR belongs to (mt#4759 — multi-repo sweep). Carried on
   * every entry, rather than assumed from a single outer-scope pair, so a
   * pooled `missing` list spanning several repos can still be routed to the
   * correct marker/circuit-breaker lookups and the correct retrigger call.
   */
  owner: string;
  repo: string;
}

/** Summary of a single sweep cycle. */
export interface SweepResult {
  /** Timestamp when the sweep started (ISO 8601). */
  startedAt: string;
  /** Number of open PRs scanned. */
  prsScanned: number;
  /** PRs detected as missing a review. */
  missing: MissingReviewPR[];
  /** Missing reviews that another Reviewer process is running. */
  blocked: MissingReviewPR[];
  /** Number of reviews this sweep started. They run on after the sweep has ended. */
  retriggeredCount: number;
}

// ---------------------------------------------------------------------------
// Core detection logic (exported for tests)
// ---------------------------------------------------------------------------

/**
 * List all open pull requests in the given repo.
 *
 * Uses auto-pagination to handle repos with many open PRs.
 */
export async function listOpenPRs(
  octokit: Octokit,
  owner: string,
  repo: string
): Promise<
  Array<{
    number: number;
    headSha: string;
    baseBranch?: string;
    body: string;
    authorLogin: string;
    draft: boolean;
  }>
> {
  const prs = await octokit.paginate(octokit.rest.pulls.list, {
    owner,
    repo,
    state: "open",
    per_page: 100,
  });

  return prs.map((pr) => ({
    number: pr.number,
    headSha: pr.head.sha,
    baseBranch: pr.base?.ref,
    body: pr.body ?? "",
    authorLogin: pr.user?.login ?? "",
    draft: pr.draft === true,
  }));
}

/**
 * Fetch all reviews for a PR and find whether minsky-reviewer[bot] has
 * reviewed at the current HEAD SHA.
 *
 * Which commit a review was about is `reviewedCommit`'s to say (mt#6041).
 *
 * Returns:
 *   - null when a non-dismissed review by the bot at the current headSha exists.
 *   - A MissingReviewPR when no review or only stale/dismissed reviews exist.
 */
export async function detectMissingReview(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number,
  headSha: string,
  botLogin: string,
  authorLogin: string,
  signal?: AbortSignal
): Promise<MissingReviewPR | null> {
  const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
    owner,
    repo,
    pull_number: prNumber,
    per_page: 100,
    request: { signal },
  });

  // Filter for non-dismissed bot reviews only — dismissed reviews signal
  // that a human overrode the bot review, not that the bot reviewed the PR.
  // Use optional chaining on both user and login: GitHub can return user=null
  // for deleted accounts or certain system reviews; ?? "" ensures the
  // comparison yields false rather than throwing TypeError.
  const botReviews = reviews.filter(
    (r) =>
      (r.user?.login?.toLowerCase() ?? "") === botLogin.toLowerCase() && r.state !== "DISMISSED"
  );

  if (botReviews.length === 0) {
    return {
      number: prNumber,
      headSha,
      authorLogin,
      reason: "no_review_by_bot",
      owner,
      repo,
    };
  }

  // Bot has reviewed this PR — check whether any review targets the current HEAD SHA.
  const hasReviewAtHead = botReviews.some((r) => reviewedCommit(r) === headSha);

  if (!hasReviewAtHead) {
    return {
      number: prNumber,
      headSha,
      authorLogin,
      reason: "commit_id_mismatch",
      owner,
      repo,
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Retrigger logic (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Injectable runReview function type, for test seams.
 */
export type RunReviewFn = typeof runReview;

/**
 * The `ReviewDomainDeps` keys a retrigger reports as missing (mt#4998).
 *
 * Every key of the type, deliberately: they all originate from the same
 * `DomainServices` boot, so in production they are present or absent together,
 * and enumerating the type rather than the two observed symptoms means a key
 * added to `ReviewDomainDeps` later is covered without a second edit here.
 * `satisfies` pins it to the type, so dropping a key from `ReviewDomainDeps`
 * fails the build rather than silently narrowing this check.
 */
const MISSING_DOMAIN_DEP_KEYS = [
  "taskService",
  "persistenceProvider",
  "memoryLookup",
  "askLookup",
  "sessionLookup",
] as const satisfies readonly (keyof ReviewDomainDeps)[];

/**
 * Retrigger a review for a missed PR by calling runReview directly.
 *
 * Uses a synthesized delivery ID ("sweeper-{timestamp}-{pr}") in the log since
 * there is no real GitHub delivery ID for sweeper-initiated reviews.
 *
 * Errors from runReview are logged as warnings but do not propagate — the
 * sweeper is a best-effort safety net, not a hard guarantee.
 *
 * ## mt#4998: this review gets the SAME domain context a webhook review gets
 *
 * `reviewDomainDeps` is forwarded so a retriggered review resolves its tier and
 * its bound task spec exactly as the webhook path does. Before mt#4998 only
 * `{ db }` was passed, so every sweeper-initiated review posted `Tier: unknown`
 * with an empty `specVerification` array — a strictly weaker review than the one
 * a webhook would have produced for the same commit, with nothing in the output
 * saying so.
 *
 * This does NOT contradict `runSweep`'s deliberate use of
 * `extractTierFromPRBody` over `resolveTier`. That decision is about the SCAN
 * phase, which touches every open PR and would pay 1-3s per PR for an MCP
 * round-trip. This is the REVIEW phase for a single PR the scan already
 * selected — bounded by how many reviews are actually missing (typically 0-2),
 * against a review that itself runs for minutes. The two answer different questions and have different budgets.
 */
export interface RetriggerNoticeDeps {
  octokit?: Octokit;
  botLogin?: string;
  writeStatusComment?: (
    owner: string,
    repo: string,
    prNumber: number,
    body: string
  ) => Promise<void>;
  publishTerminalCheckRun?: (p: {
    kind: "skip" | "failure";
    owner: string;
    repo: string;
    prNumber: number;
    headSha: string;
    detail: string;
  }) => Promise<void>;
}

export async function retriggerViaRunReview(
  config: ReviewerConfig,
  owner: string,
  repo: string,
  pr: MissingReviewPR,
  runReviewFn: RunReviewFn = runReview,
  db?: ReviewerDb,
  reviewDomainDeps?: ReviewDomainDeps,
  noticeDeps?: RetriggerNoticeDeps
): Promise<void> {
  const deliveryId = `sweeper-${Date.now()}-${pr.number}`;
  log.info("sweeper.retrigger_start", {
    event: "sweeper.retrigger_start",
    deliveryId,
    pr: pr.number,
    headSha: pr.headSha,
    owner,
    repo,
  });

  // mt#4998 SC3: a review that runs without its domain context is a WEAKER
  // review, not a failed one — it posts `Tier: unknown` and an empty
  // `specVerification` and otherwise looks normal. That is precisely why the
  // original omission survived in production unnoticed. Name the missing deps
  // on a distinct event so a degraded retrigger is greppable rather than
  // inferred from the review body, and so this cannot silently regress if a
  // future caller stops threading them.
  const missingDomainDeps = MISSING_DOMAIN_DEP_KEYS.filter(
    (key) => reviewDomainDeps?.[key] == null
  );

  // PR #3645 R1 (non-blocking, adopted): a dep can be PRESENT and still not
  // work, and the null check above cannot see that. `resolveTier`'s
  // ProvenanceService lookup requires SQL capability, so a persistence provider
  // reporting `capabilities.sql !== true` produces `Tier: unknown` exactly as a
  // null one does — the same silent degradation this event exists to surface,
  // one layer down. Reported in its own field rather than folded into
  // `missingDomainDeps` because the remedy differs: a null dep is a wiring bug,
  // a capability-degraded one is a provider or configuration choice.
  const capabilityDegradedDeps: string[] = [];
  const provider = reviewDomainDeps?.persistenceProvider;
  if (provider != null && provider.capabilities?.sql !== true) {
    capabilityDegradedDeps.push("persistenceProvider:no-sql-capability");
  }

  if (missingDomainDeps.length > 0 || capabilityDegradedDeps.length > 0) {
    const degraded = [...missingDomainDeps, ...capabilityDegradedDeps];
    log.warn("sweeper.retrigger_degraded_context", {
      event: "sweeper.retrigger_degraded_context",
      deliveryId,
      pr: pr.number,
      headSha: pr.headSha,
      owner,
      repo,
      missingDomainDeps,
      capabilityDegradedDeps,
      message:
        `Sweeper retrigger for PR #${pr.number} is running WITHOUT ` +
        `${degraded.join(", ")}. This review will be weaker than an ` +
        "equivalent webhook-initiated one (no tier resolution and/or no bound-task " +
        "spec verification). Expected only on a DB-less or degraded boot; see mt#4998.",
    });
  }

  try {
    const result = await runReviewFn(
      config,
      owner,
      repo,
      pr.number,
      pr.authorLogin,
      deliveryId,
      pr.headSha,
      {
        ...(db !== undefined ? { db } : {}),
        ...(reviewDomainDeps ?? {}),
      } satisfies RunReviewDeps
    );
    log.info("sweeper.retrigger_success", {
      event: "sweeper.retrigger_success",
      deliveryId,
      pr: pr.number,
      headSha: pr.headSha,
      status: result.status,
      reason: result.reason,
    });
  } catch (err) {
    log.warn("sweeper.retrigger_failed", {
      event: "sweeper.retrigger_failed",
      deliveryId,
      pr: pr.number,
      headSha: pr.headSha,
      ...extractPgErrorContext(err),
    });
    if (err instanceof UnavailableDiffError) {
      const examinedHeadSha = err.headSha || pr.headSha;
      const octokit = noticeDeps?.octokit;
      const botLogin = noticeDeps?.botLogin;
      const lookupSnapshot =
        octokit && botLogin
          ? (targetPr: { owner: string; repo: string; prNumber: number }, signal?: AbortSignal) =>
              readPullRequestSnapshot(octokit, botLogin, targetPr, signal)
          : undefined;
      const writeComment =
        noticeDeps?.writeStatusComment ??
        (octokit && botLogin
          ? async (o: string, r: string, p: number, b: string) => {
              await upsertStatusComment(octokit, o, r, p, b, botLogin, config.githubTimeoutMs);
            }
          : (o: string, r: string, p: number, b: string) =>
              writeStatusCommentWithConfig(config, o, r, p, b));
      await updateSizeSkippedStatusCommentSafe({
        owner,
        repo,
        prNumber: pr.number,
        examinedHeadSha,
        timeoutMs: config.githubTimeoutMs,
        lookupSnapshot,
        writeComment,
      });
      await publishDiffTooLargeFailureCheckSafe({
        owner,
        repo,
        prNumber: pr.number,
        headSha: examinedHeadSha,
        config,
        octokit,
        publishOverride: noticeDeps?.publishTerminalCheckRun,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Sweeper cycle
// ---------------------------------------------------------------------------

/** Dependencies injectable for tests. */
export interface SweeperDeps {
  approvalLogger?: Pick<ReviewerLogger, "info" | "error">;
  octokit: Octokit;
  botLogin: string;
  /** Optional runReview override for tests. Defaults to the real runReview. */
  runReviewFn?: RunReviewFn;
  /**
   * Domain-context deps forwarded to `runReview` on a retrigger (mt#4998).
   *
   * Built by `buildReviewDomainDeps` from the booted container and threaded
   * through `startSweeper`. When absent (no container, or a test that doesn't
   * need it) a retriggered review still runs — it just resolves no tier and no
   * bound-task spec, which is the degradation mt#4998 exists to stop being
   * silent. NOT a test seam: production must populate this.
   */
  reviewDomainDeps?: ReviewDomainDeps;
  /**
   * Optional DB instance for in-flight marker integration (mt#1907).
   * When absent, marker lookup is skipped (graceful degradation for tests
   * that don't need it).
   */
  db?: ReviewerDb;
  /**
   * Optional override for the open-circuit lookup (mt#2350). Defaults to the
   * real `listOpenCircuitsForPRs`. Injected in tests to exercise the
   * circuit-breaker skip path without a real DB.
   */
  listOpenCircuitsFn?: typeof listOpenCircuitsForPRs;
  /**
   * Optional override for marking an open circuit alerted (mt#2350). Defaults
   * to the real `markCircuitAlerted`.
   */
  markCircuitAlertedFn?: typeof markCircuitAlerted;
  /**
   * Optional Ask emitter (mt#2363 / mt#1596 Phase 1). When present, a tripped
   * circuit breaker also creates an operator-routed `coordination.notify` Ask
   * so the failure surfaces on the cockpit `AsksPage`, not only as a log line.
   * When absent (tests, or a DB-less environment with no domain container),
   * the sweeper falls back to log-only behavior.
   */
  askEmitter?: AskEmitter;
  /**
   * Optional external alert sink (mt#2364 / mt#1596 Phase 2). When present, a
   * tripped circuit breaker also pushes to an external channel (Telegram /
   * webhook) so the failure reaches the principal off-cockpit / after-hours.
   * Best-effort redundancy alongside the Phase-1 Ask: sink success/failure does
   * NOT affect the `alerted` dedup mark (which stays gated on the Ask outcome).
   * `null`/absent when no sink is configured (opt-in).
   */
  alertSink?: AlertSink | null;
  /**
   * Optional override for the installation-coverage repo-target lookup
   * (mt#4759). When present, replaces `defaultGetInstallationCoverage`'s
   * real network call — injected in tests to exercise the multi-repo,
   * `selection: "all"`, and coverage-call-failure branches hermetically.
   */
  getInstallationCoverage?: GetInstallationCoverageFn;
  /** Optional status-comment writer override for tests. */
  writeStatusComment?: (
    owner: string,
    repo: string,
    prNumber: number,
    body: string
  ) => Promise<void>;
  /** Optional terminal check-run publisher override for tests. */
  publishTerminalCheckRun?: (p: {
    kind: "skip" | "failure";
    owner: string;
    repo: string;
    prNumber: number;
    headSha: string;
    detail: string;
  }) => Promise<void>;
}

/**
 * Build the real SweeperDeps from config (used in production).
 * Exported so server.ts can call it and tests can bypass it.
 *
 * Accepts an optional db parameter (mt#1907) for in-flight marker integration.
 */
export async function buildSweeperDeps(
  config: ReviewerConfig,
  db?: ReviewerDb,
  askEmitter?: AskEmitter,
  alertSink?: AlertSink | null,
  // mt#4998: forwarded to runReview on every retrigger so a sweeper-initiated
  // review resolves the same tier and bound-task spec a webhook one does.
  reviewDomainDeps?: ReviewDomainDeps
): Promise<SweeperDeps> {
  const octokit = await createOctokit(config);
  const botIdentity = await getAppIdentity(config);
  return { octokit, botLogin: botIdentity.login, db, askEmitter, alertSink, reviewDomainDeps };
}

/**
 * Boot-time warning threshold for the sweeper cadence (mt#1898 PR #1154 R1).
 *
 * When `SWEEPER_INTERVAL_MS` resolves to less than this value, `startSweeper`
 * emits a structured warning naming the configured interval, the safe
 * threshold, and mt#1907 as the structural prerequisite. The threshold is the
 * floor of the "safe without an in-flight marker" band documented in mt#1898's
 * `## Findings §3`: below 5 min the sweeper-vs-webhook double-trigger race
 * rate climbs above ~30% per push.
 *
 * The warning does NOT block startup — operators can still opt into a tighter
 * cadence (e.g., during the mt#1897 OpenAI-timeout investigation window),
 * but the choice produces an operator-visible log line. This mirrors the
 * PR #1116 R1 cascade-defense convention for silent mis-targeting.
 */
const SWEEPER_LOW_INTERVAL_WARN_THRESHOLD_MS = 300_000;

/**
 * How often a sweep looks again at heads that another process is reviewing. One query each time.
 * Short, because after a restart these are the pull requests that have waited longest.
 */
const BLOCKED_RECHECK_MS = 15_000;

/**
 * Run a single sweep cycle.
 *
 * 1. Lists all open PRs.
 * 2. For each PR, checks whether minsky-reviewer[bot] has a non-dismissed
 *    review at HEAD SHA. Skips PRs whose tier routes to skip (Tier 1 or
 *    Tier 2 when tier2Enabled=false).
 * 3. Starts runReview for every missing PR at once (in-process, detached).
 * 4. Returns a SweepResult with cycle metrics.
 *
 * NOTE: This sweeper deliberately uses extractTierFromPRBody (body-only) instead
 * of resolveTier (MCP-aware). MCP lookups would add 1-3s per PR, ballooning
 * sweep duration on repos with many open PRs. The webhook handler is the
 * authoritative tier-resolution path; the sweeper is a body-marker safety net.
 * PRs without body markers default to Tier 2 routing here, which may be
 * skipped if tier2Enabled=false. If you need MCP-fail-closed parity, ensure
 * PR templates always include the tier marker.
 *
 * @param depsOverride Optional dependency override for tests. When provided,
 *   skips the createOctokit + getAppIdentity calls entirely.
 */
export async function runSweep(
  config: ReviewerConfig,
  sweeperConfig: SweeperConfig,
  depsOverride?: SweeperDeps,
  work?: ReviewDrain
): Promise<SweepResult> {
  const startedAt = new Date().toISOString();

  const deps = depsOverride ?? (await buildSweeperDeps(config));
  const { octokit, botLogin, db } = deps;

  // mt#4759: resolve the repo TARGET SET rather than a single pair. An
  // explicit SWEEPER_REPO_OWNER/SWEEPER_REPO_NAME override (either set)
  // takes precedence and short-circuits with no network call — this is what
  // keeps every existing single-repo test (and any real deployment that has
  // configured these vars) byte-identical to pre-mt#4759 behavior. Absent an
  // override, the set comes from the reviewer App's own installation
  // coverage, with a fail-safe fallback to the single legacy pair on error —
  // see sweeper-repo-targets.ts's module docblock.
  const explicitTarget: RepoTarget | null =
    sweeperConfig.ownerDefaulted && sweeperConfig.repoDefaulted
      ? null
      : { owner: sweeperConfig.owner, repo: sweeperConfig.repo };
  const getInstallationCoverage =
    deps.getInstallationCoverage ?? defaultGetInstallationCoverage(config);
  const resolution = await resolveRepoTargets({
    explicitTarget,
    fallbackTarget: { owner: sweeperConfig.owner, repo: sweeperConfig.repo },
    getInstallationCoverage,
    logPrefix: "sweeper",
  });
  const targets = resolution.targets;

  log.info("sweeper.cycle_start", {
    event: "sweeper.cycle_start",
    timestamp: startedAt,
    targets: targets.map((t) => `${t.owner}/${t.repo}`),
    repoTargetSource: resolution.source,
    botLogin,
  });

  // 0. Prune stale inflight markers (mt#1907 defense in depth).
  // Clears markers left by crashed runReview calls that never released.
  // When db is absent (tests or DB-less environments), skip gracefully.
  if (db !== undefined) {
    try {
      const pruned = await pruneStaleMarkers(db);
      if (pruned > 0) {
        log.info("sweeper.pruned_stale_markers", {
          event: "sweeper.pruned_stale_markers",
          count: pruned,
        });
      }
    } catch (pruneErr: unknown) {
      log.warn("sweeper.prune_stale_markers_failed", {
        event: "sweeper.prune_stale_markers_failed",
        ...extractPgErrorContext(pruneErr),
      });
    }
  }

  // 1. For each target repo, list open PRs and detect missing reviews,
  // respecting tier routing.
  let prsScanned = 0;
  const missing: MissingReviewPR[] = [];
  const approvalSweeps: Promise<void>[] = [];

  for (const { owner, repo } of targets) {
    const openPRs = await listOpenPRs(octokit, owner, repo);
    // mt#2717 (reviewer R1 NB): listOpenPRs is the cycle's first auth-bearing
    // GitHub call, so its success proves the App installation token authenticated.
    // Record the success HERE — at the precise auth-bearing call — rather than
    // after the whole cycle resolves, so a later internally-caught failure can't
    // reset the shared auth-health streak on a partial-failure cycle.
    githubAuthHealth.recordSuccess();
    prsScanned += openPRs.length;

    // Refresh approvals even for drafts and tier skips. Keep the bounded
    // GitHub requests off the model dispatch path and track them for drain.
    if (!work?.closed) {
      const refresh = reconcileSweptApprovals(
        octokit,
        config,
        owner,
        repo,
        openPRs,
        startedAt,
        deps.approvalLogger
      );
      approvalSweeps.push(work ? work.follow(refresh) : refresh);
    }

    for (const pr of openPRs) {
      // Skip draft PRs — mirrors the webhook handler's skip_draft policy.
      if (pr.draft) {
        log.info("skip_draft_sweeper", {
          event: "skip_draft_sweeper",
          pr: pr.number,
          owner,
          repo,
        });
        continue;
      }

      // Respect tier routing: skip PRs that decideRouting says to skip.
      // We use extractTierFromPRBody here (not the full resolveTier fallback
      // chain with MCP) because the sweeper is a lightweight background task —
      // it should not add per-PR MCP round-trips. PRs with no body marker get
      // the null tier → defaults to Tier 2 behavior. This matches the Sprint A
      // fail-open policy for sweeper context.
      const tier = extractTierFromPRBody(pr.body);
      const routing = decideRouting(tier, config.tier2Enabled);
      if (!routing.shouldReview) {
        continue;
      }

      const detected = await detectMissingReview(
        octokit,
        owner,
        repo,
        pr.number,
        pr.headSha,
        botLogin,
        pr.authorLogin
      );

      if (detected !== null) {
        missing.push(detected);
        log.warn("sweeper.missing_review", {
          event: "sweeper.missing_review",
          pr: detected.number,
          headSha: detected.headSha,
          reason: detected.reason,
          owner,
          repo,
        });
      }
    }
  }

  const started = await startMissingReviews(config, deps, missing, work);

  await Promise.all(approvalSweeps);
  const result: SweepResult = { startedAt, prsScanned, ...started };

  log.info("sweeper.cycle_end", {
    event: "sweeper.cycle_end",
    ...result,
    missingCount: result.missing.length,
  });

  return result;
}

/**
 * Start the review of every given head that nobody is reviewing, all at once.
 *
 * Resolves when the reviews have started. `blocked` are the heads that another process is
 * reviewing; asking again later is how they are picked up if that process ends without a result.
 */
async function startMissingReviews(
  config: ReviewerConfig,
  deps: SweeperDeps,
  missing: MissingReviewPR[],
  work?: ReviewDrain
): Promise<Pick<SweepResult, "missing" | "blocked" | "retriggeredCount">> {
  const { octokit, botLogin, runReviewFn, db, askEmitter, alertSink, reviewDomainDeps } = deps;
  const listOpenCircuitsFn = deps.listOpenCircuitsFn ?? listOpenCircuitsForPRs;
  const markCircuitAlertedFn = deps.markCircuitAlertedFn ?? markCircuitAlerted;
  const blocked: MissingReviewPR[] = [];

  // 2b. Leave out the heads that are being reviewed (mt#1907). A second review would only repeat
  // the first. If that review fails, a later sweep finds the head again.
  let filteredMissing = missing;
  if (db !== undefined && missing.length > 0) {
    try {
      const markerLookup = await listActiveMarkersForPRs(
        db,
        missing.map((m) => ({
          owner: m.owner,
          repo: m.repo,
          prNumber: m.number,
          headSha: m.headSha,
        }))
      );

      filteredMissing = missing.filter((m) => {
        const key = markerKey(m.owner, m.repo, m.number, m.headSha);
        const marker = markerLookup.get(key);
        if (marker !== undefined) {
          log.info("sweeper.skipped_inflight", {
            event: "sweeper.skipped_inflight",
            pr: m.number,
            headSha: m.headSha,
            acquired_by: marker.acquiredBy,
            delivery_id: marker.deliveryId,
            expires_at: marker.expiresAt.toISOString(),
            held_here: marker.heldHere,
          });
          if (!marker.heldHere) blocked.push(m);
          return false;
        }
        return true;
      });
    } catch (lookupErr: unknown) {
      log.warn("sweeper.marker_lookup_failed_proceeding", {
        event: "sweeper.marker_lookup_failed_proceeding",
        missing_count: missing.length,
        ...extractPgErrorContext(lookupErr),
      });
      // Fail-open: proceed with all missing PRs if lookup fails.
    }
  }

  // 2c. Circuit breaker (mt#2350): drop PRs whose (PR, head_sha) has an OPEN
  // circuit from a non-retryable submission failure. Retriggering them just
  // pays another OpenAI review cycle to 422 again on submit. Emit a one-shot
  // operator alert per open circuit. Fail-open: a lookup error leaves all PRs
  // eligible (prefer an extra retrigger over blocking the whole sweep).
  // The same circuit opens for a head whose reviews fail before there is anything to post
  // (`recordFailedReview`); `reportStoppedReview` tells the pull request and the operator.
  if (db !== undefined && filteredMissing.length > 0) {
    let openCircuits: Map<string, OpenCircuit>;
    try {
      openCircuits = await listOpenCircuitsFn(
        db,
        filteredMissing.map((m) => ({
          owner: m.owner,
          repo: m.repo,
          prNumber: m.number,
          headSha: m.headSha,
        }))
      );
    } catch (circuitErr: unknown) {
      openCircuits = new Map();
      log.warn("sweeper.circuit_lookup_failed_proceeding", {
        event: "sweeper.circuit_lookup_failed_proceeding",
        missing_count: filteredMissing.length,
        ...extractPgErrorContext(circuitErr),
      });
    }

    if (openCircuits.size > 0) {
      // NOTE: this is an explicit await-capable loop (not `.filter()`) because
      // the alert path must await the Ask-emit OUTCOME before deciding whether
      // to mark the circuit `alerted`. See the dedup discussion below.
      const keptMissing: MissingReviewPR[] = [];
      for (const m of filteredMissing) {
        const open = openCircuits.get(submissionFailureKey(m.owner, m.repo, m.number, m.headSha));
        if (open === undefined) {
          keptMissing.push(m);
          continue;
        }

        log.warn("sweeper.circuit_open_skip", {
          event: "sweeper.circuit_open_skip",
          pr: m.number,
          headSha: m.headSha,
          errorClass: open.errorClass,
          lastStatus: open.lastStatus,
          consecutiveCount: open.consecutiveCount,
        });

        if (isDiffTooLargeCircuit(open)) {
          await reportDiffTooLargeCircuit(deps, db, m, open);
          continue;
        }

        if (stoppedByFailedReviews(open)) {
          await reportStoppedReview(config, deps, db, m, open);
          continue;
        }

        // One-shot operator alert (mt#2350 SC-5). Two surfaces, both deduped
        // via the `alerted` column so we alert at most once per open circuit:
        //   1. The structured error-level log line (the original mt#1372
        //      operator-notify surface; rotated away by deploy-churn, mt#2345).
        //   2. (mt#2363 / mt#1596 Phase 1) An operator-routed
        //      `coordination.notify` Ask, so the failure surfaces on the live
        //      cockpit `AsksPage` instead of only as a log line nothing reads.
        //
        // Dedup discipline (reviewer R1): the Ask emit is fail-open, but we must
        // NOT mark the circuit `alerted` when the emit FAILED transiently —
        // doing so would permanently suppress surfacing once the substrate
        // recovers. So we gate `markCircuitAlertedFn` on the emit OUTCOME:
        //   - "created"/"skipped" → mark alerted (success, or permanently no
        //     substrate — retrying would only spam the log).
        //   - "failed" → do NOT mark; the next sweep cycle re-emits both the
        //     log line and the Ask attempt until one lands.
        // When no emitter is wired at all (tests / log-only), preserve mt#2350's
        // alert-once semantics by marking alerted unconditionally.
        if (!open.alerted) {
          log.error("sweeper.circuit_breaker_tripped", {
            event: "sweeper.circuit_breaker_tripped",
            message: `Reviewer review submission for PR #${m.number} @ ${m.headSha} keeps failing with a non-retryable error (${open.errorClass}, status ${open.lastStatus ?? "unknown"}) after ${open.consecutiveCount} attempts; the sweeper has stopped retriggering it. Operator action required — see mt#2350 / mt#1596.`,
            pr: m.number,
            headSha: m.headSha,
            errorClass: open.errorClass,
            lastStatus: open.lastStatus,
            consecutiveCount: open.consecutiveCount,
            crossReference: "mt#1596",
          });
          // mt#2364 / mt#1596 Phase 2: also push to the external off-cockpit
          // alert sink (Telegram / webhook) so the failure reaches the principal
          // after-hours. Fire-and-forget + fail-open (notify catches internally),
          // and deliberately NOT awaited / NOT gating dedup — the sink is
          // best-effort redundancy alongside the Phase-1 cockpit Ask, which
          // remains the source-of-truth surface that drives the `alerted` mark.
          // The `Promise.resolve(...).catch` is belt-and-suspenders: the
          // AlertSink contract says notify never throws, but a future/external
          // sink that violates it must not surface as an unhandled rejection.
          void Promise.resolve(
            alertSink?.notify(
              "error",
              `Reviewer circuit-breaker tripped — PR #${m.number}`,
              `Reviewer review submission for ${m.owner}/${m.repo} PR #${m.number} @ ${m.headSha} keeps failing with a non-retryable error (${open.errorClass}, status ${open.lastStatus ?? "unknown"}) after ${open.consecutiveCount} attempts; the sweeper has stopped retriggering it. Operator action required (mt#2350 / mt#1596).`
            )
          ).catch((sinkErr: unknown) => {
            log.warn("sweeper.alert_sink_unhandled", {
              event: "sweeper.alert_sink_unhandled",
              pr: m.number,
              headSha: m.headSha,
              error: getLoggableErrorSummary(sinkErr),
            });
          });
          const emitOutcome = askEmitter
            ? await askEmitter.emitCircuitBreakerAlert({
                owner: m.owner,
                repo: m.repo,
                prNumber: m.number,
                headSha: m.headSha,
                errorClass: open.errorClass,
                lastStatus: open.lastStatus,
                consecutiveCount: open.consecutiveCount,
                circuitId: open.id,
              })
            : "skipped";
          if (emitOutcome !== "failed") {
            await markCircuitAlertedFn(db, open.id);
          }
        }

        // PR dropped from the retrigger set (its circuit is open).
      }
      filteredMissing = keptMissing;
    }
  }

  if (work && !work.startsReviews)
    return { missing: filteredMissing, blocked, retriggeredCount: 0 };

  if (filteredMissing.length > 0) {
    log.warn("sweeper.primary_webhook_failing", {
      event: "sweeper.primary_webhook_failing",
      message: `${filteredMissing.length} PR(s) are missing a minsky-reviewer review — the primary webhook path may be failing.`,
      missingPrNumbers: filteredMissing.map((m) => m.number),
    });
  }

  // 3. Start the rest, each after a last look at its pull request. The list of missing reviews is
  // some seconds old by now, and a review that finished meanwhile has also removed its marker.
  const starts = await Promise.all(
    filteredMissing.map(async (pr) => {
      const settled = await whySettled(octokit, botLogin, config.githubTimeoutMs, pr);
      if (settled !== null) {
        log.info("sweeper.skipped_settled", {
          event: "sweeper.skipped_settled",
          pr: pr.number,
          headSha: pr.headSha,
          reason: settled,
        });
        return false;
      }
      // The scan can outlast admission. What is left goes to the next process.
      if (work && !work.startsReviews) return false;

      const dispatch = () =>
        retriggerViaRunReview(config, pr.owner, pr.repo, pr, runReviewFn, db, reviewDomainDeps, {
          octokit,
          botLogin,
          writeStatusComment: deps.writeStatusComment,
          publishTerminalCheckRun: deps.publishTerminalCheckRun,
        });
      // Not awaited. It reports its own errors and never throws.
      void (work ? work.review(dispatch) : dispatch());
      return true;
    })
  );

  return {
    missing: filteredMissing,
    blocked,
    retriggeredCount: starts.filter(Boolean).length,
  };
}

/**
 * Report a head whose diff was confirmed too large for GitHub to serve (mt#4955).
 *
 * Uses the existing circuit-breaker Ask emitter and `alerted` guard, without
 * posting the separate generic review-stopped comment (the status comment already
 * surfaces the skipped-for-size notice).
 */
async function reportDiffTooLargeCircuit(
  deps: SweeperDeps,
  db: ReviewerDb,
  pr: MissingReviewPR,
  open: OpenCircuit
): Promise<void> {
  if (open.alerted) return;

  const alert = {
    owner: pr.owner,
    repo: pr.repo,
    prNumber: pr.number,
    headSha: pr.headSha,
    errorClass: open.errorClass,
    lastStatus: open.lastStatus,
    lastMessage: open.lastMessage,
    consecutiveCount: open.consecutiveCount,
    circuitId: open.id,
  };
  const emitOutcome = deps.askEmitter
    ? await deps.askEmitter.emitCircuitBreakerAlert(alert)
    : "skipped";
  if (emitOutcome === "failed") return;
  await (deps.markCircuitAlertedFn ?? markCircuitAlerted)(db, open.id);

  const { title, question } = circuitBreakerAskText(alert);
  log.error("sweeper.circuit_breaker_tripped", {
    event: "sweeper.circuit_breaker_tripped",
    message: question,
    owner: pr.owner,
    repo: pr.repo,
    pr: pr.number,
    headSha: pr.headSha,
    errorClass: open.errorClass,
    lastStatus: open.lastStatus,
    consecutiveCount: open.consecutiveCount,
  });
  void Promise.resolve(deps.alertSink?.notify("error", title, question)).catch(
    (sinkErr: unknown) => {
      log.warn("sweeper.alert_sink_unhandled", {
        event: "sweeper.alert_sink_unhandled",
        pr: pr.number,
        headSha: pr.headSha,
        error: getLoggableErrorSummary(sinkErr),
      });
    }
  );
}

/**
 * Say that a head is given up: one comment on the pull request, one ask to the operator and one
 * log line.
 *
 * The two reports do not wait for each other. `alerted` in the row remembers the ask. The comment
 * is looked for on GitHub in every sweep, by a marker that names the commit, and written when it
 * is not there, so one that failed is made up for later, also by another process.
 */
async function reportStoppedReview(
  config: ReviewerConfig,
  deps: SweeperDeps,
  db: ReviewerDb,
  pr: MissingReviewPR,
  open: OpenCircuit
): Promise<void> {
  const { owner, repo, number: prNumber, headSha } = pr;
  const { octokit, botLogin } = deps;
  const timeoutMs = config.githubTimeoutMs;
  try {
    const told = await findBotStatusComment(
      octokit,
      owner,
      repo,
      prNumber,
      botLogin,
      timeoutMs,
      reviewStoppedHeadMarker(headSha)
    );
    if (told === null) {
      await upsertStatusComment(
        octokit,
        owner,
        repo,
        prNumber,
        buildReviewStoppedNote(headSha, open.consecutiveCount, open.errorClass),
        botLogin,
        timeoutMs,
        REVIEW_STOPPED_MARKER
      );
    }
  } catch (err: unknown) {
    log.warn("sweeper.review_stopped_comment_failed", {
      event: "sweeper.review_stopped_comment_failed",
      owner,
      repo,
      pr: prNumber,
      headSha,
      error: getLoggableErrorSummary(err),
    });
  }
  if (open.alerted) return;

  const alert = {
    owner,
    repo,
    prNumber,
    headSha,
    errorClass: open.errorClass,
    lastStatus: open.lastStatus,
    lastMessage: open.lastMessage,
    consecutiveCount: open.consecutiveCount,
    circuitId: open.id,
  };
  // "failed" is a passing fault of the ask store: leave the head unreported and try again.
  if ((await deps.askEmitter?.emitCircuitBreakerAlert(alert)) === "failed") return;
  await (deps.markCircuitAlertedFn ?? markCircuitAlerted)(db, open.id);

  log.error("sweeper.review_given_up", {
    event: "sweeper.review_given_up",
    owner,
    repo,
    pr: prNumber,
    headSha,
    tries: open.consecutiveCount,
    lastFailureClass: open.errorClass,
    lastFailure: open.lastMessage,
  });
  // Not awaited, as for a refused posting: the sink is an extra channel beside the ask.
  const { title, question } = circuitBreakerAskText(alert);
  void Promise.resolve(deps.alertSink?.notify("error", title, question)).catch(
    (sinkErr: unknown) => {
      log.warn("sweeper.alert_sink_unhandled", {
        event: "sweeper.alert_sink_unhandled",
        pr: prNumber,
        headSha,
        error: getLoggableErrorSummary(sinkErr),
      });
    }
  );
}

/**
 * Why a head that was missing a review needs none any more, or null when it still does. A failed
 * lookup is null too: one review too many is better than none.
 */
async function whySettled(
  octokit: Octokit,
  botLogin: string,
  timeoutMs: number,
  pr: MissingReviewPR
): Promise<string | null> {
  try {
    return await withTimeout("sweeper.lookup", timeoutMs, async (signal) => {
      const coordinates = { owner: pr.owner, repo: pr.repo, pull_number: pr.number };
      const state = await readPullRequestState(octokit, coordinates, signal);
      const stale = staleReviewReason(state, pr.headSha);
      if (stale) return stale;
      // The same rule as the scan.
      const missing = await detectMissingReview(
        octokit,
        pr.owner,
        pr.repo,
        pr.number,
        pr.headSha,
        botLogin,
        pr.authorLogin,
        signal
      );
      return missing ? null : "already_reviewed";
    });
  } catch (err: unknown) {
    log.warn("sweeper.lookup_failed_proceeding", {
      event: "sweeper.lookup_failed_proceeding",
      pr: pr.number,
      error: getLoggableErrorSummary(err),
    });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Scheduler (in-process setInterval)
// ---------------------------------------------------------------------------

/**
 * Start the sweeper on an in-process interval.
 *
 * Chosen over a Railway cron entry-point for simplicity: no second Railway
 * service to provision and the sweeper shares the same config the server
 * already has. The interval is configurable via SWEEPER_INTERVAL_MS (default
 * 10 min). Opt-in via SWEEPER_ENABLED=true (disabled by default).
 *
 * mt#2660: a boot catch-up cycle now runs immediately at call time (before
 * the first `setInterval` tick), gated by `sweeperConfig.bootCatchupEnabled`.
 * Prior to mt#2660 the first sweep ran only after one full interval had
 * elapsed, which left an unbounded miss window under closely-spaced
 * redeploys (see module-header "Boot catch-up sweep" for the diagnosis).
 * `startSweeper` is called from `server.ts` AFTER migrations have applied and
 * the domain-container boot ATTEMPT has resolved (success OR graceful
 * degradation — `domainServices` may be `undefined`, see `hasContainer` in
 * the boot catch-up block below), so the immediate cycle does not block or
 * compete with service startup either way.
 *
 * A reentrancy guard (isSweeping) prevents overlapping sweeps if a cycle
 * takes longer than the interval (e.g., during a slow LLM round), and also
 * prevents the boot catch-up cycle from racing the first periodic tick.
 *
 * Returns the timer handle so callers can clear it in tests.
 */
export function startSweeper(
  config: ReviewerConfig,
  sweeperConfig: SweeperConfig,
  db?: ReviewerDb,
  // mt#4998: widened from `container?: AppContainerInterface`. The sweeper
  // needs more than the container — a retriggered review must resolve its tier
  // and bound-task spec, which takes `taskService` / `persistenceProvider` /
  // the three short-id lookups. Passing the whole `DomainServices` keeps the
  // container available for the Ask emitter below AND lets
  // `buildReviewDomainDeps` assemble the review's context from one source.
  domainServices?: DomainServices,
  // mt#2451: when the caller (server start) passes a pre-built sink, reuse that
  // single instance (shared with the /alert-test route). When omitted (existing
  // test callers), build one from env — preserving prior behavior.
  providedAlertSink?: AlertSink | null,
  // mt#2660: test seam only — production callers never pass this. When
  // provided, both the boot catch-up cycle and every periodic tick reuse this
  // SweeperDeps instead of calling buildSweeperDeps (which performs real
  // Octokit/App-identity network calls). Lets tests exercise the boot
  // catch-up behavior hermetically, mirroring runSweep's depsOverride.
  depsOverride?: SweeperDeps,
  work?: ReviewDrain,
  blockedRecheckMs: number = BLOCKED_RECHECK_MS
): ReturnType<typeof setInterval> | null {
  if (!sweeperConfig.enabled) {
    log.info("sweeper.disabled", {
      event: "sweeper.disabled",
      message: "Sweeper is disabled (SWEEPER_ENABLED=false).",
    });
    return null;
  }

  log.info("sweeper.started", {
    event: "sweeper.started",
    intervalMs: sweeperConfig.intervalMs,
    owner: sweeperConfig.owner,
    repo: sweeperConfig.repo,
    ownerDefaulted: sweeperConfig.ownerDefaulted,
    repoDefaulted: sweeperConfig.repoDefaulted,
  });

  // PR #1116 R1 cascade-defense: when owner/repo were silently defaulted,
  // emit a structured warning at boot. In non-Minsky deployments this would
  // otherwise silently target edobry/minsky and never produce a high-signal
  // log line. Mirrors merge-state-sweeper.ts.
  if (sweeperConfig.ownerDefaulted || sweeperConfig.repoDefaulted) {
    log.warn("sweeper.using_default_repo_coordinates", {
      event: "sweeper.using_default_repo_coordinates",
      owner: sweeperConfig.owner,
      repo: sweeperConfig.repo,
      ownerDefaulted: sweeperConfig.ownerDefaulted,
      repoDefaulted: sweeperConfig.repoDefaulted,
      message:
        "missed-review sweeper is using default repo coordinates. " +
        "Set SWEEPER_REPO_OWNER and SWEEPER_REPO_NAME explicitly in non-Minsky deployments " +
        "to avoid silently sweeping the wrong repository.",
    });
  }

  // mt#1898 PR #1154 R1 cascade-defense: warn when the configured cadence is
  // below the "safe without an in-flight marker" threshold. Below ~5 min the
  // sweeper-vs-webhook double-trigger race rate climbs above ~30% per push
  // (mt#1898 `## Findings §3`); the cost is silent (wasted OpenAI cycles +
  // duplicate review comments on PRs). The warning makes the choice
  // operator-visible at boot. Non-blocking by design — operators may want a
  // tighter cadence during the mt#1897 (OpenAI timeout) investigation window.
  if (sweeperConfig.intervalMs < SWEEPER_LOW_INTERVAL_WARN_THRESHOLD_MS) {
    log.warn("sweeper.low_interval_warning", {
      event: "sweeper.low_interval_warning",
      intervalMs: sweeperConfig.intervalMs,
      safeThresholdMs: SWEEPER_LOW_INTERVAL_WARN_THRESHOLD_MS,
      message:
        `SWEEPER_INTERVAL_MS=${sweeperConfig.intervalMs} is below the ` +
        `${SWEEPER_LOW_INTERVAL_WARN_THRESHOLD_MS} ms (5 min) safe threshold. ` +
        "Below this threshold the sweeper-vs-webhook double-trigger race " +
        "(no in-flight marker; see mt#1898 `## Findings §4`) fires on a " +
        "significant fraction of pushes, paying an OpenAI cycle AND a " +
        "duplicate review comment per race. Land mt#1907 (in-flight " +
        "marker) before tuning the cadence below this threshold.",
    });
  }

  let isSweeping = false;

  // mt#2363 / mt#1596 Phase 1: build the Ask emitter from the booted domain
  // container (the mt#2121 direct-domain-import path). When no container is
  // wired (DB-less / degraded boot), the emitter's repo provider returns null
  // and the sweeper falls back to log-only behavior.
  const askEmitter = new DomainAskEmitter(makeContainerAskRepoProvider(domainServices?.container));

  // mt#4998: the review's domain context, assembled once and reused across
  // sweep cycles. `{}` when no container booted — the sweeper still runs, and
  // `retriggerViaRunReview` emits `sweeper.retrigger_degraded_context` naming
  // what is missing rather than posting a quietly weaker review.
  const reviewDomainDeps = buildReviewDomainDeps(domainServices);

  // mt#2364 / mt#1596 Phase 2: the external off-cockpit alert sink. Opt-in
  // (ALERT_SINK_TYPE); null when unset/off, in which case the sweeper falls back
  // to log + the Phase-1 cockpit Ask only. mt#2451: reuse the shared instance
  // passed from server start; build from env only when not provided (test path).
  const alertSink =
    providedAlertSink !== undefined ? providedAlertSink : buildAlertSink(loadAlertSinkConfig());

  // Cache a deps promise so we build octokit + botLogin once and reuse across
  // sweep cycles. The db is forwarded so runSweep can use the inflight marker.
  // mt#2660: depsOverride (test seam) pre-seeds the cache so the boot
  // catch-up cycle below never calls the real buildSweeperDeps.
  let cachedDeps: Promise<SweeperDeps> | null = depsOverride ? Promise.resolve(depsOverride) : null;

  /**
   * Pick up the reviews of another process if it ends without finishing them. That process can be
   * an old one that is shutting down, so waiting for the next sweep would cost up to ten minutes.
   *
   * While the markers cannot be read, nothing is started: that these heads were being reviewed is
   * the last thing known about them.
   */
  let blockedTimer: ReturnType<typeof setTimeout> | undefined;
  const watchBlocked = (deps: SweeperDeps, blocked: MissingReviewPR[]): void => {
    clearTimeout(blockedTimer);
    const { db } = deps;
    if (blocked.length === 0 || db === undefined) return;
    const recheck = async (): Promise<MissingReviewPR[]> => {
      const held = await listActiveMarkersForPRs(
        db,
        blocked.map((m) => ({ ...m, prNumber: m.number }))
      );
      const isHeld = (m: MissingReviewPR) =>
        held.has(markerKey(m.owner, m.repo, m.number, m.headSha));
      const freed = blocked.filter((m) => !isHeld(m));
      if (freed.length === 0) return blocked;
      const again = await startMissingReviews(config, deps, freed, work);
      return [...blocked.filter(isHeld), ...again.blocked];
    };
    blockedTimer = setTimeout(() => {
      if (work && !work.startsReviews) return;
      recheck().then(
        (still) => watchBlocked(deps, still),
        (err: unknown) => {
          log.warn("sweeper.blocked_recheck_failed", {
            event: "sweeper.blocked_recheck_failed",
            error: getLoggableErrorSummary(err),
          });
          watchBlocked(deps, blocked);
        }
      );
    }, blockedRecheckMs);
    blockedTimer.unref?.();
  };

  /**
   * Run one sweep cycle, guarded by the reentrancy flag. Shared by both the
   * boot catch-up call (mt#2660) and every periodic `setInterval` tick, so
   * the two paths cannot race each other or double-sweep.
   */
  const runCycle = (): void => {
    if (work?.closed) return;
    if (isSweeping) {
      // info, not warn (reviewer R1, mt#2660): reentrancy is the guard
      // WORKING as designed — a prior cycle (often the mt#2660 boot catch-up
      // cycle itself, when a slow first cycle overlaps the next periodic
      // tick) is still in flight, so this tick no-ops rather than
      // double-sweeping. That's expected, benign behavior, not an anomaly —
      // warn-level noise here would false-positive any log-level-based
      // alerting that treats "warn" as "investigate this."
      log.info("sweeper.skip_reentrant", {
        event: "sweeper.skip_reentrant",
        message: "Previous sweep still in progress; skipping this interval tick.",
      });
      return;
    }
    isSweeping = true;
    // Lazily build deps on first cycle; reuse on subsequent cycles.
    if (cachedDeps === null) {
      cachedDeps = buildSweeperDeps(config, db, askEmitter, alertSink, reviewDomainDeps);
    }
    cachedDeps
      .then(async (deps) => {
        const { blocked } = await runSweep(config, sweeperConfig, deps, work);
        watchBlocked(deps, blocked);
      })
      .catch((err) => {
        log.error("sweeper.cycle_error", {
          event: "sweeper.cycle_error",
          ...extractPgErrorContext(err),
        });
        // mt#2717: feed the shared auth-health tracker. Only auth-class errors
        // (401 / "Bad credentials" / "unauthorized") move its counter, so a
        // PG/network cycle error here is ignored; a sustained credential failure
        // trips the distinct `reviewer.auth_health_failing` alert. The success
        // side is recorded inside runSweep at the listOpenPRs call (the precise
        // auth-bearing success point), not here.
        githubAuthHealth.recordFailure("sweeper", err);
        // Clear cached deps on error so next cycle retries building them.
        // Never clear a test-injected depsOverride — it has no "rebuild"
        // path and clearing would make the next tick call the real
        // buildSweeperDeps in tests that only provided a fake.
        if (!depsOverride) {
          cachedDeps = null;
        }
      })
      .finally(() => {
        isSweeping = false;
      });
  };

  // mt#2660: boot catch-up sweep. Run one cycle immediately (not waiting for
  // the first setInterval tick) so a redeploy that happens to land while a
  // PR is unreviewed self-heals right away, instead of depending on this
  // process surviving uninterrupted for a full intervalMs. See module-header
  // "Boot catch-up sweep" for the full diagnosis (mt#2660 / PR #1812).
  if (sweeperConfig.bootCatchupEnabled) {
    // Reviewer R1 (mt#2660): the boot catch-up cycle is the FIRST sweep to
    // run after a redeploy — the earliest possible point to surface a
    // degraded-boot signal for circuit-breaker alerting, rather than waiting
    // for an actual circuit trip to discover it. Both `container` (domain
    // container, mt#2450) and `alertSink` (mt#2364/mt#2451) can be absent on
    // a degraded boot; when absent, the circuit-breaker's Ask-emit and
    // external-alert paths silently no-op (see `sweeper.circuit_breaker_tripped`
    // above). Per the mt#2464/mt#2465 convention, this degraded status MUST be
    // templated into the rendered message text, not left as a JSON-only
    // attribute (Railway's log surface displays/searches only the rendered
    // message line — an attribute-only signal is invisible there).
    const hasContainer = domainServices !== undefined;
    const hasAlertSink = alertSink !== null;
    const degradedParts: string[] = [];
    if (!hasContainer) {
      degradedParts.push("no domain container — circuit-breaker Asks will not fire");
    }
    if (!hasAlertSink) {
      degradedParts.push(
        "no external alert sink — circuit-breaker off-cockpit alerts will not fire"
      );
    }
    const degradedSuffix =
      degradedParts.length > 0 ? ` DEGRADED: ${degradedParts.join("; ")}.` : "";

    log.info("sweeper.boot_catchup_start", {
      event: "sweeper.boot_catchup_start",
      message:
        "Running an immediate sweep cycle at boot to catch reviews missed " +
        `during this process's own redeploy window.${degradedSuffix}`,
      hasContainer,
      hasAlertSink,
    });
    runCycle();
  } else {
    // mt#2660 / reviewer R1: without this line, an operator scanning Railway
    // logs after a redeploy sees no `sweeper.boot_catchup_start` and has no
    // way to distinguish "boot catch-up is intentionally disabled" from
    // "something is silently broken". Only reachable when the sweeper itself
    // is enabled (the `sweeperConfig.enabled` false path returns earlier,
    // above, with its own `sweeper.disabled` line).
    log.info("sweeper.boot_catchup_skipped", {
      event: "sweeper.boot_catchup_skipped",
      message:
        "Boot catch-up sweep is disabled (SWEEPER_BOOT_CATCHUP_ENABLED=false) — " +
        "this boot will not self-heal a redeploy-window webhook miss until the " +
        "next periodic sweep tick.",
    });
  }

  const handle = setInterval(runCycle, sweeperConfig.intervalMs);

  return handle;
}
