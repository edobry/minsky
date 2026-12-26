/**
 * Reviewer-bot status widget (mt#2076).
 *
 * Answers: "Is the reviewer keeping up, and is it still calibrated?"
 *
 * Data-access is hybrid (per the mt#2075 design doc):
 *   - HTTP GET to reviewer `/health` → liveness, inflightCount, provider, model,
 *     tier2Enabled. Drives A1 (service unreachable).
 *   - Direct Postgres reads (via getSharedPersistenceService) against four
 *     reviewer tables: reviewer_inflight_reviews, reviewer_convergence_metrics,
 *     review_timing, reviewer_webhook_events.
 *
 * CRITICAL implementation notes (verified 2026-06-04):
 *   - reviewer_webhook_events uses `received_at` NOT `created_at`.
 *   - The "Recent mt# tasks reviewed" field reads `head_ref` from
 *     reviewer_convergence_metrics — the new nullable column added in mt#2076
 *     Part A (migration 0005_large_multiple_man.sql). Old rows remain NULL.
 *
 * Follows the `mcp-server-status` widget's testable-factory pattern:
 * pure logic lives in `createReviewerBotStatusWidget(deps)` with injectable IO;
 * the real-wired export `reviewerBotStatusWidget` binds the live probe + DB.
 *
 * ## Project scope (mt#4746) — PARTIAL, by construction
 *
 * `?project=<owner/repo slug>` filters the three tables that carry direct
 * repo attribution — `reviewer_convergence_metrics` (`pr_owner`/`pr_repo`),
 * `review_timing` (`pr_owner`/`pr_repo`), and `reviewer_inflight_reviews`
 * (`owner`/`repo`) — via a plain equality filter on those ALREADY-PRESENT
 * text columns, not a join: `projects.slug` IS the `owner/repo` string
 * (mt#2416), so once `resolveCockpitProjectScope` confirms the requested
 * slug resolves to a real project row, the same slug string (split on `/`)
 * is the exact repo-scope filter value.
 *
 * `reviewer_webhook_events` carries NO owner/repo column at all (see
 * `services/reviewer/migrations/pg/0001_webhook_events.sql`) — its only repo
 * signal is embedded inside the raw `body` jsonb payload, which this widget
 * has never parsed. Four fields derived from it — `reviewCount24h`,
 * `failureCount24h`, `lastError`, and `lastWebhookReceivedAt` — therefore
 * stay GLOBAL (all-repos) even when `?project=` is set. This is a genuine
 * partial-filter gap, not an oversight: closing it needs either a schema
 * migration adding owner/repo columns to that table, or parsing them out of
 * `body` per-row, and mt#4746's own scope is threading `?project=` through
 * existing columns, not schema work. Consequence worth knowing: A3
 * (failure-rate spike) is computed from these two unscoped fields, so it
 * reflects ALL repos' failure rate even in a scoped view — the other five
 * anomalies (A1, A2, A4, A5, A6) are computed from scoped fields and are
 * accurate per-project.
 */

import type { WidgetModule, WidgetContext, WidgetData } from "../types";
import type { ScopeResolverDb } from "@minsky/domain/project/scope-resolver";
import { log } from "@minsky/shared/logger";
import { createEpochKeyedCache, getSharedPersistenceService } from "../shared-persistence";
import { describeWidgetDegradedReason } from "../db-providers";
import {
  GENERIC_REMEDY,
  resolveDeclaredTarget,
  REVIEWER_PORTS,
  reviewerOwner,
  type DeclaredTarget,
  type ReadOwnership,
} from "./declared-target";
import {
  createCheckoutStalenessCheck,
  createServiceRuntimeReader,
  probeHealthEndpoint,
  type CheckStalenessFn,
  type ProbeEndpointFn,
  type ServiceRuntimePayload,
  type ServiceRuntimeTarget,
} from "./service-runtime";
import {
  createRestartDataReader,
  isRestartLoop,
  toRestartPayload,
  type ServiceRestartData,
  type ServiceRestartPayload,
} from "./service-restarts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Fallback reviewer health endpoint: the Railway deployment's generated domain
 * (`minsky-reviewer-webhook-production.up.railway.app`). Used only when neither
 * MINSKY_REVIEWER_HEALTH_URL nor the reviewer's deploy.config.ts can be read.
 */
export const FALLBACK_REVIEWER_HEALTH_URL =
  "https://minsky-reviewer-webhook-production.up.railway.app/health";

/** Service name whose deploy.config.ts declares the reviewer deployment. */
export const REVIEWER_SERVICE = "reviewer";

/** What a reviewer probe targets, and what to tell the operator if it fails. */
export interface ReviewerEndpoint {
  /** Ownership or the external route is unknown. Never probe a fallback. */
  blocked?: true;
  /** It runs in the local cluster, so the tray's restart records are not about it. */
  inCluster?: true;
  /** The declared (or overriding) health URL: the path GitHub uses when the service has a public one. */
  url: string;
  remedy: string;
  /**
   * The process and public probe URLs and the declared restart facts (mt#5483).
   * An override or the fallback is one endpoint the declaration says nothing
   * about: it is probed as the process, with no public URL and no restart facts.
   */
  runtime: ServiceRuntimeTarget;
}

/** The probe target for an endpoint the deploy config does not describe. */
function undeclaredEndpoint(url: string): ReviewerEndpoint {
  return {
    url,
    remedy: GENERIC_REMEDY,
    runtime: {
      processHealthUrl: url,
      publicHealthUrl: null,
      restartCommand: null,
      restartExpectedWithinSeconds: null,
    },
  };
}

function blockedEndpoint(remedy: string): ReviewerEndpoint {
  return { ...undeclaredEndpoint(""), blocked: true, remedy };
}

/** The Reviewer in the local cluster: the same service and public address, on another port. */
function clusterEndpoint(target: Partial<DeclaredTarget> | null): ReviewerEndpoint {
  const unavailable = "Check the Reviewer's local deployment declaration.";
  if (target?.platform !== "local" || !target.processHealthUrl) {
    return blockedEndpoint(unavailable);
  }
  try {
    const processUrl = new URL(target.processHealthUrl);
    processUrl.port = String(REVIEWER_PORTS.external);
    const publicHealthUrl = target.publicHealthUrl ?? null;
    return {
      inCluster: true,
      url: publicHealthUrl ?? processUrl.href,
      remedy: "Check the Reviewer in the local cluster. Keep the Mac's own Reviewer stopped.",
      runtime: {
        processHealthUrl: processUrl.href,
        publicHealthUrl,
        restartCommand: null,
        restartExpectedWithinSeconds: null,
      },
    };
  } catch {
    // intentional-swallow: an invalid declared URL cannot establish readiness.
    return blockedEndpoint(unavailable);
  }
}

/**
 * Resolve the reviewer probe URL and its A1 recovery text in ONE step, so the
 * advice can never describe a different endpoint than the one probed (mt#5480):
 * MINSKY_REVIEWER_HEALTH_URL when set, else the `healthUrl` declared in
 * services/reviewer/deploy.config.ts (mt#5327 — a local Funnel host since
 * 2026-12-15) with the declared platform's remedy, else
 * {@link FALLBACK_REVIEWER_HEALTH_URL}. The override and the fallback are
 * endpoints the declaration says nothing about, so both get the generic remedy.
 */
export async function resolveReviewerEndpoint(
  declared: () => Promise<
    ({ healthUrl: string | null } & Partial<Omit<DeclaredTarget, "healthUrl">>) | null
  > = () => resolveDeclaredTarget(REVIEWER_SERVICE),
  env: NodeJS.ProcessEnv = process.env,
  readOwnership?: ReadOwnership
): Promise<ReviewerEndpoint> {
  const override = env.MINSKY_REVIEWER_HEALTH_URL;
  if (override) return undeclaredEndpoint(override);
  const target = await declared().catch(() => null);
  if (target?.platform === "local" || target?.platform === null || !target) {
    const owner = await reviewerOwner(env, readOwnership);
    if (owner === "invalid") {
      return blockedEndpoint("Check local-service-ownership.json with both owners offline.");
    }
    if (owner === "external") return clusterEndpoint(target);
  }
  if (target?.healthUrl) {
    return {
      url: target.healthUrl,
      remedy: target.remedy ?? GENERIC_REMEDY,
      runtime: {
        processHealthUrl: target.processHealthUrl ?? target.healthUrl,
        publicHealthUrl: target.publicHealthUrl ?? null,
        restartCommand: target.restartCommand ?? null,
        restartExpectedWithinSeconds: target.restartExpectedWithinSeconds ?? null,
      },
    };
  }
  return undeclaredEndpoint(FALLBACK_REVIEWER_HEALTH_URL);
}

/** The reviewer health URL to probe; see {@link resolveReviewerEndpoint}. */
export async function resolveReviewerHealthUrl(
  declared?: () => Promise<{ healthUrl: string | null } | null>
): Promise<string> {
  return (await resolveReviewerEndpoint(declared)).url;
}

/** The card's poll interval; also the allowance the runtime reader adds to declared bounds. */
const POLL_INTERVAL_MS = 30_000;

/** Window for throughput, failure-rate, and latency queries. */
export const WINDOW_24H_MS = 24 * 60 * 60 * 1_000;

/** Window for 7-day token/cost medians (mt#2288). */
const WINDOW_7D_MS = 7 * 24 * 60 * 60 * 1_000;

/** A2 — stale in-flight: acquired_at older than this many ms. */
export const A2_STALE_INFLIGHT_TTL_MS = 10 * 60 * 1_000; // 10 min

/** A2 threshold: at least this many stale in-flight rows fires A2. */
const A2_STALE_INFLIGHT_THRESHOLD = 1;

/** A3 — failure-rate spike: failure fraction exceeding this fires A3. */
const A3_FAILURE_RATE_THRESHOLD = 0.5; // 50 %

/** A3 minimum window size to avoid trivial zero/one-event fractions. */
const A3_MIN_SAMPLE_SIZE = 5;

/** A4 — latency regression: P95 exceeding this fires A4. */
const A4_LATENCY_P95_MS_THRESHOLD = 120_000; // 120 s

/** A5 — cost trend: 24h median cost diverging from the 7d median by more than
 * this fraction fires A5 (mt#2288). */
const A5_COST_TREND_THRESHOLD = 0.5; // 50 %

/** A6 — verdict drift: any verdict's 24h ratio diverging from its 7d ratio by
 * more than this many percentage points fires A6 (mt#2287). */
const A6_VERDICT_DRIFT_THRESHOLD = 0.2; // 20 percentage points

/** A6 minimum sample size (per window) to avoid trivial zero/one-event drift
 * on low-volume windows — mirrors the A3_MIN_SAMPLE_SIZE pattern. */
const A6_MIN_SAMPLE_SIZE = 3;

/** Number of recent mt# task IDs to surface. */
const RECENT_TASKS_LIMIT = 5;

/**
 * Max stats queries in flight at once (mt#2765). Kept well under the shared
 * provider pool's max (15, postgres-provider.ts DEFAULT_POSTGRES_MAX_CONNECTIONS):
 * more than pool-max concurrent queries wedge postgres-js against the Supabase
 * transaction pooler (queries queue client-side and never settle), and this
 * widget's 15-query fan-out was exactly pool max — one racing sweeper query or a
 * second fetch pushed it over. Concurrent fetches are additionally single-flighted
 * in the widget factory so cross-request fan-out cannot multiply.
 *
 * Static by design (PR #1895 R1): the pool max is itself a hardcoded default
 * today; if maxConnections ever becomes operator-tunable, derive this bound
 * from the provider's resolved value with a safety margin instead.
 */
const QUERY_CONCURRENCY_LIMIT = 4;

/**
 * Deadline for the whole DB-stats phase (mt#2765). On expiry the fetch returns
 * db:null (fields render as "—") with a rate-limited warn instead of holding
 * the HTTP request open indefinitely.
 */
const DB_STATS_TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------------------
// Regex for extracting Minsky task IDs from branch names.
// Replicates extractTaskIdFromBranch from services/reviewer/src/server.ts:127
// (cockpit is a separate module graph — the function is trivially replicated).
// Case-insensitive so `Task/MT-123` and `task/mt-123` both parse.
// ---------------------------------------------------------------------------
const BRANCH_TASK_ID_RE = /^task\/mt-(\d+)(?:[-/_.].*)?$/i;

/** Extract a Minsky task ID from a PR head branch name, or return null.
 * Empty-string headRef is treated the same as null (returns null). */
export function extractTaskIdFromBranch(headRef: string | null | undefined): string | null {
  if (!headRef) return null;
  const match = BRANCH_TASK_ID_RE.exec(headRef);
  return match ? `mt#${match[1]}` : null;
}

// ---------------------------------------------------------------------------
// Payload shape (consumed by ReviewerBotStatus.tsx)
// ---------------------------------------------------------------------------

/** Health probe result (from /health HTTP endpoint). */
export interface ReviewerHealthProbeResult {
  ok: boolean;
  statusCode: number | null;
  inflightCount: number | null;
  provider: string | null;
  model: string | null;
  tier2Enabled: boolean | null;
  /**
   * Recovery text for the endpoint this probe actually targeted (mt#5480).
   * Optional so seam-injected probes need not supply it.
   */
  remedy?: string;
}

/**
 * Verdict counts, keyed by GitHub review event (lowercased, camelCase for
 * request_changes). Mirrors the `verdict` column's accepted values on
 * reviewer_convergence_metrics (mt#2287).
 */
export interface VerdictCounts {
  approve: number;
  requestChanges: number;
  comment: number;
}

/** DB-backed statistics (from direct Postgres queries). */
export interface ReviewerDbStats {
  /** Review count in the last 24h (throughput). */
  reviewCount24h: number;
  /** Count of failed webhook events in the last 24h. */
  failureCount24h: number;
  /** Last error details string or null. */
  lastError: string | null;
  /** Recent mt# task IDs from head_ref on reviewer_convergence_metrics. */
  recentTaskIds: string[];
  /** Average total_wall_clock_ms over the last 24h (ms), or null. */
  avgLatencyMs: number | null;
  /** P95 total_wall_clock_ms over the last 24h (ms), or null. */
  p95LatencyMs: number | null;
  /** Count of stale in-flight reviews (acquired_at > A2_STALE_INFLIGHT_TTL_MS ago). */
  staleInflightCount: number;
  /** Count of rate-limit hits in the last 24h (from retry_outcomes). */
  rateLimitHitCount24h: number;
  /** ISO timestamp of the last received webhook event, or null. */
  lastWebhookReceivedAt: string | null;
  /**
   * When the most recently started review of the last 24h began: its
   * `review_timing` row's write time less its wall-clock duration, or null
   * when there is none. A row is written when a review ends, whatever started
   * it (a webhook, the sweeper, boot recovery), so the start is the widget's
   * evidence that a PR was pushed, independent of whether GitHub's delivery
   * arrived. The write time alone would count a long review against the
   * webhook that started it.
   */
  lastReviewStartedAt: string | null;
  /** Median total tokens (input+output) per model-invoking review, last 24h (mt#2288). */
  medianTokens24h: number | null;
  /** Median total tokens per model-invoking review, last 7d. */
  medianTokens7d: number | null;
  /** Median USD cost per priced review, last 24h. */
  medianCostUsd24h: number | null;
  /** Median USD cost per priced review, last 7d. */
  medianCostUsd7d: number | null;
  /** Aggregate cache-hit ratio (SUM cached / SUM input tokens) over model-invoking reviews, 24h (mt#2721). */
  cacheHitRatio24h: number | null;
  /** Verdict counts (approve / requestChanges / comment) in the last 24h (mt#2287). */
  verdictCounts24h: VerdictCounts;
  /** Verdict counts (approve / requestChanges / comment) in the last 7d (mt#2287). */
  verdictCounts7d: VerdictCounts;
  /**
   * Count of DB queries that failed during THIS fetch cycle (mt#2758). A query
   * "fails" whenever its result could not be obtained for real — the
   * underlying `queryRows` call threw/rejected, OR the query layer had no live
   * connection at all (see `buildQueryRows`'s no-connection fallback) — as
   * opposed to succeeding with zero rows. Both cases resolve every affected
   * field to its empty default (0 / null / []), which is otherwise
   * indistinguishable from "genuinely no data yet" (the mt#2757/mt#2076
   * incident: every query threw NOT_TAGGED_CALL for ~5 weeks while the widget
   * rendered healthy zeros). 0 means every query that ran this cycle
   * succeeded; see `queryTotalCount` for the denominator.
   */
  queryFailureCount: number;
  /**
   * Total DB queries attempted during this fetch cycle (currently 15).
   * Denominator for `queryFailureCount` — lets a consumer distinguish "a
   * couple of queries failed" (partial degradation) from "every query failed"
   * (the DB is effectively unreachable and every field below is a
   * placeholder, not a real value) without hardcoding the query count.
   */
  queryTotalCount: number;
}

export interface ReviewerBotStatusPayload {
  /** How to recover the service on its declared platform; set while A1 fires (mt#5480). */
  remedy: string | null;
  /** Core liveness (from /health probe). */
  health: {
    ok: boolean;
    statusCode: number | null;
    lastProbeAt: string;
    /** In-flight review count from the /health endpoint (real-time). */
    inflightCount: number | null;
    provider: string | null;
    model: string | null;
    tier2Enabled: boolean | null;
  };
  /** Postgres-backed statistics. Null when the DB is unreachable. */
  db: ReviewerDbStats | null;
  /**
   * What the running process reports about itself, and how it compares with
   * its checkout (mt#5483). The same block the MCP card carries. Null when the
   * widget was built on a ready-made probe result with no endpoints to read.
   */
  runtime: ServiceRuntimePayload | null;
  /**
   * The restart row as every status card carries it: the count, "unknown"
   * with its reason when the source could not answer, and the last exit when
   * it was a crash. Null when there is no restart source.
   */
  restarts: ServiceRestartPayload | null;
  anomalies: {
    /**
     * A1 — the reviewer is not reachable end to end: the process does not
     * answer, or it does and its public URL (the path GitHub uses) does not.
     * `runtime.reachability` says which.
     */
    a1ServiceUnreachable: boolean;
    /** A2 — stale in-flight marker(s) (stuck review / crashed worker). */
    a2StaleInflight: boolean;
    /** A3 — failure-rate spike (>50% failures in last 24h, sample ≥5). */
    a3FailureRateSpike: boolean;
    /** A4 — latency regression (P95 > 120s in last 24h). */
    a4LatencyRegression: boolean;
    /** A5 — cost trend: 24h median cost diverged >50% from 7d median cost (mt#2288). */
    a5CostTrend: boolean;
    /** A6 — verdict drift: any verdict's 24h ratio diverged >20pp from its 7d ratio (mt#2287). */
    a6VerdictDrift: boolean;
    /** A7 — behind the checkout for longer than the declared restart bound (mt#5483). */
    a7RestartOverdue: boolean;
    /** A8 — the service reports its schema `behind` (or `unknown` past one poll). */
    a8SchemaNotCurrent: boolean;
    /**
     * A9 — the reviewer answers end to end, yet a review started more than
     * the stale-in-flight TTL after the last webhook arrived: that review was
     * probably not started by a delivery, so GitHub's webhooks may not be
     * arriving. A suspicion; see {@link reviewStartedWithoutWebhook}.
     */
    a9WebhooksNotArriving: boolean;
    /**
     * A10 — restart loop: more than 3 in the last hour. Counts crashes where
     * the source tells them from intended restarts, every restart otherwise.
     */
    a10RestartLoop: boolean;
  };
}

/**
 * A9: whether a review STARTED later than the newest webhook plausibly accounts for.
 *
 * A heuristic, not an attribution. A webhook starts its review at once, so a
 * review that began more than the stale-in-flight TTL after the newest webhook
 * was probably started by something else (the sweeper, which runs at that same
 * interval, or boot recovery): a PR was pushed and no delivery arrived for it.
 * A review held in the queue that long after its own webhook reads the same,
 * which is why the card words this as a suspicion and points at GitHub's
 * delivery history. No webhook on record at all, with a review on record, is
 * the same finding.
 */
export function reviewStartedWithoutWebhook(
  lastReviewStartedAt: string | null,
  lastWebhookReceivedAt: string | null
): boolean {
  if (lastReviewStartedAt === null) return false;
  const reviewMs = Date.parse(lastReviewStartedAt);
  if (Number.isNaN(reviewMs)) return false;
  if (lastWebhookReceivedAt === null) return true;
  const webhookMs = Date.parse(lastWebhookReceivedAt);
  if (Number.isNaN(webhookMs)) return false;
  return reviewMs - webhookMs > A2_STALE_INFLIGHT_TTL_MS;
}

// ---------------------------------------------------------------------------
// Injectable IO seams
// ---------------------------------------------------------------------------

/**
 * Seam: probe the reviewer /health endpoint. Must resolve (never reject).
 * Returns ok:false when the service is unreachable.
 */
export type ProbeHealthFn = () => Promise<ReviewerHealthProbeResult>;

/**
 * Seam: execute a parameterized SQL query against the shared DB and return rows.
 * The cockpit reads reviewer tables directly (shared Postgres, separate schema).
 * Must resolve (never reject) — returns [] on any error.
 *
 * The `params` array contains positional bind values corresponding to $1, $2, ...
 * placeholders in the SQL string. All values in queries here are
 * internally-generated (ISO timestamps + integer constants), so SQL injection is
 * not a live risk — but we parameterize anyway as a hardening measure and to
 * match pg best practices (future-proofing if user-supplied values are added).
 *
 * `onFailure` (mt#2758) is an optional per-call signal invoked whenever the
 * query could not really be run (as opposed to running and returning zero
 * rows). Implementations that swallow their own errors internally (e.g.
 * `createUnsafeQueryRows`) MUST invoke it from their catch block — that's the
 * only way a per-fetch-cycle failure counter can see a failure that never
 * rejects the returned promise. Implementations are free to ignore the
 * parameter (existing test doubles do); a raw rejection is still counted by
 * the caller (`fetchDbStats`'s `countedQuery` wrapper) as a fallback.
 */
export type QueryRowsFn = (
  sql: string,
  params?: unknown[],
  onFailure?: () => void
) => Promise<Record<string, unknown>[]>;

/** How the widget finds and probes the reviewer's endpoints (mt#5483). */
export interface ReviewerEndpointDeps {
  /** Resolve the probe targets and remedy. Must resolve (never reject). */
  resolve: () => Promise<ReviewerEndpoint>;
  probe: ProbeEndpointFn;
  /** Compare the running commit with the checkout. Absent: no checkout row. */
  checkStaleness?: CheckStalenessFn;
}

export interface ReviewerBotStatusDeps {
  /**
   * Supply a ready-made probe result. Used only when {@link endpoints} is
   * absent, and then the payload carries no `runtime` block.
   */
  probeHealth?: ProbeHealthFn;
  /** Probe the declared endpoints and read the runtime facts off the answer. */
  endpoints?: ReviewerEndpointDeps;
  /**
   * How to recover the service on its declared platform (mt#5480), shown in the
   * A1 banner. Optional so existing seam-injected callers need not supply it.
   */
  resolveRemedy?: () => Promise<string>;
  /**
   * Fetch restart counts, or null when the platform has no restart source.
   * Absent, or rejecting, reads the same as null: no restart row.
   */
  getRestartData?: () => Promise<ServiceRestartData | null>;
  queryRows: QueryRowsFn;
  now: () => number;
  /** Test seam: override the DB-stats phase deadline (defaults to DB_STATS_TIMEOUT_MS). */
  dbStatsTimeoutMs?: number;
  /**
   * Optional test seam (mt#4746, mirrors `memories-list.ts`'s mt#4727
   * `getProjectScopeDb` seam): overrides `resolveCockpitProjectScope`'s own
   * db-fetch for the `?project=` resolution. Production callers never set
   * this.
   */
  getProjectScopeDb?: () => Promise<ScopeResolverDb | null>;
}

// ---------------------------------------------------------------------------
// Repo scope (mt#4746) — see the module docblock's "Project scope" section
// for why this is a plain equality filter over already-present text columns,
// not a join, and which fields it cannot reach.
// ---------------------------------------------------------------------------

/** A resolved, real `owner/repo` pair to filter the repo-attributed tables by. */
export interface RepoScope {
  owner: string;
  repo: string;
}

/**
 * Split a confirmed-valid `owner/repo` project slug into its two parts.
 * Returns `null` for a malformed slug (no `/`, or an empty owner/repo half)
 * so callers fail OPEN (no filter) rather than filtering on a garbage value
 * — same fail-open posture as `resolveCockpitProjectScope` itself. This
 * should only ever be called with a slug `resolveCockpitProjectScope` has
 * already confirmed resolves to a real project row, so a malformed result
 * here would indicate a project whose slug isn't `owner/repo`-shaped (not
 * expected for a GitHub-backed project per ADR-021, but handled defensively
 * rather than assumed).
 */
export function parseOwnerRepoSlug(slug: string): RepoScope | null {
  const slashIndex = slug.indexOf("/");
  if (slashIndex <= 0 || slashIndex === slug.length - 1) return null;
  const owner = slug.slice(0, slashIndex);
  const repo = slug.slice(slashIndex + 1);
  return { owner, repo };
}

/**
 * SQL fragment appending an owner/repo equality filter at placeholder
 * positions $2/$3 — every scopable query in this file has exactly ONE base
 * parameter (a window-start ISO timestamp or a limit), so the repo-scope
 * params always land at the next two positions. Returns `""` when unscoped.
 */
function repoScopeClause(repoScope: RepoScope | null, ownerCol: string, repoCol: string): string {
  return repoScope ? ` AND ${ownerCol} = $2 AND ${repoCol} = $3` : "";
}

/** The `[owner, repo]` params to append after a query's one base param, or `[]` when unscoped. */
function repoScopeParams(repoScope: RepoScope | null): [] | [string, string] {
  return repoScope ? [repoScope.owner, repoScope.repo] : [];
}

// ---------------------------------------------------------------------------
// Widget factory
// ---------------------------------------------------------------------------

export function createReviewerBotStatusWidget(deps: ReviewerBotStatusDeps): WidgetModule {
  // Single-flight: concurrent fetch() calls share ONE in-flight computation
  // (mt#2765). Without this, every polling client multiplies the query fan-out
  // (N requests x 15 queries) past the shared pool's capacity — and because the
  // cockpit frontend polls without a client-side timeout, hung requests pin the
  // endpoint permanently concurrent. Cleared on settle so sequential polls get
  // fresh data.
  //
  // Coalescing is keyed by the resolved repo-scope key (mt#4746) — the raw
  // `?project=` query param is a fine coalescing key on its own (two requests
  // for the same literal param always want the same result), so scope
  // RESOLUTION still happens once per fetch rather than once per key.
  // Previously coalesced across ALL callers unconditionally (PR #1895 R1),
  // which was valid only because the widget ignored WidgetContext entirely;
  // that stopped being true once `?project=` started affecting the result.
  const inflightByScope = new Map<string, Promise<WidgetData>>();

  const endpoints = deps.endpoints;
  const runtimeReader =
    endpoints === undefined
      ? null
      : createServiceRuntimeReader({
          probe: endpoints.probe,
          checkStaleness: endpoints.checkStaleness,
          now: deps.now,
          pollIntervalMs: POLL_INTERVAL_MS,
        });

  /** Liveness and the runtime facts, from whichever seam the widget was built on. Never throws. */
  async function readHealth(): Promise<{
    health: ReviewerHealthProbeResult;
    runtime: ServiceRuntimePayload | null;
    skipNativeRestarts?: boolean;
  }> {
    if (endpoints === undefined || runtimeReader === null) {
      const health = (await deps.probeHealth?.()) ?? {
        ok: false,
        statusCode: null,
        inflightCount: null,
        provider: null,
        model: null,
        tier2Enabled: null,
      };
      return { health, runtime: null };
    }
    const endpoint = await endpoints
      .resolve()
      .catch(() => blockedEndpoint("Check the Reviewer deployment and local ownership settings."));
    if (endpoint.blocked) {
      return {
        health: {
          ok: false,
          statusCode: null,
          inflightCount: null,
          provider: null,
          model: null,
          tier2Enabled: null,
          remedy: endpoint.remedy,
        },
        runtime: null,
        skipNativeRestarts: true,
      };
    }
    const { payload: runtime, body } = await runtimeReader.read(endpoint.runtime);
    const { process: processProbe, public: publicProbe } = runtime.reachability;
    // Reachable means GitHub can reach it: the process answers, and so does the
    // public URL when the service has one. The status shown is the failing probe's.
    const failing = !processProbe.ok
      ? processProbe
      : publicProbe?.ok === false
        ? publicProbe
        : null;
    const fields = (typeof body === "object" && body !== null ? body : {}) as Record<
      string,
      unknown
    >;
    return {
      health: {
        ok: failing === null,
        statusCode: failing === null ? processProbe.statusCode : failing.statusCode,
        inflightCount: fields["inflightCount"] != null ? Number(fields["inflightCount"]) : null,
        provider: fields["provider"] != null ? String(fields["provider"]) : null,
        model: fields["model"] != null ? String(fields["model"]) : null,
        tier2Enabled: fields["tier2Enabled"] != null ? Boolean(fields["tier2Enabled"]) : null,
        remedy: endpoint.remedy,
      },
      runtime,
      skipNativeRestarts: endpoint.inCluster,
    };
  }

  async function runFetch(ctx: WidgetContext): Promise<WidgetData> {
    try {
      const nowMs = deps.now();
      const nowIso = new Date(nowMs).toISOString();

      // 1. Liveness probe (never throws).
      const { health, runtime, skipNativeRestarts } = await readHealth();

      const a1ServiceUnreachable = !health.ok;
      // Only needed for the A1 banner; skip the config read while healthy.
      const remedy = a1ServiceUnreachable
        ? await (deps.resolveRemedy?.() ?? Promise.resolve(health.remedy ?? GENERIC_REMEDY)).catch(
            () => GENERIC_REMEDY
          )
        : null;

      // Project scope (mt#4746) — see the module docblock's "Project scope"
      // section. resolveCockpitProjectScope owns its own db-fetch and never
      // throws (fail-open to ALL_PROJECTS — PR #2056 R1); parseOwnerRepoSlug
      // only runs on a slug it already confirmed resolves to a real project.
      const { resolveCockpitProjectScope } = await import("../project-scope");
      const { isAllProjects } = await import("@minsky/domain/project/scope");
      const rawProjectParam = ctx.query?.project;
      const projectScope = await resolveCockpitProjectScope(rawProjectParam, {
        getDb: deps.getProjectScopeDb,
      });
      const repoScope: RepoScope | null =
        !isAllProjects(projectScope) && rawProjectParam
          ? parseOwnerRepoSlug(rawProjectParam)
          : null;

      // 2. DB-backed stats (degrade independently to null on any failure),
      //    raced against a hard deadline so a wedged pool can never hold the
      //    request open (mt#2765).
      let db: ReviewerDbStats | null = null;
      const timeoutMs = deps.dbStatsTimeoutMs ?? DB_STATS_TIMEOUT_MS;
      let deadlineHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        const deadline = new Promise<null>((resolve) => {
          deadlineHandle = setTimeout(() => resolve(null), timeoutMs);
          deadlineHandle.unref?.();
        });
        db = await Promise.race([fetchDbStats(deps.queryRows, nowMs, repoScope), deadline]);
        if (db === null) {
          log.warn(
            `[reviewer-bot-status] DB stats timed out after ${timeoutMs}ms — returning db:null`
          );
        }
      } catch (err) {
        // fetchDbStats' per-query catches make a throw here unexpected — log it
        // (rate-limited) rather than masking it silently (PR #1895 R1).
        warnQueryFailure(err);
        db = null;
      } finally {
        if (deadlineHandle) clearTimeout(deadlineHandle);
      }

      // 3. Anomaly computation.
      const a2StaleInflight = db !== null && db.staleInflightCount >= A2_STALE_INFLIGHT_THRESHOLD;

      const totalEvents24h = db !== null ? db.reviewCount24h + db.failureCount24h : 0;
      const a3FailureRateSpike =
        db !== null &&
        totalEvents24h >= A3_MIN_SAMPLE_SIZE &&
        db.reviewCount24h + db.failureCount24h > 0 &&
        db.failureCount24h / (db.reviewCount24h + db.failureCount24h) > A3_FAILURE_RATE_THRESHOLD;

      const a4LatencyRegression =
        db !== null && db.p95LatencyMs !== null && db.p95LatencyMs > A4_LATENCY_P95_MS_THRESHOLD;

      // A5 — cost trend: 24h median cost diverged >50% from the 7d median (mt#2288).
      // Requires both medians present and a non-zero 7d baseline.
      const a5CostTrend =
        db !== null &&
        db.medianCostUsd24h !== null &&
        db.medianCostUsd7d !== null &&
        db.medianCostUsd7d > 0 &&
        Math.abs(db.medianCostUsd24h - db.medianCostUsd7d) / db.medianCostUsd7d >
          A5_COST_TREND_THRESHOLD;

      // A6 — verdict drift: any verdict's 24h ratio diverged >20pp from its
      // 7d ratio (mt#2287). Gated on both windows having >= A6_MIN_SAMPLE_SIZE
      // verdicts total, mirroring A3's min-sample gate — otherwise a single
      // review in an otherwise-empty window trivially "drifts" 100pp.
      const a6VerdictDrift =
        db !== null &&
        verdictTotal(db.verdictCounts24h) >= A6_MIN_SAMPLE_SIZE &&
        verdictTotal(db.verdictCounts7d) >= A6_MIN_SAMPLE_SIZE &&
        (["approve", "requestChanges", "comment"] as const).some(
          (key) =>
            Math.abs(
              verdictRatio(db.verdictCounts24h, key) - verdictRatio(db.verdictCounts7d, key)
            ) > A6_VERDICT_DRIFT_THRESHOLD
        );

      // A9 — only while the reviewer answers end to end (an unreachable one is
      // A1's finding) and every stats query ran (a failed query reads as "no
      // webhook on record", which would fire this on a DB fault).
      const a9WebhooksNotArriving =
        health.ok &&
        db !== null &&
        db.queryFailureCount === 0 &&
        reviewStartedWithoutWebhook(db.lastReviewStartedAt, db.lastWebhookReceivedAt);

      // Restart history degrades on its own: a failed read blanks its row and
      // nothing else on the card.
      let restartData: ServiceRestartData | null = null;
      try {
        if (!skipNativeRestarts) restartData = (await deps.getRestartData?.()) ?? null;
      } catch {
        // intentional-swallow: an unreadable restart source is "no restart row", not a card failure.
        restartData = null;
      }

      const payload: ReviewerBotStatusPayload = {
        remedy,
        health: {
          ok: health.ok,
          statusCode: health.statusCode,
          lastProbeAt: nowIso,
          inflightCount: health.inflightCount,
          provider: health.provider,
          model: health.model,
          tier2Enabled: health.tier2Enabled,
        },
        db,
        runtime,
        restarts: toRestartPayload(restartData),
        anomalies: {
          a1ServiceUnreachable,
          a2StaleInflight,
          a3FailureRateSpike,
          a4LatencyRegression,
          a5CostTrend,
          a6VerdictDrift,
          a7RestartOverdue: runtime?.anomalies.restartOverdue ?? false,
          a8SchemaNotCurrent: runtime?.anomalies.schemaNotCurrent ?? false,
          a9WebhooksNotArriving,
          a10RestartLoop: isRestartLoop(restartData),
        },
      };

      return { state: "ok", payload };
    } catch (err) {
      return {
        state: "degraded",
        reason: describeWidgetDegradedReason("reviewer-bot status", err),
      };
    }
  }

  return {
    id: "reviewer-bot-status",
    title: "Reviewer Bot",
    updateMode: { type: "polling", intervalMs: 30_000 },
    async fetch(ctx: WidgetContext): Promise<WidgetData> {
      const scopeKey = ctx.query?.project ?? "ALL_PROJECTS";
      const existing = inflightByScope.get(scopeKey);
      if (existing) return existing;
      const promise = runFetch(ctx);
      inflightByScope.set(scopeKey, promise);
      try {
        return await promise;
      } finally {
        inflightByScope.delete(scopeKey);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// DB stats query helpers
// ---------------------------------------------------------------------------

/**
 * Compute the ISO timestamp for `windowMs` milliseconds ago.
 * Returns a literal SQL-safe ISO string for use as a query parameter.
 */
function windowStartIso(nowMs: number, windowMs: number): string {
  return new Date(nowMs - windowMs).toISOString();
}

/** Total verdict count across all three classes (mt#2287). */
function verdictTotal(counts: VerdictCounts): number {
  return counts.approve + counts.requestChanges + counts.comment;
}

/** Ratio of one verdict class within its window's total. 0 when the window has no verdicts. */
function verdictRatio(counts: VerdictCounts, key: keyof VerdictCounts): number {
  const total = verdictTotal(counts);
  return total > 0 ? counts[key] / total : 0;
}

/**
 * Run query thunks with at most `limit` in flight, resolving to results in
 * submission order (mt#2765). A thunk that rejects yields `fallback` for its
 * slot — preserving the old Promise.allSettled semantics where one failing
 * query degrades only its own field. Exported for tests.
 */
export async function runQueriesWithLimit<T>(
  thunks: Array<() => Promise<T>>,
  limit: number,
  fallback: T
): Promise<T[]> {
  const results = new Array<T>(thunks.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, thunks.length)) }, async () => {
    while (next < thunks.length) {
      const i = next++;
      const thunk = thunks[i];
      if (!thunk) continue;
      try {
        results[i] = await thunk();
      } catch {
        results[i] = fallback;
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Fetch all DB-backed reviewer stats. Queries run through a bounded-concurrency
 * runner (QUERY_CONCURRENCY_LIMIT, mt#2765) instead of an unbounded
 * Promise.allSettled fan-out — 15 parallel queries was exactly the shared
 * pool's max and wedged it whenever anything else raced. Each query still
 * degrades independently: a failing query yields [] for only THAT field.
 *
 * Note on parameterization: all bind values ($1, $2) are internally-generated
 * ISO timestamps and integer constants — not user-supplied input. We
 * parameterize anyway per pg best practices and for future-proofing.
 */
async function fetchDbStats(
  queryRows: QueryRowsFn,
  nowMs: number,
  repoScope: RepoScope | null = null
): Promise<ReviewerDbStats> {
  const window24hIso = windowStartIso(nowMs, WINDOW_24H_MS);
  const window7dIso = windowStartIso(nowMs, WINDOW_7D_MS);
  const staleThresholdIso = windowStartIso(nowMs, A2_STALE_INFLIGHT_TTL_MS);

  // Per-fetch-cycle failure counter (mt#2758). Deliberately a LOCAL closure
  // variable, not module-level state: the widget single-flights concurrent
  // fetch() calls (mt#2765), so a module-level counter would leak/accumulate
  // across polls instead of reflecting only the current cycle's queries.
  let queryFailureCount = 0;
  const markFailure = () => {
    queryFailureCount++;
  };

  /**
   * Wrap a queryRows call so a failure is counted no matter which layer
   * catches it:
   *  - `createUnsafeQueryRows` (the real-wired seam) swallows the underlying
   *    error internally and never rejects — it invokes the `onFailure` param
   *    threaded through here instead.
   *  - A queryRows implementation that rejects outright (test doubles that
   *    throw directly, or any future non-swallowing implementation) is caught
   *    by the trailing `.catch` below, counted, then re-thrown so
   *    `runQueriesWithLimit`'s existing per-thunk fallback behavior (yield
   *    `fallback` for that slot) is unchanged.
   */
  function countedQuery(sql: string, params?: unknown[]): () => Promise<Record<string, unknown>[]> {
    return () => {
      // Idempotence guard (PR #1921 R1): the QueryRowsFn contract does not
      // forbid an implementation from BOTH invoking onFailure AND rejecting —
      // count each query's failure at most once regardless of which (or both)
      // signaling paths fire.
      let counted = false;
      const markOnce = (): void => {
        if (counted) return;
        counted = true;
        markFailure();
      };
      return queryRows(sql, params, markOnce).catch((err) => {
        markOnce();
        throw err;
      });
    };
  }

  const queryThunks: Array<() => Promise<Record<string, unknown>[]>> = [
    // Throughput: count of review_submitted outcomes in the last 24h
    countedQuery(
      `SELECT COUNT(*) AS count FROM reviewer_webhook_events
       WHERE outcome = 'review_submitted' AND received_at >= $1`,
      [window24hIso]
    ),
    // Failure count: any failed_at_* outcomes in the last 24h. `outcome` is the
    // webhook_outcome ENUM — Postgres has no LIKE operator for enums, so the
    // column must be cast to text for the pattern match (without the cast the
    // query errors and the runner silently zeroes the field, breaking A3).
    countedQuery(
      `SELECT COUNT(*) AS count FROM reviewer_webhook_events
       WHERE outcome::text LIKE 'failed_at_%' AND received_at >= $1`,
      [window24hIso]
    ),
    // Last error: most recent failed event details (same enum::text cast)
    countedQuery(
      `SELECT error_details, received_at FROM reviewer_webhook_events
       WHERE outcome::text LIKE 'failed_at_%' AND received_at >= $1
       ORDER BY received_at DESC LIMIT 1`,
      [window24hIso]
    ),
    // Recent mt# tasks: head_ref from convergence metrics (new column, may be NULL on old rows).
    // Empty-string head_ref is excluded by the != '' filter at the DB level.
    // Use subquery form so we can ORDER BY the aggregate without DISTINCT conflict.
    countedQuery(
      `SELECT head_ref FROM (
         SELECT head_ref, MAX(created_at) AS last_seen
         FROM reviewer_convergence_metrics
         WHERE head_ref IS NOT NULL AND head_ref != '' AND head_ref LIKE 'task/mt-%'${repoScopeClause(repoScope, "pr_owner", "pr_repo")}
         GROUP BY head_ref
         ORDER BY last_seen DESC
         LIMIT $1
       ) subq`,
      [RECENT_TASKS_LIMIT, ...repoScopeParams(repoScope)]
    ),
    // Latency: avg + percentile over last 24h
    countedQuery(
      `SELECT
         AVG(total_wall_clock_ms)::integer AS avg_ms,
         PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY total_wall_clock_ms)::integer AS p95_ms,
         MAX(created_at - total_wall_clock_ms * INTERVAL '1 millisecond') AS last_review_started_at
       FROM review_timing
       WHERE created_at >= $1${repoScopeClause(repoScope, "pr_owner", "pr_repo")}`,
      [window24hIso, ...repoScopeParams(repoScope)]
    ),
    // Stale in-flight: markers acquired more than A2_STALE_INFLIGHT_TTL_MS ago
    countedQuery(
      `SELECT COUNT(*) AS count FROM reviewer_inflight_reviews
       WHERE acquired_at <= $1${repoScopeClause(repoScope, "owner", "repo")}`,
      [staleThresholdIso, ...repoScopeParams(repoScope)]
    ),
    // Rate-limit hits: count 'rate_limited' entries across all rows'
    // retry_outcomes (text[]) in the window, via explicit CROSS JOIN LATERAL
    // with a named column alias — unambiguous set-returning-function form.
    // retry_outcomes is NOT NULL DEFAULT '{}', so an empty array contributes
    // 0 rows (correctly 0 hits).
    countedQuery(
      `SELECT COUNT(*) AS count
       FROM review_timing rt
       CROSS JOIN LATERAL unnest(rt.retry_outcomes) AS ro(outcome)
       WHERE rt.created_at >= $1 AND ro.outcome = 'rate_limited'${repoScopeClause(repoScope, "rt.pr_owner", "rt.pr_repo")}`,
      [window24hIso, ...repoScopeParams(repoScope)]
    ),
    // Last webhook received
    countedQuery(
      `SELECT received_at FROM reviewer_webhook_events
       ORDER BY received_at DESC LIMIT 1`
    ),
    // mt#2288: median total tokens (input+output) per model-invoking review, 24h.
    // Filter to rows with token data — the two pre-model skip paths write NULL
    // tokens and must not skew the median. PERCENTILE_DISC returns an actual
    // observed integer token total (no interpolation → no fractional/cast surprise).
    countedQuery(
      `SELECT PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY (input_tokens + output_tokens)) AS median_tokens
       FROM review_timing
       WHERE created_at >= $1 AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL${repoScopeClause(repoScope, "pr_owner", "pr_repo")}`,
      [window24hIso, ...repoScopeParams(repoScope)]
    ),
    // mt#2288: median total tokens per model-invoking review, 7d.
    countedQuery(
      `SELECT PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY (input_tokens + output_tokens)) AS median_tokens
       FROM review_timing
       WHERE created_at >= $1 AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL${repoScopeClause(repoScope, "pr_owner", "pr_repo")}`,
      [window7dIso, ...repoScopeParams(repoScope)]
    ),
    // mt#2288: median USD cost per priced review, 24h (cost_usd NULL when the
    // model is unpriced — excluded so the median reflects only priced reviews).
    countedQuery(
      `SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY cost_usd)::numeric AS median_cost
       FROM review_timing
       WHERE created_at >= $1 AND cost_usd IS NOT NULL${repoScopeClause(repoScope, "pr_owner", "pr_repo")}`,
      [window24hIso, ...repoScopeParams(repoScope)]
    ),
    // mt#2288: median USD cost per priced review, 7d.
    countedQuery(
      `SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY cost_usd)::numeric AS median_cost
       FROM review_timing
       WHERE created_at >= $1 AND cost_usd IS NOT NULL${repoScopeClause(repoScope, "pr_owner", "pr_repo")}`,
      [window7dIso, ...repoScopeParams(repoScope)]
    ),
    // mt#2721: aggregate cache-hit ratio (cached/input) over cache-reporting
    // reviews in 24h. SUM/SUM (not avg-of-ratios) reflects how much of the real
    // input volume was served from cache. Scoped to `cached_tokens IS NOT NULL`
    // so providers that don't report caching (Anthropic/Google rows, where the
    // column is NULL) don't dilute the ratio and understate OpenAI's cache
    // effectiveness. NULLIF guards divide-by-zero.
    countedQuery(
      `SELECT SUM(cached_tokens)::float8 / NULLIF(SUM(input_tokens), 0) AS cache_hit_ratio
       FROM review_timing
       WHERE created_at >= $1 AND input_tokens IS NOT NULL AND cached_tokens IS NOT NULL${repoScopeClause(repoScope, "pr_owner", "pr_repo")}`,
      [window24hIso, ...repoScopeParams(repoScope)]
    ),
    // mt#2287: verdict distribution, 24h. Nullable `verdict` column (mt#2287
    // migration) — rows written before that migration retain NULL and are
    // excluded so the distribution reflects only reviews with a known verdict.
    countedQuery(
      `SELECT verdict, COUNT(*) AS count FROM reviewer_convergence_metrics
       WHERE verdict IS NOT NULL AND created_at >= $1${repoScopeClause(repoScope, "pr_owner", "pr_repo")}
       GROUP BY verdict`,
      [window24hIso, ...repoScopeParams(repoScope)]
    ),
    // mt#2287: verdict distribution, 7d (baseline for the drift comparison).
    countedQuery(
      `SELECT verdict, COUNT(*) AS count FROM reviewer_convergence_metrics
       WHERE verdict IS NOT NULL AND created_at >= $1${repoScopeClause(repoScope, "pr_owner", "pr_repo")}
       GROUP BY verdict`,
      [window7dIso, ...repoScopeParams(repoScope)]
    ),
  ];

  const queryTotalCount = queryThunks.length;

  const settled = await runQueriesWithLimit(
    queryThunks,
    QUERY_CONCURRENCY_LIMIT,
    [] as Record<string, unknown>[]
  );
  const throughputRows = settled[0] ?? [];
  const failureRows = settled[1] ?? [];
  const lastErrorRows = settled[2] ?? [];
  const recentTaskRows = settled[3] ?? [];
  const latencyRows = settled[4] ?? [];
  const staleInflightRows = settled[5] ?? [];
  const rateLimitRows = settled[6] ?? [];
  const lastWebhookRows = settled[7] ?? [];
  const medianTokens24hRows = settled[8] ?? [];
  const medianTokens7dRows = settled[9] ?? [];
  const medianCost24hRows = settled[10] ?? [];
  const medianCost7dRows = settled[11] ?? [];
  const cacheHitRows = settled[12] ?? [];
  const verdictRows24h = settled[13] ?? [];
  const verdictRows7d = settled[14] ?? [];

  const reviewCount24h = Number(throughputRows[0]?.["count"] ?? 0);
  const failureCount24h = Number(failureRows[0]?.["count"] ?? 0);

  // Last error: stringify error_details JSON or null
  const lastErrorRow = lastErrorRows[0];
  let lastError: string | null = null;
  if (lastErrorRow) {
    const errorDetails = lastErrorRow["error_details"];
    if (errorDetails !== null && errorDetails !== undefined) {
      try {
        lastError =
          typeof errorDetails === "string"
            ? errorDetails
            : JSON.stringify(errorDetails).slice(0, 200);
      } catch {
        lastError = String(errorDetails).slice(0, 200);
      }
    }
  }

  // Recent task IDs: extract mt# from head_ref values.
  // extractTaskIdFromBranch already handles empty strings (returns null).
  const recentTaskIds = (recentTaskRows ?? [])
    .map((row) => {
      const ref = row["head_ref"];
      return typeof ref === "string" ? extractTaskIdFromBranch(ref) : null;
    })
    .filter((id): id is string => id !== null)
    .slice(0, RECENT_TASKS_LIMIT);

  const latencyRow = latencyRows[0];
  const avgLatencyMs = latencyRow?.["avg_ms"] != null ? Number(latencyRow["avg_ms"]) : null;
  const p95LatencyMs = latencyRow?.["p95_ms"] != null ? Number(latencyRow["p95_ms"]) : null;
  const lastReviewAt = latencyRow?.["last_review_started_at"];
  const lastReviewStartedAt =
    lastReviewAt == null
      ? null
      : lastReviewAt instanceof Date
        ? lastReviewAt.toISOString()
        : String(lastReviewAt);

  const staleInflightCount = Number(staleInflightRows[0]?.["count"] ?? 0);
  const rateLimitHitCount24h = Number(rateLimitRows[0]?.["count"] ?? 0);

  const lastWebhookRow = lastWebhookRows[0];
  const lastWebhookReceivedAt =
    lastWebhookRow?.["received_at"] != null ? String(lastWebhookRow["received_at"]) : null;

  // mt#2288: token/cost medians. PERCENTILE_CONT over an empty/all-NULL set
  // returns NULL, which parses to null (no data → "—" in the widget).
  const medianTokens24h =
    medianTokens24hRows[0]?.["median_tokens"] != null
      ? Number(medianTokens24hRows[0]["median_tokens"])
      : null;
  const medianTokens7d =
    medianTokens7dRows[0]?.["median_tokens"] != null
      ? Number(medianTokens7dRows[0]["median_tokens"])
      : null;
  const medianCostUsd24h =
    medianCost24hRows[0]?.["median_cost"] != null
      ? Number(medianCost24hRows[0]["median_cost"])
      : null;
  const medianCostUsd7d =
    medianCost7dRows[0]?.["median_cost"] != null
      ? Number(medianCost7dRows[0]["median_cost"])
      : null;
  const cacheHitRatio24h =
    cacheHitRows[0]?.["cache_hit_ratio"] != null
      ? Number(cacheHitRows[0]["cache_hit_ratio"])
      : null;

  // mt#2287: verdict distribution. Each row is { verdict: "approve" |
  // "request_changes" | "comment", count: <n> }; unrecognized verdict values
  // (defensive — schema comment documents the accepted set) are ignored.
  const verdictCounts24h = extractVerdictCounts(verdictRows24h);
  const verdictCounts7d = extractVerdictCounts(verdictRows7d);

  return {
    reviewCount24h,
    failureCount24h,
    lastError,
    recentTaskIds,
    avgLatencyMs,
    p95LatencyMs,
    staleInflightCount,
    rateLimitHitCount24h,
    lastWebhookReceivedAt,
    lastReviewStartedAt,
    medianTokens24h,
    medianTokens7d,
    medianCostUsd24h,
    medianCostUsd7d,
    cacheHitRatio24h,
    verdictCounts24h,
    verdictCounts7d,
    queryFailureCount,
    queryTotalCount,
  };
}

/**
 * Build a VerdictCounts object from GROUP-BY-verdict query rows.
 * Unrecognized verdict values are ignored defensively — the schema comment
 * on reviewer_convergence_metrics.verdict documents the accepted set
 * (approve / request_changes / comment / NULL); NULL rows are already
 * excluded by the query's WHERE clause.
 */
function extractVerdictCounts(rows: Record<string, unknown>[]): VerdictCounts {
  const counts: VerdictCounts = { approve: 0, requestChanges: 0, comment: 0 };
  for (const row of rows) {
    const verdict = row["verdict"];
    const count = Number(row["count"] ?? 0);
    if (verdict === "approve") counts.approve = count;
    else if (verdict === "request_changes") counts.requestChanges = count;
    else if (verdict === "comment") counts.comment = count;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// Real-wired probe implementation
// ---------------------------------------------------------------------------

/**
 * Minimal shape of the postgres-js `Sql` instance this widget needs. Raw
 * string queries MUST go through `sql.unsafe(query, params)`; calling the
 * instance as a plain function throws NOT_TAGGED_CALL (it is a tagged-template
 * function). The resolved value is the row ARRAY (postgres-js RowList), NOT
 * `{ rows }`. Both mistakes shipped in the original mt#2076 wiring and made
 * every DB field render as zero since birth (mt#2757). Vendor reference:
 * node_modules/postgres/README.md §"Advanced unsafe use cases".
 */
export interface RawSqlLike {
  unsafe: (query: string, params?: unknown[]) => PromiseLike<unknown>;
}

/** The slice of PersistenceProvider that buildQueryRows consumes. */
export interface RawSqlProviderLike {
  getRawSqlConnection?: () => Promise<unknown>;
}

/** Rate-limit window for query-failure warn logs — one line per window, not
 * 15 lines per 30s poll cycle. */
const QUERY_WARN_SUPPRESS_MS = 60_000;

let _lastQueryWarnAtMs = 0;

/** Rate-limited warn for reviewer DB query failures (mt#2757: the previous
 * fully-silent catch made a total query-layer failure indistinguishable from
 * "no data"). */
function warnQueryFailure(err: unknown): void {
  const nowMs = Date.now();
  if (nowMs - _lastQueryWarnAtMs < QUERY_WARN_SUPPRESS_MS) return;
  _lastQueryWarnAtMs = nowMs;
  const message = err instanceof Error ? err.message : String(err);
  log.warn(
    `[reviewer-bot-status] reviewer DB query failed (repeats suppressed ${QUERY_WARN_SUPPRESS_MS / 1000}s): ${message}`
  );
}

/**
 * Wrap a postgres-js-like connection into a QueryRowsFn. Exported as a seam so
 * tests can verify the wiring shape (`.unsafe` call, array result) that the
 * original implementation got wrong (mt#2757).
 */
export function createUnsafeQueryRows(
  rawSql: RawSqlLike,
  warn: (err: unknown) => void = warnQueryFailure
): QueryRowsFn {
  return async (
    query: string,
    params?: unknown[],
    onFailure?: () => void
  ): Promise<Record<string, unknown>[]> => {
    try {
      const rows = await rawSql.unsafe(query, params);
      return (Array.isArray(rows) ? rows : []) as Record<string, unknown>[];
    } catch (err) {
      warn(err);
      // mt#2758: the per-fetch-cycle failure counter (fetchDbStats) needs a
      // signal here, since this catch never re-throws — without it a real DB
      // failure looks identical to a legitimately empty result.
      onFailure?.();
      return [];
    }
  };
}

async function defaultLoadProvider(): Promise<RawSqlProviderLike> {
  const svc = await getSharedPersistenceService();
  return svc.getProvider() as RawSqlProviderLike;
}

/**
 * Build the queryRows dep from the shared PersistenceService. Exported with an
 * injectable provider-loader seam for tests (mt#2757 — the previous private,
 * untested version is exactly where the never-worked wiring hid).
 *
 * The former drizzle `getDatabaseConnection` fallback was removed: drizzle's
 * `execute()` does not accept `(string, params[])` either, and the postgres
 * provider always exposes `getRawSqlConnection` — the fallback was
 * dead-and-broken code. Providers without raw SQL (e.g. SQLite) degrade to
 * empty results: the reviewer tables live in the shared Postgres only.
 */
export async function buildQueryRows(
  loadProvider: () => Promise<RawSqlProviderLike> = defaultLoadProvider
): Promise<QueryRowsFn> {
  return (await buildLiveQueryRows(loadProvider)) ?? deadConnectionQueryRows;
}

/**
 * The `QueryRowsFn` used when no live raw-SQL connection could be obtained
 * (mt#2758): every call reports a real failure rather than resolving silently,
 * so a structurally dead connection degrades visibly instead of rendering as
 * no-data.
 *
 * Deliberately a module-level CONSTANT rather than a value built per failed
 * attempt — it holds no connection, so there is nothing per-attempt about it,
 * and giving it a stable identity makes "this is the placeholder, do not cache
 * it" checkable by reference.
 */
const deadConnectionQueryRows: QueryRowsFn = async (
  _query: string,
  _params?: unknown[],
  onFailure?: () => void
) => {
  onFailure?.();
  return [];
};

/**
 * Resolve a queryRows fn backed by a REAL connection, or `null` when one
 * cannot be obtained (mt#3721).
 *
 * Split out of `buildQueryRows` so the failure case is representable as a
 * value the caller can refuse to cache. ADR-035 rule 1: *"A composition root
 * must not register a substitute value for a failed initialization without
 * also registering the retry ... Never the placeholder alone."* The previous
 * shape returned the placeholder from `buildQueryRows`'s two failure branches
 * and `getQueryRows` memoized it for the process lifetime, so a cockpit whose
 * first poll of this widget happened while the DB was down rendered
 * placeholder zeros forever — even after the DB recovered. Returning `null`
 * lets `createEpochKeyedCache`'s successes-only rule arm the retry implicitly:
 * nothing is stored, so the next poll rebuilds.
 *
 * `buildQueryRows` keeps its original always-returns-a-fn contract for its
 * existing callers and tests; this is the variant the cache keys on.
 */
async function buildLiveQueryRows(
  loadProvider: () => Promise<RawSqlProviderLike> = defaultLoadProvider
): Promise<QueryRowsFn | null> {
  try {
    const provider = await loadProvider();
    if (typeof provider.getRawSqlConnection === "function") {
      const rawSql = (await provider.getRawSqlConnection()) as RawSqlLike | null;
      if (rawSql && typeof rawSql.unsafe === "function") {
        return createUnsafeQueryRows(rawSql);
      }
    }
    log.debug("[reviewer-bot-status] provider has no raw SQL connection; DB stats disabled");
    return null;
  } catch (err) {
    warnQueryFailure(err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Real-wired export
// ---------------------------------------------------------------------------

/**
 * Lazily-built queryRows dep — resolved on first fetch, then cached FOR THE
 * CURRENT PERSISTENCE EPOCH ONLY (mt#3721). Still avoids paying the
 * PersistenceService init cost at import time (cockpit boot doesn't know if
 * this default-disabled widget will actually be used).
 *
 * Two properties this cache must have, each from a distinct incident:
 *
 * 1. **Epoch-keyed.** The resolved fn closes over a raw postgres-js `Sql`
 *    handle. A pool recycle (`recycleSharedPersistence`, mt#3638) ends that
 *    handle, and postgres-js rejects every subsequent query on it with
 *    `CONNECTION_ENDED` forever — the `ending` flag is never cleared. A
 *    lifetime cache therefore survives the recovery it should have consumed:
 *    observed 2026-08-05, this widget reported 15/15 query failures for eight
 *    minutes after a recycle that had already restored the pool (`/api/health`
 *    concurrently reporting `db: "ok"` at 152ms).
 * 2. **Successes only.** `buildLiveQueryRows` returns `null` rather than the
 *    placeholder when no connection could be obtained, so a failed attempt
 *    stores nothing and the next 30s poll retries — ADR-035 rule 1's "arm the
 *    retry" half. Caching the placeholder is what made a cockpit that first
 *    polled during an outage stay dead after the outage ended.
 */
const getQueryRows = createEpochKeyedCache(() => buildLiveQueryRows());

export const reviewerBotStatusWidget: WidgetModule = createReviewerBotStatusWidget({
  endpoints: {
    resolve: () => resolveReviewerEndpoint(),
    probe: probeHealthEndpoint,
    checkStaleness: createCheckoutStalenessCheck(REVIEWER_SERVICE),
  },
  getRestartData: createRestartDataReader(REVIEWER_SERVICE),
  queryRows: async (sql: string, params?: unknown[], onFailure?: () => void) => {
    const queryFn = await getQueryRows();
    // No live connection this cycle: report a real failure (mt#2758) without
    // memoizing anything, so the next poll re-attempts the build.
    if (!queryFn) return deadConnectionQueryRows(sql, params, onFailure);
    return queryFn(sql, params, onFailure);
  },
  now: () => Date.now(),
});
