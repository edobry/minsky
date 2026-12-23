/**
 * Interceptor-aggregates cache (mt#4009) — the impure PRODUCER half of the
 * catalog aggregation surface. One refresh does the expensive reads — the
 * window figures of `guard_events`, the canary-history batch read, the
 * guard-health tracker summary, and the calibration sweep — and leaves one
 * in-process snapshot.
 *
 * Nothing refreshes it on a timer (mt#5955). A request for the snapshot does,
 * when the last one is older than five minutes: see {@link OnDemandSnapshot}.
 * The window read costs a scan of all of `guard_events`, and a timer paid for
 * it all day while no page was open.
 *
 * Per-guard DETAIL reads stay LIVE for the rest: a single-guard
 * window aggregate is index-served (`(guard_name, occurred_at)`, measured
 * 18.6ms) — see {@link fetchGuardDetail}.
 *
 * Single-definition joins (mt#3754 criterion 6): canary state comes from
 * `guard-canary-history.ts` (`deriveGuardCanaryStatus`), health/liveness from
 * `GuardHealthTracker.getSummary()` (mt#3892), review-due from
 * `calibration-sweep.ts`'s `runSweep` + `computeReviewDueLogs` (the same
 * functions `observability.calibration-review` and the cadence hook consume),
 * and the log→guard name mapping from `guardNameForCalibrationLog` — nothing
 * here recomputes a figure that already has an owner.
 *
 * Failure posture (mt#2758 convention): each source degrades independently —
 * a failed source is named in the snapshot's `sourceFailures` and its
 * sections are null, never zero-filled. A failed fire-log query (lifetime or
 * window) fails the whole refresh; the previous snapshot is kept so the
 * widget serves stale-but-honest data with its `computedAt` visible.
 */
import * as fs from "fs";
import * as path from "path";
import { log } from "@minsky/shared/logger";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
  assembleInterceptorAggregates,
  fetchFireLogDecisionCounts,
  fetchFireLogDurations,
  fetchFireLogLifetime,
  fetchFireLogWindow,
  buildWindowSections,
  CATALOG_WINDOW_DAYS,
  type CalibrationLogJoin,
  type CanaryStatusJoin,
  type FireLogWindowSection,
  type HealthEntryJoin,
  type InterceptorAggregateRow,
  type InterceptorAggregatesSnapshot,
  type RegistryJoin,
} from "@minsky/domain/guard-events/aggregates";
import { buildGuardCanaryHistoryRepository } from "@minsky/domain/observability/guard-canary-history";
import {
  runSweep,
  computeReviewDueLogs,
  guardNameForCalibrationLog,
  type WatermarkStore,
} from "../domain/calibration/calibration-sweep";
import { buildSweptEntries } from "../domain/calibration/swept-entries";
// mt#4398 — see `passkey-store.ts` for why this wrapper rather than the domain
// helper directly.
import { describeServerPersistenceUnavailability } from "./db-providers";
import { GuardHealthTracker } from "../mcp/guard-health-tracker";
import { createCachedSqlDbGetter } from "./db-providers";
import { describeQueryFailure } from "./source-failure-log";
import { findRepoRoot } from "./web-dist";
import { parseCatalog } from "./widgets/interceptors";
import catalogJson from "../generated/interceptor-catalog.json";

const WATERMARK_STORE_PATH = ".minsky/calibration-review-watermarks.json";

// ---------------------------------------------------------------------------
// The snapshot, computed when somebody asks
// ---------------------------------------------------------------------------

/**
 * How old a snapshot may be before the next request renews it. It matches the
 * guard-events ingest sweep: the fire log only moves when that lands rows.
 */
const MAX_AGE_MS = 5 * 60 * 1000;
/**
 * How long a request waits for a running refresh before it gets the last result,
 * or none. Half of the 30s after which the widget route gives up on a request. A
 * refresh took 6.4s on a heavily loaded Mac (2026-12-22), with three table reads.
 */
const REQUEST_WAIT_MS = 15_000;
/** A refresh that never ends, on a dead connection for example, blocks the next one this long. */
const STUCK_AFTER_MS = 6 * 60 * 1000;
/**
 * Failures in a row before the retries slow down, and by how many periods at most.
 * About ten minutes of failure is past a short interruption, and a database that
 * has recovered is tried again within 35 minutes (mt#4294, mt#4598).
 */
const FAILURES_BEFORE_BACKOFF = 2;
const MAX_SKIPPED_PERIODS = 6;

/** `ok: true` without a snapshot: there was nothing to do, and the last one stays. */
export interface RefreshOutcome<T> {
  ok: boolean;
  snapshot?: T;
}

/**
 * Holds the last good result of an expensive `refresh`, and runs it only when
 * {@link get} is called and that result is too old. It has no timer, so it costs
 * nothing while nobody asks.
 */
export class OnDemandSnapshot<T> {
  private latest: T | null = null;
  private running: { startedAtMs: number; done: Promise<void> } | null = null;
  private dueAtMs = Number.NEGATIVE_INFINITY;
  private failures = 0;

  constructor(
    private readonly refresh: () => Promise<RefreshOutcome<T>>,
    private readonly waitMs: number = REQUEST_WAIT_MS,
    private readonly nowMs: () => number = Date.now
  ) {}

  /** The current result; the last good one if a refresh fails or takes too long; or null. */
  async get(): Promise<T | null> {
    const now = this.nowMs();
    if (this.running && now - this.running.startedAtMs > STUCK_AFTER_MS) {
      log.warn("cockpit: interceptor-aggregates: gave up on a refresh that did not end", {
        startedAt: new Date(this.running.startedAtMs).toISOString(),
      });
      this.running = null;
    }
    if (!this.running && now >= this.dueAtMs) this.running = this.start(now);
    if (this.running) await settledWithin(this.running.done, this.waitMs);
    return this.latest;
  }

  private start(startedAtMs: number): { startedAtMs: number; done: Promise<void> } {
    const run = { startedAtMs, done: Promise.resolve() };
    run.done = this.refresh()
      .catch((err: unknown): RefreshOutcome<T> => {
        log.warn("cockpit: interceptor-aggregates refresh failed", {
          error: describeQueryFailure(err),
        });
        return { ok: false };
      })
      .then(({ ok, snapshot }) => {
        // Given up on: a newer refresh may have stored a newer result already.
        if (this.running !== run) return;
        this.running = null;
        if (snapshot !== undefined) this.latest = snapshot;
        this.failures = ok ? 0 : this.failures + 1;
        const over = this.failures - FAILURES_BEFORE_BACKOFF;
        const skipped = over < 0 ? 0 : Math.min(2 ** over, MAX_SKIPPED_PERIODS);
        this.dueAtMs = startedAtMs + MAX_AGE_MS * (1 + skipped);
      });
    return run;
  }
}

async function settledWithin(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

type DbGetter = () => Promise<PostgresJsDatabase | null>;

/** Lazy-cached real DB resolution (db-providers pattern; retries until first success). */
const getRealDb: DbGetter = createCachedSqlDbGetter({ cacheNegative: false });

const aggregates = new OnDemandSnapshot(() => refreshInterceptorAggregates());

/** The catalog snapshot, at most five minutes old unless refreshing it failed or is slow. */
export function getInterceptorAggregates(): Promise<InterceptorAggregatesSnapshot | null> {
  return aggregates.get();
}

// ---------------------------------------------------------------------------
// Source readers — each guarded independently
// ---------------------------------------------------------------------------

async function guarded<T>(source: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    log.warn(`cockpit: interceptor-aggregates: ${source} source failed this refresh`, {
      error: describeQueryFailure(err),
    });
    return null;
  }
}

function readHealthByGuard(): Map<string, HealthEntryJoin> {
  const summary = GuardHealthTracker.getInstance().getSummary();
  const map = new Map<string, HealthEntryJoin>();
  for (const [guardName, entry] of Object.entries(summary.byGuard)) {
    map.set(guardName, {
      liveness: entry.liveness,
      lastCleanRunAt: entry.lastCleanRunAt ?? null,
      failureCount24h: entry.failureCount24h,
      failureCount7d: entry.failureCount7d,
      consecutiveStreak: entry.consecutiveStreak,
      escalation: entry.escalation,
    });
  }
  return map;
}

interface CalibrationSections {
  byGuard: Map<string, CalibrationLogJoin[]>;
  reviewDue: InterceptorAggregatesSnapshot["calibrationReviewDue"];
}

async function readCalibrationSections(repoRoot: string): Promise<CalibrationSections> {
  const entries = await buildSweptEntries();
  const watermarks = readWatermarks(repoRoot);
  const results = await runSweep(
    entries,
    async (relPath) => {
      try {
        return String(fs.readFileSync(path.join(repoRoot, relPath), "utf-8"));
      } catch {
        return null;
      }
    },
    watermarks
  );
  const due = computeReviewDueLogs(results, watermarks, Date.now());
  const dueByLogName = new Map(due.map((d) => [d.name, d]));

  const byGuard = new Map<string, CalibrationLogJoin[]>();
  for (const result of results) {
    const guardName = guardNameForCalibrationLog(result.entry.name);
    const dueEntry = dueByLogName.get(result.entry.name);
    const join: CalibrationLogJoin = {
      logName: result.entry.name,
      totalFires: result.totalFires,
      firesSinceLastReview: result.firesSinceLastReview,
      injectedFiresSinceLastReview: result.injectedFiresSinceLastReview,
      reviewDue: dueEntry !== undefined,
      ...(dueEntry ? { reviewDueReason: dueEntry.reason } : {}),
      lastReviewedAt: watermarks[result.entry.path]?.lastReviewedAt ?? null,
    };
    const list = byGuard.get(guardName) ?? [];
    list.push(join);
    byGuard.set(guardName, list);
  }

  return {
    byGuard,
    reviewDue: due.map((d) => ({
      logName: d.name,
      mappedGuardName: guardNameForCalibrationLog(d.name),
      reason: d.reason,
      injectedFiresSinceLastReview: d.injectedFiresSinceLastReview,
    })),
  };
}

function readWatermarks(repoRoot: string): WatermarkStore {
  try {
    const content = String(fs.readFileSync(path.join(repoRoot, WATERMARK_STORE_PATH), "utf-8"));
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === "object" && parsed !== null ? (parsed as WatermarkStore) : {};
  } catch {
    return {};
  }
}

function readRegistryByGuard(): Map<string, RegistryJoin> {
  const catalog = parseCatalog(catalogJson);
  const map = new Map<string, RegistryJoin>();
  for (const entry of catalog.entries) {
    map.set(entry.guardName, { registered: entry.registered, stratum: entry.stratum });
  }
  return map;
}

// ---------------------------------------------------------------------------
// Refresh
// ---------------------------------------------------------------------------

/**
 * Compute one snapshot, reporting whether that succeeded (mt#4294): repeated
 * failures slow the retries down.
 *
 * "No SQL-capable DB" reports `ok: true` deliberately — that is an
 * INAPPLICABLE refresh, not a failed one, and counting it as a failure would
 * back off a cockpit that simply has no database configured.
 */
export async function refreshInterceptorAggregates(
  getDb: DbGetter = getRealDb
): Promise<RefreshOutcome<InterceptorAggregatesSnapshot>> {
  const startedAt = Date.now();
  const db = await getDb();
  if (!db) {
    log.debug("cockpit: interceptor-aggregates refresh: no SQL-capable DB, keeping prior snapshot");
    return { ok: true };
  }

  const since = new Date(startedAt - CATALOG_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const repoRoot = findRepoRoot([process.cwd()]) ?? process.cwd();

  // Independent reads start together (mem#868: serialized independent awaits
  // were the dominant cockpit latency cost); canary follows lifetime because
  // it needs the population's names.
  const [window, lifetime, calibration] = await Promise.all([
    guarded("fire-log window", () => fetchFireLogWindow(db, since)),
    guarded("fire-log lifetime", () => fetchFireLogLifetime(db)),
    guarded("calibration sweep", () => readCalibrationSections(repoRoot)),
  ]);

  if (!lifetime || !window) {
    // The population (and its window counts) IS the snapshot; without it there
    // is nothing honest to serve. Keep the previous snapshot (stale-but-honest,
    // its computedAt says so) rather than replacing it with a fabricated empty.
    log.warn("cockpit: interceptor-aggregates refresh failed on the fire-log source", {
      lifetimeOk: lifetime !== null,
      windowOk: window !== null,
    });
    return { ok: false };
  }

  // Read the registry BEFORE the canary batch: the canary lookup covers the
  // UNION of the fire-log population and the declared one (mt#4057). A
  // declared interceptor that has never fired is absent from `lifetime`
  // entirely, so keying canary off `lifetime` alone would leave exactly the
  // never-fired guards — the dormant case — permanently unverifiable.
  const registryByGuard = await guarded("registry catalog artifact", async () =>
    readRegistryByGuard()
  );
  const declaredNames = registryByGuard ? [...registryByGuard.keys()] : [];
  const canaryNames = [...new Set([...lifetime.map((row) => row.guardName), ...declaredNames])];

  const canaryByGuard = await guarded("canary history", async () => {
    const repo = buildGuardCanaryHistoryRepository(db as PostgresJsDatabase);
    if (!repo) throw new Error("canary repository unavailable");
    const statuses = await repo.getGuardStatuses(canaryNames);
    const map = new Map<string, CanaryStatusJoin>();
    for (const [guardName, status] of statuses) {
      map.set(guardName, { ...status });
    }
    // Guards absent from the repository result carry never-verified implicitly
    // (guard-canary-history contract); make that explicit so a consumer never
    // confuses "no canary rows" with "canary source failed".
    for (const guardName of canaryNames) {
      if (!map.has(guardName)) map.set(guardName, { state: "never-verified" });
    }
    return map;
  });

  const healthByGuard = await guarded("guard-health summary", async () => readHealthByGuard());

  const snapshot = assembleInterceptorAggregates({
    computedAt: new Date(startedAt).toISOString(),
    windowDays: CATALOG_WINDOW_DAYS,
    refreshDurationMs: Date.now() - startedAt,
    ...window,
    lifetime,
    canaryByGuard,
    healthByGuard,
    calibrationByGuard: calibration?.byGuard ?? null,
    registryByGuard,
    calibrationReviewDue: calibration?.reviewDue ?? null,
    declaredNames,
  });

  return { ok: true, snapshot };
}

// ---------------------------------------------------------------------------
// Per-guard detail (live, request-time — index-served)
// ---------------------------------------------------------------------------

export interface InterceptorDetailResult {
  guardName: string;
  windowDays: number;
  /**
   * The composed row. The window's decision counts + duration aggregates are
   * LIVE (single-guard, window-bounded — the index-served queries); the
   * window's override figures and the health/calibration/registry sections
   * come from the catalog SNAPSHOT (`snapshotComputedAt`), which this request
   * renews if it is too old. Canary is live (few rows per guard).
   *
   * The LIFETIME totals can come from either (mt#4294): they are in the maintained
   * `guard_event_fire_log_rollup`, where the single-guard read is a
   * primary-key lookup. Measured before the change, the live single-guard
   * lifetime query took 10,972 ms — worse than the full-catalog rollup's
   * 2,193 ms, because filtering by `guard_name` trades a sequential scan for
   * a bitmap heap scan over ~37,688 scattered blocks. It still prefers the
   * snapshot row when one exists, purely to avoid a second round trip.
   */
  row: InterceptorAggregateRow | null;
  /** True when the guard has no live window rows AND no lifetime record — unknown to the fire log. */
  unknownToFireLog: boolean;
  /**
   * `null` when there was no snapshot (its refresh failed or is slow): the
   * override figures and the health, calibration and registry sections of
   * `row` are then MISSING, not empty.
   */
  snapshotComputedAt: string | null;
}

export async function fetchGuardDetail(
  guardName: string,
  getDb: DbGetter = getRealDb,
  getSnapshot: typeof getInterceptorAggregates = getInterceptorAggregates
): Promise<InterceptorDetailResult> {
  const db = await getDb();
  if (!db) {
    // mt#4398: "no SQL-capable database available" is true and unactionable —
    // it does not say whether Postgres is unconfigured or configured-and-failed,
    // which need opposite responses. Same fix as the two store siblings.
    throw new Error(
      `no SQL-capable database available. ${await describeServerPersistenceUnavailability()}`
    );
  }

  const since = new Date(Date.now() - CATALOG_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const [decisionCounts, durations, canary, snapshot] = await Promise.all([
    fetchFireLogDecisionCounts(db, since, guardName),
    fetchFireLogDurations(db, since, guardName),
    guarded("canary history (detail)", async () => {
      const repo = buildGuardCanaryHistoryRepository(db as PostgresJsDatabase);
      if (!repo) throw new Error("canary repository unavailable");
      const status = await repo.getGuardStatus(guardName);
      const join: CanaryStatusJoin = { ...status };
      return join;
    }),
    getSnapshot(),
  ]);

  const snapshotRow = snapshot?.rows.find((r) => r.guardName === guardName);
  const declaredOnlyRow = snapshot?.declaredOnlyRows.find((r) => r.guardName === guardName);

  // Without a snapshot, neither "no window rows" nor "not declared" says the
  // guard never fired: fall through and read its lifetime row live (mt#6058).
  if (snapshot && decisionCounts.length === 0 && !snapshotRow) {
    // Declared but never fired (mt#4057). Still unknown to the FIRE LOG — the
    // flag stays true and the zero counts stay zero — but not unknown to the
    // system: its canary state is what makes the dormant verdict possible, so
    // return the declared-only row rather than a null that erases it.
    return {
      guardName,
      windowDays: CATALOG_WINDOW_DAYS,
      row: declaredOnlyRow ? { ...declaredOnlyRow, canary } : null,
      unknownToFireLog: true,
      snapshotComputedAt: snapshot.computedAt,
    };
  }

  const liveWindow = buildWindowSections(CATALOG_WINDOW_DAYS, decisionCounts, durations, []).get(
    guardName
  );
  const window: FireLogWindowSection = liveWindow ?? {
    days: CATALOG_WINDOW_DAYS,
    fires: 0,
    byDecision: { allow: 0, warn: 0, deny: 0, other: 0 },
    overrides: { total: 0, byEnvVar: {} },
    duration: null,
  };
  // Overrides come from the snapshot (see the doc comment above).
  if (snapshotRow) window.overrides = snapshotRow.fireLog.window.overrides;

  // No snapshot row: the first refresh failed or is slow, or the guard is new.
  // Read its lifetime row live rather than fabricating zeros.
  const lifetime = snapshotRow?.fireLog.lifetime ??
    (await fetchFireLogLifetime(db, guardName)).map((r) => ({
      totalFires: r.totalFires,
      firstFireAt: r.firstFireAt,
      lastFireAt: r.lastFireAt,
    }))[0] ?? { totalFires: 0, firstFireAt: null, lastFireAt: null };

  const row: InterceptorAggregateRow = {
    guardName,
    fireLog: {
      window,
      lifetime,
    },
    canary,
    health: snapshotRow?.health ?? null,
    calibration: snapshotRow?.calibration ?? null,
    registry: snapshotRow?.registry ?? null,
  };

  return {
    guardName,
    windowDays: CATALOG_WINDOW_DAYS,
    row,
    unknownToFireLog: decisionCounts.length === 0 && lifetime.totalFires === 0,
    snapshotComputedAt: snapshot?.computedAt ?? null,
  };
}
