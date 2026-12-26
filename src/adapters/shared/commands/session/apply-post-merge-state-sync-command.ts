/**
 * Session Apply-Post-Merge-State-Sync Command
 *
 * MCP tool wrapper for `applyPostMergeStateSync` (session-merge-operations.ts).
 * Registered as `session.apply_post_merge_state_sync` so the webhook handler
 * in services/reviewer/src/server.ts can call it by tool ID.
 *
 * This is the canonical state-sync entry point for all non-session_pr_merge
 * merge paths: GitHub-UI merges, bypass-merges via `gh api PUT /merge`, and
 * the sweeper backstop.
 */
import { z } from "zod";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { CommandCategory, type CommandDefinition } from "../../command-registry";
import { type LazySessionDeps, withErrorLogging } from "./types";
import type { SessionCommandDependencies } from "./types";
import type {
  PostMergeStateSyncParams,
  PostMergeStateSyncResult,
} from "@minsky/domain/session/session-merge-operations";

/**
 * Parameter schema for the session.apply_post_merge_state_sync MCP tool.
 *
 * Either `sessionId` or `task` must be provided so the handler can resolve
 * which session to sync. `task` is the idiomatic choice from the webhook path
 * (which extracts a task ID from the branch name `task/mt-N`).
 */
export const applyPostMergeStateSyncCommandParams = {
  sessionId: {
    schema: z.string(),
    description:
      "Session ID to sync (resolved from task if omitted) — accepts the uuid, a " +
      "`ws#N` short id (mt#2967), an 8+ char hex prefix of the uuid, or a legacy " +
      "custom session name.",
    required: false,
  },
  task: {
    schema: z.string(),
    description:
      "Task ID whose session should be synced (e.g. 'mt#123'). Used when sessionId is unknown.",
    required: false,
  },
  mergeSha: {
    schema: z.string(),
    description: "Merge commit SHA for audit log and PR record sync",
    required: false,
  },
  mergedAt: {
    schema: z.string(),
    description: "ISO-8601 timestamp of the merge event (defaults to now)",
    required: false,
  },
  cleanupSession: {
    schema: z.boolean(),
    description:
      "Whether to run workspace cleanup after state update (default: true). " +
      "Pass false to preserve session files (e.g. for debugging).",
    required: false,
    defaultValue: true,
  },
  trigger: {
    schema: z.string(),
    description:
      "Audit attribution string — which path triggered this sync. " +
      "One of: 'session_pr_merge' | 'webhook' | 'sweeper' | 'repair_pass'. " +
      "Defaults to 'unknown'.",
    required: false,
    defaultValue: "unknown",
  },
};

/**
 * Resolve a session ID from command params, looking up by task ID if needed.
 *
 * Exported for unit testing without module mocks.
 */
export async function resolveSessionIdFromParams(
  params: Record<string, unknown>,
  deps: Pick<SessionCommandDependencies, "sessionProvider">
): Promise<string> {
  const sessionId = params.sessionId as string | undefined;
  const taskId = params.task as string | undefined;

  if (!sessionId && !taskId) {
    throw new Error("Either sessionId or task must be provided to apply_post_merge_state_sync");
  }

  if (sessionId) {
    return sessionId;
  }

  // Look up the session for this task ID.
  const sessions = await deps.sessionProvider.listSessions();
  const match = sessions.find((s: { taskId?: string }) => s.taskId === taskId);
  if (!match) {
    throw new Error(`No session found for task ${taskId} — cannot run post-merge state sync`);
  }
  return (match as { sessionId: string }).sessionId;
}

/**
 * Build the PostMergeStateSyncParams from raw command params + a resolved sessionId.
 *
 * Exported for unit testing without module mocks.
 */
export function buildPostMergeStateSyncParams(
  resolvedSessionId: string,
  params: Record<string, unknown>
): PostMergeStateSyncParams {
  return {
    sessionId: resolvedSessionId,
    mergeSha: params.mergeSha as string | undefined,
    mergedAt: params.mergedAt as string | undefined,
    cleanupSession: params.cleanupSession as boolean | undefined,
    trigger: (params.trigger as string | undefined) ?? "unknown",
    taskId: params.task as string | undefined,
  };
}

/**
 * The reply of the command for a sync result. A named field list, so a new
 * field of the result reaches the caller only when it is added here.
 *
 * Exported for unit testing without module mocks.
 */
export function buildPostMergeStateSyncReply(result: PostMergeStateSyncResult) {
  return {
    // PR #1121 R1 NON-BLOCKING #5: derive success from absence of error
    // fields. Previously this was always `true` regardless of whether
    // applyPostMergeStateSync reported partial failure, which let
    // downstream consumers gating only on `success` treat partial
    // failures as success.
    success: result.taskUpdateError === undefined && result.sessionUpdateError === undefined,
    sessionId: result.sessionId,
    taskId: result.taskId,
    taskStatusUpdated: result.taskStatusUpdated,
    sessionStatusUpdated: result.sessionStatusUpdated,
    pullRequestRecordUpdated: result.pullRequestRecordUpdated,
    // mt#1841: propagate partial-failure error fields so the webhook handler
    // (and other MCP callers) can detect when (a) or (b/c/d) silently failed.
    taskUpdateError: result.taskUpdateError,
    sessionUpdateError: result.sessionUpdateError,
    // PR #1121 R1 BLOCKING #3: top-level partialFailure for consumers that
    // need a single boolean signal.
    partialFailure: result.partialFailure,
    // Open boxes of the task the merge closed, and why the line about them
    // could not be written. For information; neither is a failure of the sync.
    ...(result.openBoxes ? { openBoxes: result.openBoxes } : {}),
    ...(result.openBoxesNoteError !== undefined
      ? { openBoxesNoteError: result.openBoxesNoteError }
      : {}),
    sessionCleanup: result.sessionCleanup,
  };
}

export function createApplyPostMergeStateSyncCommand(
  getDeps: LazySessionDeps,
  getPersistenceProvider?: () => PersistenceProvider | undefined
): CommandDefinition {
  return {
    id: "session.apply_post_merge_state_sync",
    category: CommandCategory.SESSION,
    name: "apply_post_merge_state_sync",
    description:
      "Apply all post-merge state changes to a Minsky session: " +
      "task IN-REVIEW → DONE, session status PR_OPEN → MERGED, lastActivityAt update, " +
      "pullRequest record sync, and optional workspace cleanup. " +
      "Idempotent — safe to call multiple times for the same merge event.",
    parameters: applyPostMergeStateSyncCommandParams,
    mutating: true,
    execute: withErrorLogging(
      "session.apply_post_merge_state_sync",
      async (params: Record<string, unknown>) => {
        const { applyPostMergeStateSync } = await import(
          "@minsky/domain/session/session-merge-operations"
        );
        const { log } = await import("@minsky/shared/logger");
        const deps = await getDeps();

        const resolvedSessionId = await resolveSessionIdFromParams(params, deps);
        log.debug(`apply_post_merge_state_sync: resolved sessionId=${resolvedSessionId}`, {
          task: params.task,
          trigger: params.trigger,
        });

        const syncParams = buildPostMergeStateSyncParams(resolvedSessionId, params);
        let persistenceProvider: PersistenceProvider | undefined;
        try {
          persistenceProvider = getPersistenceProvider?.();
        } catch (error) {
          log.warn("Could not resolve the optional event provider for post-merge sync", {
            sessionId: resolvedSessionId,
            error: getLoggableErrorSummary(error),
          });
        }
        const result = await applyPostMergeStateSync(syncParams, {
          sessionDB: deps.sessionProvider,
          taskService: deps.taskService,
          persistenceProvider,
        });

        return buildPostMergeStateSyncReply(result);
      }
    ),
  };
}
