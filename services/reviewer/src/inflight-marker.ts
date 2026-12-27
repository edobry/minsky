/**
 * In-flight marker helpers for the sweeper-vs-webhook double-trigger race (mt#1907).
 *
 * The marker is a row in reviewer_inflight_reviews, unique per (owner, repo, pr_number,
 * head_sha). Whoever holds it is the only one reviewing that head. runReview takes it before
 * any model work and removes it at the end, on success and on error.
 *
 * ## When a marker is void (mt#5912)
 *
 * A marker whose review is no longer running must not block the next one, and a marker whose
 * review does run must never be taken. `isVoid` decides, from what the system says about the
 * process that holds it (`marker-holder.ts`):
 *
 *   - ended: void at once. After a crash or a restart nothing has to wait for the lease.
 *   - this process: valid while it is reviewing that head, however late a renewal is. What a
 *     failed removal leaves behind is void when the lease has lapsed.
 *   - another running process on this machine: valid, also with a lapsed lease, for
 *     RUNNING_HOLDER_GRACE_MS. A renewal comes late on an overloaded or sleeping machine.
 *   - unknown (another machine or container, or a row from before holders were recorded): the
 *     lease decides, and the marker is void when it has lapsed.
 *
 * Void markers are dealt with at two moments, and both are needed: `acquireMarker` takes one
 * over for the next review of that head, whichever way it was requested (mt#4267), and
 * `pruneStaleMarkers`, at the start of each sweep, removes those that nobody asks about.
 *
 * ## TTL rationale — the TTL bounds a HEARTBEAT, not a review (mt#4993)
 *
 * The TTL is NOT sized against how long a review takes, and must not be. A live
 * holder refreshes `expires_at` every `MARKER_HEARTBEAT_INTERVAL_MS` for as long
 * as it runs (see `startMarkerHeartbeat`), so the TTL only has to outlast a few
 * missed heartbeats. It is `3 x` the interval: one missed refresh is a hiccup,
 * three consecutive misses means the holder is gone.
 *
 * **Why it is not sized to a review.** Two failures pull the same number in
 * opposite directions, and no static value serves both:
 *
 *   - Too SHORT and a live holder expires mid-review, letting a second caller
 *     take the row over and run a duplicate review of the same PR+SHA. Measured
 *     over 30 days before this fix: 19 overlapping pairs across 18 distinct
 *     PR+SHA, 17 of them starting after the 300s TTL had elapsed, ~54 minutes of
 *     duplicated review work (mt#4993).
 *   - Too LONG and a marker orphaned by a killed process blocks every retrigger
 *     until it expires — which reads to an agent as reviewer SILENCE, a
 *     documented bypass-merge condition (mt#4267, mem#1093).
 *
 * The previous value (5 minutes) was derived from the first shape alone — "longer
 * than OpenAI's 120s model timeout plus tier-resolution overhead plus GitHub API
 * budget", which sizes ONE model call. A review is a tool LOOP of up to
 * MAX_TOOL_ROUNDS rounds, each able to spend 120s plus a 120s retry, with an
 * outer whole-review retry on top; the envelope is ~80 minutes and the measured
 * maximum review is 58. So 4% of reviews outran their own marker.
 *
 * The heartbeat resolves both directions at once rather than trading between
 * them: a live holder never expires however long it runs, and a dead one is
 * reclaimed in 180s — FASTER than the 300s it used to take.
 *
 * Configurable via REVIEWER_INFLIGHT_MARKER_TTL_MS, within bounds in ONE
 * direction. Raising it past a few heartbeat intervals re-introduces the mt#4267
 * delay for no benefit — the heartbeat, not the TTL, is what covers a long
 * review. LOWERING it below `MARKER_MIN_TTL_MS` is refused outright by
 * `resolveInflightTtlMs`, because a sub-interval TTL expires live holders
 * between beats and is the mt#4993 defect re-enabled by configuration.
 *
 * ## Fail-open contract (SC #6)
 *
 * When acquireMarker throws (DB unreachable, schema mismatch, etc.), the caller
 * MUST proceed without the marker guarantee. The marker layer is defense in
 * depth; failing closed would make the reviewer service DB-availability
 * dependent, which is worse than the race it prevents.
 */

import { sql, and, or, eq } from "drizzle-orm";
import type { ReviewerDb } from "./db/client";
import { inflightReviewsTable } from "./db/schemas/inflight-reviews-schema";
import { currentHolder, holderStates, type HolderState } from "./marker-holder";
import { log } from "./logger";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * How often a live holder refreshes its marker (mt#4993).
 *
 * Not operator-configurable: it is an internal implementation detail of the
 * lease, and the TTL below is DERIVED from it. Exposing both invites a
 * configuration where the TTL is shorter than the interval, which expires every
 * live holder between beats — the exact bug this mechanism fixes.
 */
export const MARKER_HEARTBEAT_INTERVAL_MS = 60_000;

/**
 * Missed heartbeats tolerated before a holder is presumed dead. Three: one miss
 * is a transient DB hiccup, three consecutive is a departure.
 */
export const MARKER_HEARTBEAT_MISS_TOLERANCE = 3;

/**
 * Default TTL: 3 minutes — `MARKER_HEARTBEAT_INTERVAL_MS x
 * MARKER_HEARTBEAT_MISS_TOLERANCE`, not a number chosen directly.
 *
 * Lower than the 300_000 it replaces, which is the point: with a heartbeat
 * covering long reviews, the TTL is free to shrink to what crash-detection
 * actually needs, so mt#4267's recovery latency improves by 120s at the same
 * time as mt#4993's duplicate reviews are eliminated. Read §TTL rationale above
 * before changing it.
 */
export const DEFAULT_INFLIGHT_TTL_MS =
  MARKER_HEARTBEAT_INTERVAL_MS * MARKER_HEARTBEAT_MISS_TOLERANCE;

/**
 * How long a marker outlives its lapsed lease while its process still runs (mt#5912).
 *
 * As long as one model run may take (`CLAUDE_CLI_REVIEW_TIMEOUT_MS`): a process that could not
 * renew for that long is not waiting for a review any more. Without an end, a marker that a
 * running process failed to remove would block its head for as long as that process lives.
 */
export const RUNNING_HOLDER_GRACE_MS = 30 * 60_000;

/** Environment variable to override the TTL. */
export const INFLIGHT_TTL_ENV_VAR = "REVIEWER_INFLIGHT_MARKER_TTL_MS";

/**
 * The shortest TTL the lease can operate under (mt#4993, PR #3647 R1).
 *
 * Two heartbeat intervals: the lease needs room to miss one beat and still
 * recover on the next. A TTL at or below one interval expires every live holder
 * BETWEEN beats, which is not a degraded lease — it is the duplicate-review
 * defect this module exists to prevent, switched back on by configuration.
 */
export const MARKER_MIN_TTL_MS = MARKER_HEARTBEAT_INTERVAL_MS * 2;

/**
 * Resolve the effective TTL for inflight markers.
 *
 * Falls back to DEFAULT_INFLIGHT_TTL_MS when the env var is absent, invalid, or
 * BELOW `MARKER_MIN_TTL_MS`.
 *
 * That last clause is the one worth explaining. Before the lease, any positive
 * TTL was merely a policy choice — shorter meant faster crash recovery and more
 * mid-review expiry, and an operator could trade between them. The lease removes
 * that trade: the heartbeat now covers long reviews, so a short TTL buys nothing
 * except the failure mode. `REVIEWER_INFLIGHT_MARKER_TTL_MS=30000` against a 60s
 * beat would look like a reasonable tightening and would silently reinstate the
 * duplicate reviews this module was changed to eliminate.
 *
 * Refusing rather than clamping, deliberately, and matching this function's
 * existing convention for an invalid value: a clamp would honour part of an
 * operator's intent while quietly meaning something else, and the intent here is
 * not partially satisfiable. The warning names the floor so the operator can
 * choose a legal value rather than guess why theirs did nothing.
 */
export function resolveInflightTtlMs(): number {
  const raw = process.env[INFLIGHT_TTL_ENV_VAR];
  if (!raw) return DEFAULT_INFLIGHT_TTL_MS;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    log.warn("inflight_marker.invalid_ttl_env", {
      event: "inflight_marker.invalid_ttl_env",
      envVar: INFLIGHT_TTL_ENV_VAR,
      value: raw,
      fallback: DEFAULT_INFLIGHT_TTL_MS,
    });
    return DEFAULT_INFLIGHT_TTL_MS;
  }
  if (parsed < MARKER_MIN_TTL_MS) {
    log.warn("inflight_marker.ttl_env_below_floor", {
      event: "inflight_marker.ttl_env_below_floor",
      envVar: INFLIGHT_TTL_ENV_VAR,
      value: parsed,
      minimum: MARKER_MIN_TTL_MS,
      heartbeatIntervalMs: MARKER_HEARTBEAT_INTERVAL_MS,
      fallback: DEFAULT_INFLIGHT_TTL_MS,
      reason:
        "a TTL below two heartbeat intervals expires live holders between beats, " +
        "reinstating the duplicate-review defect (mt#4993)",
    });
    return DEFAULT_INFLIGHT_TTL_MS;
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Details about the marker held by the winner (when acquire fails). */
export interface MarkerInfo {
  id: string;
  acquiredBy: string;
  deliveryId: string;
  expiresAt: Date;
  /** True when the marker is this process's own. */
  heldHere: boolean;
}

/** Successful acquire result — caller is now the marker owner. */
export interface AcquireSuccess {
  acquired: true;
  id: string;
}

/** Failed acquire result — another caller holds the marker. */
export interface AcquireFailure {
  acquired: false;
  /** The acquired_by field from the existing marker, if retrievable. */
  heldBy: string | null;
}

export type AcquireResult = AcquireSuccess | AcquireFailure;

/** Input for acquireMarker. */
export interface AcquireMarkerInput {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  /** 'webhook' or 'sweeper' — identifies which code path acquired the marker. */
  acquiredBy: string;
  /** GitHub delivery ID or synthesized sweeper delivery ID for audit linkage. */
  deliveryId: string;
  /** TTL in milliseconds. Defaults to resolveInflightTtlMs(). */
  ttlMs?: number;
}

// ---------------------------------------------------------------------------
// Core helpers
// ---------------------------------------------------------------------------

/** The heads that are being reviewed in this process, by `markerKey`. */
const reviewedHere = new Set<string>();

/**
 * Claim a head within this process. Returns the function that gives it back, or null when a
 * review of it already runs here.
 *
 * The marker does the same between processes, but only while the database answers. Without it a
 * review starts all the same (fail-open), and then this is what keeps a sweep from repeating
 * every review that is running.
 */
export function claimHere(key: string): (() => void) | null {
  if (reviewedHere.has(key)) return null;
  reviewedHere.add(key);
  return () => reviewedHere.delete(key);
}

const markerColumns = {
  id: inflightReviewsTable.id,
  owner: inflightReviewsTable.owner,
  repo: inflightReviewsTable.repo,
  prNumber: inflightReviewsTable.prNumber,
  headSha: inflightReviewsTable.headSha,
  acquiredBy: inflightReviewsTable.acquiredBy,
  deliveryId: inflightReviewsTable.deliveryId,
  expiresAt: inflightReviewsTable.expiresAt,
  holder: inflightReviewsTable.holder,
  /** How long ago the lease lapsed, by the clock that set it. Negative while it is valid. */
  overdueMs: sql<number>`(extract(epoch from now() - ${inflightReviewsTable.expiresAt}) * 1000)::float8`,
  /** The exact value, for the takeover's comparison. A JavaScript date drops the microseconds. */
  expiresAtText: sql<string>`${inflightReviewsTable.expiresAt}::text`,
};

interface MarkerRow {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  holder: unknown;
  overdueMs: number;
}

/**
 * Whether a marker no longer protects a running review. See the top of this file.
 *
 * Does not know which heads this process is reviewing; ask `isReviewedHere` first.
 */
function isVoid(row: MarkerRow, stateOf: (holder: unknown) => HolderState): boolean {
  switch (stateOf(row.holder)) {
    case "ended":
      return true;
    case "other_process":
      return row.overdueMs > RUNNING_HOLDER_GRACE_MS;
    case "this_process":
    case "unknown":
      return row.overdueMs > 0;
  }
}

function isReviewedHere(row: MarkerRow): boolean {
  return reviewedHere.has(markerKey(row.owner, row.repo, row.prNumber, row.headSha));
}

/**
 * Take the marker of one pull request head, or learn who holds it.
 *
 * The INSERT settles the common cases in one statement: no marker yet, and a lapsed marker whose
 * holder cannot be checked from here. A valid one fails the WHERE, so nothing is updated and
 * RETURNING is empty, which keeps two callers at the same moment down to one winner. A
 * prune-then-insert pair would reopen the race the marker exists to close (mt#4267).
 *
 * A marker held on this machine needs a look at its process, which SQL cannot do. Its takeover
 * is therefore a second statement that only succeeds while the row is unchanged since that
 * look: a renewal or another takeover moves `expires_at`.
 *
 * A takeover keeps the row and its id.
 *
 * The caller has claimed the head with `claimHere`, so a lapsed marker of this process is not
 * one of a running review.
 *
 * Callers MUST wrap this in try/catch and proceed without the marker on DB errors
 * (fail-open contract per SC #6).
 */
export async function acquireMarker(
  db: ReviewerDb,
  input: AcquireMarkerInput
): Promise<AcquireResult> {
  const { owner, repo, prNumber, headSha, acquiredBy, deliveryId } = input;
  const ttlMs = input.ttlMs ?? resolveInflightTtlMs();
  const me = currentHolder();
  const holder = sql`jsonb_build_object('place', ${me.place}::text, 'pid', ${me.pid}::int, 'startedAt', ${me.startedAt}::float8)`;

  const rows = await db.execute<{ id: string }>(
    sql`INSERT INTO reviewer_inflight_reviews
          (owner, repo, pr_number, head_sha, acquired_by, delivery_id, acquired_at, expires_at, holder)
        VALUES
          (${owner}, ${repo}, ${prNumber}, ${headSha}, ${acquiredBy}, ${deliveryId},
           now(), now() + ${ttlMs} * interval '1 millisecond', ${holder})
        ON CONFLICT (owner, repo, pr_number, head_sha) DO UPDATE
          SET acquired_by = EXCLUDED.acquired_by,
              delivery_id = EXCLUDED.delivery_id,
              acquired_at = EXCLUDED.acquired_at,
              expires_at  = EXCLUDED.expires_at,
              holder      = EXCLUDED.holder
          WHERE reviewer_inflight_reviews.expires_at < now()
            AND reviewer_inflight_reviews.holder->>'place' IS DISTINCT FROM ${me.place}
        RETURNING id`
  );
  const id = rows[0]?.id;
  if (id) return { acquired: true, id };

  try {
    const [held] = await db
      .select(markerColumns)
      .from(inflightReviewsTable)
      .where(
        and(
          eq(inflightReviewsTable.owner, owner),
          eq(inflightReviewsTable.repo, repo),
          eq(inflightReviewsTable.prNumber, prNumber),
          eq(inflightReviewsTable.headSha, headSha)
        )
      )
      .limit(1);
    // Gone between the two statements: its holder has just finished with this head.
    if (held === undefined) return { acquired: false, heldBy: null };
    if (!isVoid(held, holderStates())) return { acquired: false, heldBy: held.acquiredBy };

    const taken = await db.execute<{ id: string }>(
      sql`UPDATE reviewer_inflight_reviews
             SET acquired_by = ${acquiredBy},
                 delivery_id = ${deliveryId},
                 acquired_at = now(),
                 expires_at  = now() + ${ttlMs} * interval '1 millisecond',
                 holder      = ${holder}
           WHERE id = ${held.id}
             AND expires_at = ${held.expiresAtText}::timestamptz
        RETURNING id`
    );
    if (taken.length === 0) return { acquired: false, heldBy: null };
    log.info("inflight_marker.taken_over", {
      event: "inflight_marker.taken_over",
      marker_id: held.id,
      previous_delivery_id: held.deliveryId,
      delivery_id: deliveryId,
    });
    return { acquired: true, id: held.id };
  } catch (err: unknown) {
    // The INSERT was refused, so somebody holds the marker. Failing open here would start a
    // second review of a head that is being reviewed.
    log.warn("inflight_marker.holder_check_failed", {
      event: "inflight_marker.holder_check_failed",
      delivery_id: deliveryId,
      error: getLoggableErrorSummary(err),
    });
    return { acquired: false, heldBy: null };
  }
}

/**
 * Remove the marker that this delivery holds. Does nothing when it is already gone.
 *
 * Bound to the delivery as well as the row, as `refreshMarker` is: a takeover keeps the row's id,
 * and a holder that lost its marker must not remove the new holder's.
 */
export async function releaseMarker(
  db: ReviewerDb,
  markerId: string,
  deliveryId: string
): Promise<void> {
  await db.execute(
    sql`DELETE FROM reviewer_inflight_reviews
         WHERE id = ${markerId} AND delivery_id = ${deliveryId}`
  );
}

/** Input for refreshMarker / startMarkerHeartbeat. */
export interface MarkerLeaseInput {
  /** The marker row's id, from AcquireSuccess. */
  markerId: string;
  /**
   * The delivery id THIS caller acquired with. Load-bearing — see refreshMarker.
   */
  deliveryId: string;
  /** TTL in milliseconds. Defaults to resolveInflightTtlMs(). */
  ttlMs?: number;
}

/**
 * Push a held marker's expiry out by one TTL (mt#4993).
 *
 * Returns true when a row was actually extended, false when this caller no
 * longer owns the marker, and null when the database did not answer, which says
 * nothing about the owner (mt#6029).
 *
 * **The `delivery_id` predicate is the whole correctness argument, not a
 * belt-and-braces extra.** `acquireMarker`'s takeover is an `ON CONFLICT DO
 * UPDATE`, which updates the row IN PLACE — so the row id is STABLE across a
 * takeover and `WHERE id = ...` alone would still match after another caller has
 * claimed the marker. A heartbeat keyed on the id alone would then let a lapsed
 * holder silently steal the row back from its new owner, mid-review, producing
 * exactly the concurrent-review outcome this mechanism exists to prevent — and
 * producing it from the repair rather than from the original defect.
 *
 * `delivery_id` is re-assigned by that same DO UPDATE (`delivery_id =
 * EXCLUDED.delivery_id`), so it is the field that actually distinguishes one
 * acquisition from the next. Pairing it with the id makes the refresh a
 * conditional write that no-ops for a superseded holder.
 *
 * Never throws — the marker layer is defense in depth and a failed refresh must
 * not fail the review (the fail-open contract above). A refresh that fails
 * repeatedly ends in expiry, which is the same state as no heartbeat at all.
 */
export async function refreshMarker(
  db: ReviewerDb,
  input: MarkerLeaseInput
): Promise<boolean | null> {
  const ttlMs = input.ttlMs ?? resolveInflightTtlMs();
  try {
    const rows = await db.execute<{ id: string }>(
      sql`UPDATE reviewer_inflight_reviews
             SET expires_at = now() + ${ttlMs} * interval '1 millisecond'
           WHERE id = ${input.markerId}
             AND delivery_id = ${input.deliveryId}
        RETURNING id`
    );
    return rows.length > 0;
  } catch (err: unknown) {
    log.warn("inflight_marker.refresh_failed", {
      event: "inflight_marker.refresh_failed",
      marker_id: input.markerId,
      delivery_id: input.deliveryId,
      error: getLoggableErrorSummary(err),
    });
    return null;
  }
}

/** Injectable scheduler, so the heartbeat is testable without patching globals. */
export interface HeartbeatScheduler {
  setIntervalFn: (fn: () => void, ms: number) => unknown;
  clearIntervalFn: (handle: unknown) => void;
}

const realScheduler: HeartbeatScheduler = {
  setIntervalFn: (fn, ms) => {
    const handle = setInterval(fn, ms);
    // Never hold the process open for a heartbeat. Without this a timer keeps
    // the event loop alive after the review finishes, so a container that
    // should exit lingers instead.
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearIntervalFn: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

/**
 * Keep a held marker alive for as long as the caller is running (mt#4993).
 *
 * Returns a stop function; call it in the same `finally` that releases the
 * marker. Idempotent — calling it twice is a no-op.
 *
 * The refresh is fire-and-forget by design: the interval callback cannot be
 * awaited, and a slow DB must delay the review no more than it already does.
 * `refreshMarker` swallows its own errors, so nothing here can reject.
 *
 * When a refresh reports that ownership is gone, the heartbeat STOPS rather than
 * continuing to write. It has no way to reclaim the marker, and retrying would
 * only race the new owner's own heartbeat. A refresh that the database did not
 * answer is tried again at the next beat.
 */
export function startMarkerHeartbeat(
  db: ReviewerDb,
  input: MarkerLeaseInput,
  scheduler: HeartbeatScheduler = realScheduler
): () => void {
  let stopped = false;
  const handle = scheduler.setIntervalFn(() => {
    if (stopped) return;
    void refreshMarker(db, input).then((refreshed) => {
      if (refreshed !== false || stopped) return;
      // Ownership lost — another caller took the row over after this one let it
      // lapse. Log it: this is the mt#4993 defect still occurring, and its rate
      // is the measurement that says whether the interval is tight enough.
      log.warn("inflight_marker.heartbeat_ownership_lost", {
        event: "inflight_marker.heartbeat_ownership_lost",
        marker_id: input.markerId,
        delivery_id: input.deliveryId,
      });
      stop();
    });
  }, MARKER_HEARTBEAT_INTERVAL_MS);

  function stop(): void {
    if (stopped) return;
    stopped = true;
    scheduler.clearIntervalFn(handle);
  }

  return stop;
}

/**
 * Remove every void marker, at the start of each sweep. Returns how many there were.
 */
export async function pruneStaleMarkers(db: ReviewerDb): Promise<number> {
  const { place } = currentHolder();
  const lapsed = await db.execute<{ id: string }>(
    sql`DELETE FROM reviewer_inflight_reviews
         WHERE expires_at < now() AND holder->>'place' IS DISTINCT FROM ${place}
     RETURNING id`
  );

  const stateOf = holderStates();
  const heldOnThisMachine = await db
    .select(markerColumns)
    .from(inflightReviewsTable)
    .where(sql`${inflightReviewsTable.holder}->>'place' = ${place}`);
  const voided = heldOnThisMachine
    .filter((row) => !isReviewedHere(row) && isVoid(row, stateOf))
    .map((row) => ({ id: row.id, expires_at: row.expiresAtText }));
  if (voided.length === 0) return lapsed.length;

  // Only as they were read: a marker that was renewed or taken over since then stays.
  const removed = await db.execute<{ id: string }>(
    sql`DELETE FROM reviewer_inflight_reviews AS marker
         USING json_to_recordset(${JSON.stringify(voided)}::text::json)
            AS seen(id uuid, expires_at timestamptz)
         WHERE marker.id = seen.id AND marker.expires_at = seen.expires_at
     RETURNING marker.id`
  );
  return lapsed.length + removed.length;
}

/**
 * The valid markers among the given pull request heads, keyed by `markerKey`.
 *
 * Used by the sweeper to leave out heads that are already being reviewed.
 */
export async function listActiveMarkersForPRs(
  db: ReviewerDb,
  prs: Array<{ owner: string; repo: string; prNumber: number; headSha: string }>
): Promise<Map<string, MarkerInfo>> {
  if (prs.length === 0) return new Map();

  const rows = await db
    .select(markerColumns)
    .from(inflightReviewsTable)
    .where(
      or(
        ...prs.map((pr) =>
          and(
            eq(inflightReviewsTable.owner, pr.owner),
            eq(inflightReviewsTable.repo, pr.repo),
            eq(inflightReviewsTable.prNumber, pr.prNumber),
            eq(inflightReviewsTable.headSha, pr.headSha)
          )
        )
      )
    );

  const stateOf = holderStates();
  const result = new Map<string, MarkerInfo>();
  for (const row of rows) {
    if (!isReviewedHere(row) && isVoid(row, stateOf)) continue;
    result.set(markerKey(row.owner, row.repo, row.prNumber, row.headSha), {
      id: row.id,
      acquiredBy: row.acquiredBy,
      deliveryId: row.deliveryId,
      expiresAt: row.expiresAt,
      // By the row, not by `isReviewedHere`: a review that asks for the marker of another process
      // has claimed the head here until it is refused.
      heldHere: stateOf(row.holder) === "this_process",
    });
  }
  return result;
}

/**
 * Build the lookup key for a PR in the marker map returned by listActiveMarkersForPRs.
 *
 * Exported so callers use the same format as the implementation.
 */
export function markerKey(owner: string, repo: string, prNumber: number, headSha: string): string {
  return `${owner}/${repo}#${prNumber}@${headSha}`;
}
