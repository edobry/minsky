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

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readInput } from "./types";
import type { StopHookInput } from "./types";
import { resolveTranscriptCandidates } from "./transcript";
import { findStampInTranscriptLines, type DispatchStamp } from "./agent-dispatch-stamp";
import { readStoredLaunch } from "./agent-launch-join";
// Type-only, so it erases at compile time and cannot load a domain module ahead of the
// bootstrap below.
import type { ObservedSubagentInvocationOutcome } from "../../packages/domain/src/storage/schemas/subagent-invocations-schema";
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
 * transcript with no stamp all return null, and the caller falls through to the
 * pre-mt#2292 keys.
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
    // Unreadable transcript — the join degrades, the write still proceeds on
    // the older keys. Not silent: the caller records which key it used.
    return null;
  }
}

/**
 * Which `Agent` call launched this worker (mt#5792).
 *
 * The stored launch is asked first because it is what the harness reported for this worker.
 * A stamp only says what the prompt says: a prompt sent again after a refusal carries the
 * refused call's stamp, and closing by it closed the wrong row.
 *
 * Null for a worker the `Agent` tool did not launch, and for a foreground worker: its launch
 * reports only after this event, and `record-agent-launch.ts` closes that row then.
 */
export function resolveDispatchJoin(
  input: Pick<StopHookInput, "agent_id" | "agent_transcript_path">,
  sources: {
    stored: (agentId: string) => DispatchStamp | null;
    stamped: (agentTranscriptPath: string | undefined) => DispatchStamp | null;
  } = { stored: (id) => readStoredLaunch(id), stamped: (path) => recoverDispatchStamp(path) }
): DispatchStamp | null {
  const stored = input.agent_id ? sources.stored(input.agent_id) : null;
  return stored ?? sources.stamped(input.agent_transcript_path);
}

/**
 * Decide whether a Stop event can be recorded, and under which task id.
 *
 * Extracted as a pure function so the branch table is directly testable — the
 * surrounding `recordInvocation` needs a live DB, a real workspace, and a
 * harness payload, which is exactly the coupling that let the pre-mt#3019 bug
 * hide behind green tracker-level mocks.
 *
 * Branches:
 *  - **neither key** — skip. An INSERT would create an orphan row keyed on
 *    nothing and attributed to no task: strictly worse than recording nothing.
 *    This is the ONLY case where dropping the write is correct, and unlike the
 *    pre-mt#3019 code (which dropped whenever the TASK id alone was missing,
 *    contradicting its own inline comment — mt#2315) the comment and the
 *    behavior now agree.
 *  - **session key, no task id** — record with the sentinel. The dispatch-time
 *    row already carries the real task id and `subagentSessionId` is enough to
 *    find it; the tracker's UPDATE path drops the sentinel rather than
 *    clobbering that value.
 *  - **task id, no session key** — record. The write can still land via the
 *    marker's strong binding, or insert an attributable orphan row. A null
 *    correlation key is passed through as null, never as a fabricated string.
 *  - **both** — record normally.
 */
export function decideRecordingAction(
  taskId: string | null,
  subagentSessionId: string | null,
  cwd: string | undefined,
  dispatchStamp: DispatchStamp | null = null
): RecordingDecision {
  if (!taskId && !subagentSessionId && !dispatchStamp) {
    return {
      action: "skip",
      warning: `[record-subagent-invocation] warn: no taskId, no session correlation key, no stored launch and no dispatch stamp for cwd=${cwd} — skipping DB write\n`,
    };
  }

  if (!taskId) {
    // mt#2292: the dispatch stamp is now sufficient on its own, and it is the
    // key that makes the RAW spawn path recordable at all. A bare
    // `Explore`/`general-purpose` dispatch runs with the MAIN repo as its cwd
    // (`prompt-generation.ts` forbids `cd`), so BOTH pre-mt#2292 keys resolve
    // null for it and this function used to take the skip branch above — which
    // is why ~42% of dispatches never closed. The stamp identifies the exact
    // dispatch row regardless of cwd.
    const key = dispatchStamp
      ? `dispatch ${dispatchStamp.parentToolUseId}`
      : `session ${subagentSessionId}`;
    return {
      action: "record",
      effectiveTaskId: HOOK_UNKNOWN_TASK_ID,
      warning: `[record-subagent-invocation] warn: could not resolve taskId for cwd=${cwd} — recording against ${key} with the unknown-task sentinel\n`,
    };
  }

  return { action: "record", effectiveTaskId: taskId };
}

/**
 * What this hook records as the observed outcome: a workspace classification, or the
 * `no-workspace` value for a subagent that had no workspace to classify (mt#3894).
 */
export interface RecordedClassification {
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

/**
 * Decide what to record for a finished subagent (mt#3894).
 *
 * The discriminator is `subagentSessionId`: it is derived from the cwd path
 * (`~/.local/state/minsky/sessions/<sessionId>`), so it is null exactly when the subagent was
 * not running in a Minsky workspace. A raw harness `Agent` dispatch is always that case —
 * `prompt-generation.ts` forbids `cd`, so its cwd is the MAIN repo.
 *
 * Running the workspace classifier there does not merely produce an uninformative label, it
 * produces a CONFIDENT WRONG one drawn from the operator's own checkout, and one that varies
 * with it: the three rows written this way all read `partial-committed-handoff-written`, and
 * would have read `committed-no-pr` had the operator's untracked files been committed.
 *
 * `classifyWorkspace` is a parameter rather than an import so the "no workspace ⇒ the classifier
 * is never invoked" half is directly observable in a test — that half is not incidental: it also
 * removes a `git` + `gh` subprocess round-trip from a path running against this hook's 8s
 * deadline (mt#3893).
 */
export async function resolveRecordedClassification(
  subagentSessionId: string | null,
  classifyWorkspace: () => Promise<RecordedClassification>
): Promise<RecordedClassification> {
  if (subagentSessionId === null) return NO_WORKSPACE_CLASSIFICATION;
  return classifyWorkspace();
}

// ---------------------------------------------------------------------------
// Core logic
// ---------------------------------------------------------------------------

async function recordInvocation(
  input: StopHookInput,
  knownLaunch: DispatchStamp | null
): Promise<void> {
  const agentId = input.agent_id;
  const cwd = input.cwd;
  const transcriptPath = input.transcript_path;

  if (!agentId) {
    // No agent_id means this is the main agent's Stop, not a SubagentStop.
    // The hook is registered under SubagentStop, so this shouldn't happen,
    // but guard defensively.
    return;
  }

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
    return;
  }

  // 1. Derive the upsert correlation key and the task ID.
  //
  //    The correlation key is the SUBAGENT's Minsky session id (NOT the harness
  //    agent_id), encoded in the last segment of the cwd path — dispatch wrote
  //    the pending row keyed on it (PR #1053 R1 BLOCKING #1). It is resolved
  //    FIRST (mt#3019) because it, not the task ID, is what makes a Stop-time
  //    write land on the right row.
  const subagentSessionId = extractMinskySessionId(cwd);

  //    mt#2292: the PREFERRED key is the harness `(session_id, tool_use_id)` of
  //    the `Agent` call that launched this worker. Resolved before the
  //    cwd-derived keys below because it is exact where those are structurally
  //    unavailable on the raw spawn path (criterion 6). Where it comes from:
  //    `resolveDispatchJoin`.
  const dispatchStamp = knownLaunch ?? resolveDispatchJoin(input);

  //    Session directories are named after the session ID, not the task ID, so
  //    the task ID comes from the session record (or the git branch).
  //
  //    DEMOTED to last-resort (mt#2292, criterion 6), and as of mt#3893 that
  //    demotion is REAL rather than documentary: it is now SKIPPED entirely when
  //    a stamp was recovered. Two reasons, one correctness and one cost.
  //
  //    Correctness: it resolves from `cwd`, which `prompt-generation.ts`
  //    guarantees is the MAIN repo for every dispatched subagent (it forbids
  //    `cd` and instructs absolute paths), so on stamped raw-path traffic it
  //    returns null anyway. The stamped row already carries the real task id
  //    from its dispatch-time writer, and the tracker's UPDATE path preserves
  //    that value when it sees the sentinel — so skipping loses nothing.
  //
  //    Cost, and this is what forced the change: `resolveTaskId` opens its OWN
  //    persistence provider and lists EVERY session, a full cold connect that
  //    mt#3879 measured at 4.3-5.5s. `classifyAndRecord` then opens a second
  //    one. Two cold connects do not fit in this hook's 8s deadline — measured
  //    8.35s and still unfinished — so the row never closed even with the TDZ
  //    defect fixed. Skipping the redundant connect is the substantive fix;
  //    raising the budget alone would only have papered over it.
  //
  //    The skip is conditioned on BOTH a stamp AND the absence of a session key,
  //    not on the stamp alone. That is deliberately narrower than it needs to be
  //    for the measured case: when `subagentSessionId` IS available the row can
  //    be found without the stamp, and an orphan Stop (no dispatch row to
  //    preserve a task id from) would then INSERT under the sentinel where it
  //    previously recorded a real task id. Narrowing costs nothing on the path
  //    that motivated the change — raw-path dispatches have no session key by
  //    construction — and it keeps a rare pre-existing case exactly as it was.
  const canSkipTaskIdResolution = dispatchStamp !== null && subagentSessionId === null;
  const taskId = canSkipTaskIdResolution ? null : await resolveTaskId(cwd);

  const decision = decideRecordingAction(taskId, subagentSessionId, cwd, dispatchStamp);
  if (decision.warning) process.stderr.write(decision.warning);
  if (decision.action === "skip") return;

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
  // throws itself and is a no-op when there's no correlation key to attach
  // the error to.
  try {
    await classifyAndRecord({
      cwd,
      agentId,
      transcriptPath,
      effectiveTaskId: decision.effectiveTaskId,
      subagentSessionId,
      dispatchStamp,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[record-subagent-invocation] warn: recording step failed: ${message}\n`);
    await recordFailureBestEffort(
      subagentSessionId,
      decision.effectiveTaskId,
      message,
      dispatchStamp
    );
  }
}

/**
 * Steps 2-4 of the Stop-time recording path, extracted so `recordInvocation`
 * can wrap the whole section in one try/catch (mt#3089 — see the call site's
 * comment for why). Behavior is unchanged from before the extraction; only
 * the function boundary is new.
 */
async function classifyAndRecord(params: {
  cwd: string;
  agentId: string;
  transcriptPath: string | undefined;
  effectiveTaskId: string;
  subagentSessionId: string | null;
  dispatchStamp: DispatchStamp | null;
}): Promise<void> {
  const { cwd, agentId, transcriptPath, effectiveTaskId, subagentSessionId, dispatchStamp } =
    params;

  // 2. Classify workspace outcome. The classifier uses taskId only to locate a
  //    handoff file and to look up a PR by branch name; with the sentinel both
  //    degrade to "not found" while the commit/handoff classification — the
  //    part that matters — still works.
  //
  //    mt#3894: only when the subagent HAD a workspace. See
  //    `resolveRecordedClassification` for why running the classifier against a
  //    workspace-less subagent's cwd describes the parent, not the subagent.
  const { SubagentDispatchTracker, UNKNOWN_AGENT_TYPE } = await import(
    "../../src/mcp/subagent-dispatch-tracker"
  );
  const classification = await resolveRecordedClassification(subagentSessionId, async () => {
    const { classifyWorkspaceOutcome } = await import(
      "../../packages/domain/src/subagent/workspace-classifier"
    );
    return classifyWorkspaceOutcome(cwd, effectiveTaskId);
  });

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
  if (deadlineState.exceeded) return;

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
    return;
  }
  const provider = resolution.provider;
  if (!("getDatabaseConnection" in provider)) {
    process.stderr.write(
      `[record-subagent-invocation] warn: provider ${provider.constructor.name} is not SQL-capable — skipping DB write\n`
    );
    return;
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
    await closeRegisteredProvider();
    return;
  }

  // SubagentDispatchTracker / UNKNOWN_AGENT_TYPE / UNKNOWN_TASK_ID were all
  // imported together at step 2 (the sentinel is needed before the connect).
  const tracker = new SubagentDispatchTracker(db);

  const now = new Date();

  // PR #1053 R1 BLOCKING #1: the upsert correlation key is the SUBAGENT's
  // Minsky session id (NOT the harness agent_id), which is encoded in the
  // last segment of the cwd path. Dispatch wrote the pending row with
  // `subagentSessionId = <subagent's Minsky session id>`; we must use the
  // same key here for the upsert to find that row.
  //
  // The harness agent_id is stored separately as `agentSessionId` (joins
  // `agent_transcripts.agent_session_id` per mt#1313).
  //
  // This hook does NOT know the real dispatch-time `agentType` — it only
  // observes the workspace at Stop time. It always sends the
  // `UNKNOWN_AGENT_TYPE` sentinel below; the tracker's `recordSubagentInvocation`
  // (mt#2653) is responsible for NOT clobbering the real dispatch-time value
  // on the UPDATE path when it sees that sentinel. On the INSERT path (orphan
  // Stop without a matching dispatch row) the sentinel satisfies the schema's
  // NOT NULL constraint on `agent_type`. `UNKNOWN_TASK_ID` above works the
  // same way for `task_id` (mt#3019).
  //
  // mt#2831 R1 BLOCKING #1: strong-binding read. When the current-invocation
  // marker file names an exact row, pass it through as `id` — the tracker's
  // strong-binding path then updates THAT row directly, immune to the
  // late-Stop-event misattribution a subagentSessionId-only lookup can hit once
  // a dispatch has been auto-resumed (see
  // packages/domain/src/session/current-invocation-marker.ts and
  // SubagentDispatchTracker.recordSubagentInvocation's docstring). Absent/
  // unreadable marker (pre-mt#2831 session, or a write that never landed) falls
  // through to `undefined`, and the tracker uses its heuristic fallback —
  // unchanged behavior from before this mechanism existed.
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
  if (deadlineState.exceeded) {
    await closeRegisteredProvider();
    return;
  }

  await tracker.recordSubagentInvocation({
    id: markerInvocationId,
    taskId: effectiveTaskId,
    subagentSessionId,
    // mt#2292: the dispatch key of the launch. The tracker resolves it BEFORE
    // the strong `id` binding (mt#6144, with one exception that its docblock
    // names) and BEFORE the subagentSessionId heuristic, so a dispatch with a
    // known key closes the exact row `record-agent-dispatch.ts` opened. When the
    // key names no row, passing it also BACKFILLS the pair on the row the marker
    // resolved by id, which is what keeps `subagent_invocations` joinable to
    // `agent_spawns` on the same key.
    parentAgentSessionId: dispatchStamp?.parentAgentSessionId ?? null,
    parentToolUseId: dispatchStamp?.parentToolUseId ?? null,
    agentSessionId: agentId, // harness-native conversation UUID
    outcome: classification.outcome,
    prUrl: classification.prUrl ?? null,
    lastCommitHash: classification.lastCommitHash ?? null,
    handoffWritten: classification.handoffWritten,
    toolUseCount: metrics.toolUseCount ?? null,
    totalTokens: metrics.totalTokens ?? null,
    durationMs: metrics.durationMs ?? null,
    actualModel: actualModel ?? null,
    endedAt: now,
    startedAt: now, // tracker preserves startedAt on upsert (per mt#1736 R1 fix)
    // agentType is required by SubagentInvocationInput (NOT NULL) but this
    // hook has no way to recover the real dispatch-time value. The tracker's
    // UPDATE path (mt#2653) treats this sentinel as "no real value known" and
    // leaves the dispatch-set value untouched instead of clobbering it.
    agentType: UNKNOWN_AGENT_TYPE,
  });

  await closeRegisteredProvider();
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
 * Uses the tracker's existing heuristic upsert (prefers the most recent OPEN
 * row for `subagentSessionId` — the pending row dispatch wrote) rather than
 * the strong-binding `id` path, since a failure this early may not have
 * reached the current-invocation-marker read. When the dispatch STAMP is
 * available it is passed too, and the tracker resolves that exact-match key
 * ahead of the heuristic.
 *
 * **The stamp is not merely an additional key here — it is the only one for the
 * dispatch class this hook newly handles (mt#3893).** A raw `Agent` dispatch has
 * no Minsky workspace, so `subagentSessionId` is null for it; gating on that
 * alone meant the one class of dispatch whose failures most needed a durable
 * trace was precisely the class that produced none. That is how the mt#3893 TDZ
 * throw presented: not as an error anywhere, but as a row that sat `pending`
 * forever with `error_summary` null, which reads identically to a Stop event
 * that never fired.
 *
 * Never throws. No-ops when there is no correlation key of EITHER kind to attach
 * the error to, or when the entrypoint's deadline has already fired (respecting
 * the "no new work after deadline" contract the rest of this hook applies).
 */
export async function recordFailureBestEffort(
  subagentSessionId: string | null,
  effectiveTaskId: string,
  errorMessage: string,
  dispatchStamp: DispatchStamp | null = null
): Promise<void> {
  if ((!subagentSessionId && !dispatchStamp) || deadlineState.exceeded) return;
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
      subagentSessionId,
      parentAgentSessionId: dispatchStamp?.parentAgentSessionId ?? null,
      parentToolUseId: dispatchStamp?.parentToolUseId ?? null,
      agentType: UNKNOWN_AGENT_TYPE,
      outcome: "crashed-no-output",
      errorSummary: safeTruncate(errorMessage, 2000, "head"),
      startedAt: new Date(),
      endedAt: new Date(),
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
 * Used as the upsert correlation key by `recordSubagentInvocation` — both
 * dispatch-time and SubagentStop-time writes resolve to the same session id
 * so the upsert finds the pending row.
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

/**
 * Record one finished worker within {@link RECORD_INVOCATION_TIMEOUT_MS}. Never throws.
 *
 * `launch` is passed by `record-agent-launch.ts`, which holds the join in its own payload
 * (mt#5792). The stop event passes none and resolves it.
 */
export async function recordSubagentStop(
  input: StopHookInput,
  launch: DispatchStamp | null = null
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => {
        deadlineState.exceeded = true;
        resolve(TIMED_OUT);
      }, RECORD_INVOCATION_TIMEOUT_MS);
    });
    const outcome = await Promise.race([recordInvocation(input, launch), deadline]);
    if (outcome === TIMED_OUT) {
      process.stderr.write(
        `[record-subagent-invocation] warn: exceeded the ${RECORD_INVOCATION_TIMEOUT_MS}ms deadline — invocation not recorded\n`
      );
      // The abandoned path's `finally` will never run before process.exit —
      // close its provider here instead of leaking the connection.
      await closeRegisteredProvider();
    }
  } catch (err) {
    process.stderr.write(
      `[record-subagent-invocation] warn: unexpected top-level error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    await closeRegisteredProvider();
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
