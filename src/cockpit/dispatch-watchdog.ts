/**
 * Dispatch watchdog (mt#2646) — detects subagent dispatches whose task is
 * IN-PROGRESS/IN-REVIEW but has gone silent (no commit on the session
 * branch, no related system event — e.g. a PR event, no subagent_invocations
 * progress) for N minutes.
 *
 * Producer/consumer split mirrors `prod-state-cache.ts` (mt#2506):
 *   - PRODUCER (this module): piggybacks the cockpit cadence sweep
 *     (`startDispatchWatchdogSweeper` in sweepers.ts) to periodically compute
 *     the flagged-dispatch set and write it to a local cache file.
 *   - CONSUMER (`.minsky/hooks/inject-dispatch-watchdog.ts`): a
 *     UserPromptSubmit hook that reads ONLY the local cache (cheap, no
 *     network/DB) and injects a warning into the orchestrating conversation
 *     when a dispatch is flagged.
 *
 * Detection logic (`computeDispatchWatchdogFlags`) is a PURE, synchronous
 * function over injected rows / task-status map / activity lookups so it is
 * unit-testable with an injected clock and fake activity sources, with no DB
 * or git subprocess required.
 *
 * Originating incident (mt#2646 spec): during the mt#2607 burndown (~14
 * implementer dispatches, 2026-07-06/07), 5 dispatches ended without a usable
 * completion report — two stalled silently mid-review-convergence for 6.5h,
 * one died with uncommitted work and no handoff, one died on an API error
 * mid-convergence, two stopped cleanly but pre-convergence. Every case
 * required the orchestrator to manually notice the silence.
 *
 * mt#3172 update: the staleness computation now ALSO consults presence-claim
 * (session-scoped MCP tool-call) activity — the SAME signal
 * `tasks.dispatch-recover`'s healthy-classification check has consulted
 * since mt#3086, via the shared `resolveLastPresenceActivityAtMs` helper
 * (`@minsky/domain/session/presence-activity`). Before this, a dispatch that
 * was genuinely alive but quiet (reading code, running tests, no commit yet)
 * could be flagged HERE (this injection fires every turn) even though
 * `tasks.dispatch-recover` would immediately classify it `healthy` on
 * `activitySource: "presence"` — costing a protocol-mandated recover
 * round-trip on every flagged turn until the first commit landed. See
 * `computeDispatchWatchdogFlags`'s docstring for the per-signal precedence
 * and the flag's new `activitySource` field.
 *
 * mt#3193 update: two independent false-positive fixes, both verified NOT
 * already covered by mt#3172 (mt#3172 only shared the EXISTING presence
 * signal with this module — it added no new signal and never touched the
 * IN-REVIEW/PR-state question):
 *
 *   1. A new workspace-mtime signal (dirty-file filesystem timestamps, via
 *      the shared `resolveLastWorkspaceMtimeAtMs` helper,
 *      `@minsky/domain/session/workspace-activity`) closes the gap where a
 *      dispatch works entirely through non-MCP harness tools
 *      (`Read`/`Edit`/`Write`/`Glob`/`Grep`) — `presence_claims` only
 *      refreshes on a Minsky-MCP-routed tool call, so such a dispatch
 *      produced neither a commit nor a presence refresh and was flagged
 *      stalled even after mt#3172 (the mt#3193 originating incident: a
 *      `refactorer` dispatch spent 55 minutes splitting a file into nine
 *      modules entirely through non-MCP tools and was flagged at the
 *      32-minute silent mark, triggering a double-dispatch into the
 *      occupied session).
 *   2. A row whose task is IN-REVIEW with a still-open (or draft) PR is now
 *      EXCLUDED from staleness evaluation entirely (never enters `flags`,
 *      regardless of computed staleness) — a completed dispatch correctly
 *      idling while `minsky-reviewer[bot]` reviews its PR has NO reason to
 *      keep committing, so "no commits for a while" there is the DESIRED
 *      state, not a stall signal. Observed: four dispatches flagged
 *      simultaneously in one watchdog run, all IN-REVIEW with an open PR,
 *      all correctly idle.
 *
 * mt#5610 update: each flag names the conversation that owns the dispatch and
 * says whether that conversation is gone. The consumer hook shows a flag to its
 * owner, and rations it to the others only when there is no owner to see it.
 *
 * mt#5953: the producer reads only rows it can still flag (age limit and task
 * status applied in the listing query) and runs a fixed number of database
 * queries per run, whatever the number of rows. Rows that never get an
 * `ended_at` (mt#5958 owns that) used to cost one full round of lookups each.
 *
 * @see mt#2646 — this task
 * @see mt#3086 — presence-claim signal added to tasks.dispatch-recover's staleness check
 * @see mt#3172 — this update (shares mt#3086's presence signal with the watchdog producer)
 * @see mt#3193 — workspace-mtime signal + IN-REVIEW-with-open-PR exclusion
 * @see mt#2506 src/cockpit/prod-state-cache.ts — the producer/consumer template
 * @see mt#1735 packages/domain/src/storage/schemas/subagent-invocations-schema.ts
 * @see mt#2092 packages/domain/src/events/query.ts — the system_events substrate
 */
import { hasRawSqlConnection } from "@minsky/domain/persistence/types";
import * as fs from "fs";
import * as path from "path";
import { getStateDir, atomicWriteJSON } from "./lifecycle";
import { getSessionsDir } from "@minsky/shared/paths";
import { log } from "@minsky/shared/logger";
import { resolveLastWorkspaceMtimeAtMs } from "@minsky/domain/session/workspace-activity";
import { isDispatchOwnerGone } from "@minsky/domain/session/dispatch-ownership";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Default "no activity" window before an in-flight dispatch is flagged as
 * stale. Calibrated from the observed mt#2607 burndown cadence: watchdog
 * silence incidents ran for hours before manual detection; 30 minutes gives
 * the orchestrator a much earlier signal than "eventually noticed it's been
 * hours" while staying well above the normal per-tool-call / per-commit
 * cadence of a healthy dispatch (commits land every few minutes during
 * active work). Mirrors the `PROD_STATE_STALENESS_MS` sibling constant in
 * `inject-prod-state.ts` in both value and rationale shape.
 */
export const DISPATCH_WATCHDOG_STALE_MS = 30 * 60 * 1000;

/**
 * Age bound (mt#3062) on the in-flight query/flag surface: a row whose
 * dispatch `startedAt` is older than this cannot be flagged as a stalled
 * in-flight dispatch, regardless of its computed staleness. This closes the
 * gap the mt#3019 writer fix didn't: a row whose Stop event genuinely never
 * fires (process kill, machine sleep, harness crash) stays `ended_at IS
 * NULL` forever, and if its task is later reopened/resumed to
 * IN-PROGRESS/IN-REVIEW it would otherwise re-enter the flag surface and
 * report a multi-week "stall" for a dispatch that concluded (one way or
 * another) long ago.
 *
 * Grounded per `decision-defaults.mdc §Thresholds` rather than picked as a
 * round number: the longest legitimate dispatch duration observed as of
 * 2026-07-24 is ~108 minutes (mt#3125); the watchdog's own stale window
 * (`DISPATCH_WATCHDOG_STALE_MS`) is 30 minutes. 24h sits nearly 13x above
 * the longest observed legitimate run — a wide safety margin against
 * measurement noise or an unusually long future dispatch — and matches the
 * burst-detection window used elsewhere in the corpus
 * (`decision-defaults.mdc §Thresholds`), rather than an arbitrary distinct
 * value.
 */
export const DISPATCH_WATCHDOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Cache filename under the Minsky state dir (consumer hook duplicates this literal — see its header comment). */
export const DISPATCH_WATCHDOG_CACHE_FILENAME = "dispatch-watchdog-cache.json";

/** Absolute path to the dispatch-watchdog cache file. */
export function getDispatchWatchdogCachePath(): string {
  return path.join(getStateDir(), DISPATCH_WATCHDOG_CACHE_FILENAME);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** An in-flight (not yet Stop-classified) `subagent_invocations` row. */
export interface InFlightInvocationRow {
  taskId: string;
  subagentSessionId: string | null;
  agentType: string;
  startedAt: string; // ISO-8601
  /** The row's id. */
  invocationId?: string | null;
  /**
   * The conversation that dispatched it (mt#5610), or of the attempt it resumes
   * when the row itself names none. Absent or null means the owner is unknown.
   */
  ownerConversationId?: string | null;
  /** Ms epoch of the last event observed in the owner's conversation, or null for none. */
  ownerLastEventAtMs?: number | null;
  /** Ms epoch of the owner conversation's observed end, or null for none. */
  ownerEndedHintAtMs?: number | null;
  /**
   * The task's status when the listing query could read it. Absent means the
   * query cannot decide (a task whose id is not `mt#`, held by another
   * backend), and the status is then looked up through `getTaskStatus`.
   */
  taskStatus?: string;
}

/**
 * Which signal produced a flagged dispatch's `lastActivityAt` (mt#3172,
 * parity with `tasks.dispatch-recover`'s `DispatchActivitySource`
 * `@minsky/domain/session/dispatch-recovery-classifier` — that type has no
 * `"event"` member since the on-demand recover command does not consult
 * `system_events`; this producer does). mt#3193 adds `"workspace-mtime"`,
 * parity with that same classifier's mt#3193 signal. There is no
 * `"in-review-open-pr"` member here — unlike the on-demand command, this
 * producer's IN-REVIEW+open-PR handling is an EXCLUSION (the row never
 * enters `flags` at all, alongside the `sessionExists`/age-bound guards), not
 * an activity signal with a value to report.
 */
export type DispatchWatchdogActivitySource =
  | "dispatch-start"
  | "commit"
  | "event"
  | "presence"
  | "workspace-mtime";

/**
 * Runtime-reflectable enumeration of every `DispatchWatchdogActivitySource`
 * value (PR #2307 R1 non-blocking) — a TS union type has no runtime
 * representation, so the consumer hook
 * (`.minsky/hooks/inject-dispatch-watchdog.ts`) cannot import/diff against
 * `DispatchWatchdogActivitySource` directly (nor should it, per that file's
 * module-graph-isolation convention — see its own header comment). This
 * const array is what a cross-module parity TEST diffs against the hook's
 * own `RECOGNIZED_ACTIVITY_SOURCES` array, so an activitySource added to one
 * side without the other fails a test instead of silently drifting (this
 * exact drift risk is why the hook needed the mt#3193 fix in the first
 * place — it had normalized "workspace-mtime" away to "dispatch-start"
 * before that fix landed).
 */
export const DISPATCH_WATCHDOG_ACTIVITY_SOURCES = [
  "dispatch-start",
  "commit",
  "event",
  "presence",
  "workspace-mtime",
] as const satisfies readonly DispatchWatchdogActivitySource[];

/** One flagged (silently stalled) dispatch. */
export interface DispatchWatchdogFlag {
  taskId: string;
  subagentSessionId: string | null;
  agentType: string;
  taskStatus: string;
  startedAt: string; // ISO-8601 — dispatch time
  lastActivityAt: string; // ISO-8601 — the most recent activity signal found
  staleForMs: number;
  /** Which signal produced `lastActivityAt` — surfaced so a flagged dispatch stays diagnosable (mt#3172). */
  activitySource: DispatchWatchdogActivitySource;
  /** The row's id, which the consumer hook rations unattended notes by (mt#5610). */
  invocationId: string | null;
  /** The conversation that owns the dispatch, or null when none is recorded (mt#5610). */
  ownerConversationId: string | null;
  /** Whether the owner can no longer be relied on to see the flag; true without an owner (mt#5610). */
  ownerGone: boolean;
}

/** The on-disk cache record: the flagged set plus when it was computed. */
export interface DispatchWatchdogSnapshot {
  checkedAt: string; // ISO-8601
  staleMs: number;
  flags: DispatchWatchdogFlag[];
}

/**
 * Synchronous activity-signal lookups consumed by the pure detector.
 * Real callers pre-fetch every value (async) into a map and close over it;
 * tests inject fakes directly.
 */
export interface ActivitySources {
  /** Ms epoch of the last commit on the subagent's session branch, or null if unknown/unavailable. */
  lastCommitAtMs: (subagentSessionId: string | null) => number | null;
  /** Ms epoch of the last related system_events row (PR events, subagent events, etc.), or null. */
  lastEventAtMs: (taskId: string, subagentSessionId: string | null) => number | null;
  /**
   * Whether the subagent's session workspace still exists on disk (mt#3062).
   * Distinguishes "session gone" (workspace deleted — cleanup after a merge
   * or completion, or an explicit session_delete; the dispatch has already
   * concluded even if its Stop hook never wrote `ended_at`) from "session
   * silent" (workspace still present, but no recent commit — a genuinely
   * worth-flagging condition). Returns `null` when existence can't be
   * determined (e.g. no `subagentSessionId` was recorded on the row) —
   * treated as "unknown", not "gone", so it does NOT suppress the flag.
   * Optional so existing fakes/tests that predate this check keep compiling;
   * omitting it is equivalent to always returning `null` (unknown).
   */
  sessionExists?: (subagentSessionId: string | null) => boolean | null;
  /**
   * Ms epoch of the most recent presence-claim (session-scoped MCP tool-call)
   * activity for the subagent's session, or null if unknown/unavailable
   * (mt#3172 — parity with `tasks.dispatch-recover`'s mt#3086 presence-claim
   * liveness signal; see `resolveLastPresenceActivityAtMs`,
   * `@minsky/domain/session/presence-activity`, for the query both share).
   * Optional so existing fakes/tests that predate this check keep compiling;
   * omitting it is equivalent to always returning `null` (unknown, does not
   * suppress a flag but also does not clear the activity clock).
   */
  lastPresenceActivityAtMs?: (subagentSessionId: string | null) => number | null;
  /**
   * Ms epoch of the freshest dirty-file mtime in the subagent's session git
   * working tree, or null if unknown/unavailable (mt#3193 — closes the
   * non-MCP-harness-tool activity gap `lastPresenceActivityAtMs` alone
   * leaves open; see `resolveLastWorkspaceMtimeAtMs`,
   * `@minsky/domain/session/workspace-activity`). Optional so existing
   * fakes/tests that predate this check keep compiling; omitting it is
   * equivalent to always returning `null` (unknown, does not suppress a
   * flag but also does not clear the activity clock).
   */
  lastWorkspaceMtimeAtMs?: (subagentSessionId: string | null) => number | null;
  /**
   * Whether the row's task has a still-open (or draft) PR (mt#3193). `true`
   * unconditionally suppresses the flag when the task status is IN-REVIEW
   * (see `computeDispatchWatchdogFlags`'s pre-staleness guards) — idling on
   * review is the desired state, not evidence of a stall. `null`/`false`/
   * omitted do NOT suppress (unknown or no-PR is treated the same as every
   * other guard here: absence of positive evidence never suppresses).
   * Optional so existing fakes/tests that predate this check keep compiling.
   */
  hasOpenPr?: (taskId: string, subagentSessionId: string | null) => boolean | null;
}

// ---------------------------------------------------------------------------
// Pure detection logic
// ---------------------------------------------------------------------------

/** The task statuses a dispatch can be flagged under. */
const WATCHED_STATUSES = ["IN-PROGRESS", "IN-REVIEW"] as const;

function isWatchedStatus(status: string | null | undefined): status is string {
  return WATCHED_STATUSES.some((watched) => watched === status);
}

/**
 * The age bound (mt#3062). `>=`, matching the `staleForMs >= staleMs`
 * convention: a row exactly at the bound is too old, not a borderline pass.
 */
function isPastMaxAge(startedMs: number, nowMs: number, maxAgeMs: number): boolean {
  return nowMs - startedMs >= maxAgeMs;
}

/**
 * Compute the set of in-flight dispatches that have gone silent for
 * `staleMs`, restricted to tasks currently IN-PROGRESS or IN-REVIEW.
 *
 * "Activity" for a row is the MAX of: its dispatch `startedAt`, the last
 * commit on its session branch, the last related system event, (mt#3172)
 * the last presence-claim (session-scoped MCP tool-call) activity for its
 * session — the same signal `tasks.dispatch-recover`'s healthy-classification
 * check has consulted since mt#3086 — and (mt#3193) the last workspace-mtime
 * (dirty-file filesystem timestamp) activity for its session, closing the
 * gap where a dispatch works entirely through non-MCP harness tools and
 * therefore produces neither a commit nor a presence-claim refresh. A row
 * with no activity signal beyond its own `startedAt` is treated as flaggable
 * once `nowMs - startedAt >= staleMs` — dispatch time is always a valid (if
 * pessimistic) baseline. The returned flag's `activitySource` names
 * whichever of the five signals produced the max, checked in this
 * precedence order: dispatch-start -> commit -> event -> presence ->
 * workspace-mtime.
 *
 * **Tie semantics (fixed in review, PR #2294 R1; mt#3193 extends to
 * workspace-mtime):** each candidate replaces the running max only when
 * STRICTLY GREATER than it (`>`, not `>=`) — so on an exact timestamp tie,
 * the running max does NOT advance and the EARLIER-checked signal wins
 * (e.g. a commit and a presence-claim refresh at the identical ms both
 * present: `activitySource` is `"commit"`, not `"presence"`, because
 * presence's check requires strictly exceeding the value commit already
 * set; likewise presence beats a tied workspace-mtime touch). This is not
 * an arbitrary choice — it is the SAME tie behavior `tasks.dispatch-recover`'s
 * `computeDispatchStaleness` (`@minsky/domain/session/dispatch-recovery-classifier`,
 * mt#3086/mt#3193) already has via its own strict `>` checks, which this
 * producer mirrors for parity (mt#3172's entire point, extended by mt#3193).
 * See that function's docstring for the identical note on its version of
 * this same rule.
 *
 * Three additional guards run before the staleness computation and
 * unconditionally suppress a flag regardless of computed staleness:
 *
 * 1. **Age bound** (mt#3062) — a row whose `startedAt` is older than
 *    `maxAgeMs` cannot be flagged. Protects a reopened/resumed task from
 *    re-arming a weeks-old orphan row into a "multi-week stall" report.
 * 2. **Session existence** (mt#3062) — a row whose subagent session
 *    workspace is confirmed gone (not merely silent) cannot be flagged. The
 *    dispatch already concluded one way or another; there is nothing left
 *    to stall.
 * 3. **IN-REVIEW + open PR** (mt#3193) — a row whose task status is
 *    IN-REVIEW AND `activity.hasOpenPr` resolves `true` cannot be flagged,
 *    UNCONDITIONALLY — no staleness computation runs for it at all. A
 *    completed dispatch correctly idling while `minsky-reviewer[bot]`
 *    reviews its PR has no reason to keep committing or making MCP tool
 *    calls; "no recent activity" there is the DESIRED state, not a stall
 *    signal, so this is a pre-computation exclusion rather than another
 *    activity signal fed into the max above (unlike the other guards, it is
 *    scoped to IN-REVIEW specifically — an IN-PROGRESS row with an open PR,
 *    if that combination ever occurs, is NOT exempted, since IN-PROGRESS
 *    dispatches are still expected to be actively working).
 *
 * The producer also applies the status check and the age bound BEFORE it
 * gathers any activity signal (mt#5953), so that rows this function would
 * drop cost nothing. Keep the two in step: see `isPastMaxAge`.
 *
 * Pure and synchronous: no I/O. Unit-testable with an injected clock and
 * fake `ActivitySources`.
 */
export function computeDispatchWatchdogFlags(
  rows: InFlightInvocationRow[],
  taskStatuses: Record<string, string | null | undefined>,
  activity: ActivitySources,
  nowMs: number,
  staleMs: number = DISPATCH_WATCHDOG_STALE_MS,
  maxAgeMs: number = DISPATCH_WATCHDOG_MAX_AGE_MS
): DispatchWatchdogFlag[] {
  const flags: DispatchWatchdogFlag[] = [];

  for (const row of rows) {
    const status = taskStatuses[row.taskId];
    if (!isWatchedStatus(status)) continue;

    const startedMs = Date.parse(row.startedAt);
    if (Number.isNaN(startedMs)) continue; // malformed row — skip rather than mis-flag

    // Age bound (mt#3062) — see DISPATCH_WATCHDOG_MAX_AGE_MS for the basis.
    if (isPastMaxAge(startedMs, nowMs, maxAgeMs)) continue;

    // Session-existence robustness (mt#3062) — a confirmed-gone session
    // workspace means the dispatch already concluded; only a confirmed
    // `false` suppresses (null/undefined = unknown, does not suppress).
    if (activity.sessionExists?.(row.subagentSessionId) === false) continue;

    // IN-REVIEW + open-PR exclusion (mt#3193) — idling on review is the
    // desired state; only a confirmed `true` suppresses (null/undefined =
    // unknown or no PR, does not suppress). See docstring guard #3.
    if (
      status === "IN-REVIEW" &&
      activity.hasOpenPr?.(row.taskId, row.subagentSessionId) === true
    ) {
      continue;
    }

    const commitMs = activity.lastCommitAtMs(row.subagentSessionId);
    const eventMs = activity.lastEventAtMs(row.taskId, row.subagentSessionId);
    const presenceMs = activity.lastPresenceActivityAtMs?.(row.subagentSessionId) ?? null;
    const workspaceMtimeMs = activity.lastWorkspaceMtimeAtMs?.(row.subagentSessionId) ?? null;

    // Progressive max, tracking WHICH signal produced it (mt#3172; mt#3193
    // adds workspace-mtime) — same numeric result as the prior
    // Math.max(...candidates) approach (each candidate only replaces the
    // running max when strictly greater: `>`, not `>=`), but also yields
    // activitySource for the flag below. On an exact timestamp TIE the
    // running max does NOT advance, so the EARLIER-checked signal wins:
    // dispatch-start beats a tied commit, commit beats a tied event, event
    // beats a tied presence, presence beats a tied workspace-mtime. This
    // mirrors tasks.dispatch-recover's computeDispatchStaleness
    // (mt#3086/mt#3193), which uses the same strict `>` pattern — see PR
    // #2294 R1 / this function's docstring for the full rationale.
    let lastActivityMs = startedMs;
    let activitySource: DispatchWatchdogActivitySource = "dispatch-start";

    if (commitMs !== null && commitMs !== undefined && Number.isFinite(commitMs)) {
      if (commitMs > lastActivityMs) {
        lastActivityMs = commitMs;
        activitySource = "commit";
      }
    }
    if (eventMs !== null && eventMs !== undefined && Number.isFinite(eventMs)) {
      if (eventMs > lastActivityMs) {
        lastActivityMs = eventMs;
        activitySource = "event";
      }
    }
    if (presenceMs !== null && presenceMs !== undefined && Number.isFinite(presenceMs)) {
      if (presenceMs > lastActivityMs) {
        lastActivityMs = presenceMs;
        activitySource = "presence";
      }
    }
    if (
      workspaceMtimeMs !== null &&
      workspaceMtimeMs !== undefined &&
      Number.isFinite(workspaceMtimeMs)
    ) {
      if (workspaceMtimeMs > lastActivityMs) {
        lastActivityMs = workspaceMtimeMs;
        activitySource = "workspace-mtime";
      }
    }

    const staleForMs = nowMs - lastActivityMs;

    if (staleForMs >= staleMs) {
      flags.push({
        taskId: row.taskId,
        subagentSessionId: row.subagentSessionId,
        agentType: row.agentType,
        taskStatus: status,
        startedAt: row.startedAt,
        lastActivityAt: new Date(lastActivityMs).toISOString(),
        staleForMs,
        activitySource,
        invocationId: row.invocationId ?? null,
        ownerConversationId: row.ownerConversationId ?? null,
        ownerGone:
          !row.ownerConversationId ||
          isDispatchOwnerGone(
            {
              lastEventAtMs: row.ownerLastEventAtMs ?? null,
              endedHintAtMs: row.ownerEndedHintAtMs ?? null,
            },
            nowMs
          ),
      });
    }
  }

  return flags;
}

// ---------------------------------------------------------------------------
// Producer — real dependency wiring + snapshot builder
// ---------------------------------------------------------------------------

/** Latest `system_events` timestamps (ms epoch), grouped by task and by session. */
export interface LatestEventTimes {
  byTaskId: Map<string, number>;
  bySessionId: Map<string, number>;
}

/**
 * Injectable dependencies for {@link buildDispatchWatchdogSnapshot}. Every
 * database lookup takes all the rows at once (mt#5953); only the on-disk
 * signals are resolved per session.
 */
export interface DispatchWatchdogDeps {
  /**
   * List `subagent_invocations` rows with `endedAt IS NULL` that started after
   * `startedAfterMs` and whose task status does not rule them out.
   */
  listInFlightInvocations: (startedAfterMs: number) => Promise<InFlightInvocationRow[]>;
  /** Status of a task the listing query could not decide. Null/undefined if unknown. */
  getTaskStatus: (taskId: string) => Promise<string | null | undefined>;
  /** Ms epoch of the last commit on a subagent session's branch, or null if unavailable (workspace missing, git error). */
  getLastCommitAtMs: (subagentSessionId: string | null) => Promise<number | null>;
  /** Latest related event per task id and per session id; absent entries mean no event. */
  getLatestEventTimes: (taskIds: string[], sessionIds: string[]) => Promise<LatestEventTimes>;
  /**
   * Whether the subagent's session workspace still exists on disk (mt#3062).
   * `null` when existence can't be determined (e.g. no `subagentSessionId`
   * recorded) — treated as "unknown", never as "gone".
   */
  getSessionExists: (subagentSessionId: string | null) => Promise<boolean | null>;
  /**
   * Ms epoch of the most recent presence-claim (session-scoped MCP tool-call)
   * activity per session id (mt#3172). The same signal that
   * `resolveLastPresenceActivityAtMs`
   * (`@minsky/domain/session/presence-activity`) reads for one session.
   */
  getPresenceActivityAtMs: (sessionIds: string[]) => Promise<Map<string, number>>;
  /**
   * Ms epoch of the freshest dirty-file mtime in the subagent's session git
   * working tree, or null if unavailable (mt#3193 — shares
   * `tasks.dispatch-recover`'s mt#3193 workspace-mtime liveness signal via
   * `resolveLastWorkspaceMtimeAtMs`, `@minsky/domain/session/workspace-activity`).
   */
  getLastWorkspaceMtimeAtMs: (subagentSessionId: string | null) => Promise<number | null>;
  /**
   * Whether each session has a still-open (or draft) PR (mt#3193). A session
   * that is absent, or maps to `null`, has no recorded PR — genuinely "no
   * evidence." See `parsePullRequestOpenState` for how a recorded but
   * unreadable PR is treated.
   */
  getOpenPrStates: (sessionIds: string[]) => Promise<Map<string, boolean | null>>;
}

/**
 * Build a dispatch-watchdog snapshot from live dependencies: fetches the
 * in-flight rows that can still be flagged, resolves their activity signals in
 * bulk, then delegates to the pure detector.
 */
export async function buildDispatchWatchdogSnapshot(
  deps: DispatchWatchdogDeps,
  nowMs: number = Date.now(),
  staleMs: number = DISPATCH_WATCHDOG_STALE_MS
): Promise<DispatchWatchdogSnapshot> {
  const listed = await deps.listInFlightInvocations(nowMs - DISPATCH_WATCHDOG_MAX_AGE_MS);
  const recent = listed.filter((row) => {
    const startedMs = Date.parse(row.startedAt);
    return (
      !Number.isNaN(startedMs) && !isPastMaxAge(startedMs, nowMs, DISPATCH_WATCHDOG_MAX_AGE_MS)
    );
  });

  const taskStatuses: Record<string, string | null | undefined> = {};
  for (const row of recent) {
    if (row.taskId in taskStatuses) continue;
    taskStatuses[row.taskId] = row.taskStatus ?? (await deps.getTaskStatus(row.taskId));
  }
  const rows = recent.filter((row) => isWatchedStatus(taskStatuses[row.taskId]));

  const taskIds = [...new Set(rows.map((row) => row.taskId))];
  const sessionIds = [...new Set(rows.flatMap((row) => row.subagentSessionId ?? []))];

  const events = await deps.getLatestEventTimes(taskIds, sessionIds);
  const presenceAt = await deps.getPresenceActivityAtMs(sessionIds);
  const openPrAt = await deps.getOpenPrStates(sessionIds);

  // On-disk signals: no database involved, one lookup per distinct session.
  const commitAt: Record<string, number | null> = {};
  const existsAt: Record<string, boolean | null> = {};
  const workspaceMtimeAt: Record<string, number | null> = {};
  for (const row of rows) {
    const sidKey = row.subagentSessionId ?? "";
    if (sidKey in commitAt) continue;
    commitAt[sidKey] = await deps.getLastCommitAtMs(row.subagentSessionId);
    existsAt[sidKey] = await deps.getSessionExists(row.subagentSessionId);
    workspaceMtimeAt[sidKey] = await deps.getLastWorkspaceMtimeAtMs(row.subagentSessionId);
  }

  const flags = computeDispatchWatchdogFlags(
    rows,
    taskStatuses,
    {
      lastCommitAtMs: (sid) => commitAt[sid ?? ""] ?? null,
      lastEventAtMs: (taskId, sid) => {
        const found = [
          events.byTaskId.get(taskId),
          sid === null ? undefined : events.bySessionId.get(sid),
        ].filter((ms): ms is number => ms !== undefined);
        return found.length > 0 ? Math.max(...found) : null;
      },
      sessionExists: (sid) => existsAt[sid ?? ""] ?? null,
      lastPresenceActivityAtMs: (sid) => (sid === null ? null : (presenceAt.get(sid) ?? null)),
      lastWorkspaceMtimeAtMs: (sid) => workspaceMtimeAt[sid ?? ""] ?? null,
      hasOpenPr: (_taskId, sid) => (sid === null ? null : (openPrAt.get(sid) ?? null)),
    },
    nowMs,
    staleMs
  );

  return { checkedAt: new Date(nowMs).toISOString(), staleMs, flags };
}

/**
 * Resolve the last-commit timestamp for a subagent session's git branch by
 * shelling `git log -1 --format=%ct` in its on-disk workspace. Fails open
 * (returns null) when the session directory doesn't exist (already cleaned
 * up) or the git call fails — this is a best-effort activity signal, not a
 * hard dependency.
 */
export async function getSessionLastCommitAtMs(
  subagentSessionId: string | null
): Promise<number | null> {
  if (!subagentSessionId) return null;
  const sessionDir = path.join(getSessionsDir(), subagentSessionId);
  try {
    if (!fs.existsSync(sessionDir)) return null;
    const proc = Bun.spawn(["git", "log", "-1", "--format=%ct"], {
      cwd: sessionDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(proc.stdout).text();
    await proc.exited;
    if (proc.exitCode !== 0) return null;
    const epochSeconds = Number.parseInt(output.trim(), 10);
    if (!Number.isFinite(epochSeconds)) return null;
    return epochSeconds * 1000;
  } catch {
    return null;
  }
}

/**
 * Resolve whether a subagent session's on-disk workspace still exists
 * (mt#3062). Returns `null` (unknown) rather than `false` (confirmed gone)
 * when there is no `subagentSessionId` to check, or when the existence
 * check itself throws (e.g. a permission error) — only a definite,
 * successfully-observed absence should suppress a flag; an inconclusive
 * check must not be conflated with "gone".
 */
export async function getSessionWorkspaceExists(
  subagentSessionId: string | null
): Promise<boolean | null> {
  if (!subagentSessionId) return null;
  const sessionDir = path.join(getSessionsDir(), subagentSessionId);
  try {
    return fs.existsSync(sessionDir);
  } catch {
    return null;
  }
}

/**
 * Resolve the freshest dirty-file mtime in a subagent session's git working
 * tree (mt#3193), delegating to the shared `resolveLastWorkspaceMtimeAtMs`
 * helper (`@minsky/domain/session/workspace-activity`) — the same query
 * `tasks.dispatch-recover`'s staleness check uses. Resolves the session
 * directory the same way the sibling `getSessionLastCommitAtMs`/
 * `getSessionWorkspaceExists` helpers do (`getSessionsDir()` + the raw
 * session id, since this producer works directly off `subagent_invocations`
 * rows rather than a resolved `SessionRecord`).
 *
 * **Contract caution (mt#3958), inherited from `resolveLastWorkspaceMtimeAtMs`:**
 * the returned mtime only advances on a dirty-file WRITE, not on a read/plan/
 * test cycle — a large "time since" computed from this value means "no
 * recent writes," not "no agent." Do not treat it alone as evidence of death.
 */
export async function getSessionWorkspaceLastMtimeAtMs(
  subagentSessionId: string | null
): Promise<number | null> {
  if (!subagentSessionId) return null;
  const sessionDir = path.join(getSessionsDir(), subagentSessionId);
  return resolveLastWorkspaceMtimeAtMs(sessionDir, { source: "dispatch-watchdog" });
}

/** Write a snapshot to the cache file (atomic temp+rename via the shared lifecycle helper). */
export function writeDispatchWatchdogCache(
  snapshot: DispatchWatchdogSnapshot,
  cachePath: string = getDispatchWatchdogCachePath()
): boolean {
  try {
    const dir = path.dirname(cachePath);
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteJSON(cachePath, snapshot);
    return true;
  } catch (err) {
    log.warn("dispatch-watchdog: failed to write cache", {
      message: getLoggableErrorSummary(err),
    });
    return false;
  }
}

/** The raw-SQL handle the producer's queries run on. */
export interface DispatchWatchdogSql {
  unsafe: (query: string, params?: string[]) => PromiseLike<Array<Record<string, unknown>>>;
}

/**
 * The dispatches that have not ended, with their owner and what was last seen of
 * the owner's conversation (mt#5610).
 *
 * One join to the resumed attempt is enough: a retry chain has two rows at most
 * (the attempt bound in `tasks.dispatch-recover`). `conversation_run_state` holds
 * the harness's id, which is lower case; the owner is lowered to match it, and the
 * joined column is left bare so that its primary key serves the join.
 *
 * Only rows that can still be flagged are read (mt#5953): young enough, and,
 * for `mt#` tasks, with the task IN-PROGRESS or IN-REVIEW. A task id of another
 * backend is returned with a null status, because `tasks` does not hold the
 * current one. `unknown` is the writer's "no task" sentinel and never names a task.
 */
export const IN_FLIGHT_INVOCATIONS_QUERY = `SELECT i.id, i.task_id, i.subagent_session_id, i.agent_type, i.started_at,
                COALESCE(i.parent_agent_session_id, r.parent_agent_session_id) AS owner_conversation_id,
                (extract(epoch from c.last_event_at) * 1000)::bigint AS owner_last_event_ms,
                (extract(epoch from c.ended_hint_at) * 1000)::bigint AS owner_ended_hint_ms,
                t.status AS task_status
         FROM subagent_invocations i
         LEFT JOIN subagent_invocations r ON r.id = i.resumed_from_invocation_id
         LEFT JOIN conversation_run_state c
           ON c.conversation_id = lower(COALESCE(i.parent_agent_session_id, r.parent_agent_session_id))
         LEFT JOIN tasks t ON t.id = i.task_id AND i.task_id LIKE 'mt#%'
         WHERE i.ended_at IS NULL
           AND i.started_at > $1::timestamptz
           AND CASE
             WHEN i.task_id LIKE 'mt#%' THEN t.status IN ('IN-PROGRESS', 'IN-REVIEW')
             ELSE i.task_id <> 'unknown'
           END`;

/** A row of {@link IN_FLIGHT_INVOCATIONS_QUERY}. Postgres returns `bigint` as text. */
export interface InFlightInvocationQueryRow {
  id: string;
  task_id: string;
  subagent_session_id: string | null;
  agent_type: string;
  started_at: string | Date;
  owner_conversation_id: string | null;
  owner_last_event_ms: string | number | null;
  owner_ended_hint_ms: string | number | null;
  task_status?: string | null;
}

function toEpochMs(value: string | number | null): number | null {
  if (value === null) return null;
  const ms = Number(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Convert one query row to the shape the detector reads. */
export function toInFlightInvocationRow(row: InFlightInvocationQueryRow): InFlightInvocationRow {
  return {
    invocationId: row.id,
    taskId: row.task_id,
    subagentSessionId: row.subagent_session_id,
    agentType: row.agent_type,
    startedAt: row.started_at instanceof Date ? row.started_at.toISOString() : row.started_at,
    ownerConversationId: row.owner_conversation_id,
    ownerLastEventAtMs: toEpochMs(row.owner_last_event_ms),
    ownerEndedHintAtMs: toEpochMs(row.owner_ended_hint_ms),
    taskStatus: row.task_status ?? undefined,
  };
}

/** `$from, $from+1, …` — one placeholder per value of an `IN (…)` list. */
function placeholders(count: number, from: number = 1): string {
  return Array.from({ length: count }, (_, i) => `$${from + i}`).join(", ");
}

/**
 * Latest related `system_events` timestamp per task and per session, in
 * epoch-milliseconds, in one query for all rows.
 *
 * `system_events.created_at` is `timestamp with time zone` — casting it
 * directly to `::bigint` is an INVALID Postgres cast. `extract(epoch from ...)`
 * converts it to epoch-SECONDS first, which is then scaled to milliseconds.
 *
 * The two halves are separate so that the task half uses the index on
 * `related_task_id`, and the session half (no index) reads the table once
 * however many sessions are asked about.
 */
export function buildLatestEventsQuery(taskCount: number, sessionCount: number): string {
  const half = (kind: string, column: string, count: number, from: number): string =>
    `SELECT '${kind}' AS kind, ${column} AS key, (extract(epoch from max(created_at)) * 1000)::bigint AS latest_at
         FROM system_events
         WHERE ${column} IN (${placeholders(count, from)})
         GROUP BY ${column}`;
  const halves: string[] = [];
  if (taskCount > 0) halves.push(half("task", "related_task_id", taskCount, 1));
  if (sessionCount > 0) {
    halves.push(half("session", "related_session_id", sessionCount, taskCount + 1));
  }
  return halves.join("\n         UNION ALL\n         ");
}

/** Freshest session-grain presence claim per session, in epoch-milliseconds. */
export function buildPresenceQuery(sessionCount: number): string {
  return `SELECT subject_id, floor(extract(epoch from max(last_refreshed_at)) * 1000)::bigint AS latest_at
         FROM presence_claims
         WHERE subject_kind = 'session' AND subject_id IN (${placeholders(sessionCount)})
         GROUP BY subject_id`;
}

/**
 * Each session's raw `pull_request` JSON-text column (mt#3193), keyed by the
 * Minsky session id — the id `subagent_invocations.subagent_session_id` stores
 * and `sessions.session` primary-keys on. Parsed by the caller.
 */
export function buildOpenPrQuery(sessionCount: number): string {
  return `SELECT session, pull_request FROM sessions WHERE session IN (${placeholders(sessionCount)})`;
}

/** Collect `key -> epoch ms` from query rows, skipping null and non-numeric values. */
function toMsMap(rows: Array<Record<string, unknown>>, keyColumn: string): Map<string, number> {
  const byKey = new Map<string, number>();
  for (const row of rows) {
    const raw = row.latest_at;
    if (raw === null || raw === undefined) continue;
    const ms = Number(raw);
    if (Number.isFinite(ms)) byKey.set(String(row[keyColumn]), ms);
  }
  return byKey;
}

/**
 * Wire the database-backed lookups to a raw SQL handle. Separate from
 * {@link buildRealDispatchWatchdogDeps} so that a test can count the queries
 * and a script can run them against a throwaway database.
 */
export function createDispatchWatchdogDeps(
  sql: DispatchWatchdogSql,
  io: Pick<
    DispatchWatchdogDeps,
    "getTaskStatus" | "getLastCommitAtMs" | "getSessionExists" | "getLastWorkspaceMtimeAtMs"
  >
): DispatchWatchdogDeps {
  return {
    ...io,
    listInFlightInvocations: async (startedAfterMs) => {
      const rows = await sql.unsafe(IN_FLIGHT_INVOCATIONS_QUERY, [
        new Date(startedAfterMs).toISOString(),
      ]);
      return (rows as unknown[]).map((r) =>
        toInFlightInvocationRow(r as InFlightInvocationQueryRow)
      );
    },
    getLatestEventTimes: async (taskIds, sessionIds) => {
      if (taskIds.length === 0 && sessionIds.length === 0) {
        return { byTaskId: new Map(), bySessionId: new Map() };
      }
      const rows = await sql.unsafe(buildLatestEventsQuery(taskIds.length, sessionIds.length), [
        ...taskIds,
        ...sessionIds,
      ]);
      return {
        byTaskId: toMsMap(
          rows.filter((r) => r.kind === "task"),
          "key"
        ),
        bySessionId: toMsMap(
          rows.filter((r) => r.kind === "session"),
          "key"
        ),
      };
    },
    // Fail-open like the single-session helper this stands in for: presence is
    // a best-effort signal, so a failed read must not lose the whole snapshot.
    getPresenceActivityAtMs: async (sessionIds) => {
      if (sessionIds.length === 0) return new Map();
      try {
        const rows = await sql.unsafe(buildPresenceQuery(sessionIds.length), sessionIds);
        return toMsMap(rows, "subject_id");
      } catch (err) {
        log.warn("dispatch-watchdog: presence lookup failed (degrading to no presence signal)", {
          error: getLoggableErrorSummary(err),
        });
        return new Map();
      }
    },
    getOpenPrStates: async (sessionIds) => {
      if (sessionIds.length === 0) return new Map();
      const rows = await sql.unsafe(buildOpenPrQuery(sessionIds.length), sessionIds);
      return new Map(
        rows.map((r) => {
          const sessionId = r.session as string;
          return [
            sessionId,
            parsePullRequestOpenState(r.pull_request as string | null, sessionId),
          ] as const;
        })
      );
    },
  };
}

/**
 * Build the real dependency set from the cockpit's persistence/task-service
 * singletons plus the git/session-workspace activity signals. Returns null
 * when the DB is unavailable (non-SQL provider) so the sweeper tick can
 * skip cleanly.
 */
export async function buildRealDispatchWatchdogDeps(): Promise<DispatchWatchdogDeps | null> {
  const { getServerTaskService } = await import("./db-providers");
  const { getSharedPersistenceService } = await import("./shared-persistence");

  const svc = await getSharedPersistenceService();
  const provider = svc.getProvider();
  // Capability + the optional accessor, via the one guard (mt#4543).
  if (!hasRawSqlConnection(provider)) return null;
  const getRawSql = provider.getRawSqlConnection.bind(provider);

  const sql = (await getRawSql()) as DispatchWatchdogSql | null | undefined;
  if (!sql) return null;

  const taskService = await getServerTaskService();

  return createDispatchWatchdogDeps(sql, {
    getTaskStatus: async (taskId: string) => {
      if (!taskService) return null;
      try {
        return (await taskService.getTaskStatus(taskId)) ?? null;
      } catch {
        return null;
      }
    },
    getLastCommitAtMs: getSessionLastCommitAtMs,
    getSessionExists: getSessionWorkspaceExists,
    // mt#3193: shares tasks.dispatch-recover's mt#3193 workspace-mtime query
    // via the extracted helper.
    getLastWorkspaceMtimeAtMs: getSessionWorkspaceLastMtimeAtMs,
  });
}

/**
 * Interpret a session's raw `pull_request` JSON-text column value as
 * open/draft (`true`), closed/merged (`false`), or "no PR ever recorded"
 * (`null`) — mt#3193, refined per PR #2307 R1 BLOCKING #2.
 *
 * The key design point: a non-null, non-empty `raw` value is ITSELF
 * positive evidence a PR was recorded for this session, even when its
 * `state` can't be determined — either because `JSON.parse` throws, or
 * because a parsed `state` value isn't one of the four this function
 * recognizes (e.g. future schema drift). Degrading THOSE cases to `null`
 * would be wrong: the IN-REVIEW+open-PR exclusion
 * (`computeDispatchWatchdogFlags`) treats `null` as "no evidence, evaluate
 * normally" — so a malformed-but-real PR record would silently fall
 * straight back into staleness evaluation, reintroducing the exact false
 * positive this gate exists to suppress. Only a genuinely NULL/empty
 * column (no PR ever recorded for this session) returns `null`; every
 * other outcome resolves to `true` or `false`, with a warning logged
 * (including the session id) for the two "recorded but not cleanly
 * `open`/`draft`/`closed`/`merged`" cases so the anomaly stays diagnosable.
 *
 * Pure function (aside from the log calls) — no I/O, easily unit-tested.
 */
export function parsePullRequestOpenState(
  raw: string | null | undefined,
  subagentSessionId: string | null
): boolean | null {
  if (!raw) return null;

  let state: unknown;
  try {
    const parsed = JSON.parse(raw) as { state?: unknown };
    state = parsed?.state;
  } catch (err) {
    log.warn(
      "dispatch-watchdog: unparseable pull_request JSON — treating as evidence of an " +
        "existing PR (state unknown) rather than degrading to no-evidence",
      { subagentSessionId, error: getLoggableErrorSummary(err) }
    );
    return true;
  }

  if (state === "closed" || state === "merged") return false;
  if (state === "open" || state === "draft") return true;

  log.warn(
    "dispatch-watchdog: pull_request JSON has an unrecognized/missing state — treating as " +
      "evidence of an existing PR rather than degrading to no-evidence",
    { subagentSessionId, state }
  );
  return true;
}

/**
 * Refresh the dispatch-watchdog cache once. Fail-open: any error logs and
 * returns false, leaving the last-good cache in place — matches
 * `refreshProdStateCache`'s contract.
 */
export async function refreshDispatchWatchdogCache(
  nowMs: number = Date.now(),
  staleMs: number = DISPATCH_WATCHDOG_STALE_MS,
  cachePath?: string
): Promise<boolean> {
  try {
    const deps = await buildRealDispatchWatchdogDeps();
    if (!deps) {
      log.debug("dispatch-watchdog: no SQL-capable DB, skipping refresh");
      return false;
    }
    const snapshot = await buildDispatchWatchdogSnapshot(deps, nowMs, staleMs);
    const wrote = writeDispatchWatchdogCache(snapshot, cachePath);
    if (wrote) {
      DispatchWatchdogSweepTracker.getInstance().recordTick(snapshot.flags.length, nowMs);
    } else {
      DispatchWatchdogSweepTracker.getInstance().recordError(nowMs);
    }
    return wrote;
  } catch (err) {
    DispatchWatchdogSweepTracker.getInstance().recordError(nowMs);
    log.warn("dispatch-watchdog: refresh failed", {
      message: getLoggableErrorSummary(err),
    });
    return false;
  }
}

// ---------------------------------------------------------------------------
// Sweep observability tracker (R1 non-blocking #2) — mirrors
// TranscriptSweepTracker's (src/cockpit/transcript-sweep-tracker.ts)
// in-memory-singleton-with-counters shape, kept intentionally minimal: ticks
// run, cumulative flags written across all ticks, and the last-snapshot
// timestamp/age. Same redaction policy as its sibling — no raw error
// messages stored (the log surface carries those); only counts + ISO
// timestamps are exposed.
// ---------------------------------------------------------------------------

/** Snapshot of the dispatch-watchdog sweep's health counters. */
export interface DispatchWatchdogSweepSummary {
  /** Total number of completed (cache-written) sweep ticks. */
  ticksRun: number;
  /** Cumulative count of flagged dispatches written across all ticks (not deduplicated across ticks — a persistently-stalled dispatch counts once per tick). */
  flagsWritten: number;
  /** ISO timestamp of the last successfully-written snapshot, or null (no tick has succeeded yet). */
  lastSnapshotAt: string | null;
  /** Age of the last successful snapshot in ms at read time, or null. */
  lastSnapshotAgeMs: number | null;
  /** ISO timestamp of the last tick error (DB unavailable, write failure, unexpected throw), or null. */
  lastErrorAt: string | null;
}

export class DispatchWatchdogSweepTracker {
  private static _instance: DispatchWatchdogSweepTracker | null = null;

  private ticksRun = 0;
  private flagsWritten = 0;
  private lastSnapshotAtMs: number | null = null;
  private lastErrorAtMs: number | null = null;

  /** Process-lifetime singleton (created on first access). */
  static getInstance(): DispatchWatchdogSweepTracker {
    if (!DispatchWatchdogSweepTracker._instance) {
      DispatchWatchdogSweepTracker._instance = new DispatchWatchdogSweepTracker();
    }
    return DispatchWatchdogSweepTracker._instance;
  }

  /** Reset the singleton for tests. */
  static resetForTest(): DispatchWatchdogSweepTracker {
    DispatchWatchdogSweepTracker._instance = new DispatchWatchdogSweepTracker();
    return DispatchWatchdogSweepTracker._instance;
  }

  /** Record a completed tick that successfully wrote a snapshot. */
  recordTick(flagCount: number, nowMs: number = Date.now()): void {
    this.ticksRun += 1;
    this.flagsWritten += flagCount < 0 ? 0 : flagCount;
    this.lastSnapshotAtMs = nowMs;
  }

  /** Record a tick-level error (no raw message — redaction policy). */
  recordError(nowMs: number = Date.now()): void {
    this.lastErrorAtMs = nowMs;
  }

  /** Snapshot the current counters for the cockpit `/api/health` surface. */
  getSummary(nowMs: number = Date.now()): DispatchWatchdogSweepSummary {
    return {
      ticksRun: this.ticksRun,
      flagsWritten: this.flagsWritten,
      lastSnapshotAt:
        this.lastSnapshotAtMs === null ? null : new Date(this.lastSnapshotAtMs).toISOString(),
      lastSnapshotAgeMs: this.lastSnapshotAtMs === null ? null : nowMs - this.lastSnapshotAtMs,
      lastErrorAt: this.lastErrorAtMs === null ? null : new Date(this.lastErrorAtMs).toISOString(),
    };
  }
}
