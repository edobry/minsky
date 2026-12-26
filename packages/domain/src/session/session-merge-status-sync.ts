/**
 * Session Merge Status Sync (mt#2614)
 *
 * Extracted from session-merge-operations.ts, where this was one of three
 * mixed concerns (conflict detection / cleanup / status-update) in a
 * 1,426-line file. This module owns the status-update concern: applying
 * the five idempotent post-merge state changes (task status, session
 * status, PR record, workspace cleanup) shared across every merge-completion
 * trigger (in-band session_pr_merge, webhook, sweeper, repair pass).
 */

import { log } from "@minsky/shared/logger";
import { type SessionProviderInterface } from "./types";
import type { TaskServiceInterface } from "../tasks/taskService";
import { noteOpenBoxesAtMerge, type TaskTextAccess } from "../tasks/closing-gate";
import { isValidTaskStatus, TASK_STATUS } from "../tasks/taskConstants";
import { extractBackend } from "../tasks/task-id";
import { DEFAULT_KIND, isKnownKind } from "../tasks/workflows";
import type { PersistenceProvider } from "../persistence/types";
import { emitTaskStatusChangedEvent } from "../events/emit-best-effort";
import { getErrorMessage, getLoggableErrorSummary } from "../errors";
import { SessionStatus } from "./types";
import { isManagedPath } from "../utils/managed-workspace-path";
import { confirmCloveRelease } from "./clove/storage";
import { cleanupSessionImpl, type WorkspaceCleanupGuards } from "./session-lifecycle-operations";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { getSessionsDir } from "@minsky/shared/paths";
import { removeDirectory } from "../utils/directory-jobs";

// ---------------------------------------------------------------------------
// Post-merge state sync (extracted for reuse across all merge paths)
// ---------------------------------------------------------------------------

/**
 * Parameters for applyPostMergeStateSync.
 * All fields optional except sessionId — the function is called from both
 * the session_pr_merge path (where taskId is known) and the webhook/sweeper
 * path (where taskId is resolved from the session record).
 */
export interface PostMergeStateSyncParams {
  /** The session to update. */
  sessionId: string;
  /** Merge commit SHA (for audit + PR record sync). */
  mergeSha?: string;
  /** ISO timestamp of the merge (from GitHub event or detected). */
  mergedAt?: string;
  /**
   * Whether to run workspace cleanup after state update.
   * Default: true (matches session_pr_merge behavior).
   */
  cleanupSession?: boolean;
  /**
   * Which trigger fired this sync, for audit attribution.
   * One of: "session_pr_merge" | "webhook" | "sweeper" | "repair_pass"
   */
  trigger?: string;
  /**
   * The task of the session, when the caller knows it. Used only when the
   * session record is already gone (another sync of the same merge removed
   * it), to show the caller the open boxes of the task all the same.
   */
  taskId?: string;
}

/** Dependencies for applyPostMergeStateSync — same interface as SessionMergeDependencies. */
export interface PostMergeStateSyncDeps extends WorkspaceCleanupGuards {
  sessionDB: SessionProviderInterface;
  taskService: TaskServiceInterface;
  persistenceProvider?: PersistenceProvider;
}

/** Result of applyPostMergeStateSync. */
export interface PostMergeStateSyncResult {
  sessionId: string;
  taskId?: string;
  /**
   * Indicates whether the effect was actually written to the DB on this
   * invocation. Three-way semantics (mt#1841):
   *
   * - `true` + no error: this invocation wrote the effect.
   * - `false` + no corresponding error: no-op success (the value was already
   *   in the target state — e.g., session already MERGED, task already DONE).
   * - `false` + corresponding error: the write was attempted but failed (the
   *   error field carries the underlying message).
   *
   * Callers that need to know "did the effect land?" should consult
   * `partialFailure` (true iff any error field is populated), not the flag
   * alone. See PR #1121 R1 BLOCKING #3.
   */
  taskStatusUpdated: boolean;
  /**
   * The terminal status the task was (or already) at — DONE for all kinds
   * since mt#2311 collapsed the per-kind terminals (mt#1872's kind dispatch
   * is retired). Undefined when no task is associated. Retained so callers
   * keep an explicit record of the applied terminal.
   */
  taskTerminalStatus?: string;
  sessionStatusUpdated: boolean;
  pullRequestRecordUpdated: boolean;
  /**
   * Populated when effect (a) (task status update) failed at the DB layer. mt#1841.
   * Undefined when the update succeeded OR the function decided no update was needed.
   * Callers (webhook handler, sweeper) should check this to detect partial failure;
   * the sweeper backstop will catch the missed effects on its next cycle (mt#1752).
   */
  taskUpdateError?: string;
  /**
   * Populated when effects (b)/(c)/(d) (session.status, lastActivityAt, pullRequest
   * record) failed at the DB layer. mt#1841. Undefined when the update succeeded OR
   * the function decided no update was needed.
   *
   * Originating incident: mt#1813 (PR #1101, bypass-merged 2026-05-13T14:54Z) had
   * task=DONE within minutes but session.status stayed at PR_OPEN until manually
   * synced ~21h later. The catch block at session-merge-status-sync.ts:204-210 logged
   * the error but the result reported success because the flags were set
   * optimistically BEFORE the await. This field makes partial failure visible to
   * callers.
   */
  sessionUpdateError?: string;
  /**
   * True iff `taskUpdateError` OR `sessionUpdateError` is populated — the
   * single boolean a caller can read to decide whether to retry/escalate
   * without needing to disambiguate flag semantics. Computed by the function
   * before returning, so callers don't have to derive it themselves
   * (PR #1121 R1 BLOCKING #3).
   */
  partialFailure: boolean;
  /**
   * Open boxes of the task this merge closed. Shown to whoever merges; a merge
   * is never refused for them. Listed also when the task was already DONE,
   * because another sync of the same merge (the webhook) was first: the line
   * in the task is written only by the sync that set DONE. Absent when the
   * task has none.
   */
  openBoxes?: Array<{ id: string; text: string }>;
  /**
   * Why the one line about open boxes could not be written into the task. For
   * information only: it is NOT part of `partialFailure`, and the merge and the
   * status change stand.
   */
  openBoxesNoteError?: string;
  /**
   * Why cleanup did or did not run (mt#5650) — who asked, what intent was
   * persisted, what was decided. Distinct from task-closed state so an
   * unexpected removal can be attributed to a caller.
   */
  cleanupDecision?: {
    trigger: string;
    requested: boolean | undefined;
    persistedIntent: boolean | undefined;
    action: "cleanup" | "preserved";
    /** Observed AFTER the operation, so cleanup is attributable and distinct from task closure. */
    outcome?: {
      host: string;
      branch: "record_present" | "record_missing";
      directoryExistedBefore: boolean;
      recordRemoved: boolean;
      directoryRemoved: boolean;
      errors: string[];
    };
  };
  sessionCleanup?: {
    performed: boolean;
    directoriesRemoved: string[];
    errors: string[];
  };
}

/**
 * Put the open boxes of the task into the result. `write` is true only for
 * the sync that set the task to DONE: it also writes the one line into the
 * task. `noteOpenBoxesAtMerge` reports a failure and never throws, so nothing
 * here can undo or fail the merge.
 */
async function showOpenBoxes(
  result: PostMergeStateSyncResult,
  args: { taskId: string; taskService: TaskTextAccess; write: boolean; trigger: string }
): Promise<void> {
  const { taskId, taskService, write, trigger } = args;
  const note = await noteOpenBoxesAtMerge({ taskId, taskService, write });
  if (note.openBoxes.length > 0) result.openBoxes = note.openBoxes;
  if (note.noteError !== undefined) {
    result.openBoxesNoteError = note.noteError;
    log.warn("apply_post_merge_state_sync.open_boxes_note_failed", {
      event: "apply_post_merge_state_sync.open_boxes_note_failed",
      sessionId: result.sessionId,
      taskId,
      trigger,
      error: note.noteError,
    });
  }
}

/**
 * The webhook and merge command can both read IN-REVIEW. On Minsky tasks,
 * only the writer whose snapshot still matches can claim the transition.
 * GitHub Issues has no conditional status write and retains its API write path.
 */
async function completeMergedTask(
  taskId: string,
  { taskService, persistenceProvider }: PostMergeStateSyncDeps
): Promise<boolean> {
  const target = TASK_STATUS.DONE;
  let previousStatus: string | null | undefined;
  let recordsAffected: number;
  if (extractBackend(taskId) === "mt" && taskService.setTaskStatusIfUnchanged) {
    const task = taskService.getTaskStatusSnapshot
      ? await taskService.getTaskStatusSnapshot(taskId)
      : await taskService.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} was not found at merge`);
    previousStatus = task.status;
    if (previousStatus === target) return false;
    const kind = task.kind ?? DEFAULT_KIND;
    if ((previousStatus !== null && !isValidTaskStatus(previousStatus)) || !isKnownKind(kind)) {
      throw new Error(`Task ${taskId} has an invalid status or kind at merge`);
    }
    const expected = { status: previousStatus, kind, projectId: task.projectId ?? null };
    ({ recordsAffected } = await taskService.setTaskStatusIfUnchanged(taskId, expected, target));
    if (recordsAffected === 0 && (await taskService.getTask(taskId))?.status === target) {
      // Another sync completed this task. It owns the event and the open-box note.
      return false;
    }
  } else {
    previousStatus = await taskService.getTaskStatus(taskId);
    if (previousStatus === target) return false;
    ({ recordsAffected } = await taskService.setTaskStatus(taskId, target));
  }

  if (recordsAffected !== 1) {
    throw new Error(
      `Setting task ${taskId} to ${target} affected ${recordsAffected} records, expected 1`
    );
  }
  await emitTaskStatusChangedEvent(persistenceProvider, {
    taskId,
    previousStatus: previousStatus ?? null,
    newStatus: target,
  });
  return true;
}

/**
 * Apply all five post-merge state changes to a Minsky session, idempotently.
 *
 * This function is the canonical implementation of the post-merge state-sync.
 * It is invoked from:
 *   - `mergeSessionPr` (the session_pr_merge path — was previously inline)
 *   - The webhook handler for pull_request.closed && merged=true
 *   - The merge-state sweeper backstop
 *   - The one-shot repair pass script
 *
 * The five effects:
 *   (a) Task status: IN-REVIEW → DONE (idempotent — skips if already DONE).
 *   (b) Session.status: → MERGED (idempotent — skips if already MERGED).
 *   (c) Session.lastActivityAt: updated to mergedAt (or now).
 *   (d) Session.pullRequest record: state="closed", merged=true, mergedAt, mergeSha, lastSynced.
 *   (e) Session workspace cleanup (same cleanupSessionImpl used by session_pr_merge).
 *
 * TOCTOU analysis (§7b):
 *   - A conditional Minsky write checks status, kind and project together. Only a
 *     competing DONE is a successful no-op. Other conflicts remain partial failures.
 *   - GitHub Issues can detect a prior DONE but cannot exclude concurrent writes.
 *   - Stale-read: session record read is from DB at call time; no cache. Accept — fresh DB read.
 *
 * @param params - sync parameters
 * @param deps - injected dependencies (sessionDB, taskService)
 */
export async function applyPostMergeStateSync(
  params: PostMergeStateSyncParams,
  deps: PostMergeStateSyncDeps
): Promise<PostMergeStateSyncResult> {
  const { sessionId, mergeSha, trigger = "unknown" } = params;
  // mt#5650: `requested` is what THIS caller said (undefined = it cannot express
  // intent: webhook, sweeper, repair pass). It is resolved against the persisted
  // intent below; a defaulted caller never deletes anything on its own authority.
  const requested = params.cleanupSession;
  const mergedAt = params.mergedAt ?? new Date().toISOString();
  const { sessionDB, taskService } = deps;

  log.debug("applyPostMergeStateSync called", { sessionId, mergeSha, mergedAt, trigger });

  // Fetch current session record (fresh read — no cache).
  const sessionRecord = await sessionDB.getSession(sessionId);
  if (!sessionRecord) {
    // Session DB record is already gone — likely removed by a concurrent call
    // (e.g., webhook fired and completed cleanup before session_pr_merge reached
    // this function). This is the mt#1941 ordering bug: the atomic merge triggers
    // a webhook which runs applyPostMergeStateSync first, deleting the DB record,
    // and then mergeSessionPr calls this function and finds the record missing.
    //
    // Best-effort workspace cleanup: derive the dir from the UUID directly
    // (path = getSessionsDir()/<uuid>) and remove it if it still exists.
    // This prevents the workspace from being orphaned on disk when the DB
    // record is already gone.
    const workspaceDir = `${getSessionsDir()}/${sessionId}`;
    const cleanupPerformed = existsSync(workspaceDir);
    // The record (and any persisted intent) is gone, so only an EXPLICIT request
    // may remove the directory by UUID (the in-band mt#1941 ordering). A caller
    // that merely defaulted to cleanup cannot know whether the owner asked to
    // keep the workspace.
    const cleanupSession = requested === true;
    let cleanupError: string | undefined;
    const protectedPath =
      cleanupSession && (deps.managed?.isManaged ?? isManagedPath)(workspaceDir, sessionId);
    if (protectedPath) {
      // The other merge caller may already have released the disk and removed
      // the row. Only accept the exact receipt with no remaining link. This
      // read-only path must never initiate a release or complete an unlink.
      const confirm = deps.managed ? deps.managed.confirmRelease : confirmCloveRelease;
      try {
        if (cleanupPerformed || (await confirm?.(sessionId)) !== "released") {
          cleanupError = "Refusing to remove a managed workspace without its database record";
        }
      } catch (error) {
        cleanupError = `Cannot verify managed workspace release: ${getErrorMessage(error)}`;
      }
    } else if (cleanupSession && cleanupPerformed) {
      try {
        await removeDirectory(workspaceDir);
        log.info(
          `applyPostMergeStateSync: session "${sessionId}" not in DB — cleaned up orphaned workspace dir`,
          { workspaceDir, trigger }
        );
      } catch (err) {
        cleanupError = `Failed to remove orphaned workspace dir ${workspaceDir}: ${getErrorMessage(err)}`;
        log.error(cleanupError, { sessionId, trigger });
      }
    } else {
      log.debug(
        `applyPostMergeStateSync: session "${sessionId}" not in DB (already cleaned up by concurrent call)`,
        { trigger, workspaceDir, dirExists: cleanupPerformed }
      );
    }

    // mt#5650: post-operation outcome (what ACTUALLY happened, observed after).
    const missingDecision: NonNullable<PostMergeStateSyncResult["cleanupDecision"]> = {
      trigger,
      requested,
      persistedIntent: undefined,
      action: cleanupSession && cleanupPerformed && !protectedPath ? "cleanup" : "preserved",
      outcome: {
        host: hostname(),
        branch: "record_missing",
        directoryExistedBefore: cleanupPerformed,
        recordRemoved: false,
        directoryRemoved: cleanupPerformed && !existsSync(workspaceDir),
        errors: cleanupError ? [cleanupError] : [],
      },
    };
    log.info("apply_post_merge_state_sync.cleanup_outcome", {
      event: "apply_post_merge_state_sync.cleanup_outcome",
      sessionId,
      ...missingDecision,
    });

    // Return an all-false result: DB effects are no-ops (record gone), but
    // sessionCleanup reflects what happened to the workspace dir.
    const missingResult: PostMergeStateSyncResult = {
      sessionId,
      taskId: undefined,
      taskStatusUpdated: false,
      sessionStatusUpdated: false,
      pullRequestRecordUpdated: false,
      partialFailure: false,
      cleanupDecision: missingDecision,
      ...(cleanupSession
        ? {
            sessionCleanup: {
              performed: cleanupPerformed && !cleanupError,
              directoriesRemoved: cleanupPerformed && !cleanupError ? [workspaceDir] : [],
              errors: cleanupError ? [cleanupError] : [],
            },
          }
        : {}),
    };
    // The sync that removed the record also set the task to DONE and wrote the
    // line. This caller still has to see the open boxes: read them, write nothing.
    if (params.taskId) {
      await showOpenBoxes(missingResult, {
        taskId: params.taskId,
        taskService,
        write: false,
        trigger,
      });
    }
    return missingResult;
  }

  const taskId = sessionRecord.taskId;
  const result: PostMergeStateSyncResult = {
    sessionId,
    taskId,
    taskStatusUpdated: false,
    sessionStatusUpdated: false,
    pullRequestRecordUpdated: false,
    partialFailure: false,
  };

  // (a) Task status: post-merge terminal-state transition. Since mt#2311
  // collapsed the workflows to a single success terminal, the target is DONE
  // for every kind — mt#1872's kind dispatch (umbrella → COMPLETED) is
  // retired along with the COMPLETED state itself.
  // Partial service adapters can omit status methods at runtime.
  if (
    taskId &&
    typeof taskService.setTaskStatus === "function" &&
    typeof taskService.getTaskStatus === "function"
  ) {
    try {
      result.taskTerminalStatus = TASK_STATUS.DONE;
      result.taskStatusUpdated = await completeMergedTask(taskId, deps);

      // The task is DONE now, whichever sync set it. Open boxes are shown to
      // every caller; the line in the task is written by the one that set DONE.
      await showOpenBoxes(result, {
        taskId,
        taskService,
        write: result.taskStatusUpdated,
        trigger,
      });
    } catch (error) {
      // mt#1841: surface the error to the caller via result.taskUpdateError so
      // partial failure is detectable; emit a structured log event for
      // Railway log searchability so operators can grep for the event name.
      const errMsg = getErrorMessage(error);
      result.taskUpdateError = errMsg;
      log.error("apply_post_merge_state_sync.task_update_failed", {
        event: "apply_post_merge_state_sync.task_update_failed",
        sessionId,
        taskId,
        trigger,
        error: errMsg,
      });
    }
  }

  // A failed conditional update needs a fresh snapshot. Webhook retries resolve
  // the task from this record, and the sweeper only considers PR_OPEN records.
  // Preserve both the record and its original state until completion succeeds.
  const pendingConditionalUpdate =
    result.taskUpdateError !== undefined &&
    taskId !== undefined &&
    extractBackend(taskId) === "mt" &&
    typeof taskService.setTaskStatusIfUnchanged === "function";

  // (b) + (c) Session.status → MERGED, Session.lastActivityAt → mergedAt
  // (d) Session.pullRequest record: reflect closed/merged state
  //
  // mt#1841: track update-intent separately from did-update result. The previous
  // implementation set result.sessionStatusUpdated = true BEFORE the await, so if
  // updateSession threw, the catch swallowed the error and the result still
  // reported success — the webhook handler had no way to detect partial failure.
  // The intent/result split moves the flag-write to AFTER the await succeeds.
  let intendSessionStatusUpdate = false;
  let intendPullRequestRecordUpdate = false;
  try {
    const sessionUpdates: Partial<Omit<typeof sessionRecord, "sessionId">> = {};

    if (!pendingConditionalUpdate && sessionRecord.status !== SessionStatus.MERGED) {
      sessionUpdates.status = SessionStatus.MERGED;
      sessionUpdates.lastActivityAt = mergedAt;
      intendSessionStatusUpdate = true;
    }

    // (d) Update pullRequest record to reflect merged state.
    if (!pendingConditionalUpdate && sessionRecord.pullRequest) {
      const existing = sessionRecord.pullRequest;
      sessionUpdates.pullRequest = {
        ...existing,
        state: "closed",
        mergedAt: existing.mergedAt ?? mergedAt,
        lastSynced: new Date().toISOString(),
        // Persist mergeSha on github sub-object so it survives across sessions
        // (PR #1010 R1: previously the SHA was logged but silently dropped).
        ...(mergeSha && existing.github
          ? {
              github: {
                ...existing.github,
                mergeCommitSha: mergeSha,
              },
            }
          : {}),
      };
      if (mergeSha) {
        log.info(
          `applyPostMergeStateSync: PR record synced for session ${sessionId}, ` +
            `merge_commit_sha=${mergeSha}, trigger=${trigger}`
        );
      }
      intendPullRequestRecordUpdate = true;
    }

    if (Object.keys(sessionUpdates).length > 0) {
      await sessionDB.updateSession(sessionId, sessionUpdates);
      // mt#1841: flag-write moved here, AFTER the await. The result now reports
      // ACTUAL update state, not intent.
      result.sessionStatusUpdated = intendSessionStatusUpdate;
      result.pullRequestRecordUpdated = intendPullRequestRecordUpdate;
    }
  } catch (e) {
    // mt#1841: surface the error to the caller via result.sessionUpdateError.
    // The flags remain false (never written past the await) so the result
    // accurately reflects that the session-side effects did NOT land.
    const errMsg = getErrorMessage(e);
    result.sessionUpdateError = errMsg;
    log.error("apply_post_merge_state_sync.session_update_failed", {
      event: "apply_post_merge_state_sync.session_update_failed",
      sessionId,
      taskId,
      trigger,
      error: errMsg,
      intendSessionStatusUpdate,
      intendPullRequestRecordUpdate,
    });
  }

  // (e) Once the conditional update has settled, an explicit cleanup request
  // wins over the persisted intent (mt#5650) and the historical default (clean).
  const persistedIntent = sessionRecord.preserveWorkspace;
  const cleanupSession = !pendingConditionalUpdate && (requested ?? persistedIntent !== true);
  result.cleanupDecision = {
    trigger,
    requested,
    persistedIntent,
    action: cleanupSession ? "cleanup" : "preserved",
  };
  const presentWorkspaceDir = `${getSessionsDir()}/${sessionId}`;
  const dirExistedBefore = existsSync(presentWorkspaceDir);
  if (cleanupSession) {
    try {
      // MERGED permits ordinary clone cleanup. Managed workspaces still have
      // to prove there is no active user and that all work is published.
      const cleanupResult = await cleanupSessionImpl(
        {
          sessionId,
          taskId: sessionRecord.taskId,
        },
        {
          sessionDB,
          persistenceProvider: deps.persistenceProvider,
          resolveActor: deps.resolveActor,
          managed: deps.managed,
        }
      );

      result.sessionCleanup = {
        performed: cleanupResult.errors.length === 0 || cleanupResult.directoriesRemoved.length > 0,
        directoriesRemoved: cleanupResult.directoriesRemoved,
        errors: cleanupResult.errors,
      };

      log.debug(`applyPostMergeStateSync: cleanup done for ${sessionId}`, {
        directoriesRemoved: cleanupResult.directoriesRemoved.length,
        errors: cleanupResult.errors.length,
        trigger,
      });
    } catch (cleanupError) {
      const errorMsg = `Session cleanup failed: ${getErrorMessage(cleanupError)}`;
      log.error(errorMsg, { sessionId, trigger });
      result.sessionCleanup = {
        performed: false,
        directoriesRemoved: [],
        errors: [errorMsg],
      };
    }
  }

  // mt#5650: record what ACTUALLY happened, observed after the operation, so a
  // removal is attributable to a trigger/host independently of task closure.
  let recordRemoved = false;
  try {
    recordRemoved = (await sessionDB.getSession(sessionId)) === null;
  } catch (err) {
    log.warn("apply_post_merge_state_sync: could not re-read record for outcome", {
      sessionId,
      error: getLoggableErrorSummary(err),
    });
  }
  result.cleanupDecision = {
    ...(result.cleanupDecision as NonNullable<PostMergeStateSyncResult["cleanupDecision"]>),
    outcome: {
      host: hostname(),
      branch: "record_present",
      directoryExistedBefore: dirExistedBefore,
      recordRemoved,
      directoryRemoved: dirExistedBefore && !existsSync(presentWorkspaceDir),
      errors: result.sessionCleanup?.errors ?? [],
    },
  };
  log.info("apply_post_merge_state_sync.cleanup_outcome", {
    event: "apply_post_merge_state_sync.cleanup_outcome",
    sessionId,
    ...result.cleanupDecision,
  });

  log.info(`applyPostMergeStateSync: completed for session ${sessionId}`, {
    taskId,
    taskStatusUpdated: result.taskStatusUpdated,
    sessionStatusUpdated: result.sessionStatusUpdated,
    pullRequestRecordUpdated: result.pullRequestRecordUpdated,
    trigger,
  });

  // PR #1121 R1 BLOCKING #3: derive partialFailure so callers don't have to
  // disambiguate "no-op success" (flags=false + no error) from "write attempted
  // and failed" (flags=false + error set). This is the single boolean that
  // unambiguously means "an effect declared but did not land."
  result.partialFailure =
    result.taskUpdateError !== undefined || result.sessionUpdateError !== undefined;

  return result;
}
