/**
 * minsky-reviewer webhook server.
 *
 * Stateless HTTP service. Receives GitHub webhooks, verifies signatures,
 * dispatches to the review worker, posts results back to GitHub.
 *
 * Deploys to Railway (or any Node-compatible target). See DEPLOY.md.
 */

// MUST be the first import (mt#2450): tsyringe (used by the domain container,
// mt#2121) requires the reflect-metadata polyfill before any decorated class
// loads. Without this, bootDomainContainer() throws at every production boot
// and the service silently degrades (no pr-watch scheduler, no merge-state
// sweeper, no tier resolution, no circuit-breaker→Ask path) behind a single
// warn-level log line — the mt#1596 "logging ≠ surfacing" failure class.
import "reflect-metadata";
import { Webhooks } from "@octokit/webhooks";
import type { ReviewerConfig } from "./config";
import { sharedSubscriptionTokenSource } from "./openai-subscription-auth";
import { exclusiveSubscription, ownSubscription, requireStoredGrant } from "./subscription-owner";
import { claudeSignIn } from "./claude-sign-in";
import { loadConfig, parsePositiveIntEnv } from "./config";
import { log } from "./logger";
import { reconcileApprovalCheck } from "./approval-check";
import { withTimeout } from "./with-timeout";
import type { ReviewResult } from "./review-worker";
import { ReviewDrain } from "./review-drain";
import { runReview } from "./review-worker";
import { loadSweeperConfig, startSweeper } from "./sweeper";
import { buildAlertSink, loadAlertSinkConfig, type AlertSink } from "./alert-sink";
import {
  configureGithubAuthHealthAlertSink,
  configureGithubAuthHealthAskEmitter,
} from "./auth-health";
import { loadPrWatchSchedulerConfig, startPrWatchScheduler } from "./pr-watch-scheduler";
import {
  loadAsksReconcileSchedulerConfig,
  startAsksReconcileScheduler,
} from "./asks-reconcile-scheduler";
import {
  loadFindingsAggregationConfig,
  startFindingsAggregationScheduler,
} from "./findings-aggregation";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { runAtMergeStateSync, type AtMergeSyncDeps } from "./at-merge-sync";
import { captureRuntimeIdentity, readGitHead } from "./runtime-identity";
import { reportAiRoutes } from "./ai-routes-report";
import { StalenessExit, exitForRestart } from "./staleness-exit";
import type { RestartWait } from "@minsky/domain/deployment/reported-runtime";
import { declareDatabaseService } from "@minsky/domain/configuration/local-cli-selection";
import { loadMergeStateSweeperConfig, startMergeStateSweeper } from "./merge-state-sweeper";
import { loadAdoptionSweeperConfig, startAdoptionSweeper } from "./adoption-sweeper";
import { loadTimeoutRegimeWatchConfig, startTimeoutRegimeWatch } from "./timeout-regime-watch";
import { createMigrationDb, getDb, type ReviewerDb } from "./db/client";
import {
  REVIEWER_MIGRATIONS_ENV_VAR,
  parseMigrationsMode,
  prepareReviewerDatabase,
} from "./db/migrate";
import {
  HELD_REQUEST_ACTION,
  READY_FOR_REVIEW,
  REVIEW_TRIGGER_ACTIONS,
  readPullRequestState,
  staleReviewReason,
  type PullRequestLookup,
  type PullRequestState,
  recoverPendingReviews,
  loadBootRecoveryConfig,
  createGithubPullRequestLookup,
  isNotFoundError,
  retryPullRequestRead,
  PR_READ_RETRY_BASE_MS,
} from "./boot-recovery";
import { UnavailableDiffError } from "./diff-reconstruction";
import { updateSizeSkippedNoticeFromConfig } from "./diff-too-large-notice";
import {
  bootDomainContainer,
  buildReviewDomainDeps,
  type DomainServices,
} from "./domain-container";
import {
  recordWebhookReceipt,
  updateOutcome,
  pruneOldRows,
  extractPersistedHeaders,
} from "./webhook-events";
import type { WebhookOutcome } from "./db/schemas/webhook-events-schema";
import { sleep } from "@minsky/shared/sleep";
import { recordReviewFailure } from "./failure-alert";
import { DomainAskEmitter, makeContainerAskRepoProvider, type AskEmitter } from "./ask-emitter";
import { publishCheckRun } from "./check-run-publisher";
import {
  createOctokit,
  getAppIdentity,
  fetchPriorReviews,
  fetchReviewThreads,
  resolveThread,
  dismissReview,
} from "./github-client";
import {
  upsertStatusComment,
  buildPendingBody,
  buildInProgressBody,
  buildCompletedBody,
  buildErrorBody,
  buildThrownFailure,
  buildSkippedBody,
  buildResolvedBody,
} from "./status-comment";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

interface PullRequestPayload {
  pull_request: {
    number: number;
    user: { login: string };
    draft: boolean;
    head: { sha: string };
  };
  repository: { owner: { login: string }; name: string };
}

/**
 * Payload shape for pull_request.closed events.
 * The @octokit/webhooks library validates the signature before dispatching;
 * the `merged` and `merge_commit_sha` fields come from GitHub's documented PR event shape.
 * Runtime type guard (isMergedClosedPayload) is applied before acting.
 */
interface PullRequestClosedPayload {
  action: "closed";
  pull_request: {
    number: number;
    merged: boolean;
    merge_commit_sha: string | null;
    merged_at: string | null;
    user: { login: string };
    head: { ref: string; sha: string };
    base: { ref: string };
  };
  repository: { owner: { login: string }; name: string };
}

function isWebhookObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isGitHubId(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Keep ambiguous deliveries for investigation, including an explicit null PR marker. */
function isOrdinaryIssueComment(payload: Record<string, unknown>): boolean {
  const { issue, comment, repository, action } = payload;
  if (action !== "created" && action !== "edited" && action !== "deleted") return false;
  if (!isWebhookObject(issue) || "pull_request" in issue || !isWebhookObject(comment)) return false;
  if (!isWebhookObject(repository) || !isWebhookObject(repository.owner)) return false;

  return (
    typeof repository.owner.login === "string" &&
    repository.owner.login.trim().length > 0 &&
    typeof repository.name === "string" &&
    repository.name.trim().length > 0 &&
    isGitHubId(issue.id) &&
    isGitHubId(issue.number) &&
    isGitHubId(comment.id) &&
    typeof comment.body === "string" &&
    comment.body.trim().length > 0
  );
}

/**
 * Recognized /review command pattern. The ENTIRE first line of the comment
 * (trimmed) must be exactly `/review` — no surrounding text. This matches
 * acceptance test #3: "Comment `some text /review more text` → no action."
 * Multi-line comments are supported: only the first line is checked.
 */
const REVIEW_COMMAND_RE = /^\s*\/review\s*$/;

/**
 * Recognized /resolve command pattern (mt#2173). Same shape as /review —
 * the entire first line must be exactly `/resolve`.
 */
const RESOLVE_COMMAND_RE = /^\s*\/resolve\s*$/;

/** Author associations that are allowed to trigger /review. */
const ALLOWED_ASSOCIATIONS = new Set(["COLLABORATOR", "MEMBER", "OWNER"]);

/**
 * Default SIGTERM drain window (mt#2799 Layer 1).
 *
 * Deliberately kept BELOW the Railway `drainingSeconds` configured in
 * services/reviewer/railway.json's `deploy` block (and the redundant
 * `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` service variable in infra/index.ts —
 * see that file's comment for why both exist) so the process voluntarily
 * exits before Railway's SIGKILL fires. 280s leaves a 20s margin below the
 * 300s Railway setting; both cover a typical review's ~60-90s latency with
 * ample headroom. Configurable via REVIEWER_DRAIN_TIMEOUT_MS.
 */
const DEFAULT_DRAIN_TIMEOUT_MS = 280_000;
/** How often a stop looks whether the running reviews have ended. */
const STOP_POLL_MS = 100;
const BODY_TIMEOUT_MS = 10_000;
const rejecting = () => new Response("service draining", { status: 503 });

async function readRequestBody(request: Request): Promise<string | Response> {
  try {
    return await withTimeout("reviewer.body", BODY_TIMEOUT_MS, () => request.text());
  } catch {
    return new Response("request body unavailable", { status: 408 });
  }
}

/**
 * Type guard: payload is a closed+merged PR event.
 *
 * Narrowing target is just `PullRequestClosedPayload` (without an extra
 * `pull_request: { merged: true }` literal-narrowing intersection) because
 * intersecting our local subset shape with the @octokit-provided event type
 * caused TypeScript to collapse the result to `never` under the stricter
 * services/reviewer tsconfig (PR #1010 R3).
 */
function isMergedClosedPayload(payload: unknown): payload is PullRequestClosedPayload {
  if (typeof payload !== "object" || payload === null) return false;
  const p = payload as Record<string, unknown>;
  if (p["action"] !== "closed") return false;
  const pr = p["pull_request"] as Record<string, unknown> | undefined;
  if (!pr) return false;
  return pr["merged"] === true;
}

/** Extract a Minsky task ID from a GitHub head branch name (e.g. "task/mt-1614" → "mt#1614"). */
export function extractTaskIdFromBranch(headRef: string): string | null {
  // Matches: task/mt-1614, task/mt-123-fixups, task/mt-1234/cleanup, task/mt-99_v2.
  // The numeric ID is captured from the start; any [-/_.] separator + suffix is
  // accepted (PR #1010 R1 NB: relax from `^task/mt-(\d+)$`).
  const match = /^task\/mt-(\d+)(?:[-/_.].*)?$/.exec(headRef);
  if (match) {
    return `mt#${match[1]}`;
  }
  return null;
}

/** Dependency-injectable runReview signature for testing. */
export type RunReviewFn = (
  config: ReviewerConfig,
  owner: string,
  repo: string,
  prNumber: number,
  prAuthorLogin: string,
  deliveryId?: string,
  headSha?: string,
  deps?: import("./review-worker").RunReviewDeps
) => Promise<ReviewResult>;

/**
 * Core application factory. Returns the Bun server handle and a
 * gracefulShutdown function bound to that server instance.
 *
 * Accepts an optional `runReviewFn` override for testing — production always
 * uses the real `runReview` from review-worker.ts.
 *
 * Accepts an optional `db` handle for convergence metric persistence.
 * When provided, each review write is attempted; errors are swallowed.
 * When absent (test environments), metric persistence is skipped.
 *
 * Exported for testability; the module-level startup below calls this with
 * the real config and the real runReview.
 */
/**
 * A terminal outcome that must set a check-run conclusion (mt#4271).
 *
 * Two kinds, one shape: a review that THREW (mt#4881) and a review that was
 * DECLINED. Both reach GitHub through the same call, because both had the same
 * defect — no conclusion published, so `reviewerCheckRunState` read `absent`,
 * the signature of reviewer silence and a documented bypass condition.
 */
export interface TerminalCheckRunPublication {
  kind: "skip" | "failure";
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  /** The skip reason, or the failure summary — whichever `kind` names. */
  detail: string;
}

/**
 * Test seam for terminal check-run publication (mt#4271, PR #3563 R1).
 *
 * The wiring — "does the skip branch actually publish?" — is the half that
 * matters and the half unit tests on the payload builder cannot reach: a
 * publisher that is never called produces exactly the `absent` state this
 * change exists to end, with every payload test still green. It has to be
 * injected ABOVE `createOctokit`, not below: the real path mints an App
 * installation token, which no test holds, so a seam placed after that call is
 * unreachable and would verify nothing.
 */
export type TerminalCheckRunPublisher = (p: TerminalCheckRunPublication) => Promise<void>;

/**
 * Captured once at module load, which is process start (or a hot reload, which
 * loads new code and so should re-capture). A later `git pull` in the checkout
 * must not change what /health reports, because the running code is unchanged.
 */
const CHECKOUT_COMMIT = readGitHead(import.meta.dir);
const RUNTIME_IDENTITY = captureRuntimeIdentity({ readHead: () => CHECKOUT_COMMIT });

export function createApp(
  cfg: ReviewerConfig,
  runReviewFn: RunReviewFn = runReview,
  db?: ReviewerDb,
  domainServices?: DomainServices,
  // mt#2451: the external alert sink, shared with the sweeper (single instance
  // built once at server start). When omitted (tests / standalone createApp),
  // the /alert-test route builds one from env via loadAlertSinkConfig().
  alertSink?: AlertSink | null,
  // mt#4271: injected only by tests; production leaves it undefined and the
  // real Octokit + publishCheckRun path runs.
  terminalCheckRunPublisher?: TerminalCheckRunPublisher,
  lookupReadiness: (owner: string, repo: string, prNumber: number) => Promise<PullRequestState> = (
    owner,
    repo,
    prNumber
  ) =>
    withTimeout("reviewer.readiness", cfg.githubTimeoutMs, async (signal) =>
      readPullRequestState(await createOctokit(cfg), { owner, repo, pull_number: prNumber }, signal)
    ),
  // mt#2842: injected only by tests. Production leaves it undefined and the
  // at-merge handler builds its deps from `domainServices`.
  atMergeSyncDeps?: AtMergeSyncDeps,
  drainTimeoutMs = parsePositiveIntEnv("REVIEWER_DRAIN_TIMEOUT_MS", DEFAULT_DRAIN_TIMEOUT_MS),
  reconcileCheck = reconcileApprovalCheck,
  // The longest this process may take to exit after SIGTERM (mt#5914). Whoever sends the signal
  // decides that, so there is no wait before the drain unless the setting says so.
  stopLimitMs = parsePositiveIntEnv("REVIEWER_STOP_LIMIT_SECONDS", 0) * 1000 || drainTimeoutMs,
  // Injected only by tests: the GitHub client of `/retrigger` and of the comment commands.
  retriggerOctokit: typeof createOctokit = createOctokit,
  // Injected only by tests: the first pause before a failed read for `/review` is tried again.
  prReadRetryBaseMs = PR_READ_RETRY_BASE_MS,
  {
    skipLogger = log,
    writeStatusComment,
    lookupPullRequest,
  }: {
    skipLogger?: Pick<typeof log, "info">;
    writeStatusComment?: (owner: string, repo: string, pr: number, body: string) => Promise<void>;
    lookupPullRequest?: PullRequestLookup;
  } = {}
): {
  server: ReturnType<typeof Bun.serve>;
  gracefulShutdown: () => Promise<void>;
  /** `gracefulShutdown`, but first the running reviews get the time that `stopLimitMs` leaves. */
  stopAfterReviews: () => Promise<void>;
  stopLimitMs: number;
  /** Active reviews, or one while other accepted work remains. Matches what `/health` reports. */
  inflightCount: () => number;
  work: ReviewDrain;
  /** The bound `gracefulShutdown` waits for running work. */
  drainTimeoutMs: number;
  /** Have `/health` report what `source` says is holding a restart (mt#5830). */
  reportRestartWait: (source: () => RestartWait | null) => void;
} {
  const drainMs = Math.min(drainTimeoutMs, stopLimitMs);
  let restartWaitSource: () => RestartWait | null = () => null;
  const webhooks = new Webhooks({ secret: cfg.webhookSecret });

  const work = new ReviewDrain();

  /**
   * mt#4881: operator alerting for reviewer failures that never reach submission.
   *
   * Built the same way the sweeper builds its emitter (`sweeper.ts`) — a
   * `DrizzleAskRepository` over the booted domain container's persistence
   * provider — so the two emit points share one construction path. Undefined when
   * no container was booted (tests, DB-less environments); `recordReviewFailure`
   * degrades to a warning rather than failing in that case.
   */
  const askEmitter: AskEmitter | undefined = domainServices
    ? new DomainAskEmitter(makeContainerAskRepoProvider(domainServices.container))
    : undefined;

  /**
   * Publish a check-run conclusion for a terminal outcome that never reached
   * `review-finalize.ts` — a review that THREW (mt#4881 SC7) or one that was
   * DECLINED (mt#4271). One function because it was one defect: neither set a
   * conclusion, so both read as `absent`.
   *
   * `finalizeReviewError` (`review-finalize.ts`) already publishes one for the
   * empty-output and CoT-leakage paths, but a throw from the model call or the
   * diff fetch is caught at `review-worker.ts`'s unrecovered-timing handler and
   * rethrown, so it never reaches that finalize — which left the two dominant
   * failure classes (provider errors, the GitHub 406) setting no check-run
   * conclusion at all. ADR-030 assigns "status, convergence, and liveness of
   * record" to the check-run channel, and its follow-up 1 names failure/liveness
   * surfacing as the open gap; this is that slice.
   *
   * The status comment written beside this is NOT a substitute: it is a single
   * update-in-place comment, so the next review overwrites the failure entirely
   * (verified on `edobry/peezombie.me` PR #2, whose comment was created at the
   * first failure and now reads APPROVED). The check run is the durable mark.
   *
   * Fail-open: a check-run write must never affect the review path, and fork PRs
   * legitimately lack the permission.
   */
  async function publishTerminalCheckRunSafe(p: TerminalCheckRunPublication): Promise<void> {
    const { kind, owner, repo, prNumber, headSha, detail } = p;
    const event =
      kind === "skip" ? "review_skip_check_run_failed" : "review_failure_check_run_failed";
    try {
      if (terminalCheckRunPublisher) {
        await terminalCheckRunPublisher(p);
        return;
      }
      const octokit = await createOctokit(cfg);
      await publishCheckRun({
        octokit,
        owner,
        repo,
        headSha,
        prNumber,
        toolCalls: [],
        // Round is genuinely unknown on both paths — nothing has ingested the
        // prior reviews, because the review threw or never ran. `null` renders
        // without the round parenthetical rather than fabricating "round 1".
        convergenceState: { roundNumber: null, blockingCount: 0 },
        ...(kind === "skip" ? { skipReason: detail } : { failureSummary: detail }),
      });
    } catch (err: unknown) {
      log.warn(event, {
        event,
        pr: prNumber,
        headSha,
        detail,
        error: getLoggableErrorSummary(err),
      });
    }
  }

  /**
   * mt#4271: publish a `skipped`-conclusion check run when the reviewer DECLINED
   * to run.
   *
   * `runReview` returns `{ status: "skipped", reason: "concurrent_inflight" }`
   * from `review-worker.ts` BEFORE `review-finalize.ts`, which is the only path
   * that publishes on the reviewed and errored outcomes. So this outcome set no
   * check-run conclusion at all, and `session_pr_wait-for-review` reported
   * `reviewerCheckRunState: { status: "absent" }` — byte-identical to genuine
   * reviewer silence, which is a documented bypass-merge condition. An agent
   * walking that ladder honestly arrives at "reviewer absent" on a PR the bot
   * REFUSED rather than missed (mem#1093, PR #3107: three consecutive waits over
   * ~35 minutes, all reading `absent`).
   *
   * The status comment beside this is not a substitute, for the same reason
   * `publishFailureCheckRunSafe` gives: it is one update-in-place comment that
   * the next review overwrites, and repo-wide it has no reader outside
   * `status-comment.ts`. The check-run is the durable, machine-readable mark,
   * and ADR-030 assigns "status, convergence, and liveness of record" to that
   * channel — this is the last leg of its follow-up 1, after mt#4881 took the
   * thrown-review leg.
   *
   * `skipped` does not block: GitHub's protected-branches doc lists it beside
   * `successful` and `neutral` as satisfying a required status check, and
   * `minsky-reviewer/findings` IS required. Publishing `failure` here would turn
   * a transient refusal into a merge blocker.
   *
   * Fail-open, exactly like its failure sibling: a check-run write must never
   * affect the review path, and fork PRs legitimately lack the permission.
   */
  async function publishSkipCheckRunSafe(
    owner: string,
    repo: string,
    prNumber: number,
    headSha: string,
    skipReason: string
  ): Promise<void> {
    await publishTerminalCheckRunSafe({
      kind: "skip",
      owner,
      repo,
      prNumber,
      headSha,
      detail: skipReason,
    });
  }

  async function updateStatusCommentSafe(
    owner: string,
    repo: string,
    prNumber: number,
    body: string
  ): Promise<void> {
    try {
      if (writeStatusComment) {
        await writeStatusComment(owner, repo, prNumber, body);
        return;
      }
      const octokit = await createOctokit(cfg);
      const { login: botLogin } = await getAppIdentity(cfg);
      await upsertStatusComment(
        octokit,
        owner,
        repo,
        prNumber,
        body,
        botLogin,
        cfg.githubTimeoutMs
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn("status_comment.update_failed", {
        event: "status_comment.update_failed",
        pr: prNumber,
        owner,
        repo,
        error: message,
      });
    }
  }

  /**
   * Handle the /resolve comment command (mt#2173).
   *
   * Resolves all unresolved bot-authored review threads via GraphQL
   * `resolveReviewThread`, then dismisses all bot CHANGES_REQUESTED reviews
   * via REST `pulls.dismissReview`. Both operations are best-effort — a
   * single failure logs but doesn't abort the rest.
   */
  async function handleResolveCommand(
    octokit: Awaited<ReturnType<typeof createOctokit>>,
    owner: string,
    repo: string,
    prNumber: number,
    deliveryId: string
  ): Promise<void> {
    const { login: botLogin } = await getAppIdentity(cfg);

    let threadsResolved = 0;
    let reviewsDismissed = 0;

    try {
      const threads = await fetchReviewThreads(octokit, owner, repo, prNumber);
      const botThreads = threads.filter(
        (t) =>
          !t.isResolved && t.comments.length > 0 && t.comments.some((c) => c.author === botLogin)
      );

      for (const thread of botThreads) {
        try {
          await resolveThread(octokit, thread.id);
          threadsResolved++;
        } catch (err: unknown) {
          log.warn("resolve_command.thread_resolve_failed", {
            event: "resolve_command.thread_resolve_failed",
            delivery_id: deliveryId,
            pr: prNumber,
            threadId: thread.id,
            error: getLoggableErrorSummary(err),
          });
        }
      }
    } catch (err: unknown) {
      log.warn("resolve_command.thread_fetch_failed", {
        event: "resolve_command.thread_fetch_failed",
        delivery_id: deliveryId,
        pr: prNumber,
        error: getLoggableErrorSummary(err),
      });
    }

    try {
      const reviews = await fetchPriorReviews(octokit, owner, repo, prNumber, cfg.githubTimeoutMs);
      // Defensive author check: fetchPriorReviews already filters via isBotReviewerEntry,
      // but explicitly enforce `userLogin === botLogin` here so a future change to the
      // upstream filter (e.g. broadening to multiple bot identities) cannot accidentally
      // dismiss a human-authored CHANGES_REQUESTED review.
      const staleReviews = reviews.filter(
        (r) => r.state === "CHANGES_REQUESTED" && r.userLogin === botLogin
      );

      for (const review of staleReviews) {
        try {
          await dismissReview(
            octokit,
            owner,
            repo,
            prNumber,
            review.id,
            "Dismissed by /resolve comment command",
            cfg.githubTimeoutMs
          );
          reviewsDismissed++;
        } catch (err: unknown) {
          log.warn("resolve_command.review_dismiss_failed", {
            event: "resolve_command.review_dismiss_failed",
            delivery_id: deliveryId,
            pr: prNumber,
            reviewId: review.id,
            error: getLoggableErrorSummary(err),
          });
        }
      }
    } catch (err: unknown) {
      log.warn("resolve_command.review_fetch_failed", {
        event: "resolve_command.review_fetch_failed",
        delivery_id: deliveryId,
        pr: prNumber,
        error: getLoggableErrorSummary(err),
      });
    }

    log.info("resolve_command.completed", {
      event: "resolve_command.completed",
      delivery_id: deliveryId,
      pr: prNumber,
      threadsResolved,
      reviewsDismissed,
    });

    await updateStatusCommentSafe(
      owner,
      repo,
      prNumber,
      buildResolvedBody({ threadsResolved, reviewsDismissed })
    );
  }

  /**
   * Schedule a review as a detached promise. Calling code returns 200
   * immediately — never await this.
   *
   * Failures are caught and logged as event=review_error. The sweeper
   * (mt#1260) is already live on main as the safety net.
   *
   * Persistence: updates the webhook_events row outcome as the review
   * progresses: reviewer_called → review_submitted OR failed_at_reviewer.
   * Errors from persistence calls are swallowed (see webhook-events.ts).
   */
  function startDetachedReview(
    owner: string,
    repo: string,
    prNumber: number,
    prAuthor: string,
    headSha: string,
    deliveryId: string,
    requestRow?: string
  ): void {
    // Mark that the reviewer was called (detached review started).
    if (db !== undefined) {
      work.follow(updateOutcome(db, deliveryId, "reviewer_called"));
    }
    settleRequest(requestRow, "reviewer_called");

    const inProgressComment = updateStatusCommentSafe(owner, repo, prNumber, buildInProgressBody());
    work.follow(inProgressComment);

    const reviewStartMs = Date.now();
    const promise = work
      .review(() =>
        runReviewFn(cfg, owner, repo, prNumber, prAuthor, deliveryId, headSha, {
          ...(db !== undefined ? { db } : {}),
          // mt#4998: one builder for all three runReview entry points. Assembling
          // this list by hand is what let the sweeper's copy omit it entirely.
          ...buildReviewDomainDeps(domainServices),
        })
      )
      .then((result) => {
        log.info("review_result", {
          event: "review_result",
          delivery_id: deliveryId,
          sha: headSha,
          pr: prNumber,
          owner,
          repo,
          status: result.status,
          reason: result.reason,
          tier: result.tier,
          scope: result.scope,
          reviewUrl: result.review?.htmlUrl,
          provider: result.providerUsed,
          model: result.providerModel,
          usage: result.usage,
          taskSpecFetch: result.taskSpecFetch,
        });

        const durationMs = Date.now() - reviewStartMs;
        // The request row never ends as failed: `failure-alert.ts` would count one failure
        // twice. It stays open while another process reviews this head, which may end without a
        // result; boot recovery then looks whether the head has a review.
        if (result.reason !== "concurrent_inflight") {
          settleRequest(requestRow, result.status === "reviewed" ? "review_submitted" : "skipped");
        }
        const finalBody =
          result.status === "reviewed"
            ? buildCompletedBody(result, durationMs)
            : result.status === "skipped"
              ? buildSkippedBody(result.reason)
              : buildErrorBody(result);
        work.follow(
          inProgressComment.then(() => updateStatusCommentSafe(owner, repo, prNumber, finalBody))
        );
        if (result.status === "skipped") {
          // mt#4271: set a check-run conclusion so reviewerCheckRunState does not read `absent`.
          work.follow(
            publishSkipCheckRunSafe(owner, repo, prNumber, headSha, result.reason ?? "unspecified")
          );
        }

        // Persist final outcome: review_submitted on success, failed_at_reviewer otherwise.
        if (db !== undefined) {
          const reason = result.reason ?? "review did not complete with status=reviewed";
          if (result.status === "reviewed") {
            work.follow(updateOutcome(db, deliveryId, "review_submitted"));
          } else if (result.status === "skipped") {
            // Unchanged pre-existing behavior: a skip resolved AFTER dispatch
            // lands as failed_at_reviewer here (the dedicated "skipped" outcome
            // is written on the pre-dispatch path). Deliberately NOT alerted —
            // a skip is not a failure, and `concurrent_inflight` is the common
            // one (it appears in the measured 88 for exactly this reason).
            work.follow(
              updateOutcome(db, deliveryId, "failed_at_reviewer", {
                message: reason,
                stage: "reviewer",
              })
            );
          } else {
            // mt#4881: the non-thrown error path (empty output / CoT leakage).
            work.follow(
              recordReviewFailure(
                db,
                { owner, repo, prNumber, headSha, deliveryId, stage: "reviewer", message: reason },
                { askEmitter }
              )
            );
          }
        }
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        const stack = err instanceof Error ? err.stack?.slice(0, 500) : undefined;
        const isSizeRefusal = err instanceof UnavailableDiffError;
        const examinedHeadSha = isSizeRefusal && err.headSha ? err.headSha : headSha;

        const failure = buildThrownFailure(err);
        const writeFinalNotice: () => Promise<unknown> = isSizeRefusal
          ? () =>
              updateSizeSkippedNoticeFromConfig({
                config: cfg,
                owner,
                repo,
                prNumber,
                examinedHeadSha,
                lookupPullRequest,
                defaultLookup: () => createGithubPullRequestLookup(cfg),
                writeStatusComment,
              })
          : () => updateStatusCommentSafe(owner, repo, prNumber, failure.body);
        work.follow(inProgressComment.then(writeFinalNotice));
        settleRequest(requestRow, "skipped");

        log.error("review_error", {
          event: "review_error",
          delivery_id: deliveryId,
          sha: examinedHeadSha,
          pr: prNumber,
          owner,
          repo,
          error: message,
        });

        // Persist failure and surface as operator-visible alert.
        //
        // mt#1372 made the structured log.error above the "service-side
        // OperatorNotify" — but a Railway log line reaches a human only if one
        // is reading Railway logs, which is the gap mt#1596 escalated and
        // mt#4881 measured: 88 failures in 30 days, none of which produced an
        // ask, an external alert, or a durable PR signal.
        //
        // `recordReviewFailure` writes the SAME failed_at_reviewer row this used
        // to write and additionally classifies, dedups, and routes an operator
        // Ask. This is the THROWN path — the dominant classes (provider errors,
        // the GitHub diff 406, the tool-loop timeout) all arrive here.
        if (db !== undefined) {
          work.follow(
            recordReviewFailure(
              db,
              {
                owner,
                repo,
                prNumber,
                headSha: examinedHeadSha,
                sizeRefusal: isSizeRefusal,
                deliveryId,
                stage: "reviewer",
                message,
                stack,
              },
              { askEmitter }
            )
          );
        }

        // mt#4881 SC7 / ADR-030 channel 2: leave a DURABLE in-PR mark. The
        // status comment updated above is overwritten in place by the next
        // review; a check-run conclusion is not.
        work.follow(
          publishTerminalCheckRunSafe({
            kind: "failure",
            owner,
            repo,
            prNumber,
            headSha: examinedHeadSha,
            detail: failure.detail,
          })
        );
        log.error("webhook_processing_failed", {
          event: "webhook_processing_failed",
          delivery_id: deliveryId,
          sha: examinedHeadSha,
          pr: prNumber,
          owner,
          repo,
          stage: "reviewer",
          error: message,
        });
      });
    work.follow(promise);
  }

  /**
   * Move the stored row of a `/review` request along (mt#6129). A failed review ends it as
   * `skipped`: the failure is recorded on the delivery's own row, and boot recovery reads neither.
   */
  function settleRequest(requestRow: string | undefined, outcome: WebhookOutcome): void {
    if (db !== undefined && requestRow !== undefined) {
      work.follow(updateOutcome(db, requestRow, outcome));
    }
  }

  /** The row of a requested review, in the shape of a pull request webhook. */
  function storeRequest(
    rowId: string,
    owner: string,
    repo: string,
    prNumber: number,
    prAuthor: string,
    headSha: string | undefined
  ): Promise<boolean> {
    if (db === undefined) return Promise.resolve(false);
    return recordWebhookReceipt(
      db,
      rowId,
      "pull_request",
      {},
      {
        action: HELD_REQUEST_ACTION,
        pull_request: {
          number: prNumber,
          user: { login: prAuthor },
          head: headSha === undefined ? {} : { sha: headSha },
        },
        repository: { owner: { login: owner }, name: repo },
      }
    );
  }

  /** Webhook deliveries whose record failed, while their handlers run. */
  const unrecordedDeliveries = new Set<string>();

  /**
   * Start a requested review, or leave it to the next process while a restart is due (mt#5914).
   *
   * Boot recovery starts what it finds in the records of pull request webhooks. A webhook is
   * recorded before its handler runs. A review that somebody asked for by name has no such record
   * (`recorded` false), and neither has a webhook whose record failed, so it gets one. Without a
   * record the next process knows nothing of the request, so this one reviews it (mt#6029).
   */
  async function requestReview(
    owner: string,
    repo: string,
    prNumber: number,
    prAuthor: string,
    headSha: string,
    deliveryId: string,
    recorded: boolean,
    requestRow?: string
  ): Promise<void> {
    await updateStatusCommentSafe(owner, repo, prNumber, buildPendingBody());

    if (db === undefined || !work.held) {
      startDetachedReview(owner, repo, prNumber, prAuthor, headSha, deliveryId, requestRow);
      return;
    }
    if (!recorded) {
      const stored = await storeRequest(
        `held-${deliveryId}`,
        owner,
        repo,
        prNumber,
        prAuthor,
        headSha
      );
      if (!stored) {
        log.warn("held_request_not_stored", {
          event: "held_request_not_stored",
          delivery_id: deliveryId,
          pr: prNumber,
          owner,
          repo,
          sha: headSha,
        });
        startDetachedReview(owner, repo, prNumber, prAuthor, headSha, deliveryId);
        return;
      }
    }
    log.info("review_left_to_next_process", {
      event: "review_left_to_next_process",
      delivery_id: deliveryId,
      pr: prNumber,
      owner,
      repo,
      sha: headSha,
    });
  }

  async function handlePullRequestEvent(
    payload: PullRequestPayload,
    deliveryId: string,
    action: (typeof REVIEW_TRIGGER_ACTIONS)[number]
  ): Promise<void> {
    const prNumber = payload.pull_request.number;
    const owner = payload.repository.owner.login;
    const repo = payload.repository.name;

    if (payload.pull_request.draft) {
      log.info("skip_draft", {
        event: "skip_draft",
        delivery_id: deliveryId,
        pr: prNumber,
        owner,
        repo,
      });
      // Persist skip outcome for draft PRs.
      if (db !== undefined) {
        work.follow(updateOutcome(db, deliveryId, "skipped"));
      }
      return;
    }

    if (action === READY_FOR_REVIEW) {
      const current = await lookupReadiness(owner, repo, prNumber);
      const reason = staleReviewReason(current, payload.pull_request.head.sha);
      if (reason) {
        log.info("skip_stale_readiness", {
          event: "skip_stale_readiness",
          delivery_id: deliveryId,
          pr: prNumber,
          owner,
          repo,
          reason,
        });
        if (db !== undefined) work.follow(updateOutcome(db, deliveryId, "skipped"));
        return;
      }
    }

    await requestReview(
      owner,
      repo,
      prNumber,
      payload.pull_request.user.login,
      payload.pull_request.head.sha,
      deliveryId,
      !unrecordedDeliveries.has(deliveryId)
    );
  }

  // Signed deliveries only wake reconciliation. They cannot grant approval,
  // even on a delayed redelivery. Include base edits and same-SHA PR opens.
  webhooks.on(["pull_request_review", "pull_request"], ({ payload, name }) => {
    if (
      name === "pull_request" &&
      payload.action !== "edited" &&
      !REVIEW_TRIGGER_ACTIONS.some((action) => action === payload.action)
    )
      return;
    const { pull_request: pr, repository } = payload;
    if (!pr?.base?.ref || !pr.head?.sha || !repository?.owner?.login || !repository.name) return;
    work.follow(
      reconcileCheck(() => createOctokit(cfg), cfg, {
        owner: repository.owner.login,
        repo: repository.name,
        baseBranch: pr.base.ref,
        headSha: pr.head.sha,
      })
    );
  });

  for (const action of REVIEW_TRIGGER_ACTIONS) {
    webhooks.on(`pull_request.${action}`, async ({ id, payload }) => {
      await handlePullRequestEvent(payload as PullRequestPayload, id, action);
    });
  }

  /**
   * Handle issue_comment.created events for /review comment commands (mt#2127).
   *
   * When a collaborator comments `/review` on an open PR, trigger a fresh
   * review on the PR's current HEAD. The command must be the sole content
   * of the comment (or the first line, trimmed).
   *
   * Guards:
   * - Only fires on comments attached to a PR (issue.pull_request present).
   * - Only fires on open PRs (issue.state === "open").
   * - Only fires for COLLABORATOR / MEMBER / OWNER author_association.
   * - Fetches the PR via Octokit to get the current HEAD sha.
   */
  webhooks.on("issue_comment.created", async ({ id: deliveryId, payload }) => {
    const p = payload as Record<string, unknown>;
    const issue = p["issue"] as Record<string, unknown> | undefined;
    const comment = p["comment"] as Record<string, unknown> | undefined;
    const repository = p["repository"] as Record<string, unknown> | undefined;

    if (!issue || !comment || !repository) return;

    // Gate: must be a PR comment (GitHub sends issue_comment for both issues and PRs).
    if (!issue["pull_request"]) {
      return;
    }

    // Gate: PR must be open.
    if (issue["state"] !== "open") {
      log.info("comment_command.skip_not_open", {
        event: "comment_command.skip_not_open",
        delivery_id: deliveryId,
        pr: issue["number"] as number,
        state: issue["state"] as string,
      });
      return;
    }

    // Gate: comment body must match a known command.
    const commentBody = comment["body"] as string | undefined;
    if (!commentBody) return;
    const firstLine = commentBody.split("\n")[0] ?? "";
    const isReviewCmd = REVIEW_COMMAND_RE.test(firstLine);
    const isResolveCmd = RESOLVE_COMMAND_RE.test(firstLine);
    if (!isReviewCmd && !isResolveCmd) {
      return;
    }

    // Gate: author must be a collaborator.
    const authorAssociation = comment["author_association"] as string | undefined;
    const commentUser = comment["user"] as Record<string, unknown> | undefined;
    if (!authorAssociation || !ALLOWED_ASSOCIATIONS.has(authorAssociation)) {
      log.info("comment_command.skip_non_collaborator", {
        event: "comment_command.skip_non_collaborator",
        delivery_id: deliveryId,
        pr: issue["number"] as number,
        author: commentUser?.["login"] as string | undefined,
        association: authorAssociation,
      });
      return;
    }

    const repoOwner = (repository["owner"] as Record<string, unknown>)?.["login"] as string;
    const repoName = repository["name"] as string;
    const prNumber = issue["number"] as number;
    const issueUser = issue["user"] as Record<string, unknown> | undefined;

    const commandName = isReviewCmd ? "review" : "resolve";
    const triggeredEvent = isReviewCmd
      ? "comment_command.review_triggered"
      : "comment_command.resolve_triggered";
    log.info(triggeredEvent, {
      event: triggeredEvent,
      command: commandName,
      delivery_id: deliveryId,
      pr: prNumber,
      owner: repoOwner,
      repo: repoName,
      triggeredBy: commentUser?.["login"] as string | undefined,
    });

    const readPullRequest = () =>
      withTimeout("comment_command.pr_fetch", cfg.githubTimeoutMs, async (signal) => {
        const octokit = await retriggerOctokit(cfg);
        const { data } = await octokit.pulls.get({
          owner: repoOwner,
          repo: repoName,
          pull_number: prNumber,
          request: { signal },
        });
        return { octokit, pr: data };
      });

    // A /review is stored before the pull request is read, so that boot recovery finds it when
    // this process ends while GitHub does not answer (mt#6129). /resolve starts no review.
    const rowId = `held-${deliveryId}`;
    const author = (issueUser?.["login"] as string | undefined) ?? "unknown";
    const stored =
      isReviewCmd && (await storeRequest(rowId, repoOwner, repoName, prNumber, author, undefined));
    const requestRow = stored ? rowId : undefined;

    const act = async ({ octokit, pr }: Awaited<ReturnType<typeof readPullRequest>>) => {
      if (pr.draft || pr.state === "closed") {
        const event = pr.draft ? "comment_command.skip_draft" : "comment_command.skip_not_open";
        log.info(event, {
          event,
          command: commandName,
          delivery_id: deliveryId,
          pr: prNumber,
          owner: repoOwner,
          repo: repoName,
        });
        settleRequest(requestRow, "skipped");
        return;
      }

      if (isResolveCmd) {
        await handleResolveCommand(octokit, repoOwner, repoName, prNumber, deliveryId);
        return;
      }

      await requestReview(
        repoOwner,
        repoName,
        prNumber,
        pr.user?.login ?? author,
        pr.head.sha,
        deliveryId,
        stored,
        requestRow
      );
    };

    // `willRetry: false` says that this process will not try again. With `stored`,
    // the next one still finds the request.
    const fetchFailed = (err: unknown, willRetry = false) => {
      log.error("comment_command.pr_fetch_failed", {
        event: "comment_command.pr_fetch_failed",
        command: commandName,
        delivery_id: deliveryId,
        pr: prNumber,
        owner: repoOwner,
        repo: repoName,
        stored,
        willRetry,
        error: getLoggableErrorSummary(err),
      });
      // Anything else keeps the stored request, for the next process.
      if (isNotFoundError(err)) settleRequest(requestRow, "skipped");
    };

    let first: Awaited<ReturnType<typeof readPullRequest>>;
    try {
      first = await readPullRequest();
    } catch (err: unknown) {
      const willRetry = isReviewCmd && !isNotFoundError(err);
      fetchFailed(err, willRetry);
      if (!willRetry) return;
      // The webhook is answered now. The tries go on apart from it, and the drain does not wait
      // for them: the stored request is what a shutdown leaves to the next process.
      void sleep(prReadRetryBaseMs)
        .then(async () => {
          const read = await retryPullRequestRead(
            readPullRequest,
            prReadRetryBaseMs,
            () => !work.closed
          );
          if (!work.closed) await act(read);
        })
        .catch((retryErr: unknown) => fetchFailed(retryErr));
      return;
    }
    await act(first).catch((actErr: unknown) => fetchFailed(actErr));
  });

  /**
   * Handle pull_request.closed events for at-merge state sync (mt#1614).
   *
   * @octokit/webhooks already validated the HMAC-SHA-256 signature before
   * dispatching here, so the payload is authenticated.
   *
   * Gate: only fire when pull_request.merged === true (closed-and-merged).
   * A PR closed without merge (e.g., rejected) does not trigger state sync.
   *
   * Implementation: `runAtMergeStateSync` (at-merge-sync.ts) resolves the
   * session through the domain session provider and calls
   * `applyPostMergeStateSync` directly — the same seam the merge-state sweeper
   * uses. Until mt#2842 this went over HTTP to the hosted Minsky MCP server.
   *
   * Task-lookup path: head branch `task/mt-N` → taskId → sessionId via
   * `sessionProvider.getSessionByTaskId`. If head branch doesn't match the
   * task-branch pattern, we log and return without error (may be a non-Minsky PR).
   *
   * TOCTOU analysis (§7b):
   * - Read atomicity: the payload carries merged=true already when we read it.
   *   The @octokit/webhooks library reads the body atomically before dispatch.
   *   Accept — single read, no interleaving.
   * - Decision-action gap: between receiving merged=true and calling
   *   apply_post_merge_state_sync, the session could theoretically already be
   *   synced (e.g., session_pr_merge ran). Accept — applyPostMergeStateSync is
   *   idempotent; calling it when already MERGED is a no-op.
   * - Stale-read: the payload is freshly delivered from GitHub.
   *   Accept — GitHub webhook delivery is the authoritative push event.
   */
  webhooks.on("pull_request.closed", async ({ id: deliveryId, payload }) => {
    // Runtime guard: only process merged PRs. The type system can't enforce
    // pull_request.merged at the webhook dispatch layer, so we guard here.
    if (!isMergedClosedPayload(payload)) {
      // Closed without merge — not a state-sync trigger.
      log.info("at_merge_handler.skip_not_merged", {
        event: "at_merge_handler.skip_not_merged",
        delivery_id: deliveryId,
        pr: (payload as Record<string, unknown>)["pull_request"]
          ? ((payload as Record<string, unknown>)["pull_request"] as Record<string, unknown>)[
              "number"
            ]
          : null,
      });
      return;
    }

    const pr = payload.pull_request;
    const headRef = pr.head.ref;
    const mergeSha = pr.merge_commit_sha ?? undefined;
    const mergedAt = pr.merged_at ?? undefined;
    const prNumber = pr.number;

    // Attempt to extract taskId from the head branch name.
    const taskId = extractTaskIdFromBranch(headRef);

    log.info("at_merge_handler.received", {
      event: "at_merge_handler.received",
      delivery_id: deliveryId,
      pr: prNumber,
      headRef,
      taskId,
      mergeSha,
      mergedAt,
    });

    if (!taskId) {
      // Not a Minsky task branch — skip silently. Non-Minsky PRs are expected.
      log.info("at_merge_handler.skip_non_task_branch", {
        event: "at_merge_handler.skip_non_task_branch",
        delivery_id: deliveryId,
        pr: prNumber,
        headRef,
      });
      return;
    }

    // Apply the post-merge state sync through the domain services
    // (fire-and-forget, detached).
    const syncDeps: AtMergeSyncDeps | undefined =
      atMergeSyncDeps ??
      (domainServices
        ? {
            sessionProvider: domainServices.sessionProvider,
            taskService: domainServices.taskService,
            persistenceProvider: domainServices.persistenceProvider,
          }
        : undefined);
    if (!syncDeps) {
      log.warn("at_merge_handler.domain_services_unavailable", {
        event: "at_merge_handler.domain_services_unavailable",
        delivery_id: deliveryId,
        pr: prNumber,
        taskId,
        message:
          "The domain container did not boot, so the post-merge state sync cannot run. " +
          "Look for domain_container_boot_failed at startup.",
      });
      return;
    }

    void work
      .review(() =>
        runAtMergeStateSync(syncDeps, {
          taskId,
          mergeSha,
          mergedAt,
          deliveryId,
        })
      )
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        log.error("at_merge_handler.sync_error", {
          event: "at_merge_handler.sync_error",
          delivery_id: deliveryId,
          pr: prNumber,
          taskId,
          error: message,
        });
      });
  });

  const routes = {
    async fetch(request: Request, admit: () => boolean) {
      const url = new URL(request.url);

      if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/ready")) {
        const unavailable = url.pathname === "/ready" && work.closed;
        const restartWait = restartWaitSource();
        return new Response(
          JSON.stringify({
            status: unavailable ? "draining" : "ok",
            // mt#3148: a bare `status: "ok"` cannot distinguish "this service is
            // healthy" from "a DIFFERENT application is answering on this host".
            // mt#3142 is the proof: the Minsky MCP server was deployed onto the
            // reviewer's host and answered /health 200 for ~1h while every
            // reviewer route 404'd. This field is the discriminator a healthcheck
            // can assert on.
            service: "minsky-reviewer",
            provider: cfg.provider,
            model: cfg.providerModel,
            tier2Enabled: cfg.tier2Enabled,
            inflightCount: work.busyCount,
            // Requests are recorded for the next process and no review starts (mt#5914).
            onHold: work.held,
            // The tray waits this long after SIGTERM before it kills the process (mt#6000).
            stopLimitSeconds: stopLimitMs / 1000,
            // mt#5327: which build is answering. A local deploy target has no
            // platform record of what was deployed, so this is the record.
            ...RUNTIME_IDENTITY,
            ...(restartWait ? { restartWait } : {}),
          }),
          { status: unavailable ? 503 : 200, headers: { "content-type": "application/json" } }
        );
      }

      // POST /retrigger — programmatic review retrigger (mt#2127 SC#5).
      // Accepts { pr: number, owner: string, repo: string } and triggers a
      // review on the PR's current HEAD.
      //
      // mt#2346: authenticated with the Minsky MCP auth token (cfg.mcpToken,
      // from MINSKY_MCP_AUTH_TOKEN) — the operator->service credential the
      // operator already holds and the reviewer service already has — NOT the
      // webhook HMAC secret. The webhook secret stays GitHub->reviewer signature
      // verification only (see the Webhooks handler above), so on-demand
      // triggering never requires spreading the signing secret to operators.
      // A locally supervised reviewer holds the same value as cfg.retriggerToken,
      // which opens this route only (mt#5786).
      if (request.method === "POST" && url.pathname === "/retrigger") {
        const retriggerToken = cfg.retriggerToken ?? cfg.mcpToken;
        // Fail closed when the MCP auth token isn't configured on the service,
        // rather than silently falling back to the webhook secret. The caller
        // gets a generic message (don't leak the internal env-var name to an
        // unauthenticated caller); the specific cause is logged server-side so
        // an operator can diagnose it in headless runs.
        if (!retriggerToken) {
          log.error("retrigger.auth_not_configured", {
            event: "retrigger.auth_not_configured",
            message:
              "POST /retrigger received but neither REVIEWER_RETRIGGER_TOKEN nor " +
              "MINSKY_MCP_AUTH_TOKEN is set on the reviewer service; retrigger auth is " +
              "unavailable until one is configured. Run locally, set mcp.auth.token in the " +
              "Minsky config and restart the reviewer.",
          });
          return new Response(JSON.stringify({ error: "retrigger auth not configured" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        const authHeader = request.headers.get("authorization");
        if (authHeader !== `Bearer ${retriggerToken}`) {
          return new Response(JSON.stringify({ error: "unauthorized" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }

        if (work.closed) return rejecting();

        const raw = await readRequestBody(request);
        if (raw instanceof Response) return raw;
        let body: { pr?: number; owner?: string; repo?: string };
        try {
          body = JSON.parse(raw) as { pr?: number; owner?: string; repo?: string };
        } catch {
          return new Response(JSON.stringify({ error: "invalid json" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }

        if (typeof body.pr !== "number" || body.pr < 1) {
          return new Response(JSON.stringify({ error: "missing or invalid 'pr' field" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }

        if (typeof body.owner !== "string" || !body.owner) {
          return new Response(JSON.stringify({ error: "missing or invalid 'owner' field" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }

        if (typeof body.repo !== "string" || !body.repo) {
          return new Response(JSON.stringify({ error: "missing or invalid 'repo' field" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }

        if (!admit()) return rejecting();
        const prNumber = body.pr;
        const owner = body.owner;
        const repo = body.repo;
        const deliveryId = `retrigger-${crypto.randomUUID()}`;

        try {
          const octokit = await retriggerOctokit(cfg);
          const { data: pr } = await octokit.pulls.get({
            owner,
            repo,
            pull_number: prNumber,
          });

          if (pr.state !== "open") {
            return new Response(JSON.stringify({ error: "PR is not open", state: pr.state }), {
              status: 422,
              headers: { "content-type": "application/json" },
            });
          }

          if (pr.draft) {
            return new Response(JSON.stringify({ error: "PR is a draft", pr: prNumber }), {
              status: 422,
              headers: { "content-type": "application/json" },
            });
          }

          await requestReview(
            owner,
            repo,
            prNumber,
            pr.user?.login ?? "unknown",
            pr.head.sha,
            deliveryId,
            false
          );

          return new Response(JSON.stringify({ ok: true, pr: prNumber, deliveryId }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          log.error("retrigger.error", {
            event: "retrigger.error",
            pr: prNumber,
            error: message,
          });
          return new Response(JSON.stringify({ error: message }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
      }

      // POST /alert-test — on-demand test send through the DEPLOYED alert sink
      // (mt#2451). Proves the production env-config → sink → Telegram → operator
      // path without waiting for a real circuit-breaker trip. Bearer auth with
      // cfg.mcpToken (from MINSKY_MCP_AUTH_TOKEN); cfg.retriggerToken does not
      // open this route.
      if (request.method === "POST" && url.pathname === "/alert-test") {
        // Fail closed when the MCP auth token isn't configured (mirror /retrigger).
        if (!cfg.mcpToken) {
          log.error("alert_test.auth_not_configured", {
            event: "alert_test.auth_not_configured",
            message:
              "POST /alert-test received but MINSKY_MCP_AUTH_TOKEN is unset on the reviewer " +
              "service; alert-test auth is unavailable until it is configured.",
          });
          return new Response(JSON.stringify({ error: "alert-test auth not configured" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        const authHeader = request.headers.get("authorization");
        if (authHeader !== `Bearer ${cfg.mcpToken}`) {
          return new Response(JSON.stringify({ error: "unauthorized" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }

        // Resolve the sink: prefer the shared instance passed from server start
        // (the SAME instance the sweeper uses); otherwise build from env. The
        // reported type comes from env config so it's accurate in production.
        const sinkConfig = loadAlertSinkConfig();
        const sink = alertSink !== undefined ? alertSink : buildAlertSink(sinkConfig);
        if (!sink) {
          return new Response(
            JSON.stringify({
              error: "no alert sink configured",
              hint:
                "Set ALERT_SINK_TYPE=telegram|webhook (and the corresponding " +
                "TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID or ALERT_SINK_URL) on the reviewer service.",
            }),
            { status: 503, headers: { "content-type": "application/json" } }
          );
        }

        // Sinks are CONTRACTED fail-open: notify() catches internally and
        // resolves (a delivery failure does NOT throw — it's swallowed, so a
        // 200 below means "accepted by the sink path; confirm receipt on the
        // phone"). A throw here is a contract violation (a buggy/future sink).
        // Defense-in-depth for a confidence probe: never let that 500 the
        // route. Log it (the reviewer logger redacts secrets) and return a 503
        // with a GENERIC body — do not echo the raw error to the caller, which
        // could carry credentials (mt#2463 redaction lesson).
        try {
          await sink.notify(
            "info",
            "Minsky reviewer alert test",
            "Minsky reviewer alert test — triggered via /alert-test. " +
              "If you received this, the deployed env-config → sink → operator alert path is healthy."
          );
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          log.error("alert_test.sink_error", {
            event: "alert_test.sink_error",
            sinkType: sinkConfig.type,
            error: message,
          });
          return new Response(
            JSON.stringify({ error: "alert sink threw during send", sinkType: sinkConfig.type }),
            { status: 503, headers: { "content-type": "application/json" } }
          );
        }
        log.info("alert_test.sent", {
          event: "alert_test.sent",
          sinkType: sinkConfig.type,
        });
        return new Response(
          JSON.stringify({ ok: true, sinkType: sinkConfig.type, deliveryAttempted: true }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      if (request.method === "POST" && url.pathname === "/webhook") {
        // mt#2799 Layer 1: reject new work once draining has started. GitHub
        // does not retry a failed delivery automatically; the 503 marks the
        // delivery failed in the App's delivery log (where it can be
        // redelivered by hand), and the open-PR sweeper re-reviews a PR whose
        // HEAD has no review. Comment commands (/review, /resolve) rejected
        // here are not recovered.
        if (work.closed) {
          log.info("webhook_rejected_draining", { event: "webhook_rejected_draining" });
          return rejecting();
        }

        const signature = request.headers.get("x-hub-signature-256");
        // R2 BLOCKING fix: previously fell back to the literal "unknown".
        // Combined with DO NOTHING upsert semantics, that collapsed every
        // missing-header POST into a single row — silently dropping events
        // after the first. Synthesize a UUID per request instead. The
        // "synthetic-" prefix is queryable so operators can distinguish
        // GitHub-supplied IDs from server-synthesized ones.
        const deliveryId =
          request.headers.get("x-github-delivery") ?? `synthetic-${crypto.randomUUID()}`;
        const eventName = request.headers.get("x-github-event");

        // Read body BEFORE the missing-headers check so we can include `action`
        // in the webhook_received log. Body reads are cheap for legitimate
        // payloads; malicious-volume attacks are handled downstream by signature
        // verification rejecting invalid payloads.
        const body = await readRequestBody(request);
        if (body instanceof Response) return body;

        // Best-effort extract `action` from the JSON body for observability.
        // If the body is not valid JSON or has no `action` field, we emit null.
        let parsedBody: Record<string, unknown> | null = null;
        let action: string | null = null;
        try {
          parsedBody = JSON.parse(body) as Record<string, unknown>;
          if (typeof parsedBody["action"] === "string") {
            action = parsedBody["action"];
          }
        } catch {
          // Non-JSON or malformed body — action stays null, parsedBody stays null.
        }

        // Log webhook_received BEFORE the missing-headers check so that requests
        // with absent headers (signature_present: false) still produce a log line.
        // This is the primary diagnostic signal for bad-actor or misconfigured senders.
        // NOTE: this is a log line only, never a durable DB write — logging every
        // attempt (including unverified ones) for forensic visibility is fine;
        // persisting them to a table boot-recovery reads is NOT (see below).
        log.info("webhook_received", {
          event: "webhook_received",
          delivery_id: deliveryId,
          github_event: eventName ?? null,
          action,
          signature_present: Boolean(signature),
        });

        // mt#2799 PR #1990 R1 fix: verify BEFORE persisting, and only persist
        // events that pass verification (verify -> persist -> ACK). A row in
        // reviewer_webhook_events is no longer forensics-only as of this PR —
        // boot-recovery.ts treats ANY non-terminal row as a recovery candidate
        // and re-dispatches it through runReview using owner/repo/pr/headSha
        // taken directly from the persisted body. Persisting an unauthenticated
        // or malformed payload would let an unauthenticated caller inject
        // arbitrary target coordinates into that recovery path. So unlike the
        // pre-mt#2799 mt#1372 design intent ("persist EVERY webhook, even
        // malformed ones, for forensic investigation"), a request that fails
        // EITHER the presence check or the signature check now gets rejected
        // with NO durable write at all — the trade-off is reduced forensic
        // coverage of rejected/malicious probes in exchange for boot-recovery
        // never acting on unverified data. See boot-recovery.ts's header for
        // the resulting invariant: every row that module reads is
        // verified-by-construction.
        if (!signature || !eventName) {
          return new Response("missing signature or event headers", { status: 400 });
        }

        let verified: boolean;
        try {
          // Webhooks#verify performs ONLY the HMAC-SHA-256 check (no parsing,
          // no dispatch) — this is the "verify" half of verifyAndReceive,
          // called standalone so persistence can happen strictly between
          // verification and dispatch.
          verified = await webhooks.verify(body, signature);
        } catch (err: unknown) {
          verified = false;
          log.warn("webhook_verify_threw", {
            event: "webhook_verify_threw",
            delivery_id: deliveryId,
            error: getLoggableErrorSummary(err),
          });
        }

        if (!verified) {
          log.error("webhook_signature_invalid", {
            event: "webhook_signature_invalid",
            delivery_id: deliveryId,
            github_event: eventName,
          });
          return new Response("invalid signature", { status: 401 });
        }

        if (!admit()) return rejecting();

        if (eventName === "issue_comment" && parsedBody && isOrdinaryIssueComment(parsedBody)) {
          const event = "webhook_skipped_issue_comment";
          skipLogger.info(event, { event });
          return new Response("ok", { status: 200 });
        }

        // Persist webhook receipt for forensic investigation (mt#1372) AND,
        // as of mt#2799, as the durable row boot-time recovery reads to
        // resume a review interrupted by a redeploy. AWAITED (not
        // fire-and-forget) so the row is guaranteed to exist BEFORE the 200
        // ACK returns below (mt#2799 SC#3) — a process killed in the window
        // between "GitHub got its 200" and "the async insert lands" would
        // otherwise lose the row boot recovery depends on.
        // recordWebhookReceipt swallows its own errors internally (never
        // throws), so awaiting it cannot turn a persistence failure into a
        // webhook-handling failure.
        if (db !== undefined) {
          const stored = await recordWebhookReceipt(
            db,
            deliveryId,
            eventName,
            extractPersistedHeaders((name) => request.headers.get(name)),
            parsedBody ?? { raw: safeTruncate(body, 1000, "head") }
          );
          if (!stored) unrecordedDeliveries.add(deliveryId);
        }

        try {
          // verifyAndReceive re-verifies the signature (cheap — a single HMAC
          // computation, already known-valid from the standalone verify()
          // call above) and dispatches to the registered webhook handlers.
          // The handlers call startDetachedReview which returns immediately
          // (fire-and-forget). So this await only blocks for signature
          // re-verification + event dispatch, not the review.
          await webhooks.verifyAndReceive({
            id: deliveryId,
            name: eventName,
            payload: body,
            signature,
          });
          return new Response("ok", { status: 200 });
        } catch (error) {
          // Signature was already verified above, so in practice this catch
          // only reaches dispatch errors. The isSignatureError branch is kept
          // as defense in depth (e.g. a future divergence between the
          // standalone verify() and verifyAndReceive()'s internal check)
          // rather than assumed unreachable.
          const message = error instanceof Error ? error.message : String(error);
          const isSignatureError = /signature/i.test(message);
          log.error(isSignatureError ? "webhook_signature_invalid" : "webhook_dispatch_error", {
            event: isSignatureError ? "webhook_signature_invalid" : "webhook_dispatch_error",
            delivery_id: deliveryId,
            deliveryId, // deprecated: kept for log-consumer backward compatibility; remove after consumers migrate to delivery_id
            github_event: eventName,
            eventName, // deprecated: kept for log-consumer backward compatibility; remove after consumers migrate to github_event
            error: message,
          });

          // A verified readiness delivery can fail while fetching the current
          // draft state. Keep its receipt non-terminal for boot recovery and
          // signal that the sender can retry without a new commit.
          if (!isSignatureError && eventName === "pull_request" && action === READY_FOR_REVIEW) {
            return new Response("readiness check unavailable", { status: 503 });
          }

          // Persist failure outcome and surface as operator-visible alert (mt#1372).
          // The row was inserted above, after verification succeeded. If that
          // insert failed (`webhook_event_record_failed`), there is no row and
          // this update changes nothing.
          if (db !== undefined) {
            work.follow(
              updateOutcome(
                db,
                deliveryId,
                isSignatureError ? "failed_at_signature" : "failed_at_tier_resolve",
                { message, stage: isSignatureError ? "signature" : "dispatch" }
              )
            );
          }
          if (!isSignatureError) {
            // Dispatch errors are unexpected — alert the operator (Railway logs).
            log.error("webhook_processing_failed", {
              event: "webhook_processing_failed",
              delivery_id: deliveryId,
              github_event: eventName,
              stage: "dispatch",
              error: message,
            });
          }

          return new Response(isSignatureError ? "invalid signature" : "internal error", {
            status: isSignatureError ? 401 : 500,
          });
        } finally {
          unrecordedDeliveries.delete(deliveryId);
        }
      }

      return new Response("not found", { status: 404 });
    },
  };

  const server = Bun.serve({
    port: cfg.port,
    async fetch(request) {
      // Reserve only after authentication and validation, with a second
      // closed check after the body read. No await between check and reserve.
      let release: (() => void) | undefined;
      try {
        return await routes.fetch(request, () => {
          if (work.closed) return false;
          release = work.reserve();
          return true;
        });
      } finally {
        release?.();
      }
    },
  });

  let stopping: Promise<void> | undefined;
  function gracefulShutdown(): Promise<void> {
    return (stopping ??= stop());
  }

  /**
   * Stop the way a restart after a merge does: start no more reviews, record requests for the next
   * process and let the running reviews finish. A call to `gracefulShutdown` ends the wait.
   */
  async function stopAfterReviews(): Promise<void> {
    work.hold();
    const drainAt = performance.now() + stopLimitMs - drainMs;
    while (!work.closed && work.busyCount > 0 && performance.now() < drainAt) {
      await Bun.sleep(STOP_POLL_MS);
    }
    return gracefulShutdown();
  }

  async function stop(): Promise<void> {
    const drained = work.close(drainMs);

    log.info("shutdown_drain_start", {
      event: "shutdown_drain_start",
      inflightCount: work.busyCount,
    });
    const outcome = await drained;
    server.stop(true);

    log.info("shutdown_drain_complete", {
      event: "shutdown_drain_complete",
      remainingInflightCount: work.inflightCount,
      remainingWork: work.pending,
      timedOut: outcome === "timed_out",
    });

    if (outcome === "timed_out") throw new Error("Reviewer shutdown drain timed out");
  }

  return {
    server,
    work,
    gracefulShutdown,
    stopAfterReviews,
    stopLimitMs,
    inflightCount: () => work.busyCount,
    drainTimeoutMs: drainMs,
    reportRestartWait: (source) => {
      restartWaitSource = source;
    },
  };
}

// ---------------------------------------------------------------------------
// Module-level startup (production entry point)
//
// Guarded by import.meta.main so this file can be imported in tests without
// triggering loadConfig() (which requires real env vars) or starting a server
// on the production port.
// ---------------------------------------------------------------------------

if (import.meta.main) {
  if (exclusiveSubscription(process.env)) {
    const { path, store } = ownSubscription(process.env);
    requireStoredGrant(store.read);
    sharedSubscriptionTokenSource(path, store);
  }
  const config = loadConfig();
  const claude = claudeSignIn(process.env);
  if (claude) {
    const { event, message, usable } = claude;
    if (usable) log.info(event, { event, message });
    else log.warn(event, { event, message });
  }

  // Prepare the schema before starting the server.
  // Fail-fast: if migrations error, log and exit non-zero.
  let db;
  try {
    const rawMode = process.env[REVIEWER_MIGRATIONS_ENV_VAR];
    db = getDb();
    // DDL may be silent for longer than a review query. Keep its client out of the singleton.
    const migrationDb = parseMigrationsMode(rawMode) === "apply" ? createMigrationDb() : undefined;
    const { mode, pending, newer } = await prepareReviewerDatabase(
      migrationDb ?? db,
      rawMode,
      undefined,
      process.env.MINSKY_AUTO_MIGRATE
    ).finally(() => migrationDb?.$client.end({ timeout: 5 }));
    const events = {
      apply: "migrations_applied",
      verify: "migrations_verified",
      report: "migrations_reported",
    };
    const event = events[mode];
    log.info(event, { event, pending, newer });
  } catch (err: unknown) {
    log.error("migration_error", {
      event: "migration_error",
      error: getLoggableErrorSummary(err),
    });
    process.exit(1);
  }

  // Boot the domain container (mt#2121). Provides TaskService and
  // PersistenceProvider for direct domain imports in background loops and
  // per-review operations (task-spec fetch, tier resolution). Non-fatal:
  // if the domain container fails to boot (e.g., DB unreachable), the
  // service starts without domain services and falls back gracefully.
  let domainServices: DomainServices | undefined;
  // Here and not in bootDomainContainer, which scripts call too: only the running service
  // is exempt from a maintenance hold (mt#6014).
  declareDatabaseService();
  try {
    domainServices = await bootDomainContainer();
    log.info("domain_container_booted", { event: "domain_container_booted" });
  } catch (err: unknown) {
    const errorDetail = err instanceof Error ? err.message : String(err);
    log.warn("domain_container_boot_failed", {
      event: "domain_container_boot_failed",
      error: errorDetail,
      message:
        "Domain services unavailable — task-spec fetch and tier resolution will degrade gracefully.",
    });
    // mt#2450 surfacing: this failure silently disables the pr-watch
    // scheduler, merge-state sweeper, tier resolution, AND the
    // circuit-breaker→Ask path (mt#2363) — it went unnoticed in production
    // behind the warn line above (the mt#1596 "logging ≠ surfacing" class).
    // Push it through the external alert sink so the operator is paged.
    // Fail-open: a sink failure must not affect boot.
    void Promise.resolve(
      buildAlertSink(loadAlertSinkConfig())?.notify(
        "error",
        "Reviewer domain container failed to boot",
        `bootDomainContainer() threw at startup: ${errorDetail}. ` +
          "Degraded: no pr-watch scheduler, no merge-state sweeper, no tier " +
          "resolution, no circuit-breaker Asks. See mt#2450."
      )
    ).catch(() => {});
  }

  // mt#2451: build the external alert sink ONCE at server start and share the
  // single instance with both createApp (the /alert-test route) and startSweeper.
  // Null when ALERT_SINK_TYPE is unset/off; both consumers degrade gracefully.
  const alertSink = buildAlertSink(loadAlertSinkConfig());

  // mt#2717: wire the same shared alert sink into the GitHub auth-health tracker
  // so a sustained credential failure across the sweepers pages off-cockpit
  // (in addition to the distinct `reviewer.auth_health_failing` error log).
  configureGithubAuthHealthAlertSink(alertSink);

  // mt#2719: wire the operator-incident ask emitter into the SAME tracker, so a
  // sustained credential failure also lands as a `severity: "incident"` ask and
  // pages the principal. Additive to the sink above and independent of it — the
  // sink is fire-and-forget prose, this is a durable respondable record that
  // carries the severity marker into the substrate's paging machinery.
  //
  // Built from the same container as the sweeper's and boot-recovery's emitters
  // (mt#2451 single-instance convention). `undefined` when no container booted,
  // in which case the tracker keeps logging and keeps using the sink — the
  // degradation is per-surface, never all-or-nothing.
  configureGithubAuthHealthAskEmitter(
    domainServices
      ? new DomainAskEmitter(makeContainerAskRepoProvider(domainServices.container))
      : null
  );

  const app = createApp(config, runReview, db, domainServices, alertSink);
  const { server, work, gracefulShutdown, inflightCount } = app;

  log.info("server_started", {
    event: "server_started",
    port: server.port,
    provider: config.provider,
    model: config.providerModel,
    tier2Enabled: config.tier2Enabled,
    domainServicesEnabled: Boolean(domainServices),
  });

  // mt#5904: record which plans and keys reviews use, for `capacity plans`.
  reportAiRoutes(config);

  // Boot-time recovery (mt#2799 Layer 2): re-dispatch any pull_request
  // review interrupted by the PREVIOUS process's restart before it reached
  // a terminal outcome. Called here — after migrations and the
  // bootDomainContainer() attempt have both resolved, and the HTTP server
  // is already listening — so recovered reviews get the same domain
  // services (task-spec fetch, tier resolution) a live webhook would.
  // Dispatch is synchronous with respect to this call (the reviews
  // themselves run detached), satisfying mt#2799 AT#3's "dispatches within
  // 30s of boot." See boot-recovery.ts for the full design.
  void recoverPendingReviews(
    db,
    config,
    loadBootRecoveryConfig(),
    runReview,
    // mt#4998: shared builder — see the webhook site above.
    buildReviewDomainDeps(domainServices),
    // mt#4881: a recovered review that fails must reach the operator the same
    // way a live one does. Built here from the same container the sweeper and
    // createApp use; undefined when no container booted.
    domainServices
      ? new DomainAskEmitter(makeContainerAskRepoProvider(domainServices.container))
      : undefined,
    { lookupPullRequest: createGithubPullRequestLookup(config), work }
  ).catch((err: unknown) => {
    log.error("boot_recovery.unhandled_error", {
      event: "boot_recovery.unhandled_error",
      error: getLoggableErrorSummary(err),
    });
  });

  // Register graceful shutdown handlers for SIGTERM, SIGINT, SIGHUP.
  // On signal: emit shutdown_signal log line (mt#1966 SC#3) so future
  // restart-cause investigations can see WHICH signal triggered the shutdown,
  // then stop accepting new connections, drain in-flight reviews (bounded by
  // REVIEWER_DRAIN_TIMEOUT_MS, default 280s — mt#2799), then exit.
  // SIGTERM lets running reviews finish before that, as far as
  // REVIEWER_STOP_LIMIT_SECONDS allows (mt#5914). A further signal ends the wait.
  //
  // The shutdown_signal log line was the load-bearing observability gap during
  // mt#1963 — the 2026-05-20 restart window showed no signal in retained logs,
  // making the restart cause invisible. Adding the log on signal arrival closes
  // that gap for future incidents.
  let stopping = false;
  function handleShutdownSignal(signal: "SIGTERM" | "SIGINT" | "SIGHUP"): void {
    const repeated = stopping;
    stopping = true;
    const uptimeSec = process.uptime();
    log.warn("shutdown_signal", {
      event: "shutdown_signal",
      signal,
      repeated,
      inflightCount: inflightCount(),
      uptime_sec: Math.round(uptimeSec * 1000) / 1000,
    });
    if (repeated) {
      // intentional-swallow: whoever began the shutdown reports its failure and exits.
      gracefulShutdown().catch(() => {});
      return;
    }
    (signal === "SIGTERM" ? app.stopAfterReviews() : gracefulShutdown())
      .catch((err: unknown) => {
        log.error("shutdown_error", {
          event: "shutdown_error",
          signal,
          error: getLoggableErrorSummary(err),
        });
        process.exitCode = 1;
      })
      .finally(() => {
        // mt#2799 kill-test finding: background setInterval handles (e.g.
        // the webhook-event retention pruner below, a 24h interval with no
        // corresponding clearInterval) keep the event loop alive
        // indefinitely — `process.exitCode = 0` alone never actually exits
        // the process. Pre-mt#2799 this was masked by Railway's default
        // drainingSeconds=0 (SIGKILL arrived almost immediately regardless);
        // now that a real drain window exists, an un-exited process would
        // sit alive for the full window even after draining had genuinely
        // finished. Exit explicitly once gracefulShutdown has settled.
        process.exit(process.exitCode ?? 0);
      });
  }
  process.on("SIGTERM", () => handleShutdownSignal("SIGTERM"));
  process.on("SIGINT", () => handleShutdownSignal("SIGINT"));
  process.on("SIGHUP", () => handleShutdownSignal("SIGHUP"));

  // Hold without a stop (mt#5914), for a rollout: the Reviewer stays reachable and records requests
  // while its reviews finish, and is replaced once `/health` counts none. It must not exit by
  // itself then, because Kubernetes would start the old image again. If nobody replaces it, it stops
  // after the usual limit, since a Reviewer on hold reviews nothing.
  process.once("SIGUSR2", () => {
    work.hold();
    log.warn("hold_signal", {
      event: "hold_signal",
      inflightCount: inflightCount(),
      stopLimitSeconds: app.stopLimitMs / 1000,
    });
    setTimeout(() => {
      if (!stopping) handleShutdownSignal("SIGTERM");
    }, app.stopLimitMs);
  });

  // Restart onto new code. Under the tray app nothing redeploys the reviewer on
  // merge; it restarts itself instead: once the checkout's HEAD has moved and a
  // file of the reviewer's changed, it starts no more reviews, lets the running
  // ones finish and exits 0, and the tray respawns it from the updated checkout. Off when the
  // process did not start from a git checkout (a container image). See
  // staleness-exit.ts.
  const staleness = new StalenessExit({
    // Not the commit in /health: in an image that is the build's, and there is nothing to watch.
    startCommit: CHECKOUT_COMMIT,
    inflightCount,
    drainTimeoutMs: app.drainTimeoutMs,
    onPending: () => work.hold(),
    log,
    requestExit: (request) => {
      if (stopping) return;
      stopping = true;
      void exitForRestart(request, {
        gracefulShutdown,
        exit: (code) => process.exit(code),
        log,
      });
    },
  });
  app.reportRestartWait(() => staleness.restartWait());
  staleness.start();

  // Uncaught-exception and unhandled-rejection handlers (mt#1966 SC#3).
  // These fire on bugs the normal try/catch chain doesn't reach. Without
  // these, a crash exits silently with no log line — the 2026-05-20 mt#1963
  // window suggested either a silent crash or a Railway-side signal; we
  // couldn't tell because neither path emitted a log. The handlers below
  // make BOTH paths observable. The handlers do not attempt graceful
  // shutdown — by the time they fire the process state is undefined and
  // the right move is fail-fast with diagnostics in the log.
  process.on("uncaughtException", (err: Error) => {
    log.error("uncaught_exception", {
      event: "uncaught_exception",
      uptime_sec: Math.round(process.uptime() * 1000) / 1000,
      error: err.message,
      stack: err.stack?.slice(0, 1000),
    });
    process.exit(1);
  });
  process.on("unhandledRejection", (reason: unknown) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    log.error("unhandled_rejection", {
      event: "unhandled_rejection",
      uptime_sec: Math.round(process.uptime() * 1000) / 1000,
      error: err.message,
      stack: err.stack?.slice(0, 1000),
    });
    process.exit(1);
  });

  // Start the periodic sweeper safety net (mt#1260).
  // In-process setInterval chosen over Railway cron for simplicity: no separate
  // entry-point, shares the same config/auth already loaded above.
  // Configurable via SWEEPER_ENABLED, SWEEPER_INTERVAL_MS, SWEEPER_REPO_OWNER,
  // SWEEPER_REPO_NAME. Opt-in: sweeper is DISABLED by default; set
  // SWEEPER_ENABLED=true to activate. When disabled, logs event: "sweeper.disabled".
  // mt#2363 / mt#1596 Phase 1: the domain container is forwarded so a tripped
  // circuit breaker also surfaces as an operator-routed Ask on the cockpit
  // (direct domain imports, mt#2121 — no MCP-over-HTTP).
  // mt#2660: startSweeper also KICKS OFF one boot catch-up sweep cycle
  // synchronously at this call site (the sweep work itself completes
  // asynchronously afterward, via the same non-blocking runReview path the
  // periodic ticks use), so a redeploy landing on top of an unreviewed PR
  // self-heals without waiting a full SWEEPER_INTERVAL_MS. Gated by
  // SWEEPER_BOOT_CATCHUP_ENABLED (default true); called here — after
  // migrations have applied and the domain-container boot ATTEMPT above has
  // resolved (success or graceful degradation; `domainServices` may still be
  // `undefined`) — so it never blocks startup either way. See sweeper.ts
  // module-header "Boot catch-up sweep" for the diagnosis of why the
  // pre-mt#2660 sweeper missed PR #1812's webhook for 25+ minutes.
  // mt#4998: pass the whole DomainServices, not just its container — the
  // sweeper's retriggers must resolve the same tier and bound-task spec a
  // webhook review does. Passing `.container` alone is what left every
  // sweeper-initiated review posting `Tier: unknown` with no spec verification.
  startSweeper(config, loadSweeperConfig(), db, domainServices, alertSink, undefined, work);

  // Start the PR-watch scheduler (mt#1618 / mt#1899).
  // Uses domain imports (mt#2121) via the booted domain container — no MCP-over-HTTP.
  // Configurable via PR_WATCH_ENABLED, PR_WATCH_POLL_INTERVAL_MS.
  // Enabled by default post-mt#1899; set PR_WATCH_ENABLED=false to disable.
  startPrWatchScheduler(config, loadPrWatchSchedulerConfig(), domainServices?.container);

  // Start the Asks-reconcile scheduler (mt#1636).
  // Uses domain imports (mt#2121) via the booted domain container — no MCP-over-HTTP.
  // Configurable via ASKS_RECONCILE_ENABLED, ASKS_RECONCILE_POLL_INTERVAL_MS.
  // Opt-in: disabled by default; set ASKS_RECONCILE_ENABLED=true to activate.
  startAsksReconcileScheduler(
    config,
    loadAsksReconcileSchedulerConfig(),
    domainServices?.container
  );

  // Start the findings-aggregation scheduler (mt#3295 SC#3).
  // In-process setInterval over reviewer_findings — surfaces the top
  // recurring finding categories over a rolling window as a structured log
  // line (findings_aggregation.cycle_complete), the same "query/module +
  // wiring" shape as the other schedulers here; no new UI surface.
  // Configurable via FINDINGS_AGGREGATION_ENABLED, FINDINGS_AGGREGATION_INTERVAL_MS,
  // FINDINGS_AGGREGATION_WINDOW_DAYS, FINDINGS_AGGREGATION_TOP_N. Opt-in:
  // disabled by default; set FINDINGS_AGGREGATION_ENABLED=true to activate.
  startFindingsAggregationScheduler(db, loadFindingsAggregationConfig());

  // Start the merge-state sweeper backstop (mt#1614).
  // Uses domain imports (mt#2121) via SessionProviderInterface + applyPostMergeStateSync.
  // Configurable via MERGE_STATE_SWEEPER_ENABLED, MERGE_STATE_SWEEPER_INTERVAL_MS.
  // **Enabled by default (mt#1811)**: set MERGE_STATE_SWEEPER_ENABLED=false to opt out.
  // mt#2684: startMergeStateSweeper also KICKS OFF one boot catch-up sweep
  // cycle synchronously at this call site (same pattern as startSweeper
  // above, mt#2660) — called here after applyMigrations (line ~1372) and the
  // bootDomainContainer() attempt (line ~1389) have both resolved, so the
  // immediate cycle never blocks or competes with service startup. Gated by
  // MERGE_STATE_SWEEPER_BOOT_CATCHUP_ENABLED (default true). See
  // merge-state-sweeper.ts module-header "Boot catch-up sweep" for the
  // diagnosis. The 4th parameter (`octokitOverride`) is intentionally
  // omitted here — it is a test-only seam (see its doc comment at the
  // `startMergeStateSweeper` declaration) so tests can exercise the boot
  // catch-up path without a real GitHub App auth handshake; production always
  // falls through to the lazy `createOctokit(config)` path, identical to how
  // `startSweeper` above omits its own test-only `depsOverride` parameter.
  startMergeStateSweeper(
    config,
    loadMergeStateSweeperConfig(),
    domainServices
      ? {
          sessionProvider: domainServices.sessionProvider,
          taskService: domainServices.taskService,
          persistenceProvider: domainServices.persistenceProvider,
        }
      : undefined
  );

  // Start the adoption sweeper (mt#1630).
  // Post-merge adoption verification: picks up recently-DONE tasks, extracts
  // adoption signals from specs, greps production callsites, and files
  // mt#X-adoption follow-up tasks for gaps.
  // Configurable via ADOPTION_SWEEPER_ENABLED, ADOPTION_SWEEPER_INTERVAL_MS,
  // ADOPTION_SWEEPER_LOOKBACK_DAYS.
  // Requires MINSKY_MCP_URL + MINSKY_MCP_AUTH_TOKEN to be set.
  // Disabled by default; set ADOPTION_SWEEPER_ENABLED=true to activate.
  startAdoptionSweeper(config, loadAdoptionSweeperConfig());

  // Start the timeout-regime watch (mt#4988).
  // mt#4996 accepted the 120s toolloop-timeout cadence on a measured baseline
  // and recorded three conditions under which that question should be REOPENED.
  // Nothing evaluated them; this does, daily, over a 30-day window of
  // review_timing. It notifies through the alert sink at `warn` rather than
  // minting an operator incident — a drifted baseline is not an outage and is
  // not operator-only to resolve.
  // Configurable via TIMEOUT_REGIME_WATCH_ENABLED, TIMEOUT_REGIME_WATCH_INTERVAL_MS,
  // TIMEOUT_REGIME_WATCH_WINDOW_DAYS, and the three threshold vars.
  // Opt-in: disabled by default; set TIMEOUT_REGIME_WATCH_ENABLED=true to activate.
  startTimeoutRegimeWatch(db, loadTimeoutRegimeWatchConfig(), alertSink);

  // Start the webhook-event retention pruner (mt#1372).
  // Deletes reviewer_webhook_events rows older than MINSKY_REVIEWER_WEBHOOK_EVENT_RETENTION_DAYS
  // (default: 90 days). Runs once every 24 hours. The first prune fires after
  // the first interval to avoid competing with service startup.
  // Configurable via MINSKY_REVIEWER_WEBHOOK_EVENT_RETENTION_DAYS (default: 90).
  // Strict-positive parse (mt#1811 cascade-defense): NaN flowing into
  // pruneOldRows would yield unpredictable retention behavior.
  const webhookRetentionDays = parsePositiveIntEnv(
    "MINSKY_REVIEWER_WEBHOOK_EVENT_RETENTION_DAYS",
    90
  );
  const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
  log.info("webhook_retention_pruner_started", {
    event: "webhook_retention_pruner_started",
    retention_days: webhookRetentionDays,
    interval_ms: PRUNE_INTERVAL_MS,
  });
  setInterval(() => {
    pruneOldRows(db, webhookRetentionDays).catch((err: unknown) => {
      log.error("webhook_retention_prune_error", {
        event: "webhook_retention_prune_error",
        error: getLoggableErrorSummary(err),
      });
    });
  }, PRUNE_INTERVAL_MS);

  if (config.provider === "anthropic") {
    log.warn("degraded_config_warning", {
      event: "degraded_config_warning",
      message:
        "REVIEWER_PROVIDER=anthropic: implementer and reviewer likely share the Claude model family. Chinese wall captures context-isolation benefit only, not architectural diversity. Consider openai or google for full Sprint A coverage. See services/reviewer/README.md.",
    });
  }
}
