#!/usr/bin/env bun
// SubagentStop hook: record completed subagent invocation to the DB.
//
// Fires when a subagent stops (successfully or with an error). Classifies
// the subagent's workspace outcome and records the invocation via
// SubagentDispatchTracker.recordSubagentInvocation().
//
// Fail-safe contract: any error logs a warning to stderr and exits 0.
// This hook must NEVER block a subagent stop event.
//
// @see mt#1737 — this file
// @see src/mcp/subagent-dispatch-tracker.ts — DB write layer
// @see packages/domain/src/subagent/workspace-classifier.ts — workspace state
// @see packages/domain/src/subagent/transcript-metrics.ts — transcript metrics
// @see mt#2649 — metrics read the wrong file for background-dispatched subagents
// @see .claude/hooks/transcript.ts — resolveTranscriptCandidates (mt#2637 / PR #1806)
// @see mt#2796 — actual_model writer (extractActualModel, transcript-metrics.ts)
// @see mt#3019 — domain bootstrap (this hook's DB path had never executed), the
//      unresolved-taskId fix (subsumed mt#2315), and the fail-safe deadline

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getSessionDir } from "@minsky/shared/paths";
import type { ClassifierOptions } from "../../packages/domain/src/subagent/workspace-classifier";
import { readInput } from "./types";
import type { StopHookInput } from "./types";
import { resolveTranscriptCandidates } from "./transcript";
import { findStampInTranscriptLines, type DispatchStamp } from "./agent-dispatch-stamp";
import {
  clearUnjoinedStop,
  noteUnjoinedStop,
  readStoredLaunch,
  readUnjoinedStop,
  type UnjoinedStop,
} from "./agent-launch-join";
// Type-only, so it erases at compile time and cannot load a domain module ahead of the
// bootstrap below.
import type { ObservedSubagentInvocationOutcome } from "../../packages/domain/src/storage/schemas/subagent-invocations-schema";
import type { SubagentInvocationInput } from "../../src/mcp/subagent-dispatch-tracker";
import { safeTruncate } from "@minsky/shared/safe-truncate";
// mt#3019: STATIC — importing this module installs the tsyringe reflect
// polyfill, which must be resolved before ANY domain module loads. Every
// domain import below stays dynamic; this one cannot be.
import { describeProviderResolutionFailure, ensureHookDomainBootstrap } from "./domain-bootstrap";

/**
 * Overall deadline for the whole Stop-time recording path (mt#3019).
 *
 * The fail-safe contract above says this hook must never block a subagent stop.
 * Until mt#3019 that was true by accident: the DB path died at its first domain
 * import, so nothing could hang. With the path live, a slow or unreachable
 * Postgres becomes a real hang risk against the harness's host cap. The
 * mt#2982 connect timeout (2s, applied in `ensureHookDomainBootstrap`) bounds
 * the connect specifically; this deadline is the backstop for the
 * slow-but-not-hanging tail — same role, and same 8s value, as
 * `STANDALONE_DUP_PROBE_TIMEOUT_MS` in standalone-dup-probe.ts (mt#2958).
 */
export const RECORD_INVOCATION_TIMEOUT_MS = 8_000;

/** Bound on the post-deadline `provider.close()` so cleanup cannot itself hang the exit. */
const CLEANUP_GRACE_MS = 1_000;

const TIMED_OUT = Symbol("record-subagent-invocation-timeout");

/**
 * Cooperative-cancellation state shared between the entrypoint's deadline and
 * the in-flight `recordInvocation` (PR #2178 R1 BLOCKING #1).
 *
 * `Promise.race` does NOT cancel the losing promise, so on a timeout the
 * recording path would otherwise keep running — and `process.exit(0)` would
 * terminate it mid-flight, skipping its `finally` cleanup and potentially
 * killing a connection with a write in progress. Two mechanisms close that:
 *
 *   - `exceeded` is checked at each phase boundary (before opening the DB
 *     connection, and again immediately before the write), so the path bails
 *     out rather than starting work it cannot finish.
 *   - `provider` is registered as soon as one is resolved, so the entrypoint
 *     can close it on the timeout path — the cleanup that the abandoned
 *     `finally` would otherwise never run.
 *
 * A write already issued when the deadline fires is still abandoned; that
 * single statement's transaction is rolled back server-side when the
 * connection drops. The guarantee here is that no NEW write is issued after
 * the deadline and no connection is leaked.
 */
interface DeadlineState {
  exceeded: boolean;
  provider: { close(): Promise<void> } | null;
}

const deadlineState: DeadlineState = { exceeded: false, provider: null };

/**
 * Test-only: force (or clear) the deadline-exceeded flag so tests can
 * exercise `recordFailureBestEffort`'s "no new work after deadline" guard
 * (mt#3089) without needing to actually wait out `RECORD_INVOCATION_TIMEOUT_MS`.
 */
export function __setDeadlineExceededForTest(value: boolean): void {
  deadlineState.exceeded = value;
}

/** Close the registered provider, bounded so cleanup cannot hang the exit. */
async function closeRegisteredProvider(): Promise<void> {
  const provider = deadlineState.provider;
  deadlineState.provider = null;
  if (!provider) return;
  try {
    await Promise.race([
      provider.close(),
      new Promise<void>((resolve) => setTimeout(resolve, CLEANUP_GRACE_MS)),
    ]);
  } catch {
    /* cleanup is best-effort — never block the stop event */
  }
}

// ---------------------------------------------------------------------------
// Metrics-transcript resolution (mt#2649)
// ---------------------------------------------------------------------------

/**
 * Resolve the transcript file to read metrics from for a given subagent.
 *
 * Background-Agent-dispatched subagents receive a `transcript_path` pointing
 * at the PARENT session's top-level transcript (`<session-id>.jsonl`), while
 * the subagent's own tool_use/usage lines live at
 * `<session-dir>/subagents/agent-<agentId>.jsonl` (mt#2637 diagnosis). Passing
 * the parent path straight to `readTranscriptMetrics` reads the wrong file and
 * yields null/incorrect `toolUseCount` / `totalTokens` / `durationMs`.
 *
 * Reuses {@link resolveTranscriptCandidates} (mt#2637 / PR #1806) to derive the
 * candidate set, then prefers the precise `agent-<agentId>.jsonl` file when it
 * exists on disk. Falls back to the given `transcriptPath` when no such file
 * exists (main-thread invocations, or a harness build where `transcript_path`
 * is already per-agent-correct) — `readTranscriptMetrics` is fail-safe on a
 * missing/unreadable file either way, and the caller still passes `agentId`
 * through so the `agent_session_id` line-filter is preserved on whichever
 * file is ultimately read.
 *
 * Exported for testing.
 */
export function resolveMetricsTranscriptPath(
  transcriptPath: string | undefined,
  agentId: string
): string | undefined {
  if (!transcriptPath) return transcriptPath;
  const perAgentFile = `agent-${agentId}.jsonl`;
  const candidates = resolveTranscriptCandidates(transcriptPath, agentId);
  // Match the directory-qualified per-agent path (R1: stricter than a bare
  // basename match, which could pair with a similarly-named candidate from an
  // adjacent tree if the candidate set ever widens beyond this session).
  const perAgentSuffix = join("subagents", perAgentFile);
  const perAgentPath = candidates.find((candidate) => candidate.endsWith(perAgentSuffix));
  return perAgentPath && existsSync(perAgentPath) ? perAgentPath : transcriptPath;
}

/**
 * True when `resolvedPath` is the per-agent transcript for `agentId` rather
 * than a parent-transcript fallback. Exported for testing.
 */
export function usedPerAgentTranscript(resolvedPath: string | undefined, agentId: string): boolean {
  if (!resolvedPath) return false;
  return resolvedPath.endsWith(join("subagents", `agent-${agentId}.jsonl`));
}

/**
 * Build the warning emitted when `actual_model` cannot be attributed (mt#3256,
 * SC2).
 *
 * `null` in the column says attribution failed but not WHY, and the two causes
 * need different follow-ups: a parent-transcript fallback means no per-agent
 * file was written for this dispatch (mt#2292's territory), while an
 * unattributable per-agent file means the file exists but carries no line for
 * this agent. Naming the path and which case it was makes that distinguishable
 * from the outside, which a bare null does not.
 *
 * Exported for testing — the emitting path needs a live DB, this does not.
 */
export function buildUnattributedModelWarning(
  agentId: string,
  resolvedPath: string,
  perAgent: boolean
): string {
  const source = perAgent
    ? "its per-agent transcript"
    : "a PARENT-transcript fallback (no per-agent file exists for this agent)";
  return (
    `[record-subagent-invocation] actual_model unresolved for agent ${agentId}: ` +
    `no assistant line in ${resolvedPath} is attributed to it — read from ${source}. ` +
    `Recording null rather than another agent's model (mt#3256).\n`
  );
}

// ---------------------------------------------------------------------------
// Recording decision (PR #2178 R1 BLOCKING #3)
// ---------------------------------------------------------------------------

/**
 * Sentinel written to `task_id` when the real task ID could not be resolved.
 *
 * Duplicated from `src/mcp/subagent-dispatch-tracker.ts`'s `UNKNOWN_TASK_ID`
 * rather than imported, so {@link decideRecordingAction} stays a pure,
 * synchronous, dependency-free function that unit tests can call without
 * loading the domain module tree. `record-subagent-invocation.test.ts` pins
 * the two constants equal, so a change to either side fails a test rather than
 * drifting silently.
 */
export const HOOK_UNKNOWN_TASK_ID = "unknown";

/** What the Stop-time path should do, given what it managed to resolve. */
export type RecordingDecision =
  | { action: "skip"; warning: string; effectiveTaskId?: undefined }
  | { action: "record"; effectiveTaskId: string; warning?: string };

/**
 * Recover the dispatch stamp `record-agent-dispatch.ts` wrote into the prompt until
 * mt#5792, by reading the subagent's OWN transcript.
 *
 * `agent_transcript_path` is the child's file; `transcript_path` on the same
 * payload can point at the PARENT's (mt#2637), so this deliberately does not
 * fall back to it — a stamp found in the parent's transcript would name whatever
 * dispatch that conversation issued most recently, not this one, and a wrong
 * join is worse than no join.
 *
 * Best-effort by construction: a missing path, an unreadable file, or a
 * transcript with no stamp all return null. With no stored launch either, the stop
 * is then noted as unjoined and nothing is written (mt#6074).
 *
 * Exported for testing.
 */
export function recoverDispatchStamp(
  agentTranscriptPath: string | undefined,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8")
): DispatchStamp | null {
  if (!agentTranscriptPath) return null;
  try {
    return findStampInTranscriptLines(readFile(agentTranscriptPath).split("\n"));
  } catch {
    // Unreadable transcript: no stamp. Not silent: without a stored launch the caller
    // notes the stop as unjoined and warns.
    return null;
  }
}

/** Where the launch of a stopping worker was learned from. */
export type JoinSource = "launch-event" | "stored-launch" | "prompt-stamp";

/** The `Agent` call that launched a worker, and how it was learned. */
export interface ResolvedJoin {
  launch: DispatchStamp;
  source: JoinSource;
}

interface JoinSources {
  stored: (agentId: string) => DispatchStamp | null;
  stamped: (agentTranscriptPath: string | undefined) => DispatchStamp | null;
}

const REAL_JOIN_SOURCES: JoinSources = {
  stored: (id) => readStoredLaunch(id),
  stamped: (path) => recoverDispatchStamp(path),
};

/**
 * Which `Agent` call launched this worker (mt#5792), and where that is known from.
 *
 * In order: the launch `record-agent-launch.ts` passes when it closes a row itself; the stored
 * launch, which is what the harness reported for this worker; and the stamp of a prompt sent
 * before stamps stopped being written. A stamp only says what the prompt says: a prompt sent
 * again after a refusal carries the refused call's stamp, and closing by it closed the wrong
 * row, so it comes last and only from an old enough prompt (`findStampInTranscriptLines`).
 *
 * Null means the stop cannot be joined to a launch. That is the normal state of a FOREGROUND
 * worker at its stop event: its launch is reported only afterwards. It is also the state of a
 * worker the `Agent` tool did not launch, and of one whose launch could not be stored.
 */
export function resolveStopJoin(
  input: Pick<StopHookInput, "agent_id" | "agent_transcript_path">,
  knownLaunch: DispatchStamp | null,
  sources: JoinSources = REAL_JOIN_SOURCES
): ResolvedJoin | null {
  if (knownLaunch) return { launch: knownLaunch, source: "launch-event" };
  const stored = input.agent_id ? sources.stored(input.agent_id) : null;
  if (stored) return { launch: stored, source: "stored-launch" };
  const stamped = sources.stamped(input.agent_transcript_path);
  return stamped ? { launch: stamped, source: "prompt-stamp" } : null;
}

/** {@link resolveStopJoin} for a stop event, without the source. */
export function resolveDispatchJoin(
  input: Pick<StopHookInput, "agent_id" | "agent_transcript_path">,
  sources: JoinSources = REAL_JOIN_SOURCES
): DispatchStamp | null {
  return resolveStopJoin(input, null, sources)?.launch ?? null;
}

/**
 * Decide whether a Stop event can be recorded, and under which task id.
 *
 * Extracted as a pure function so the branch table is directly testable — the
 * surrounding recording path needs a live DB, a real workspace, and a
 * harness payload, which is exactly the coupling that let the pre-mt#3019 bug
 * hide behind green tracker-level mocks.
 *
 * The launch decides, and nothing else does (mt#6074):
 *  - **no launch** — skip, whatever else is known. The workspace and the task id both come
 *    from `cwd`, and a worker runs in the folder of the chat that launched it. So they name
 *    that chat's workspace and task, not this worker's launch. Until mt#6074 they were taken
 *    as keys: the write then landed on the newest row of that workspace, which belongs to
 *    another launch, or on an extra row. A foreground worker took that path every time,
 *    because its launch is reported after its stop event; `record-agent-launch.ts` then
 *    closed the right row as well.
 *  - **launch, no task id** — record with the sentinel. The dispatch-time row may carry the
 *    real task id; the tracker's UPDATE path drops the sentinel rather than clobbering it.
 *  - **launch and task id** — record normally.
 *
 * `subagentSessionId` no longer decides anything; it is named in the skip warning so the
 * reader can see which chat's folder the worker ran in.
 */
export function decideRecordingAction(
  taskId: string | null,
  subagentSessionId: string | null,
  cwd: string | undefined,
  dispatchStamp: DispatchStamp | null = null
): RecordingDecision {
  if (!dispatchStamp) {
    const folder = [
      subagentSessionId ? `workspace ${subagentSessionId}` : null,
      taskId ? `task ${taskId}` : null,
    ].filter((part) => part !== null);
    const folderNote =
      folder.length > 0
        ? ` (${folder.join(", ")}: the launching chat's folder, not a key for this worker)`
        : "";
    return {
      action: "skip",
      warning: `[record-subagent-invocation] warn: no stored launch and no dispatch stamp for cwd=${cwd} — this stop cannot be joined to a launch; skipping DB write${folderNote}\n`,
    };
  }

  if (!taskId) {
    // mt#2292: the launch is sufficient on its own, and it is the key that makes the RAW
    // spawn path recordable at all. A bare `Explore`/`general-purpose` dispatch runs with the
    // MAIN repo as its cwd (`prompt-generation.ts` forbids `cd`), so no task id resolves for
    // it. The launch identifies the exact dispatch row regardless of cwd.
    return {
      action: "record",
      effectiveTaskId: HOOK_UNKNOWN_TASK_ID,
      warning: `[record-subagent-invocation] warn: could not resolve taskId for cwd=${cwd} — recording against dispatch ${dispatchStamp.parentToolUseId} with the unknown-task sentinel\n`,
    };
  }

  return { action: "record", effectiveTaskId: taskId };
}

/**
 * What this hook records as the observed outcome: a workspace classification, or the
 * `no-workspace` value for a subagent that had no workspace to classify (mt#3894).
 */
export interface RecordedClassification {
  /** End of the observed work, independent of the time spent reporting it. */
  stoppedAtMs?: number;
  /** Task confirmed by the dispatch row and the target workspace. */
  launchTaskId?: string;
  outcome: ObservedSubagentInvocationOutcome;
  prUrl?: string;
  lastCommitHash?: string;
  handoffWritten: boolean;
}

/**
 * The record written for a subagent with no workspace of its own (mt#3894).
 *
 * `prUrl` and `lastCommitHash` are deliberately ABSENT rather than carried over from the cwd:
 * they were the parent's, and `lastCommitHash` in particular held main's HEAD, attributing a
 * commit to a subagent that made none.
 */
export const NO_WORKSPACE_CLASSIFICATION: RecordedClassification = {
  outcome: "no-workspace",
  handoffWritten: false,
};

interface LaunchWorkspace {
  workspaceId: string | null;
  taskId: string;
  workspaceTaskId: string | null;
  startedAtMs: number;
  competing: boolean;
}

interface LaunchContext {
  launch: DispatchStamp;
  stoppedAtMs: number;
  replay?: { agentId: string; readStop: (agentId: string) => UnjoinedStop | null };
  lookup: (key: DispatchStamp, stoppedAtMs: number) => Promise<LaunchWorkspace | null>;
  workspaceDir: (id: string) => string;
  exists: (path: string) => boolean;
}

interface ClassificationTarget {
  path: string;
  taskId: string;
  launch: NonNullable<ClassifierOptions["launch"]>;
}

/** Only the launch pair identifies a worker. Never select the newest row for a folder. */
export async function lookupLaunchWorkspace(
  db: import("drizzle-orm/postgres-js").PostgresJsDatabase,
  key: DispatchStamp,
  stoppedAtMs: number
): Promise<LaunchWorkspace | null> {
  const { and, eq, sql } = await import("drizzle-orm");
  const { postgresSessions: workspaces } = await import(
    "../../packages/domain/src/storage/schemas/session-schema"
  );
  const { subagentInvocationsTable: workers } = await import(
    "../../packages/domain/src/storage/schemas/subagent-invocations-schema"
  );
  if (deadlineState.exceeded) return null;
  const [row] = await db
    .select({
      workspaceId: workers.subagentSessionId,
      taskId: workers.taskId,
      workspaceTaskId: workspaces.taskId,
      startedAt: workers.startedAt,
      competing: sql<boolean>`exists (
        select 1 from ${workers} other
        where other.subagent_session_id = ${workers.subagentSessionId}
          and other.id <> ${workers.id}
          and other.started_at <= ${new Date(stoppedAtMs).toISOString()}
          and (other.ended_at is null or other.ended_at >= ${workers.startedAt})
      )`,
    })
    .from(workers)
    .leftJoin(workspaces, eq(workers.subagentSessionId, workspaces.sessionId))
    .where(
      and(
        eq(workers.parentAgentSessionId, key.parentAgentSessionId),
        eq(workers.parentToolUseId, key.parentToolUseId),
        sql`${workers.endedAt} is null`
      )
    );
  return row ? { ...row, startedAtMs: row.startedAt.getTime() } : null;
}

/** A launch event may report a stop that was already observed by another hook. */
function observedStopMs({
  launch,
  stoppedAtMs,
  replay,
}: Pick<LaunchContext, "launch" | "stoppedAtMs" | "replay">): number | null {
  const stop = replay?.readStop(replay.agentId);
  if (!stop) return stoppedAtMs;
  const originalMs = Date.parse(stop.stoppedAt);
  return stop.parentAgentSessionId === launch.parentAgentSessionId &&
    Number.isFinite(originalMs) &&
    originalMs <= stoppedAtMs
    ? originalMs
    : null;
}

/** A launch target takes precedence over the parent folder. Without launch evidence
 * a workspace cwd can still supply git state, but can never prove a handoff. */
export async function resolveRecordedClassification(
  subagentSessionId: string | null,
  classifyWorkspace: (target?: ClassificationTarget) => Promise<RecordedClassification>,
  context?: LaunchContext
): Promise<RecordedClassification> {
  if (deadlineState.exceeded) return NO_WORKSPACE_CLASSIFICATION;
  if (context) {
    const stoppedAtMs = observedStopMs(context);
    if (stoppedAtMs === null) return NO_WORKSPACE_CLASSIFICATION;
    const noWorkspace = { ...NO_WORKSPACE_CLASSIFICATION, stoppedAtMs };
    let row: LaunchWorkspace | null;
    try {
      row = await context.lookup(context.launch, stoppedAtMs);
    } catch (error) {
      process.stderr.write(`[record-subagent-invocation] launch lookup failed: ${String(error)}\n`);
      return noWorkspace;
    }
    if (deadlineState.exceeded) return noWorkspace;
    if (row && row.startedAtMs > stoppedAtMs) return NO_WORKSPACE_CLASSIFICATION;
    if (row?.workspaceId) {
      const { workspaceId, startedAtMs, taskId } = row;
      if (
        !/^[\w-][\w.#-]*$/.test(workspaceId) ||
        !taskId ||
        row.workspaceTaskId !== taskId ||
        row.competing ||
        !Number.isFinite(startedAtMs)
      )
        return noWorkspace;
      const path = context.workspaceDir(workspaceId);
      if (!context.exists(path)) return noWorkspace;
      const classification = await classifyWorkspace({
        path,
        taskId,
        launch: { workspaceId, startedAtMs, stoppedAtMs },
      });
      return { ...classification, launchTaskId: taskId, stoppedAtMs };
    }
    if (subagentSessionId === null) return noWorkspace;
    return { ...(await classifyWorkspace()), stoppedAtMs };
  }
  if (subagentSessionId === null) return NO_WORKSPACE_CLASSIFICATION;
  return classifyWorkspace();
}

// ---------------------------------------------------------------------------
// Core logic
// ---------------------------------------------------------------------------

/** What became of one stop event. */
export type StopRecordingResult =
  | { outcome: "not-a-worker" }
  /** No launch is known for this worker. Nothing was written to the database. */
  | { outcome: "unjoined"; workspace: string | null }
  | { outcome: "recorded"; join: ResolvedJoin; rowId: string }
  | { outcome: "not-recorded"; join: ResolvedJoin | null; reason: string };

/** A stop event that is joined to its launch and can be written. */
export interface RecordingPlan {
  input: StopHookInput;
  agentId: string;
  join: ResolvedJoin;
  /** The workspace the worker ran in, when its folder was one. Never a key. */
  subagentSessionId: string | null;
}

/** The effects of {@link recordSubagentStop}, so its decisions can be tested without them. */
export interface StopRecordingDeps {
  resolveJoin: (input: StopHookInput, knownLaunch: DispatchStamp | null) => ResolvedJoin | null;
  noteUnjoined: (agentId: string, stop: UnjoinedStop) => boolean;
  /** The launch store alone, asked once more after the note is written. */
  storedLaunch: (agentId: string) => DispatchStamp | null;
  clearUnjoined: (agentId: string) => void;
  record: (plan: RecordingPlan, stoppedAtMs: number) => Promise<StopRecordingResult>;
}

async function recordInvocation(
  input: StopHookInput,
  knownLaunch: DispatchStamp | null,
  deps: StopRecordingDeps,
  nowMs: number
): Promise<StopRecordingResult> {
  const agentId = input.agent_id;
  if (!agentId) {
    // No agent_id means this is the main agent's Stop, not a SubagentStop.
    // The hook is registered under SubagentStop, so this shouldn't happen,
    // but guard defensively.
    return { outcome: "not-a-worker" };
  }

  // The workspace the worker ran in, from the cwd path. A worker runs in the folder of the
  // chat that launched it, so this names that chat's workspace. It is used to classify what
  // the worker left behind, never to pick a row (mt#6074).
  const subagentSessionId = extractMinskySessionId(input.cwd);

  // The join comes first, before anything is loaded or connected: without one there is
  // nothing to write, and a foreground worker's stop event is always without one.
  const join = deps.resolveJoin(input, knownLaunch);
  if (!join) {
    const decision = decideRecordingAction(null, subagentSessionId, input.cwd, null);
    if (decision.warning) process.stderr.write(decision.warning);
    const noted = deps.noteUnjoined(agentId, {
      stoppedAt: new Date(nowMs).toISOString(),
      parentAgentSessionId: input.session_id ?? null,
      workspace: subagentSessionId,
    });
    if (!noted) {
      process.stderr.write(
        `[record-subagent-invocation] warn: the unjoined stop of ${agentId} could not be noted\n`
      );
    }
    // Once more, now that the note is there. A background launch can be stored between the
    // first look and the note. `record-agent-launch` stores first and then looks for a note,
    // so one of the two always sees the other; when both do, both write the same row.
    const late = deps.storedLaunch(agentId);
    if (!late) return { outcome: "unjoined", workspace: subagentSessionId };
    const result = await deps.record(
      {
        input,
        agentId,
        join: { launch: late, source: "stored-launch" },
        subagentSessionId,
      },
      nowMs
    );
    if (result.outcome === "recorded") deps.clearUnjoined(agentId);
    return result;
  }

  return deps.record({ input, agentId, join, subagentSessionId }, nowMs);
}

/** The real {@link StopRecordingDeps.record}: load the domain layer, classify, write. */
async function recordJoined(
  plan: RecordingPlan,
  stoppedAtMs: number,
  clockMs: () => number = Date.now
): Promise<StopRecordingResult> {
  const { input, agentId, join, subagentSessionId } = plan;
  const cwd = input.cwd;

  // 0. Bootstrap the domain layer (mt#3019). A hook is its own entry point:
  //    nothing else in this process installs the tsyringe reflect polyfill or
  //    initializes the process-global configuration system, and EVERY domain
  //    import below fails without them. This must precede the first such
  //    import — including `resolveTaskId`'s.
  const bootstrap = await ensureHookDomainBootstrap();
  if (!bootstrap.ok) {
    process.stderr.write(
      `[record-subagent-invocation] warn: domain bootstrap failed: ${bootstrap.error}\n`
    );
    return { outcome: "not-recorded", join, reason: `domain bootstrap failed: ${bootstrap.error}` };
  }

  // 1. The task id, for a worker that ran in a workspace. Last resort, and skipped outside a
  //    workspace (mt#3893): there it resolves nothing a row does not already carry, and
  //    `resolveTaskId` opens its OWN persistence provider and lists every session, a full cold
  //    connect that mt#3879 measured at 4.3-5.5s. `classifyAndRecord` then opens a second one,
  //    and two cold connects did not fit this hook's 8s deadline.
  const taskId = subagentSessionId === null ? null : await resolveTaskId(cwd);

  const decision = decideRecordingAction(taskId, subagentSessionId, cwd, join.launch);
  if (decision.warning) process.stderr.write(decision.warning);
  if (decision.action === "skip") {
    return { outcome: "not-recorded", join, reason: "no launch to record under" };
  }

  // mt#3089: classification + metrics + the DB write (steps 2-4, extracted to
  // classifyAndRecord below) are wrapped so ANY unexpected throw in that
  // section gets a DURABLE failure signal instead of only the stderr line the
  // entrypoint's outer catch would otherwise reduce it to (stderr vanishes —
  // Claude Code does not retain hook stderr anywhere queryable). This is
  // exactly the gap mt#3089's diagnosis found: an uncaught throw in
  // `classifyWorkspaceOutcome` (workspace-classifier.ts's pre-fix unguarded
  // `Bun.spawnSync(["git", ...])` — ENOENT-throws when a SubagentStop hook
  // process's PATH omits git, the same class mt#2810 fixed elsewhere) meant
  // subagent_invocations.agent_session_id / actual_model were NEVER written
  // by this hook in production, and the failure left no trace anywhere.
  // `recordFailureBestEffort` is the loud, durable replacement — it never
  // throws itself.
  const savedStop = join.source === "launch-event" ? readUnjoinedStop(agentId) : null;
  const replay = savedStop ? { agentId, readStop: () => savedStop } : undefined;
  try {
    return await classifyAndRecord({
      replay,
      stoppedAtMs,
      remainingMs: () => RECORD_INVOCATION_TIMEOUT_MS - (clockMs() - stoppedAtMs),
      cwd,
      agentId,
      transcriptPath: input.transcript_path,
      effectiveTaskId: decision.effectiveTaskId,
      subagentSessionId,
      join,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[record-subagent-invocation] warn: recording step failed: ${message}\n`);
    const observed = observedStopMs({ launch: join.launch, stoppedAtMs, replay });
    await recordFailureBestEffort(
      decision.effectiveTaskId,
      message,
      join.launch,
      observed ?? stoppedAtMs
    );
    return { outcome: "not-recorded", join, reason: message };
  } finally {
    await closeRegisteredProvider();
  }
}

/**
 * The row a finished worker is written as (mt#6074).
 *
 * Keyed on the launch. The workspace (`subagentSessionId`) is left out on purpose: when no row
 * carries the launch key, the tracker fell back to the newest row of that workspace, and the
 * workspace is the launching chat's, so that row belongs to another dispatch. Left out, a
 * missing dispatch row means an INSERT of this launch's own row, and an existing row keeps
 * the workspace its dispatch gave it.
 *
 * `id`, from the folder's current-invocation marker, is still sent. The tracker uses it in
 * one case, a worker continued after a recovery (mt#6144): the launch's row has ended and
 * the marker's row is open with no launch of its own. When the launch key names no row, the
 * tracker inserts this launch's row and leaves the marker's row alone.
 *
 * Pure, so a test can see exactly which keys reach the tracker.
 */
export function buildInvocationInput(params: {
  launch: DispatchStamp;
  markerInvocationId?: string;
  agentId: string;
  effectiveTaskId: string;
  agentType: string;
  classification: RecordedClassification;
  metrics: {
    toolUseCount?: number | null;
    totalTokens?: number | null;
    durationMs?: number | null;
  };
  actualModel: string | null;
  now: Date;
}): SubagentInvocationInput {
  const { launch, agentId, effectiveTaskId, agentType, classification, metrics, actualModel, now } =
    params;
  const stoppedAt = new Date(classification.stoppedAtMs ?? now.getTime());
  return {
    ...(params.markerInvocationId ? { id: params.markerInvocationId } : {}),
    taskId: classification.launchTaskId ?? effectiveTaskId,
    parentAgentSessionId: launch.parentAgentSessionId,
    parentToolUseId: launch.parentToolUseId,
    agentSessionId: agentId, // harness-native conversation UUID
    outcome: classification.outcome,
    prUrl: classification.prUrl ?? null,
    lastCommitHash: classification.lastCommitHash ?? null,
    handoffWritten: classification.handoffWritten,
    toolUseCount: metrics.toolUseCount ?? null,
    totalTokens: metrics.totalTokens ?? null,
    durationMs: metrics.durationMs ?? null,
    actualModel,
    endedAt: stoppedAt,
    startedAt: stoppedAt, // tracker preserves startedAt on upsert (per mt#1736 R1 fix)
    // This hook has no way to recover the real dispatch-time agent type. The tracker's UPDATE
    // path (mt#2653) treats the sentinel as "no real value known" and leaves the dispatch-set
    // value untouched; on an INSERT it satisfies the NOT NULL constraint.
    agentType,
  };
}

/**
 * Steps 2-4 of the Stop-time recording path, extracted so `recordInvocation`
 * can wrap the whole section in one try/catch (mt#3089 — see the call site's
 * comment for why). Behavior is unchanged from before the extraction; only
 * the function boundary is new.
 */
async function classifyAndRecord(params: {
  replay?: LaunchContext["replay"];
  stoppedAtMs: number;
  remainingMs: () => number;
  cwd: string;
  agentId: string;
  transcriptPath: string | undefined;
  effectiveTaskId: string;
  subagentSessionId: string | null;
  join: ResolvedJoin;
}): Promise<StopRecordingResult> {
  const { cwd, agentId, transcriptPath, effectiveTaskId, subagentSessionId, join } = params;
  const notRecorded = (reason: string): StopRecordingResult => ({
    outcome: "not-recorded",
    join,
    reason,
  });

  const { SubagentDispatchTracker, UNKNOWN_AGENT_TYPE } = await import(
    "../../src/mcp/subagent-dispatch-tracker"
  );
  // 3. Read transcript metrics (best-effort).
  const { readTranscriptMetrics, extractActualModel, readTranscriptLines } = await import(
    "../../packages/domain/src/subagent/transcript-metrics"
  );
  const resolvedTranscriptPath = resolveMetricsTranscriptPath(transcriptPath, agentId);
  // mt#2796 R1 NON-BLOCKING: read the file once and share the parsed lines
  // between readTranscriptMetrics and extractActualModel — both scan the same
  // transcript, and previously each independently re-read it from disk.
  const transcriptLines = resolvedTranscriptPath
    ? (readTranscriptLines(resolvedTranscriptPath) ?? undefined)
    : undefined;
  const metrics = await readTranscriptMetrics(resolvedTranscriptPath, agentId, transcriptLines);

  // mt#2796: extract the first genuine (non-`<synthetic>`) model id from the
  // resolved transcript's assistant-message lines. Best-effort — never throws,
  // returns null when no genuine model id is found.
  const actualModel = extractActualModel(resolvedTranscriptPath, agentId, transcriptLines);

  // mt#3256 SC2: a null here is not self-explaining — say which transcript was
  // read and why nothing in it was attributable, so the absence is diagnosable
  // rather than merely present.
  if (actualModel === null && resolvedTranscriptPath) {
    process.stderr.write(
      buildUnattributedModelWarning(
        agentId,
        resolvedTranscriptPath,
        usedPerAgentTranscript(resolvedTranscriptPath, agentId)
      )
    );
  }

  // 4. Open a DB connection and record the invocation.
  //
  //    Cancellation checkpoint (PR #2178 R1 BLOCKING #1): everything above is
  //    local filesystem/git work. This is the boundary where the expensive,
  //    abandonable work starts, so bail here if the deadline already fired
  //    rather than opening a connection nothing will close.
  if (deadlineState.exceeded) return notRecorded("deadline");

  const { resolvePersistenceProviderOrError } = await import(
    "../../packages/domain/src/persistence/factory"
  );
  const resolution = await resolvePersistenceProviderOrError();
  if (!resolution.ok) {
    process.stderr.write(
      `[record-subagent-invocation] warn: ${describeProviderResolutionFailure(
        resolution
      )} — skipping DB write\n`
    );
    return notRecorded(describeProviderResolutionFailure(resolution));
  }
  const provider = resolution.provider;
  if (!("getDatabaseConnection" in provider)) {
    process.stderr.write(
      `[record-subagent-invocation] warn: provider ${provider.constructor.name} is not SQL-capable — skipping DB write\n`
    );
    return notRecorded("the persistence provider is not SQL-capable");
  }

  // Register for post-deadline cleanup: if the entrypoint's deadline wins the
  // race, this function's own `finally` never runs before `process.exit`.
  deadlineState.provider = provider;

  let db: import("drizzle-orm/postgres-js").PostgresJsDatabase | null = null;
  try {
    db = (await (
      provider as {
        getDatabaseConnection(): Promise<import("drizzle-orm/postgres-js").PostgresJsDatabase>;
      }
    ).getDatabaseConnection()) as import("drizzle-orm/postgres-js").PostgresJsDatabase;
  } catch (err) {
    process.stderr.write(
      `[record-subagent-invocation] warn: getDatabaseConnection failed: ${err instanceof Error ? err.message : String(err)}\n`
    );
  }

  if (!db) {
    return notRecorded("no database connection");
  }

  const connection = db;
  const classification = await resolveRecordedClassification(
    subagentSessionId,
    async (target) => {
      const { classifyWorkspaceOutcome } = await import(
        "../../packages/domain/src/subagent/workspace-classifier"
      );
      if (deadlineState.exceeded) return NO_WORKSPACE_CLASSIFICATION;
      return classifyWorkspaceOutcome(target?.path ?? cwd, target?.taskId ?? effectiveTaskId, {
        launch: target?.launch,
        remainingMs: params.remainingMs,
      });
    },
    {
      launch: join.launch,
      stoppedAtMs: params.stoppedAtMs,
      replay: params.replay,
      lookup: (key, endMs) => lookupLaunchWorkspace(connection, key, endMs),
      workspaceDir: getSessionDir,
      exists: (path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true,
    }
  );
  if (deadlineState.exceeded || params.remainingMs() <= 0) return notRecorded("deadline");
  const tracker = new SubagentDispatchTracker(db);

  // The folder's current-invocation marker, passed as `id`. Only a worker continued after a
  // recovery needs it: that worker keeps the key of its first, ended row, and the marker names
  // the open one. The tracker ranks it after the launch key (mt#6144), so a marker that names
  // the dispatch INTO this workspace does not take the row of a worker launched FROM a chat
  // in it. Absent or unreadable: `undefined`, and the launch key decides alone.
  let markerInvocationId: string | undefined;
  if (subagentSessionId) {
    const { readCurrentInvocationMarker } = await import(
      "../../packages/domain/src/session/current-invocation-marker"
    );
    markerInvocationId = (await readCurrentInvocationMarker(cwd, subagentSessionId)) ?? undefined;
  }

  // Final cancellation checkpoint (PR #2178 R1 BLOCKING #1): never ISSUE a
  // write after the deadline has fired. A write already in flight is abandoned
  // and rolled back server-side when the connection drops; this ensures we
  // don't start a new one the process is about to be exited out from under.
  if (deadlineState.exceeded || params.remainingMs() <= 0) {
    return notRecorded("deadline");
  }

  // The row is found by the launch: see `buildInvocationInput` for the key that is no
  // longer sent, and why.
  const rowId = await tracker.recordSubagentInvocation(
    buildInvocationInput({
      launch: join.launch,
      markerInvocationId,
      agentId,
      effectiveTaskId,
      agentType: UNKNOWN_AGENT_TYPE,
      classification,
      metrics,
      actualModel: actualModel ?? null,
      now: new Date(params.stoppedAtMs),
    })
  );

  // The tracker swallows its own errors and answers null for a row it did not persist.
  return rowId === null
    ? notRecorded("the tracker did not persist the row")
    : { outcome: "recorded", join, rowId };
}

/**
 * Best-effort, bounded attempt to persist a durable failure signal when
 * `classifyAndRecord` throws (mt#3089 "make any swallow loud"). Without this,
 * ANY error in that section was caught only by the entrypoint's outer
 * try/catch, which logs to stderr — never persisted anywhere Claude Code
 * retains — and exits 0 per the fail-safe contract, so a SubagentStop write
 * that silently fails is, from the DB's perspective, indistinguishable from
 * one that never fired at all. This writes the error onto the correlated
 * row's `error_summary` column instead, so a future occurrence is diagnosable
 * with a single query rather than the multi-hour forensic reconstruction this
 * task's own diagnosis required (grep every closed row's `summary` field for
 * which write path actually produced it).
 *
 * Keyed on the launch alone, like the row itself (mt#6074). Until then a workspace was
 * taken as a key too, and the failure could be written to the newest row of the launching
 * chat's workspace, which belongs to another launch. A failure this hook can reach always
 * has a launch: without one the stop is skipped before anything can fail.
 *
 * Never throws. No-ops without a launch, or when the entrypoint's deadline has already fired
 * (respecting the "no new work after deadline" contract the rest of this hook applies).
 */
export async function recordFailureBestEffort(
  effectiveTaskId: string,
  errorMessage: string,
  dispatchStamp: DispatchStamp | null,
  stoppedAtMs: number = Date.now()
): Promise<void> {
  if (!dispatchStamp || deadlineState.exceeded) return;
  try {
    // Deliberately still the `| null` resolve (mt#3869). This is
    // `recordFailureBestEffort`, the last-resort failure recorder, running
    // under a hard deadline: its degraded path has no channel to report into,
    // so carrying a cause here would be dead information. Silent by design, not
    // by omission — the sibling sites in this file DO carry the cause.
    const { resolvePersistenceProvider } = await import(
      "../../packages/domain/src/persistence/factory"
    );
    const provider = await resolvePersistenceProvider();
    if (!provider || !("getDatabaseConnection" in provider)) return;

    let db: import("drizzle-orm/postgres-js").PostgresJsDatabase | null = null;
    try {
      db = (await (
        provider as {
          getDatabaseConnection(): Promise<import("drizzle-orm/postgres-js").PostgresJsDatabase>;
        }
      ).getDatabaseConnection()) as import("drizzle-orm/postgres-js").PostgresJsDatabase;
    } catch {
      db = null;
    }
    if (!db) {
      await provider.close().catch(() => {});
      return;
    }

    const { SubagentDispatchTracker, UNKNOWN_AGENT_TYPE } = await import(
      "../../src/mcp/subagent-dispatch-tracker"
    );
    const tracker = new SubagentDispatchTracker(db);
    await tracker.recordSubagentInvocation({
      taskId: effectiveTaskId,
      parentAgentSessionId: dispatchStamp.parentAgentSessionId,
      parentToolUseId: dispatchStamp.parentToolUseId,
      agentType: UNKNOWN_AGENT_TYPE,
      outcome: "crashed-no-output",
      errorSummary: safeTruncate(errorMessage, 2000, "head"),
      startedAt: new Date(stoppedAtMs),
      endedAt: new Date(stoppedAtMs),
    });
    await provider.close().catch(() => {});
  } catch {
    // Never let the failure-recording path itself fail loudly — it is
    // already a best-effort fallback for an already-failed operation.
  }
}

// ---------------------------------------------------------------------------
// Minsky session id extraction
// ---------------------------------------------------------------------------

/**
 * Extract the subagent's Minsky session id from the cwd path.
 *
 * Session workspaces are stored at `~/.local/state/minsky/sessions/<sessionId>`.
 * The session id is a UUID; we take the last non-empty path segment.
 *
 * Not a key for the row (mt#6074): a worker runs in the folder of the chat that
 * launched it, so this is that chat's workspace. It decides whether a workspace is
 * classified, where the folder's marker is read, and what the skip warning names.
 *
 * Returns null if the cwd doesn't have an extractable session id (e.g.,
 * empty, no sessions/ segment).
 */
function extractMinskySessionId(cwd: string | undefined): string | null {
  if (!cwd) return null;
  const match = cwd.match(/\/sessions\/([^/]+)(?:\/|$)/);
  return match?.[1] ?? null;
}

// ---------------------------------------------------------------------------
// Task ID resolution
// ---------------------------------------------------------------------------

/** Strategy 1 of {@link resolveTaskId}: the task of the session whose directory holds `cwd`. */
async function taskIdOfSessionDir(cwd: string): Promise<string | null> {
  try {
    // Deliberately still the `| null` resolve (mt#3869). A null provider here
    // is not a report-worthy degradation: this is one of several task-id
    // resolution strategies, and falling through to the next one is the correct
    // response. mt#3893 demoted the whole function to last-resort.
    const { resolvePersistenceProvider } = await import(
      "../../packages/domain/src/persistence/factory"
    );
    const provider = await resolvePersistenceProvider();
    if (provider) {
      try {
        const { createSessionProvider } = await import(
          "../../packages/domain/src/session/drizzle-session-repository"
        );
        // eslint-disable-next-line custom/no-singleton-reach-in -- hook bootstrap: the provider is passed via arg (DI), not reached-in
        const sessionProvider = await createSessionProvider(undefined, provider);
        const sessions = await sessionProvider.listSessions();
        for (const rec of sessions) {
          if (typeof rec.taskId === "string") {
            // Check if cwd is under this session's directory
            const sessionId = rec.sessionId ?? "";
            if (sessionId && cwd.includes(sessionId)) {
              // The `finally` below closes the provider — no inner close (would
              // double-close + mask close-time errors; PR #1625 R1 NON-BLOCKING).
              return rec.taskId;
            }
          }
        }
      } finally {
        try {
          await provider.close();
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    // Fall through to heuristic
  }
  return null;
}

/**
 * Derive a task ID from the subagent's cwd.
 *
 * Strategy:
 *   1. Check if the cwd path contains a session ID segment matching a known
 *      Minsky session. Query the DB to get the task ID for that session.
 *   2. Fall back to extracting the task ID from the cwd basename if it looks
 *      like a task-named directory (e.g., `task/mt-1737`).
 *
 * Returns null when the task ID cannot be determined.
 */
async function resolveTaskId(cwd: string): Promise<string | null> {
  if (!cwd) return null;

  // Strategy 1: Try to load the session record by session directory path.
  // Session workspaces are stored in ~/.local/state/minsky/sessions/<sessionId>.
  // Only for a cwd under that directory: no other can match, and the lookup costs a full
  // cold connect that a foreground worker's stop event would otherwise pay (mt#5792).
  if (extractMinskySessionId(cwd) !== null) {
    const taskId = await taskIdOfSessionDir(cwd);
    if (taskId !== null) return taskId;
  }

  // Strategy 2: Extract session ID from cwd and match to task via git remote.
  // Minsky session directories follow: ~/.local/state/minsky/sessions/<sessionId>
  // The git remote URL contains the task branch: task/mt-<id>
  try {
    const result = Bun.spawnSync(["git", "rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode === 0) {
      const branch = result.stdout.toString().trim();
      // Branch format: task/mt-1737 or task/mt#1737
      const match = branch.match(/^task\/mt[-#](\d+)$/);
      if (match) {
        return `mt#${match[1]}`;
      }
    }
  } catch {
    // ignore
  }

  return null;
}

// ---------------------------------------------------------------------------
// Bounded entry, shared with the after-launch hook
// ---------------------------------------------------------------------------

const REAL_STOP_DEPS: StopRecordingDeps = {
  resolveJoin: (input, knownLaunch) => resolveStopJoin(input, knownLaunch),
  noteUnjoined: (agentId, stop) => noteUnjoinedStop(agentId, stop),
  storedLaunch: (agentId) => readStoredLaunch(agentId),
  clearUnjoined: (agentId) => clearUnjoinedStop(agentId),
  record: recordJoined,
};

/**
 * Record one finished worker within {@link RECORD_INVOCATION_TIMEOUT_MS}. Never throws.
 *
 * `launch` is passed by `record-agent-launch.ts`, which holds the join in its own payload
 * (mt#5792). The stop event passes none and resolves it; when it finds none it writes nothing
 * and answers `unjoined` (mt#6074).
 *
 * The answer says what happened, so the after-launch hook can tell a closed row from one that
 * was not, and a test can see the decision without a database.
 */
export async function recordSubagentStop(
  input: StopHookInput,
  launch: DispatchStamp | null = null,
  deps: StopRecordingDeps = REAL_STOP_DEPS,
  nowMs: number = Date.now()
): Promise<StopRecordingResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => {
        deadlineState.exceeded = true;
        resolve(TIMED_OUT);
      }, RECORD_INVOCATION_TIMEOUT_MS);
    });
    const outcome = await Promise.race([recordInvocation(input, launch, deps, nowMs), deadline]);
    if (outcome === TIMED_OUT) {
      process.stderr.write(
        `[record-subagent-invocation] warn: exceeded the ${RECORD_INVOCATION_TIMEOUT_MS}ms deadline — invocation not recorded\n`
      );
      // The abandoned path's `finally` will never run before process.exit —
      // close its provider here instead of leaking the connection.
      await closeRegisteredProvider();
      return { outcome: "not-recorded", join: null, reason: "deadline" };
    }
    return outcome;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[record-subagent-invocation] warn: unexpected top-level error: ${message}\n`
    );
    await closeRegisteredProvider();
    return { outcome: "not-recorded", join: null, reason: message };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Main entrypoint
// ---------------------------------------------------------------------------
//
// LAST IN THE FILE, and that placement is load-bearing (mt#3893).
//
// This block contains a top-level `await`, which SUSPENDS module evaluation at
// that point. Anything declared BELOW it is still in its temporal dead zone
// while the awaited code runs, so a runtime path that reads such a binding
// throws `ReferenceError: Cannot access 'X' before initialization` — from the
// one context no unit test covers, because `import.meta.main` is false when a
// test imports this module.
//
// That is not hypothetical. The block used to sit mid-file, above
// `HOOK_UNKNOWN_TASK_ID`. It was harmless only because the sole path reading
// that constant was unreachable: a raw `Agent` dispatch has cwd = the MAIN repo,
// so both legacy correlation keys resolved null and `decideRecordingAction` took
// its skip branch. mt#2292 added the dispatch stamp precisely so that case
// becomes recordable — which routed it into the branch that reads the constant,
// and every stamped dispatch began throwing here while the hook still exited 0
// per its fail-safe contract. The dispatch row stayed `pending` forever.
//
// Keeping the entrypoint last makes the hazard structurally unreachable rather
// than incidentally unreached: there is no binding below it to read. Enforced by
// `record-subagent-invocation-entrypoint.test.ts`, which runs this file as a
// PROCESS — the only context that can observe it.
//
// ADR-028 Phase 7 removes standalone `if (import.meta.main)` entrypoints from
// migrated guard modules outright, at which point this comment and its hazard
// both go away. This is the compatible intermediate step, not a competing one.

if (import.meta.main) {
  try {
    // Inside the try (PR #2178 R1): `readInput` is `Bun.stdin.json()`, which
    // THROWS on a malformed payload. Reading it outside the guard meant a
    // truncated or non-JSON stdin exited the process non-zero — a direct
    // violation of the fail-safe contract above, since a non-zero hook exit is
    // exactly what blocks the event it observes. Surfaced by this file's
    // "malformed payload still exits 0" test.
    await recordSubagentStop(await readInput<StopHookInput>());
  } catch (err) {
    process.stderr.write(
      `[record-subagent-invocation] warn: unexpected top-level error: ${err instanceof Error ? err.message : String(err)}\n`
    );
  }

  process.exit(0);
}
