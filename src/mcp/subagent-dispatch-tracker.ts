/**
 * Subagent Dispatch Tracker
 *
 * Read-write layer for the `subagent_invocations` table (schema defined in
 * mt#1735). Exposes three public surfaces:
 *
 *   - `recordSubagentInvocation(input)` — insert or upsert one invocation row.
 *   - `getCadence()` — aggregate statistics from the DB (total, byOutcome,
 *     byAgentType, byHourLast24h, lastDispatch).
 *   - `getEscalation()` — apply threshold rules and return an escalation tier.
 *
 * Design (mt#1736):
 *   - DB-only: no in-memory ring buffer, no JSONL file. The Postgres table is
 *     the single source of truth. Aggregations are computed on read via SQL.
 *   - Escalation tiers (first-week calibrated defaults):
 *       "session" — > SESSION_PARTIAL_UNCOMMITTED_THRESHOLD
 *                    `partial-uncommitted-no-handoff` outcomes in the most
 *                    recent parent session (the most recent `parentSessionId`
 *                    value seen in the table).
 *       "daily"   — > DAILY_PARTIAL_UNCOMMITTED_THRESHOLD
 *                    `partial-uncommitted-no-handoff` outcomes in last 24h,
 *                    OR > DAILY_RATE_LIMITED_THRESHOLD `rate-limited` outcomes
 *                    in last 24h.
 *       "none"    — below all thresholds.
 *   - DI pattern: the tracker takes a `PostgresJsDatabase` in its constructor.
 *     Callers (composition root, tests) inject the correct instance. No
 *     tsyringe at this layer — the tracker is instantiated by the MCP server's
 *     composition root where the DB instance is already available.
 *
 * Architectural template: `src/mcp/disconnect-tracker.ts` (mt#1682).
 * Departure from template: DB-only instead of in-memory + JSONL.
 *
 * @see mt#1735 — subagent_invocations schema + migration (foundation)
 * @see mt#1736 — this file
 * @see mt#1737 — SubagentStop hook + workspace classifier
 * @see mt#1738 — debug surface + docs
 * @see mt#1005 — parent epic: Persist subagent execution history
 */

import { and, count, desc, gte, sql, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import {
  subagentInvocationsTable,
  type SubagentInvocationInsert,
  type SubagentInvocationOutcome,
  type SubagentInvocationRecord,
  SUBAGENT_INVOCATION_OUTCOME_VALUES,
} from "@minsky/domain/storage/schemas/subagent-invocations-schema";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import type { EventEmitter } from "@minsky/domain/events/emitter";

// ---------------------------------------------------------------------------
// Escalation threshold constants (tunable from a single place)
// ---------------------------------------------------------------------------

/**
 * Session-lifetime threshold for `partial-uncommitted-no-handoff` outcomes.
 * More than this many in the most recent parent session triggers "session"
 * escalation. Calibrated for first-week defaults: 2 failures in one session
 * is noise; 3 is a pattern.
 */
export const SESSION_PARTIAL_UNCOMMITTED_THRESHOLD = 2;

/**
 * 24-hour threshold for `partial-uncommitted-no-handoff` outcomes.
 * More than this many in the last 24h triggers "daily" escalation.
 * Calibrated: 5/day is already load-bearing at first-week dispatch cadence.
 */
export const DAILY_PARTIAL_UNCOMMITTED_THRESHOLD = 5;

/**
 * 24-hour threshold for `rate-limited` outcomes.
 * More than this many in the last 24h triggers "daily" escalation.
 * 3 rate-limit hits/day suggests a structural capacity problem.
 */
export const DAILY_RATE_LIMITED_THRESHOLD = 3;

/**
 * Sentinel `agentType` value used by callers that don't have the real
 * dispatch-time agent type available (e.g. the SubagentStop hook, which only
 * observes the workspace at Stop time — see `.claude/hooks/record-subagent-invocation.ts`).
 * `agent_type` is a NOT NULL column, so callers must supply SOME string; this
 * sentinel marks "no real value known" so the UPDATE path (see
 * `recordSubagentInvocation` below) can avoid clobbering the real value that
 * was written at dispatch time (mt#2653).
 */
export const UNKNOWN_AGENT_TYPE = "unknown";

/**
 * Sentinel `taskId` value used by callers that could not resolve the real task
 * ID (e.g. the SubagentStop hook when the workspace is gone, its git branch is
 * unreadable, or the session record cannot be looked up — see
 * `.claude/hooks/record-subagent-invocation.ts`'s `resolveTaskId`).
 *
 * `task_id` is a NOT NULL column, so callers must supply SOME string. This
 * sentinel marks "no real value known" so the UPDATE path can avoid clobbering
 * the real task ID written at dispatch time — exactly the treatment
 * {@link UNKNOWN_AGENT_TYPE} gets for `agent_type` (mt#2653).
 *
 * mt#3019: before this existed, the hook's only options on an unresolved task
 * ID were to invent a placeholder (which the UPDATE path would have written
 * over the correct dispatch-time value) or to drop the write entirely. It chose
 * to drop, contradicting its own inline comment — the mt#2315 bug, subsumed
 * into mt#3019. With this sentinel the third option — record everything the
 * Stop event DOES know, leave `task_id` alone — is expressible.
 */
export const UNKNOWN_TASK_ID = "unknown";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Input shape for `recordSubagentInvocation`. All fields are taken from
 * `SubagentInvocationInsert` (the Drizzle insert type). Re-exported here so
 * callers only need to import from this module.
 *
 * The only required fields are those declared `.notNull()` in the schema:
 * `taskId`, `agentType`, `outcome`, `startedAt`. Everything else is optional.
 */
export type SubagentInvocationInput = SubagentInvocationInsert;

/** The existing row an upsert updates, with the values an update may have to keep. */
type UpsertTargetRow = Pick<
  SubagentInvocationRecord,
  "id" | "agentType" | "taskId" | "parentAgentSessionId" | "parentToolUseId" | "endedAt" | "outcome"
>;

const UPSERT_TARGET_COLUMNS = {
  outcome: subagentInvocationsTable.outcome,
  id: subagentInvocationsTable.id,
  agentType: subagentInvocationsTable.agentType,
  taskId: subagentInvocationsTable.taskId,
  parentAgentSessionId: subagentInvocationsTable.parentAgentSessionId,
  parentToolUseId: subagentInvocationsTable.parentToolUseId,
  endedAt: subagentInvocationsTable.endedAt,
};

/**
 * Aggregated cadence statistics returned by `getCadence()`.
 *
 * - `total` — total rows in the table (all-time, not windowed).
 * - `lastDispatch` — ISO-8601 timestamp of the most recent `startedAt`, or
 *   null if the table is empty.
 * - `byOutcome` — count per outcome value (all 8 enum values present,
 *   defaulting to 0 for values with no rows). See the field's own JSDoc on
 *   `SubagentDispatchCadence` for which two are not classifications.
 * - `byAgentType` — count per `agentType` string.
 * - `byModel` — count per `actualModel` string (mt#2796). Rows with a null
 *   `actualModel` (not yet classified at Stop time, or the classifier found
 *   no genuine model id) are excluded rather than bucketed under a sentinel
 *   key, mirroring `byAgentType`'s "only values that appear" contract.
 * - `byHourLast24h` — array of `{ hour: string; count: number }` where `hour`
 *   is an ISO-8601 truncated timestamp (hourly granularity, UTC). Only hours
 *   with at least one row are included.
 */
export interface SubagentDispatchCadence {
  /** Total rows in the table (all-time). */
  total: number;
  /** ISO-8601 timestamp of the most recent startedAt, or null. */
  lastDispatch: string | null;
  /**
   * Count per outcome class. All 8 values are always present — the 6 workspace-derived classes,
   * `pending` (mt#1770), and `no-workspace` (mt#3894). The record is built by folding over
   * `SUBAGENT_INVOCATION_OUTCOME_VALUES`, so it extends automatically with the enum. A reader
   * summing "failures" must exclude BOTH of the last two: `pending` means "no outcome observed
   * yet," and `no-workspace` means "the subagent had no workspace to observe an outcome in" —
   * neither is a bad outcome.
   */
  byOutcome: Record<SubagentInvocationOutcome, number>;
  /** Count per agentType. Only types that appear in the table. */
  byAgentType: Record<string, number>;
  /** Count per actualModel (mt#2796). Rows with a null actualModel are excluded. */
  byModel: Record<string, number>;
  /** Hourly dispatch counts for the last 24 hours. Hours with 0 rows omitted. */
  byHourLast24h: Array<{ hour: string; count: number }>;
}

// ---------------------------------------------------------------------------
// SubagentDispatchTracker
// ---------------------------------------------------------------------------

/**
 * Read-write layer for the `subagent_invocations` table.
 *
 * Instantiate once per composition context (MCP server, test). Inject a
 * `PostgresJsDatabase` instance at construction time.
 *
 * All public methods are async and fail-safe: a DB error causes a log warning
 * and a safe return (empty aggregates, "none" escalation), never a throw. This
 * matches the fail-safe contract of `DisconnectTracker`'s file I/O layer.
 */
export class SubagentDispatchTracker {
  /**
   * Process-lifetime singleton. Null until `setInstance(db)` is called.
   * `getInstance()` returns a no-op tracker when no instance has been set —
   * this mirrors `DisconnectTracker.getInstance` which creates one on first
   * call. The no-op path uses an empty fake DB so callers always get a typed
   * value without throwing.
   *
   * Set once from the MCP start-command after the DB connection is resolved
   * (same pattern as memory-enrichment and wake-enrichment middleware).
   */
  private static _instance: SubagentDispatchTracker | null = null;

  /**
   * Whether `_instance` is backed by a REAL DB via `setInstance` (mt#3044).
   * `false` covers both "never attempted" and "attempted and failed" —
   * `getInstance()` doesn't need a finer-grained distinction to decide
   * whether a retry is worth triggering; either way the singleton is still
   * on the no-op null-DB tracker and a retry can only help.
   */
  private static _wired = false;

  /**
   * Callback registered once by the MCP server's startup path
   * (`start-command.ts`'s call site, after the DI container is available)
   * that (re)attempts wiring the singleton to a real DB. `getInstance()`
   * invokes this — fire-and-forget — whenever the singleton hasn't been
   * successfully wired yet (mt#3044).
   *
   * The callback itself (`wireSubagentDispatchTrackerWithRetry` in
   * start-command.ts) is promise-memoized and bounded by a timeout, so
   * repeated invocations from repeated `getInstance()` calls collapse into
   * the SAME in-flight attempt rather than piling up duplicate DB-connection
   * attempts — mirrors the pattern mt#3017 added to registry-setup.ts's
   * `getTracker()` for the sibling (closure-cached) tracker path.
   */
  private static _wireAttempt: (() => Promise<boolean>) | null = null;

  /**
   * Return the process-lifetime singleton.
   *
   * If no instance has been set via `setInstance`, returns a no-op tracker
   * whose DB always returns empty result sets. This matches the
   * `DisconnectTracker.getInstance` contract — callers never receive null.
   *
   * mt#3044: the ORIGINAL one-shot startup wiring (`buildSubagentDispatchTracker`
   * in start-command.ts) ran exactly once, fire-and-forget, at MCP server
   * startup. If that single attempt failed or hadn't completed yet — e.g. a
   * transient Postgres hiccup right after a deploy-triggered restart, while
   * the connection pool is still warming up (the exact scenario mt#2945
   * fixed for the sibling closure-cached tracker) — the singleton stayed on
   * the no-op null-DB tracker for the REST OF THE PROCESS'S LIFE, with no
   * retry mechanism at all. Whenever the singleton isn't wired yet, this
   * method now triggers the registered retry callback (see
   * `registerWireAttempt`) in the background: `getInstance()` stays
   * synchronous (many callers — `debug.systemInfo`, `session.generate_prompt`
   * — depend on that), so the retry updates `_instance`/`_wired` for a LATER
   * `getInstance()` call to observe, exactly mirroring `getTracker()`'s
   * "next external call retries" contract.
   */
  static getInstance(): SubagentDispatchTracker {
    if (!SubagentDispatchTracker._instance) {
      // No-op tracker: create with a dummy DB that returns empty arrays.
      // This path fires on the CLI path (no Postgres) or if setInstance
      // hasn't been called yet. The fail-safe methods in getCadence/
      // getEscalation catch any DB errors and return safe defaults.
      SubagentDispatchTracker._instance = new SubagentDispatchTracker(createNullDatabase());
    }
    if (!SubagentDispatchTracker._wired && SubagentDispatchTracker._wireAttempt) {
      // Fire-and-forget. The registered callback never rejects (every
      // branch of `wireSubagentDispatchTrackerWithRetry` resolves to a
      // boolean); this catch is defense-in-depth only.
      void SubagentDispatchTracker._wireAttempt().catch(() => {});
    }
    return SubagentDispatchTracker._instance;
  }

  /**
   * Set the process-lifetime singleton to a tracker backed by `db`.
   * Called from the MCP start-command once the DB connection is resolved.
   * Idempotent — subsequent calls replace the instance (useful for tests).
   */
  static setInstance(db: PostgresJsDatabase, eventEmitter?: EventEmitter): SubagentDispatchTracker {
    SubagentDispatchTracker._instance = new SubagentDispatchTracker(db, eventEmitter);
    SubagentDispatchTracker._wired = true;
    return SubagentDispatchTracker._instance;
  }

  /**
   * Whether the singleton has been successfully wired to a real DB via
   * `setInstance` (mt#3044). See `_wired`'s docstring for why this is a
   * single boolean rather than a three-state enum.
   */
  static isWired(): boolean {
    return SubagentDispatchTracker._wired;
  }

  /**
   * Register the callback `getInstance()` invokes to (re)attempt wiring the
   * singleton whenever it isn't wired yet (mt#3044). Called once by the MCP
   * server's startup path. Pass `null` to clear the registration — tests use
   * this (via `resetUnwiredForTest`) to isolate from any prior registration.
   */
  static registerWireAttempt(fn: (() => Promise<boolean>) | null): void {
    SubagentDispatchTracker._wireAttempt = fn;
  }

  /**
   * Reset the singleton for tests — creates a fresh instance backed by the
   * provided `db`. Pass the fake DB from test fixtures.
   */
  static resetForTest(db: PostgresJsDatabase): SubagentDispatchTracker {
    SubagentDispatchTracker._instance = new SubagentDispatchTracker(db);
    SubagentDispatchTracker._wired = true;
    SubagentDispatchTracker._wireAttempt = null;
    return SubagentDispatchTracker._instance;
  }

  /**
   * Reset ALL static state to the pristine "never attempted" boot state —
   * for tests only (mt#3044). Unlike `resetForTest`, this does NOT wire a
   * real tracker: it reproduces process state right after startup, before
   * `buildSubagentDispatchTracker`'s first attempt has run, so tests can
   * exercise the `getInstance()`-triggered retry path from a clean slate.
   */
  static resetUnwiredForTest(): void {
    SubagentDispatchTracker._instance = null;
    SubagentDispatchTracker._wired = false;
    SubagentDispatchTracker._wireAttempt = null;
  }

  constructor(
    private readonly db: PostgresJsDatabase,
    private readonly eventEmitter?: EventEmitter
  ) {}

  /**
   * Insert a new invocation row, or update an existing one.
   *
   * Upsert semantics (mt#2831 R1 BLOCKING #1 — deterministic attribution):
   *   - **Parent key** — when the pair `(parentAgentSessionId, parentToolUseId)`
   *     names a row, UPDATE that row, also when `input.id` names another one. One
   *     exception (mt#6144): the key's row has ended, and the id's row is open and
   *     has no parent key of its own. When the pair names NO row, INSERT a row for
   *     it; `input.id` is not consulted, and not reused if it names a row (mt#6074).
   *   - **Strong binding** — when `input.id` is set AND a row with that id exists,
   *     UPDATE that EXACT row. With an id that is known to be current, such as the
   *     one a recovery has just written, an update cannot land on another attempt
   *     of a retry chain. The marker file's id (`readCurrentInvocationMarker`,
   *     `packages/domain/src/session/current-invocation-marker.ts`) can be out of
   *     date, which is why the parent key goes first.
   *   - **Heuristic upsert** — when `input.id` is absent (or doesn't match any row —
   *     e.g. a stale/missing marker), fall back to `input.subagentSessionId`. A
   *     subagentSessionId is no longer guaranteed unique across rows once a dispatch
   *     has been auto-resumed (`recordDispatchRecoveryAttempt` INSERTs a new row
   *     sharing the SAME subagentSessionId as the attempt it resumes — the resume
   *     reuses the existing Minsky session workspace). The target is selected in two
   *     passes: first, the most recent row with `endedAt IS NULL` (an OPEN row — a
   *     Stop-time update should land on whichever attempt is STILL RUNNING); if no
   *     row is open, fall back to the most recent row overall (a replayed/duplicate
   *     Stop event for an already-fully-closed chain). A dispatch-time write
   *     (`pending`, no `endedAt`) takes no ended row: it INSERTs (mt#6055). This
   *     narrows, but does not eliminate, the misattribution window the strong-binding
   *     path closes — see `subagent-dispatch-tracker.test.ts`'s "deterministic
   *     attribution" describe block for the specific late-Stop-event scenario this two-pass selection does
   *     and does not handle.
   *   - When neither `input.id` nor `input.subagentSessionId` resolves to an existing
   *     row: always INSERT a new row.
   *
   * INSERT writes all fields. UPDATE keeps the id and replaces the preparation
   * time with the first Agent launch time (see `_buildUpdateFields`).
   *
   * Errors are swallowed and logged — this matches the fail-safe contract of
   * `DisconnectTracker`'s I/O layer.
   *
   * @param input  The invocation record to persist.
   * @returns The persisted row's id, or null on error / total failure to persist.
   */
  async recordSubagentInvocation(input: SubagentInvocationInput): Promise<string | null> {
    // mt#2653 R1: events must carry the PERSISTED agentType, not necessarily
    // `input.agentType` — when the UPDATE path omits the sentinel (see below),
    // the row keeps its EXISTING (dispatch-time) value, which can differ from
    // what this call's `input` carried. Defaults to `input.agentType` for the
    // INSERT paths, where "persisted" and "input" are the same value by
    // construction; reassigned below on the UPDATE path.
    let resolvedAgentType: string = input.agentType;
    // mt#3019 (PR #2178 R1 BLOCKING #2): same treatment for taskId. When the
    // caller sends UNKNOWN_TASK_ID the row keeps its real dispatch-time value,
    // so events must carry THAT, not the sentinel — otherwise an event lands
    // with `related_task_id = 'unknown'`, which the dispatch watchdog's
    // `WHERE related_task_id = $1` lookup would treat as a real task key.
    let resolvedTaskId: string = input.taskId;
    let persistedId: string | null = null;
    try {
      // Strong binding: an exact id the caller supplied. Only trust it if the row
      // genuinely exists — a stale/missing marker must fall through to the
      // heuristic path below, not silently no-op.
      const byId = input.id != null ? await this._selectIdUpsertTarget(input.id) : undefined;

      // mt#2292: the parent-side dispatch key, exact where the subagentSessionId
      // heuristic is a guess. One `Agent` tool call has exactly one
      // `(parent_agent_session_id, parent_tool_use_id)` pair and the pair is
      // backed by a UNIQUE index, so a match is THE row for that dispatch.
      const byParentKey =
        input.parentAgentSessionId != null && input.parentToolUseId != null
          ? await this._selectParentKeyUpsertTarget(
              input.parentAgentSessionId,
              input.parentToolUseId
            )
          : undefined;

      // Replaying a launch must not restart its clock or reopen a finished worker.
      if (byParentKey && input.outcome === "pending" && input.endedAt == null) {
        return byParentKey.id;
      }

      // mt#6144: the parent key goes before the id. The id comes from the
      // workspace's marker file, which only `tasks.dispatch` and
      // `tasks.dispatch-recover` write and nothing clears, so it can name an
      // earlier row and leave this launch's row open. The exception is a worker
      // continued after a recovery: it keeps the key of its first, ended row,
      // while the marker names the open one. The exception does not take a marker
      // row that has a launch key of its own, which belongs to another worker.
      // mt#6074: a write whose key names no row does not take the marker's row.
      // The marker is read from the worker's folder, which is the launching
      // chat's, so its row is the dispatch INTO that workspace. Such a write
      // INSERTs the row of its own launch, under a new id.
      const continuedPastLaunchRow =
        byParentKey != null &&
        byParentKey.endedAt != null &&
        byId != null &&
        byId.id !== byParentKey.id &&
        byId.parentToolUseId == null &&
        byId.endedAt == null;
      const namesALaunch = input.parentAgentSessionId != null && input.parentToolUseId != null;
      let targetRow: UpsertTargetRow | undefined = continuedPastLaunchRow
        ? byId
        : (byParentKey ?? (namesALaunch ? undefined : byId));
      const idBelongsToAnotherRow = namesALaunch && byParentKey == null && byId != null;
      // The pair stays on its own row: copying it would break the UNIQUE index
      // and lose the whole write.
      const write =
        byParentKey != null && targetRow !== byParentKey
          ? { ...input, parentAgentSessionId: null, parentToolUseId: null }
          : input;

      // mt#6055: a dispatch-time write starts new work. It may join the open row
      // of its workspace, but not an ended one: that would keep the old
      // `ended_at`, and the watchdog reads open rows only.
      let workspaceTaskId: string | undefined;
      if (!targetRow && input.subagentSessionId != null) {
        const found = await this._selectHeuristicUpsertTarget(input.subagentSessionId);
        if (found && !found.isOpen && input.outcome === "pending" && input.endedAt == null) {
          workspaceTaskId = found.row.taskId;
        } else {
          targetRow = found?.row;
        }
      }

      if (targetRow) {
        // UPDATE the resolved row by primary key (never by subagentSessionId —
        // see class docstring on why subagentSessionId alone is not a safe target).
        const {
          updateFields,
          resolvedAgentType: ra,
          resolvedTaskId: rt,
        } = this._buildUpdateFields(write, targetRow);
        resolvedAgentType = ra;
        resolvedTaskId = rt;
        const update = this.db.update(subagentInvocationsTable).set(updateFields);
        const sameRow = eq(subagentInvocationsTable.id, targetRow.id);
        if (updateFields.startedAt != null) {
          // Only the first Agent call can replace a prompt's provisional timestamp.
          // A second reporter can select the same preparation before this update.
          const [attached] = await update
            .where(
              and(
                sameRow,
                isNull(subagentInvocationsTable.parentToolUseId),
                isNull(subagentInvocationsTable.endedAt),
                eq(subagentInvocationsTable.outcome, targetRow.outcome)
              )
            )
            .returning({ id: subagentInvocationsTable.id });
          if (!attached && input.parentAgentSessionId != null && input.parentToolUseId != null) {
            const winner = await this._selectParentKeyUpsertTarget(
              input.parentAgentSessionId,
              input.parentToolUseId
            );
            return winner?.id ?? null;
          }
        } else if (byParentKey && input.endedAt != null) {
          // Both stop reporters can select the same open launch. Only the first close
          // writes evidence and emits an event. Apply the guard to the selected row so
          // a continued worker can still close the open row named by its marker.
          const [closed] = await update
            .where(and(sameRow, isNull(subagentInvocationsTable.endedAt)))
            .returning({ id: subagentInvocationsTable.id });
          if (!closed) return targetRow.id;
        } else {
          await update.where(sameRow);
        }
        persistedId = targetRow.id;
      } else {
        // INSERT new row. A workspace belongs to one task, so a writer that
        // cannot name it takes it from the workspace's last row.
        // An id that names another launch's row is not reused: it is that row's
        // primary key (mt#6074).
        const fresh = idBelongsToAnotherRow ? { ...input, id: undefined } : input;
        const [inserted] = await this.db
          .insert(subagentInvocationsTable)
          .values(
            fresh.taskId === UNKNOWN_TASK_ID && workspaceTaskId
              ? { ...fresh, taskId: workspaceTaskId }
              : fresh
          )
          .returning({ id: subagentInvocationsTable.id });
        persistedId = inserted?.id ?? null;
      }

      // Emit subagent.failed event for failure outcomes (mt#2095).
      // Best-effort — EventEmitter.emit() never throws.
      if (
        this.eventEmitter &&
        (input.outcome === "crashed-no-output" ||
          input.outcome === "partial-uncommitted-no-handoff")
      ) {
        await this.eventEmitter.emit({
          eventType: "subagent.failed",
          payload: {
            taskId: resolvedTaskId,
            agentType: resolvedAgentType,
            outcome: input.outcome,
            errorSummary: input.errorSummary,
          },
          // Never emit the sentinel as a related-entity key: consumers treat
          // `related_task_id` as a real task id (mt#3019 / PR #2178 R1).
          relatedTaskId: resolvedTaskId === UNKNOWN_TASK_ID ? undefined : resolvedTaskId,
          relatedSessionId: input.parentSessionId ?? undefined,
        });
      }

      // Emit subagent.completed event for success outcomes (mt#2487).
      // Co-located with the subagent.failed branch above; the two are
      // mutually exclusive (rate-limited emits neither). Best-effort —
      // EventEmitter.emit() never throws.
      //
      // `no-workspace` (mt#3894) deliberately emits NEITHER event, joining
      // `rate-limited`. This is a decision, not a fall-through, and the
      // distinction matters because both look identical from outside: a member
      // matching neither branch is silently absent from `subagent.failed` AND
      // `subagent.completed`. `subagent.failed` would recreate the false-crash
      // harm mt#1770 removed — asserting a failure nobody observed — and
      // `subagent.completed` would assert a success nobody observed either. The
      // row itself carries the fact; neither stream should claim more than that.
      // Pinned by "emits neither event for no-workspace" in the sibling test.
      if (
        this.eventEmitter &&
        (input.outcome === "completed-with-pr" ||
          input.outcome === "committed-no-pr" ||
          input.outcome === "partial-committed-handoff-written")
      ) {
        await this.eventEmitter.emit({
          eventType: "subagent.completed",
          payload: {
            taskId: resolvedTaskId,
            agentType: resolvedAgentType,
            outcome: input.outcome,
          },
          // See the subagent.failed branch above — same sentinel guard.
          relatedTaskId: resolvedTaskId === UNKNOWN_TASK_ID ? undefined : resolvedTaskId,
          relatedSessionId: input.parentSessionId ?? undefined,
        });
      }

      return persistedId;
    } catch (err) {
      log.warn("subagent_dispatch_tracker: failed to record invocation", {
        taskId: input.taskId,
        agentType: input.agentType,
        outcome: input.outcome,
        error: getLoggableErrorSummary(err),
      });
      return null;
    }
  }

  /** The UPDATE target an exact row id names, if that row exists (mt#2831 R1). */
  private async _selectIdUpsertTarget(id: string): Promise<UpsertTargetRow | undefined> {
    const [row] = await this.db
      .select(UPSERT_TARGET_COLUMNS)
      .from(subagentInvocationsTable)
      .where(eq(subagentInvocationsTable.id, id))
      .limit(1);
    return row;
  }

  /**
   * Select the UPDATE target for the parent-key upsert path (mt#2292): the row
   * for one specific `Agent` tool call, identified by the harness's own
   * `(session_id, tool_use_id)` pair.
   *
   * Unlike {@link _selectHeuristicUpsertTarget} this needs no two-pass
   * open-row/most-recent selection, because the pair is unique by construction —
   * `idx_subagent_invocations_parent_tool_use_id` is a UNIQUE index, and a
   * tool_use id names exactly one call within its conversation. At most one row
   * can match, so there is nothing to disambiguate and no residual
   * misattribution window of the kind that path documents.
   *
   * Returns undefined when no row carries the pair — the dispatch-side write
   * never landed, or this is a Stop for a subagent spawned before mt#2292
   * shipped. The caller falls through to the older keys, so absence degrades to
   * the pre-mt#2292 behavior rather than dropping the write.
   */
  private async _selectParentKeyUpsertTarget(
    parentAgentSessionId: string,
    parentToolUseId: string
  ): Promise<UpsertTargetRow | undefined> {
    const [row] = await this.db
      .select(UPSERT_TARGET_COLUMNS)
      .from(subagentInvocationsTable)
      .where(
        and(
          eq(subagentInvocationsTable.parentAgentSessionId, parentAgentSessionId),
          eq(subagentInvocationsTable.parentToolUseId, parentToolUseId)
        )
      )
      .limit(1);
    return row;
  }

  /**
   * Select the UPDATE target for the heuristic (subagentSessionId-keyed) upsert path
   * (mt#2831 R1 BLOCKING #1). Two-pass: prefer the most recent OPEN row
   * (`endedAt IS NULL`) — a Stop-time update should land on whichever attempt in a
   * retry chain is STILL RUNNING — falling back to the most recent row overall when
   * none is open (a replayed/duplicate Stop event for an already-fully-closed chain).
   *
   * This is a real narrowing of the misattribution window `recordSubagentInvocation`'s
   * class docstring describes, but not a full close — see that docstring and the
   * "deterministic attribution" test block for the residual scenario (a late Stop
   * event for an attempt that is ALSO still open, arriving after a newer attempt was
   * inserted and is ALSO still open — both candidates satisfy `endedAt IS NULL`, and
   * without the strong `id` binding this heuristic still picks the more recent one).
   * The strong-binding `id` path is what actually eliminates that residual case.
   */
  private async _selectHeuristicUpsertTarget(
    subagentSessionId: string
  ): Promise<{ row: UpsertTargetRow; isOpen: boolean } | undefined> {
    const open = await this.db
      .select(UPSERT_TARGET_COLUMNS)
      .from(subagentInvocationsTable)
      .where(
        and(
          eq(subagentInvocationsTable.subagentSessionId, subagentSessionId),
          isNull(subagentInvocationsTable.endedAt)
        )
      )
      .orderBy(desc(subagentInvocationsTable.startedAt))
      .limit(1);
    if (open[0]) return { row: open[0], isOpen: true };

    const any = await this.db
      .select(UPSERT_TARGET_COLUMNS)
      .from(subagentInvocationsTable)
      .where(eq(subagentInvocationsTable.subagentSessionId, subagentSessionId))
      .orderBy(desc(subagentInvocationsTable.startedAt))
      .limit(1);
    return any[0] ? { row: any[0], isOpen: false } : undefined;
  }

  /**
   * Build the UPDATE field set + resolved agentType for an upsert UPDATE, given the
   * already-resolved target row. Shared by both the strong-binding (`id`) and
   * heuristic (`subagentSessionId`) paths in `recordSubagentInvocation` (mt#2831 R1).
   *
   * Never overwrites `id`. Only attaching an actual Agent launch to an open
   * preparation changes `startedAt`. Stops keep that time for cadence and handoff
   * attribution. Preserves the target's existing
   * `agentType` when the caller only has the `UNKNOWN_AGENT_TYPE` sentinel (mt#2653 —
   * the SubagentStop hook has no way to recover the real dispatch-time agentType from
   * the workspace alone, so it sends the sentinel unconditionally; an unconditional
   * `.set({ agentType })` would clobber the real dispatch-time value on every Stop).
   * Preserves the target's existing `taskId` the same way when the caller only has
   * the `UNKNOWN_TASK_ID` sentinel (mt#3019).
   *
   * Preserves the parent keys too (mt#5610), because the row's owner is read from
   * them. A null never erases a known key: a Stop event without a dispatch stamp
   * sends null for both. A conversation id without a tool call is only the caller
   * that prepared the dispatch, so it does not replace the conversation already
   * recorded.
   */
  private _buildUpdateFields(
    input: SubagentInvocationInput,
    target: UpsertTargetRow
  ): {
    updateFields: Partial<SubagentInvocationInput>;
    resolvedAgentType: string;
    resolvedTaskId: string;
  } {
    const {
      id: _id,
      startedAt,
      agentType,
      taskId,
      parentAgentSessionId,
      parentToolUseId,
      ...otherFields
    } = input;
    const isDispatchCall = parentAgentSessionId != null && parentToolUseId != null;
    const startsWorker =
      isDispatchCall &&
      input.outcome === "pending" &&
      input.endedAt == null &&
      target.outcome === "pending" &&
      target.endedAt == null &&
      target.parentToolUseId == null;
    const isFirstOwner = parentAgentSessionId != null && target.parentAgentSessionId == null;
    const restFields: Partial<SubagentInvocationInput> = {
      ...otherFields,
      ...(startsWorker ? { startedAt } : {}),
      ...(isDispatchCall || isFirstOwner ? { parentAgentSessionId } : {}),
      ...(isDispatchCall ? { parentToolUseId } : {}),
    };
    const withAgentType: Partial<SubagentInvocationInput> =
      agentType === UNKNOWN_AGENT_TYPE ? restFields : { ...restFields, agentType };
    const updateFields: Partial<SubagentInvocationInput> =
      taskId === UNKNOWN_TASK_ID ? withAgentType : { ...withAgentType, taskId };
    const resolvedAgentType = agentType === UNKNOWN_AGENT_TYPE ? target.agentType : agentType;
    const resolvedTaskId = taskId === UNKNOWN_TASK_ID ? target.taskId : taskId;
    return { updateFields, resolvedAgentType, resolvedTaskId };
  }

  /**
   * Aggregate dispatch statistics from the DB.
   *
   * All aggregations are performed in a single round of queries. Returns a
   * zero-filled cadence object when the table is empty or on DB error.
   *
   * @param now  Reference "now" for the 24h window cutoff used by
   *   `byHourLast24h`. Defaults to the real wall clock. Callers normally omit
   *   this — it exists as an injectable clock seam so tests can pin
   *   time-window assertions to a fixed reference date instead of the real
   *   wall clock (mt#2654).
   */
  async getCadence(now: Date = new Date()): Promise<SubagentDispatchCadence> {
    try {
      return await this._queryCadence(now);
    } catch (err) {
      log.warn("subagent_dispatch_tracker: getCadence failed", {
        error: getLoggableErrorSummary(err),
      });
      return emptyCADENCE();
    }
  }

  /**
   * Compute the escalation tier from the current DB state.
   *
   * "daily" fires when:
   *   - more than DAILY_PARTIAL_UNCOMMITTED_THRESHOLD `partial-uncommitted-no-handoff`
   *     outcomes in the last 24h, OR
   *   - more than DAILY_RATE_LIMITED_THRESHOLD `rate-limited` outcomes in last 24h.
   *
   * "session" fires when:
   *   - more than SESSION_PARTIAL_UNCOMMITTED_THRESHOLD `partial-uncommitted-no-handoff`
   *     outcomes in the most recent parent session (identified by the most
   *     recently seen `parentSessionId` value in the table).
   *
   * Returns "none" below both thresholds, or if a DB error occurs.
   *
   * @param now  Reference "now" for the 24h window cutoff used by the daily
   *   checks. Defaults to the real wall clock. See `getCadence`'s `now` doc —
   *   same injectable-clock seam (mt#2654).
   */
  async getEscalation(now: Date = new Date()): Promise<"none" | "session" | "daily"> {
    try {
      return await this._queryEscalation(now);
    } catch (err) {
      log.warn("subagent_dispatch_tracker: getEscalation failed", {
        error: getLoggableErrorSummary(err),
      });
      return "none";
    }
  }

  /**
   * Return the most recent `subagent_invocations` row for a task (mt#2831), ordered by
   * `startedAt` DESC — the row the dispatch-recovery command needs to decide whether a
   * given task's dispatch is still in flight, and if so, what attempt number it is on.
   *
   * Returns null when the task has no invocation rows. Throws when the read fails: a
   * null there would tell the recovery command that nothing is in flight (mt#6144).
   */
  async getLatestInvocationForTask(taskId: string): Promise<SubagentInvocationRecord | null> {
    try {
      const [row] = await this.db
        .select()
        .from(subagentInvocationsTable)
        .where(eq(subagentInvocationsTable.taskId, taskId))
        .orderBy(desc(subagentInvocationsTable.startedAt))
        .limit(1);
      return row ?? null;
    } catch (err) {
      throw new Error(
        `Could not read the dispatch rows of ${taskId}: ${getLoggableErrorSummary(err)}`,
        { cause: err }
      );
    }
  }

  /**
   * Return every `subagent_invocations` row for a task (mt#2831), the full retry chain
   * (original + any auto-resumed attempts).
   *
   * ORDERING CONTRACT (mt#2831 R1 NB #4 — load-bearing, do not change without updating
   * every consumer below): rows are returned OLDEST -> NEWEST, ordered by `startedAt`
   * ASCENDING, so chain[chain.length - 1] is the MOST RECENT dispatch. `attemptNumber`
   * counts attempts within one dispatch and its recoveries, NOT across the array: a
   * dispatch made after an earlier one was closed or ended inserts a new row at attempt 1
   * (mt#6055), so a task can read 1, 2, 1. Follow `resumedFromInvocationId` to tell which
   * rows belong to one dispatch. Consumers rely on the time order:
   *   - `tasks.dispatch-recover`'s escalation-package builder
   *     (`src/adapters/shared/commands/tasks/dispatch-recover-command.ts`) maps the
   *     array directly into the `attempts` list it returns to the caller, presenting
   *     the chain in chronological (original-first) order without re-sorting.
   *   - Tests pin this order explicitly — see
   *     "getInvocationChainForTask returns rows oldest -> newest (ordering contract)"
   *     in `subagent-dispatch-tracker.test.ts`.
   * If this method's ordering ever needs to change (e.g. to DESC for a new consumer),
   * that consumer must NOT assume the existing ASC contract — add a `direction`
   * parameter rather than flipping the default silently.
   *
   * Returns an empty array on DB error (fail-safe) rather than null, since callers treat
   * this as a list to render, not a single optional record.
   */
  async getInvocationChainForTask(taskId: string): Promise<SubagentInvocationRecord[]> {
    return (await this.readInvocationChainForTask(taskId)) ?? [];
  }

  /**
   * {@link getInvocationChainForTask} for a caller that must tell a failed read
   * (null) from a task with no rows (mt#6055).
   */
  async readInvocationChainForTask(taskId: string): Promise<SubagentInvocationRecord[] | null> {
    try {
      return await this.db
        .select()
        .from(subagentInvocationsTable)
        .where(eq(subagentInvocationsTable.taskId, taskId))
        .orderBy(subagentInvocationsTable.startedAt);
    } catch (err) {
      log.warn("subagent_dispatch_tracker: getInvocationChainForTask failed", {
        taskId,
        error: getLoggableErrorSummary(err),
      });
      return null;
    }
  }

  /**
   * Insert a NEW row for a dispatch-recovery auto-resume attempt (mt#2831). Deliberately a
   * plain INSERT rather than `recordSubagentInvocation`'s upsert — a resumed attempt reuses
   * the SAME Minsky session workspace (and therefore the same `subagentSessionId`) as the
   * attempt it resumes, so upserting on `subagentSessionId` would overwrite the original
   * row's history instead of creating a distinct, linked row. This is the write side of the
   * `resumedFromInvocationId` / `attemptNumber` retry-linkage columns.
   *
   * Returns the new row's id, or null on DB error (fail-safe — the caller still returns the
   * continuation prompt to the orchestrator even if this bookkeeping write fails; the
   * recovery action itself must not be blocked by a telemetry-write failure).
   */
  async recordDispatchRecoveryAttempt(
    input: SubagentInvocationInput & { resumedFromInvocationId: string; attemptNumber: number }
  ): Promise<string | null> {
    try {
      const [row] = await this.db
        .insert(subagentInvocationsTable)
        .values(input)
        .returning({ id: subagentInvocationsTable.id });
      return row?.id ?? null;
    } catch (err) {
      log.warn("subagent_dispatch_tracker: recordDispatchRecoveryAttempt failed", {
        taskId: input.taskId,
        resumedFromInvocationId: input.resumedFromInvocationId,
        attemptNumber: input.attemptNumber,
        error: getLoggableErrorSummary(err),
      });
      return null;
    }
  }

  /**
   * End the given rows because their dispatch was settled by hand (mt#5610), and
   * return the ids that were still open. The dispatch watchdog reads open rows
   * only, so it stops at its next check.
   *
   * `outcome` is left alone. Nobody observed one, and none of the enum's classes
   * means "settled by its owner". Who closed it and why goes in front of the
   * existing `summary`. No event is emitted, for the same reason.
   *
   * Unlike the other writes this one reports failure (null): the caller asked for
   * it, so it must not be told that a dispatch is closed when it is not.
   */
  async closeInvocations(input: {
    ids: string[];
    endedAt: Date;
    note: string;
  }): Promise<string[] | null> {
    try {
      const closed = await this.db
        .update(subagentInvocationsTable)
        .set({
          endedAt: input.endedAt,
          summary: sql`concat_ws(' | ', ${input.note}::text, ${subagentInvocationsTable.summary})`,
        })
        .where(
          and(
            inArray(subagentInvocationsTable.id, input.ids),
            isNull(subagentInvocationsTable.endedAt)
          )
        )
        .returning({ id: subagentInvocationsTable.id });
      return closed.map((row) => row.id);
    } catch (err) {
      log.warn("subagent_dispatch_tracker: closeInvocations failed", {
        ids: input.ids,
        error: getLoggableErrorSummary(err),
      });
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async _queryCadence(now: Date): Promise<SubagentDispatchCadence> {
    const cutoff24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    // ── 1. Total count + last dispatch ──────────────────────────────────────
    const [totalRow] = await this.db.select({ total: count() }).from(subagentInvocationsTable);

    const total = totalRow?.total ?? 0;

    const [lastRow] = await this.db
      .select({ startedAt: subagentInvocationsTable.startedAt })
      .from(subagentInvocationsTable)
      .orderBy(desc(subagentInvocationsTable.startedAt))
      .limit(1);

    const lastDispatch = lastRow?.startedAt ? lastRow.startedAt.toISOString() : null;

    // ── 2. byOutcome ─────────────────────────────────────────────────────────
    const outcomeRows = await this.db
      .select({
        outcome: subagentInvocationsTable.outcome,
        cnt: count(),
      })
      .from(subagentInvocationsTable)
      .groupBy(subagentInvocationsTable.outcome);

    const byOutcome: Record<SubagentInvocationOutcome, number> = Object.fromEntries(
      SUBAGENT_INVOCATION_OUTCOME_VALUES.map((v) => [v, 0])
    ) as Record<SubagentInvocationOutcome, number>;

    for (const row of outcomeRows) {
      if (row.outcome != null) {
        byOutcome[row.outcome] = row.cnt;
      }
    }

    // ── 3. byAgentType ───────────────────────────────────────────────────────
    const agentTypeRows = await this.db
      .select({
        agentType: subagentInvocationsTable.agentType,
        cnt: count(),
      })
      .from(subagentInvocationsTable)
      .groupBy(subagentInvocationsTable.agentType);

    const byAgentType: Record<string, number> = {};
    for (const row of agentTypeRows) {
      if (row.agentType != null) {
        byAgentType[row.agentType] = row.cnt;
      }
    }

    // ── 3b. byModel (mt#2796) ────────────────────────────────────────────────
    // Excludes rows with a null actualModel (not yet classified, or the
    // classifier found no genuine model id) rather than bucketing them under
    // a sentinel key — mirrors byAgentType's "only values that appear" shape.
    const modelRows = await this.db
      .select({
        model: subagentInvocationsTable.actualModel,
        cnt: count(),
      })
      .from(subagentInvocationsTable)
      .where(isNotNull(subagentInvocationsTable.actualModel))
      .groupBy(subagentInvocationsTable.actualModel);

    const byModel: Record<string, number> = {};
    for (const row of modelRows) {
      if (row.model != null) {
        byModel[row.model] = row.cnt;
      }
    }

    // ── 4. byHourLast24h ─────────────────────────────────────────────────────
    // Enforce UTC explicitly for hour bucketing. `timestamp with time zone` is
    // stored in UTC, but `date_trunc('hour', ts)` operates in the session time
    // zone unless explicitly normalized. Without `AT TIME ZONE 'UTC'` the
    // buckets shift on non-UTC servers and DST boundaries produce incorrect
    // counts. The literal `Z` in the format string only labels output as UTC;
    // we must ALSO ensure the underlying truncation happens in UTC.
    const hourExpr = sql`date_trunc('hour', ${subagentInvocationsTable.startedAt} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
    const hourRows = await this.db
      .select({
        hour: sql<string>`to_char(${hourExpr}, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`,
        cnt: count(),
      })
      .from(subagentInvocationsTable)
      .where(gte(subagentInvocationsTable.startedAt, cutoff24h))
      .groupBy(hourExpr)
      .orderBy(hourExpr);

    const byHourLast24h = hourRows
      .filter((r) => r.hour != null)
      .map((r) => ({ hour: r.hour, count: r.cnt }));

    return {
      total,
      lastDispatch,
      byOutcome,
      byAgentType,
      byModel,
      byHourLast24h,
    };
  }

  private async _queryEscalation(now: Date): Promise<"none" | "session" | "daily"> {
    const cutoff24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    // ── 1. Daily checks ──────────────────────────────────────────────────────

    // Count partial-uncommitted-no-handoff in last 24h
    const [partialRow] = await this.db
      .select({ cnt: count() })
      .from(subagentInvocationsTable)
      .where(
        and(
          eq(subagentInvocationsTable.outcome, "partial-uncommitted-no-handoff"),
          gte(subagentInvocationsTable.startedAt, cutoff24h)
        )
      );

    const partialCount24h = partialRow?.cnt ?? 0;

    if (partialCount24h > DAILY_PARTIAL_UNCOMMITTED_THRESHOLD) {
      return "daily";
    }

    // Count rate-limited in last 24h
    const [rateLimitedRow] = await this.db
      .select({ cnt: count() })
      .from(subagentInvocationsTable)
      .where(
        and(
          eq(subagentInvocationsTable.outcome, "rate-limited"),
          gte(subagentInvocationsTable.startedAt, cutoff24h)
        )
      );

    const rateLimitedCount24h = rateLimitedRow?.cnt ?? 0;

    if (rateLimitedCount24h > DAILY_RATE_LIMITED_THRESHOLD) {
      return "daily";
    }

    // ── 2. Session check ──────────────────────────────────────────────────────
    // "Current session" = the most recently seen `parentSessionId` in the table.
    // There is no in-memory session marker; we derive it from the DB.
    const [mostRecentRow] = await this.db
      .select({ parentSessionId: subagentInvocationsTable.parentSessionId })
      .from(subagentInvocationsTable)
      .where(isNotNull(subagentInvocationsTable.parentSessionId))
      .orderBy(desc(subagentInvocationsTable.startedAt))
      .limit(1);

    if (mostRecentRow?.parentSessionId != null) {
      const [sessionPartialRow] = await this.db
        .select({ cnt: count() })
        .from(subagentInvocationsTable)
        .where(
          and(
            eq(subagentInvocationsTable.parentSessionId, mostRecentRow.parentSessionId),
            eq(subagentInvocationsTable.outcome, "partial-uncommitted-no-handoff")
          )
        );

      const sessionPartialCount = sessionPartialRow?.cnt ?? 0;

      if (sessionPartialCount > SESSION_PARTIAL_UNCOMMITTED_THRESHOLD) {
        return "session";
      }
    }

    return "none";
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Return a zero-filled cadence object. Used as the error-path fallback in
 * `getCadence()` so callers always get a well-typed value.
 */
function emptyCADENCE(): SubagentDispatchCadence {
  return {
    total: 0,
    lastDispatch: null,
    byOutcome: Object.fromEntries(SUBAGENT_INVOCATION_OUTCOME_VALUES.map((v) => [v, 0])) as Record<
      SubagentInvocationOutcome,
      number
    >,
    byAgentType: {},
    byModel: {},
    byHourLast24h: [],
  };
}

/**
 * Create a no-op DB object that satisfies the `PostgresJsDatabase` runtime
 * shape. Returned by `getInstance()` before `setInstance(db)` is called, so
 * `getCadence()` / `getEscalation()` produce zero-filled aggregates on the
 * CLI path or before MCP server startup wiring completes.
 *
 * Implementation: a Proxy that returns itself for any property access (every
 * method returns the same proxy) AND is awaitable via `then()` resolving
 * with `[]`. This makes the proxy resilient to future Drizzle call-chain
 * additions — PR #1062 R1 BLOCKING #1 fix: the prior implementation
 * enumerated `from/where/groupBy/orderBy/limit/select/insert/update/set/values`
 * explicitly, so any new method (e.g., `having`, `offset`, `onConflictDoNothing`)
 * would throw `db.foo is not a function`. The Proxy approach has no allowlist.
 *
 * The tracker's outer try/catch wrappers in `getCadence()` / `getEscalation()`
 * remain the last line of defense; the Proxy is a strictly-additional safety
 * layer that avoids hitting those wrappers on the no-DB path.
 */
function createNullDatabase(): PostgresJsDatabase {
  // We type the proxy via `Record<string | symbol, unknown>` so the
  // get-trap return type aligns. The final cast to PostgresJsDatabase is
  // unavoidable — Drizzle's type is not assignable from a runtime proxy
  // without the library's internal types.
  const proxy: Record<string | symbol, unknown> = new Proxy(
    {},
    {
      get(_target, prop) {
        // Make the proxy thenable so `await db.select(...)` resolves to `[]`.
        // Drizzle query builders are thenable on the terminal call; the proxy
        // is awaitable at any point in the chain — equivalent semantics for
        // a null DB whose tables are always empty.
        if (prop === "then") {
          return (
            resolve: (v: unknown[]) => unknown,
            _reject: (e: unknown) => unknown
          ): Promise<unknown> => Promise.resolve([]).then(resolve);
        }
        // Symbol.toPrimitive / Symbol.iterator / inspect helpers — return
        // undefined so utilities like `console.log` and `Promise.resolve`
        // handle the proxy as a plain object rather than trying to coerce.
        if (typeof prop === "symbol") {
          return undefined;
        }
        // Every other property access returns a function that returns the
        // proxy itself, so chained calls (select().from().where()...) and
        // mutation calls (insert().values(), update().set().where()) both
        // continue to type-check and eventually await to `[]`.
        return (..._args: unknown[]) => proxy;
      },
    }
  );
  // eslint-disable-next-line custom/no-excessive-as-unknown
  return proxy as unknown as PostgresJsDatabase;
}
