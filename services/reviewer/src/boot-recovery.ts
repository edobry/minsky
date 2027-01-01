/**
 * Boot-time recovery for reviews interrupted by a container restart/redeploy
 * (mt#2799 Layer 2 — re-escalation of mt#1966's deferred durable-queue half,
 * per bridge memory 22dd1b42's preserved implementation pattern).
 *
 * ## Design
 *
 * The primary /webhook path (server.ts) now AWAITS `recordWebhookReceipt`
 * before returning the 200 ACK, so every `pull_request` webhook the reviewer
 * receives has a durable `reviewer_webhook_events` row on disk before GitHub
 * gets its response. That row's `outcome` column tracks how far processing
 * got: `received` (webhook persisted, review not yet dispatched) or
 * `reviewer_called` (review dispatched, not yet resolved) are BOTH
 * non-terminal — a row still in either state some time after receipt means
 * the process that was handling it died before reaching a terminal outcome
 * (`review_submitted` / `skipped` / `failed_at_*`).
 *
 * This module queries for exactly those rows at boot and re-dispatches each
 * through the SAME `runReview` path the webhook handler uses, tagged with a
 * `recovered-<originalDeliveryId>` delivery id (mirrors the sweeper's
 * `sweeper-<timestamp>` tagging — see review-worker.ts's `acquiredBy`
 * classification).
 *
 * ## Invariant: every row this module reads is verified-by-construction
 *
 * (mt#2799 PR #1990 R1.) `reviewer_webhook_events` has NO column recording
 * whether a delivery's HMAC signature was verified — so this module cannot
 * defensively FILTER on that signal. Instead the invariant is enforced at the
 * ONLY production write site: server.ts's `/webhook` handler now verifies the
 * signature (`webhooks.verify(body, signature)`) BEFORE calling
 * `recordWebhookReceipt` at all — a request with a missing or invalid
 * signature is rejected (400/401) with NO durable write, full stop. So by the
 * time a row exists in `reviewer_webhook_events`, it has ALREADY passed
 * signature verification; there is no unverified-row case for this module to
 * additionally filter out. If a second production write site to
 * `reviewer_webhook_events` is ever added, it MUST preserve this same
 * verify-before-persist ordering, or this module's safety argument breaks.
 *

 * ## Why no new table / no new `outcome` enum value
 *
 * The bridge memory's preserved pattern names `reviewer_webhook_events` with
 * `outcome=pending` as one option. This implementation reuses the EXISTING
 * `received` / `reviewer_called` non-terminal states instead of adding a new
 * enum value: a row that is still non-terminal well after receipt already
 * IS "pending recovery" — no new column or value is needed to express that,
 * and skipping a migration removes a whole class of migration/rollout risk
 * for what is otherwise a query-shape decision. See mt#2799 spec for the
 * explicit decision record.
 *
 * ## Coordination with the mt#1907 in-flight marker (no new dedup)
 *
 * `runReview` (review-worker.ts) already acquires the `reviewer_inflight_reviews`
 * marker for (owner, repo, prNumber, headSha) BEFORE doing any real work, and
 * returns `{ status: "skipped", reason: "concurrent_inflight" }` when another
 * process already holds it. During Railway's overlap window the OLD process
 * may still be genuinely mid-review when the NEW process boots and runs this
 * recovery pass — in that case runReview's existing marker check is what
 * prevents a duplicate review, and this module does NOT touch the
 * `reviewer_webhook_events` row's outcome in that specific case (the row
 * belongs to whichever process actually finishes the review; overwriting it
 * here would just get clobbered by that process's own `updateOutcome` call
 * moments later, but skipping it entirely is cleaner and avoids the
 * transient-inconsistent-state window). Per the bridge memory's explicit
 * instruction: "existing inflight-marker check is sufficient... do NOT build
 * new dedup" — this module adds none.
 *
 * ## Scope
 *
 * Recovery covers the same `pull_request` actions as the live webhook handler.
 * Deliveries with any other action are recorded too and
 * have no review to recover; they are marked `skipped`. A review-triggering
 * delivery is also skipped when the pull request is closed, when its head has
 * moved, or when that head has been reviewed since the delivery arrived.
 *
 * A review asked for by name is recovered from the `HELD_REQUEST_ACTION` row
 * that server.ts stores: every `/review` (mt#6129), and a `/retrigger` made
 * during a hold (mt#6029). `issue_comment` rows themselves are not read, and
 * `/resolve` is not recovered.
 */

import { and, desc, eq, gt, inArray, sql, ne } from "drizzle-orm";
import type { ReviewerConfig } from "./config";
import { parsePositiveIntEnv } from "./config";
import type { ReviewerDb } from "./db/client";
import {
  webhookEventsTable,
  type WebhookEventRecord,
  type WebhookOutcome,
} from "./db/schemas/webhook-events-schema";
import { updateOutcome, extractPgErrorContext } from "./webhook-events";
import { recordReviewFailure } from "./failure-alert";
import type { AskEmitter } from "./ask-emitter";
import type { ReviewDrain } from "./review-drain";
import { runReview, type RunReviewDeps, type ReviewResult } from "./review-worker";
import { createOctokit, getAppIdentity, reviewedCommit } from "./github-client";
import { UnavailableDiffError } from "./diff-reconstruction";
import {
  publishDiffTooLargeFailureCheckSafe,
  updateSizeSkippedStatusCommentSafe,
  writeStatusCommentWithConfig,
} from "./diff-too-large-notice";
import { log } from "./logger";
import { withTimeout } from "./with-timeout";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { getErrorStatus } from "@minsky/shared/error-status";
import { sleep } from "@minsky/shared/sleep";
import { IntelligentRetryService } from "@minsky/domain/ai/intelligent-retry-service";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Non-terminal outcomes eligible for boot-time recovery. */
const RECOVERABLE_OUTCOMES: WebhookOutcome[] = ["received", "reviewer_called"];

/**
 * Default maximum age of a row eligible for recovery (one hour). A request made while a restart
 * is due waits for the running reviews, up to 35 minutes (`staleness-exit.ts`), before the next
 * process can read it.
 */
const DEFAULT_MAX_AGE_MS = 60 * 60_000;

/** Default maximum number of rows recovered per boot (bounds a pathological backlog). */
const DEFAULT_MAX_ROWS = 20;

export interface BootRecoveryConfig {
  /** Whether boot recovery runs at all. Default true. */
  enabled: boolean;
  /** Rows older than this are left alone (likely a stuck/unrelated bug, not a normal recovery case). */
  maxAgeMs: number;
  /** Upper bound on rows recovered in a single boot pass. */
  maxRows: number;
}

/**
 * Load boot-recovery configuration from the environment. Mirrors the
 * load*Config() pattern used by the sweeper / pr-watch-scheduler /
 * asks-reconcile-scheduler — a dedicated loader rather than fields on
 * ReviewerConfig, since this is an operational on/off + tuning knob, not
 * core reviewer config threaded through every module.
 */
export function loadBootRecoveryConfig(): BootRecoveryConfig {
  const enabledRaw = process.env["REVIEWER_BOOT_RECOVERY_ENABLED"];
  const enabled = enabledRaw === undefined ? true : enabledRaw !== "false";
  return {
    enabled,
    maxAgeMs: parsePositiveIntEnv("REVIEWER_BOOT_RECOVERY_MAX_AGE_MS", DEFAULT_MAX_AGE_MS),
    maxRows: parsePositiveIntEnv("REVIEWER_BOOT_RECOVERY_MAX_ROWS", DEFAULT_MAX_ROWS),
  };
}

// ---------------------------------------------------------------------------
// Row → recovery-target extraction
// ---------------------------------------------------------------------------

/**
 * The `pull_request` actions that start a review (the handlers server.ts registers).
 * Every `pull_request` delivery is recorded, whatever its action; a `labeled`, `edited`
 * or `closed` delivery never had a review to interrupt.
 */
export const READY_FOR_REVIEW = "ready_for_review";
export const REVIEW_TRIGGER_ACTIONS = [
  "opened",
  "synchronize",
  "reopened",
  READY_FOR_REVIEW,
] as const;

/**
 * The `action` of a stored review request: every `/review` (mt#6129), and a `/retrigger` made
 * while a restart was due. There is no GitHub event for such a request, so server.ts records one
 * that looks like it. GitHub has no action with this name.
 */
export const HELD_REQUEST_ACTION = "minsky:held_request";

const RECOVERABLE_ACTIONS: readonly string[] = [...REVIEW_TRIGGER_ACTIONS, HELD_REQUEST_ACTION];

/** The first pause before a failed read of a pull request is tried again. Each next one doubles. */
export const PR_READ_RETRY_BASE_MS = 2_000;

/** Six further tries with pauses of up to a minute cover about two minutes of failing reads. */
const PR_READ_RETRIES = 6;
const PR_READ_RETRY_MAX_MS = 60_000;

/** GitHub says the pull request does not exist. Asking again gets the same answer. */
export function isNotFoundError(err: unknown): boolean {
  return getErrorStatus(err) === 404;
}

/**
 * GitHub answered 404 to the read of the pull request itself, not to the setup of the client or
 * to a later read. The status stays on it, so that the read is not tried again.
 */
export class PullRequestNotFoundError extends Error {
  readonly status = 404;

  constructor(cause: unknown) {
    super("GitHub answered 404 for the pull request", { cause });
    this.name = "PullRequestNotFoundError";
  }
}

/** Read from GitHub, and try again with growing pauses while `keepTrying` says so (mt#6129). */
export function retryPullRequestRead<T>(
  read: () => Promise<T>,
  baseDelayMs: number = PR_READ_RETRY_BASE_MS,
  keepTrying: () => boolean = () => true
): Promise<T> {
  const retries = new IntelligentRetryService({
    maxRetries: PR_READ_RETRIES,
    baseDelay: baseDelayMs,
    maxDelay: PR_READ_RETRY_MAX_MS,
    jitterMaxMs: baseDelayMs,
  });
  return retries.execute(
    async () => {
      // Asked again after each pause: the process may have begun to close during it.
      if (!keepTrying()) throw new Error("Reviewer is closing; pull request not read");
      return read();
    },
    (err) => keepTrying() && !isNotFoundError(err)
  );
}

/** The stored event's `action`, or undefined when the body carries none. */
export function eventAction(row: WebhookEventRecord): string | undefined {
  const action = (row.body as { action?: unknown } | null)?.action;
  return typeof action === "string" ? action : undefined;
}

export function isReviewTriggerEvent(row: WebhookEventRecord): boolean {
  const action = eventAction(row);
  return action !== undefined && RECOVERABLE_ACTIONS.includes(action);
}

/** Minimal shape read out of a persisted pull_request webhook body. */
interface RecoverablePullRequestBody {
  pull_request?: {
    number?: unknown;
    user?: { login?: unknown };
    head?: { sha?: unknown };
  };
  repository?: { owner?: { login?: unknown }; name?: unknown };
}

export interface RecoveryTarget {
  owner: string;
  repo: string;
  prNumber: number;
  prAuthorLogin: string;
  headSha: string;
}

/**
 * The head of a request that was stored before its pull request could be read (mt#6129). Boot
 * recovery reviews whatever head the pull request has then.
 */
const HEAD_NOT_READ = "";

/**
 * Extract enough context from a persisted webhook row's body to re-dispatch
 * a review. Returns null when the body doesn't have the required shape
 * (defensive — the body is untrusted JSONB from a prior process; malformed
 * or unexpected shapes must not throw, per the trust-boundary discipline).
 */
export function extractRecoveryTarget(row: WebhookEventRecord): RecoveryTarget | null {
  const body = row.body as RecoverablePullRequestBody | null;
  const pr = body?.pull_request;
  const repository = body?.repository;
  const owner = repository?.owner?.login;
  const repo = repository?.name;
  const prNumber = pr?.number;
  // Only a request that was asked for by name may lack the head.
  const headSha =
    pr?.head?.sha ?? (eventAction(row) === HELD_REQUEST_ACTION ? HEAD_NOT_READ : undefined);
  const prAuthorLogin = pr?.user?.login;

  if (
    typeof owner !== "string" ||
    !owner ||
    typeof repo !== "string" ||
    !repo ||
    typeof prNumber !== "number" ||
    typeof headSha !== "string"
  ) {
    return null;
  }

  return {
    owner,
    repo,
    prNumber,
    headSha,
    prAuthorLogin: typeof prAuthorLogin === "string" && prAuthorLogin ? prAuthorLogin : "unknown",
  };
}

// ---------------------------------------------------------------------------
// Is the interrupted review still worth running?
// ---------------------------------------------------------------------------

export interface PullRequestState {
  state: "open" | "closed";
  draft: boolean;
  headSha: string;
}

export async function readPullRequestState(
  octokit: Awaited<ReturnType<typeof createOctokit>>,
  coordinates: { owner: string; repo: string; pull_number: number },
  signal?: AbortSignal
): Promise<PullRequestState> {
  const { data } = await octokit.rest.pulls.get({ ...coordinates, request: { signal } });
  return {
    state: data.state === "open" ? "open" : "closed",
    draft: data.draft === true,
    headSha: data.head.sha,
  };
}

export interface PullRequestSnapshot extends PullRequestState {
  /**
   * When the reviewer last submitted a review of `headSha` (see `reviewedCommit`), or null.
   * A review from before the marker goes by `commit_id`, which GitHub can change later, so
   * the time is compared as well.
   */
  lastOwnReviewAtHead: Date | null;
}

/** Looks one pull request up: its state, its current head, and the reviewer's last review there. */
export type PullRequestLookup = (
  pullRequest: { owner: string; repo: string; prNumber: number },
  signal?: AbortSignal
) => Promise<PullRequestSnapshot>;

/** One skipped event, as reported to `RecoveryChecks.onSkip` and to the log. */
export interface RecoverySkip {
  deliveryId: string;
  reason: RecoverySkipReason | "not_a_review_event" | "pr_not_found";
  action: string | null;
  prNumber: number | null;
  headSha: string | null;
}

export interface RecoveryChecks {
  work?: ReviewDrain;
  /**
   * Checks each interrupted review against the current pull request. Without a
   * lookup, groups containing readiness events remain pending.
   */
  lookupPullRequest?: PullRequestLookup;
  /** The first pause between tries to read the head of a stored request. For tests. */
  readRetryBaseMs?: number;
  /** Called once per skipped event. For tests and diagnostics. */
  onSkip?: (skip: RecoverySkip) => void;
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

export function staleReviewReason(snapshot: PullRequestState, headSha: string) {
  if (snapshot.state !== "open") return "pr_closed";
  if (snapshot.draft) return "pr_draft";
  if (snapshot.headSha !== headSha) return "head_superseded";
  return null;
}

export type RecoverySkipReason =
  | NonNullable<ReturnType<typeof staleReviewReason>>
  | "already_reviewed";

/**
 * Decide whether an interrupted review should still run.
 *
 * - `pr_closed`: merged or closed; nobody can act on a review.
 * - `pr_draft`: the author has withdrawn the pull request from review.
 * - `head_superseded`: the pull request has moved on; the newer head has its own event.
 * - `already_reviewed`: the reviewer submitted a review on this head after the event
 *   arrived, so the work was done by another path (a retrigger, the sweeper).
 */
export function recoverySkipReason(
  target: RecoveryTarget,
  eventReceivedAt: Date,
  snapshot: PullRequestSnapshot
): RecoverySkipReason | null {
  const stale = staleReviewReason(snapshot, target.headSha);
  if (stale) return stale;
  if (
    snapshot.lastOwnReviewAtHead !== null &&
    snapshot.lastOwnReviewAtHead.getTime() >= eventReceivedAt.getTime()
  ) {
    return "already_reviewed";
  }
  return null;
}

/** The production lookup: the pull request and the reviewer's own reviews, from GitHub. */
export function createGithubPullRequestLookup(
  config: ReviewerConfig,
  // Injected only by tests.
  setup = { createOctokit, getAppIdentity }
): PullRequestLookup {
  let shared:
    | Promise<{ octokit: Awaited<ReturnType<typeof createOctokit>>; login: string }>
    | undefined;
  const client = () => {
    // A setup that failed is not kept, so that the next read sets up again.
    shared ??= Promise.all([setup.createOctokit(config), setup.getAppIdentity(config)]).then(
      ([octokit, identity]) => ({ octokit, login: identity.login }),
      (err: unknown) => {
        shared = undefined;
        throw err;
      }
    );
    return shared;
  };

  return async (pullRequest, signal) => {
    const { octokit, login } = await client();
    return readPullRequestSnapshot(octokit, login, pullRequest, signal);
  };
}

/** One pull request as GitHub has it now, with the last review that `login` submitted on its head. */
export async function readPullRequestSnapshot(
  octokit: Awaited<ReturnType<typeof createOctokit>>,
  login: string,
  pullRequest: { owner: string; repo: string; prNumber: number },
  signal?: AbortSignal
): Promise<PullRequestSnapshot> {
  const coordinates = {
    owner: pullRequest.owner,
    repo: pullRequest.repo,
    pull_number: pullRequest.prNumber,
  };
  const pr = await readPullRequestState(octokit, coordinates, signal).catch((err: unknown) => {
    throw isNotFoundError(err) ? new PullRequestNotFoundError(err) : err;
  });
  if (pr.state !== "open" || pr.draft) {
    return { ...pr, lastOwnReviewAtHead: null };
  }

  const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
    ...coordinates,
    per_page: 100,
    request: { signal },
  });
  let last: Date | null = null;
  for (const review of reviews) {
    if ((review.user?.login?.toLowerCase() ?? "") !== login.toLowerCase()) continue;
    if (review.state === "DISMISSED" || reviewedCommit(review) !== pr.headSha) continue;
    if (!review.submitted_at) continue;
    const submitted = new Date(review.submitted_at);
    if (last === null || submitted > last) last = submitted;
  }
  return { ...pr, lastOwnReviewAtHead: last };
}

export interface RecoveryCandidate {
  row: WebhookEventRecord;
  target: RecoveryTarget;
}

function pullRequestKey(target: RecoveryTarget): string {
  return `${target.owner}/${target.repo}#${target.prNumber}`;
}

function newestOf(candidates: RecoveryCandidate[]): RecoveryCandidate | undefined {
  return candidates.reduce<RecoveryCandidate | undefined>(
    (best, candidate) =>
      best === undefined || candidate.row.receivedAt.getTime() > best.row.receivedAt.getTime()
        ? candidate
        : best,
    undefined
  );
}

/**
 * From one pull request's interrupted events, choose the one to review, if any.
 *
 * With a snapshot, the choice is the event for the pull request's CURRENT head, whatever
 * order the events arrived in: GitHub does not promise delivery in push order, so the
 * newest-received event may describe an older head. Without a snapshot (no lookup, or it
 * failed), fall back to the newest event unless readiness is still unverified.
 */
export function chooseRecovery(
  candidates: RecoveryCandidate[],
  snapshot: PullRequestSnapshot | null
): { review: RecoveryCandidate | null; skips: Array<[RecoveryCandidate, RecoverySkipReason]> } {
  const skips: Array<[RecoveryCandidate, RecoverySkipReason]> = [];
  if (snapshot === null) {
    // The author may have returned to draft without changing the head. Leave
    // these deliveries non-terminal so a later recovery can check GitHub again.
    if (candidates.some(({ row }) => eventAction(row) === READY_FOR_REVIEW)) {
      return { review: null, skips };
    }
    // A request whose head was never read cannot be reviewed without the pull request.
    const known = candidates.filter((candidate) => candidate.target.headSha !== HEAD_NOT_READ);
    const review = newestOf(known) ?? null;
    for (const candidate of known) {
      if (candidate !== review) skips.push([candidate, "head_superseded"]);
    }
    return { review, skips };
  }
  if (snapshot.state !== "open") {
    return { review: null, skips: candidates.map((candidate) => [candidate, "pr_closed"]) };
  }

  const atHead = candidates.filter(
    ({ target }) => target.headSha === snapshot.headSha || target.headSha === HEAD_NOT_READ
  );
  const chosen = newestOf(atHead) ?? null;
  for (const candidate of candidates) {
    if (candidate !== chosen) skips.push([candidate, "head_superseded"]);
  }
  if (chosen === null) return { review: null, skips };

  const target = { ...chosen.target, headSha: snapshot.headSha };
  const reason = recoverySkipReason(target, chosen.row.receivedAt, snapshot);
  if (reason !== null) {
    skips.push([chosen, reason]);
    return { review: null, skips };
  }
  return { review: { row: chosen.row, target }, skips };
}

// ---------------------------------------------------------------------------
// Recovery pass
// ---------------------------------------------------------------------------

export interface BootRecoveryResult {
  /** Rows found eligible for recovery (non-terminal, pull_request, within maxAgeMs). */
  candidates: number;
  /** Rows successfully dispatched through runReviewFn. */
  dispatched: number;
  /** Candidate rows whose body could not be parsed into a recovery target. */
  malformed: number;
}

/** Injectable runReview function type, matching sweeper.ts's own local alias. */
export type RunReviewFn = typeof runReview;

/**
 * Query for interrupted `pull_request` reviews and re-dispatch each through
 * the standard runReview path. Returns once every eligible row has been
 * DISPATCHED (not once the reviews themselves have completed) — dispatch is
 * synchronous with respect to this function's return; the reviews
 * themselves run detached, matching startDetachedReview's fire-and-forget
 * shape in server.ts. Callers (server.ts boot sequence) must not await
 * review completion before proceeding — only dispatch, per mt#2799 AT#3
 * ("service boot dispatches the review within 30s").
 */
export async function recoverPendingReviews(
  db: ReviewerDb,
  config: ReviewerConfig,
  recoveryCfg: BootRecoveryConfig,
  runReviewFn: RunReviewFn = runReview,
  deps: RunReviewDeps = {},
  // mt#4881: operator alerting for recovered reviews that fail. A separate
  // parameter rather than a field on `deps` — `RunReviewDeps` is forwarded
  // wholesale into `runReview`, and the emitter is this module's concern, not
  // the worker's. Optional: when absent, `recordReviewFailure` still writes the
  // outcome row and logs that no emitter was wired.
  askEmitter?: AskEmitter,
  checks: RecoveryChecks = {}
): Promise<BootRecoveryResult> {
  if (!recoveryCfg.enabled) {
    log.info("boot_recovery.disabled", { event: "boot_recovery.disabled" });
    return { candidates: 0, dispatched: 0, malformed: 0 };
  }

  const cutoff = new Date(Date.now() - recoveryCfg.maxAgeMs);

  let rows: WebhookEventRecord[];
  try {
    const interrupted = [
      inArray(webhookEventsTable.outcome, RECOVERABLE_OUTCOMES),
      eq(webhookEventsTable.eventType, "pull_request"),
      gt(webhookEventsTable.receivedAt, cutoff),
    ];
    const action = sql`coalesce(${webhookEventsTable.body}->>'action', '')`;

    // Held requests have no limit (mt#6029). Each was made by hand during one hold, and the
    // sweeper does not find one that asks for another review of a head that has one.
    const held = await db
      .select()
      .from(webhookEventsTable)
      .where(and(...interrupted, eq(action, HELD_REQUEST_ACTION)))
      .orderBy(desc(webhookEventsTable.receivedAt));

    const others = await db
      .select()
      .from(webhookEventsTable)
      .where(and(...interrupted, ne(action, HELD_REQUEST_ACTION)))
      // Interrupted reviews before every other delivery, so that the limit never cuts one off for
      // a label or an edit. The newest first: older ones are the likeliest to be superseded, and
      // the sweeper finds a head that has no review even when its event is cut off.
      .orderBy(desc(inArray(action, RECOVERABLE_ACTIONS)), desc(webhookEventsTable.receivedAt))
      .limit(recoveryCfg.maxRows);
    rows = [...held, ...others];
  } catch (err: unknown) {
    log.error("boot_recovery.query_failed", {
      event: "boot_recovery.query_failed",
      ...extractPgErrorContext(err),
    });
    return { candidates: 0, dispatched: 0, malformed: 0 };
  }

  if (rows.length === 0) {
    log.info("boot_recovery.none_found", { event: "boot_recovery.none_found" });
    return { candidates: 0, dispatched: 0, malformed: 0 };
  }

  let dispatched = 0;
  let malformed = 0;
  let skipped = 0;

  // A skipped row gets a terminal outcome so the next boot does not find it again.
  const skip = (
    row: WebhookEventRecord,
    reason: RecoverySkip["reason"],
    target?: RecoveryTarget
  ) => {
    skipped++;
    const info: RecoverySkip = {
      deliveryId: row.deliveryId,
      reason,
      action: eventAction(row) ?? null,
      prNumber: target?.prNumber ?? null,
      headSha: target?.headSha ?? null,
    };
    log.info("boot_recovery.skip", {
      event: "boot_recovery.skip",
      delivery_id: info.deliveryId,
      reason: info.reason,
      action: info.action,
      pr: info.prNumber,
      head_sha: info.headSha,
      ...(target ? { owner: target.owner, repo: target.repo } : {}),
    });
    checks.onSkip?.(info);
    void updateOutcome(db, row.deliveryId, "skipped");
  };

  const byPullRequest = new Map<string, RecoveryCandidate[]>();
  for (const row of rows) {
    if (!isReviewTriggerEvent(row)) {
      skip(row, "not_a_review_event");
      continue;
    }
    const target = extractRecoveryTarget(row);
    if (!target) {
      malformed++;
      log.warn("boot_recovery.malformed_row", {
        event: "boot_recovery.malformed_row",
        delivery_id: row.deliveryId,
        outcome: row.outcome,
      });
      continue;
    }
    const key = pullRequestKey(target);
    byPullRequest.set(key, [...(byPullRequest.get(key) ?? []), { row, target }]);
  }

  // Each pull request has an independent timeout. chooseRecovery handles
  // missing snapshots, including the stricter policy for readiness events.
  const readSnapshot = (candidate: RecoveryCandidate): Promise<PullRequestSnapshot> | null => {
    const lookup = checks.lookupPullRequest;
    if (!lookup) return null;
    return withTimeout("boot_recovery.lookup", config.githubTimeoutMs, (signal) =>
      lookup(candidate.target, signal)
    );
  };

  const lookupFailed = (candidate: RecoveryCandidate, err: unknown): "not_found" | null => {
    log.warn("boot_recovery.lookup_failed", {
      event: "boot_recovery.lookup_failed",
      pr: candidate.target.prNumber,
      error: getLoggableErrorSummary(err),
    });
    return err instanceof PullRequestNotFoundError ? "not_found" : null;
  };

  const snapshotFor = async (
    candidates: RecoveryCandidate[]
  ): Promise<PullRequestSnapshot | "not_found" | null> => {
    const first = candidates[0];
    if (!first) return null;
    try {
      return await readSnapshot(first);
    } catch (err: unknown) {
      return lookupFailed(first, err);
    }
  };

  // A request with no head cannot be reviewed without the pull request, so its read is tried
  // again (mt#6129), for as long as this process starts reviews.
  const retriedSnapshotFor = async (
    first: RecoveryCandidate
  ): Promise<PullRequestSnapshot | "not_found" | null> => {
    const keepTrying = () => checks.work?.startsReviews ?? true;
    const baseMs = checks.readRetryBaseMs ?? PR_READ_RETRY_BASE_MS;
    if (!checks.lookupPullRequest || !keepTrying()) return null;
    try {
      await sleep(baseMs);
      return await retryPullRequestRead(
        async () => (await readSnapshot(first)) as PullRequestSnapshot,
        baseMs,
        keepTrying
      );
    } catch (err: unknown) {
      return lookupFailed(first, err);
    }
  };

  const dispatch = ({ row, target }: RecoveryCandidate): void => {
    // A lookup can finish after shutdown, or after a restart became due. Leave
    // undispatched rows pending so the replacement process can recover them.
    const { work } = checks;
    if (work && !work.startsReviews) return;
    const recoveredDeliveryId = `recovered-${row.deliveryId}`;

    log.info("boot_recovery.dispatch", {
      event: "boot_recovery.dispatch",
      delivery_id: recoveredDeliveryId,
      original_delivery_id: row.deliveryId,
      owner: target.owner,
      repo: target.repo,
      pr: target.prNumber,
      head_sha: target.headSha,
      received_at: row.receivedAt.toISOString(),
      prior_outcome: row.outcome,
    });

    // Detached: dispatch and move on. Persist the eventual outcome back
    // onto the ORIGINAL row (row.deliveryId) so a subsequent boot doesn't
    // keep re-discovering it as a recovery candidate.
    const run = () =>
      runReviewFn(
        config,
        target.owner,
        target.repo,
        target.prNumber,
        target.prAuthorLogin,
        recoveredDeliveryId,
        target.headSha,
        { ...deps, db }
      );
    const completion = (work ? work.review(run) : run())
      .then(async (result: ReviewResult) => {
        log.info("boot_recovery.result", {
          event: "boot_recovery.result",
          delivery_id: recoveredDeliveryId,
          original_delivery_id: row.deliveryId,
          status: result.status,
          reason: result.reason,
        });

        // The OLD process may still legitimately hold the mt#1907 in-flight
        // marker if it hasn't finished draining yet (Railway overlap
        // window) — runReview's own marker check already returned this
        // skip; leave the row's outcome untouched so the process that
        // actually owns the review is the one that finalizes it. See this
        // file's header comment.
        if (result.status === "skipped" && result.reason === "concurrent_inflight") {
          log.info("boot_recovery.skip_concurrent_inflight", {
            event: "boot_recovery.skip_concurrent_inflight",
            delivery_id: recoveredDeliveryId,
            original_delivery_id: row.deliveryId,
          });
          return;
        }

        const outcome: WebhookOutcome =
          result.status === "reviewed"
            ? "review_submitted"
            : result.status === "skipped"
              ? "skipped"
              : "failed_at_reviewer";

        if (outcome === "failed_at_reviewer") {
          // mt#4881: same outcome write as before, plus the operator alert.
          // 33 of the measured 88 failures carry stage "boot_recovery" — a seam
          // that only covered server.ts would leave ~38% of the class dark.
          await recordReviewFailure(
            db,
            {
              owner: target.owner,
              repo: target.repo,
              prNumber: target.prNumber,
              headSha: target.headSha,
              deliveryId: row.deliveryId,
              stage: "boot_recovery",
              message: result.reason ?? "recovered review did not complete with status=reviewed",
            },
            { askEmitter }
          );
        } else {
          await updateOutcome(db, row.deliveryId, outcome);
        }
      })
      .catch(async (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        const isSizeRefusal = err instanceof UnavailableDiffError;
        const examinedHeadSha = isSizeRefusal && err.headSha ? err.headSha : target.headSha;
        log.error("boot_recovery.error", {
          event: "boot_recovery.error",
          delivery_id: recoveredDeliveryId,
          original_delivery_id: row.deliveryId,
          error: getLoggableErrorSummary(err),
        });
        // mt#4881: the thrown half of the boot-recovery path.
        await recordReviewFailure(
          db,
          {
            owner: target.owner,
            repo: target.repo,
            prNumber: target.prNumber,
            headSha: examinedHeadSha,
            deliveryId: row.deliveryId,
            stage: "boot_recovery",
            message,
          },
          { askEmitter }
        );
        if (isSizeRefusal) {
          await updateSizeSkippedStatusCommentSafe({
            owner: target.owner,
            repo: target.repo,
            prNumber: target.prNumber,
            examinedHeadSha,
            timeoutMs: config.githubTimeoutMs,
            lookupSnapshot: checks.lookupPullRequest,
            writeComment:
              checks.writeStatusComment ??
              ((o, r, p, b) => writeStatusCommentWithConfig(config, o, r, p, b)),
          });
          await publishDiffTooLargeFailureCheckSafe({
            owner: target.owner,
            repo: target.repo,
            prNumber: target.prNumber,
            headSha: examinedHeadSha,
            config,
            publishOverride: checks.publishTerminalCheckRun,
          });
        }
      });

    work?.follow(completion);
    dispatched++;
  };

  await Promise.all(
    [...byPullRequest.values()].map(async (candidates) => {
      const recover = (
        group: RecoveryCandidate[],
        snapshot: PullRequestSnapshot | "not_found" | null
      ) => {
        // A 404 settles only a request without a head, which cannot be reviewed without the pull
        // request and would be read again at every start. A group with a known head is treated
        // as after any failed read.
        let rest = group;
        if (snapshot === "not_found") {
          rest = group.filter(({ target }) => target.headSha !== HEAD_NOT_READ);
          for (const { row, target } of group) {
            if (target.headSha !== HEAD_NOT_READ) continue;
            // GitHub also answers 404 when the App has lost access, so this is left to be seen.
            log.warn("boot_recovery.request_dropped_pr_not_found", {
              event: "boot_recovery.request_dropped_pr_not_found",
              delivery_id: row.deliveryId,
              owner: target.owner,
              repo: target.repo,
              pr: target.prNumber,
              hint:
                "The stored review request was dropped. If the pull request exists, check the " +
                "App's access to the repository and write /review again.",
            });
            skip(row, "pr_not_found", target);
          }
        }
        const { review, skips } = chooseRecovery(rest, snapshot === "not_found" ? null : snapshot);
        for (const [candidate, reason] of skips) skip(candidate.row, reason, candidate.target);
        if (review !== null) dispatch(review);
      };

      const snapshot = await snapshotFor(candidates);
      const unread = candidates.filter(({ target }) => target.headSha === HEAD_NOT_READ);
      const first = unread[0];
      if (snapshot !== null || first === undefined) return recover(candidates, snapshot);
      // A known head goes now; only the request without one waits for further reads.
      recover(
        candidates.filter((candidate) => !unread.includes(candidate)),
        null
      );
      recover(unread, await retriedSnapshotFor(first));
    })
  );

  log.info("boot_recovery.completed", {
    event: "boot_recovery.completed",
    candidates: rows.length,
    dispatched,
    malformed,
    skipped,
  });

  return { candidates: rows.length, dispatched, malformed };
}
