/**
 * Post-merge state sync for the reviewer's `pull_request.closed` webhook
 * handler (mt#1614).
 *
 * Resolves the merged task's session through the domain session provider and
 * calls `applyPostMergeStateSync` directly — the same seam the merge-state
 * sweeper uses (`merge-state-sweeper.ts`, migrated in mt#2121). Until mt#2842
 * this path made two MCP tool calls over HTTP (`session.get`, then
 * `session.apply_post_merge_state_sync`) to the hosted Minsky MCP server, so
 * the webhook could sync a merge only while that server was reachable.
 *
 * Failure handling — only the transport changed in mt#2842:
 * - The session lookup fails or finds no session: log and return. The
 *   merge-state sweeper backstops on its next cycle.
 * - The sync call throws or times out: log `sync_tool_unavailable` and stop
 *   without retrying (the MCP path likewise did not retry when the tool
 *   returned nothing).
 * - The sync reports a partial failure: retry with 1s / 3s / 9s backoff
 *   (PR #1121 R1 BLOCKING #1), then log `sync_retry_exhausted` and leave it
 *   to the sweeper. `applyPostMergeStateSync` is idempotent, so retries are
 *   safe.
 *
 * Timeouts: each domain call gets the 15s budget the MCP calls had. For the
 * read-only session lookup, a timeout abandons the call. For the sync, it does
 * NOT: the MCP path's mutation ran in the MCP server's own process, so the
 * reviewer could walk away from it, but this mutation runs in the reviewer's
 * process. The caller keeps the returned promise in the server's `inflight`
 * set, and graceful shutdown waits on that set (bounded by its own drain
 * window) before exiting. If this function returned at the timeout, shutdown
 * could exit mid-mutation — e.g. after the session is marked MERGED, which the
 * sweeper (it scans PR_OPEN sessions only) would never revisit. So on a sync
 * timeout the event is logged at the 15s mark, and the function then waits
 * for the mutation to settle before returning.
 */

import type { SessionProviderInterface } from "@minsky/domain/session";
import type {
  PostMergeStateSyncParams,
  PostMergeStateSyncResult,
} from "@minsky/domain/session/session-merge-operations";
import type { TaskServiceInterface } from "@minsky/domain/tasks";
import type { BasePersistenceProvider } from "@minsky/domain/persistence/types";
import { sleep } from "@minsky/shared/sleep";
import { REVIEWER_CALLTIME_ENV_VAR_NAMES } from "./config";
import { log } from "./logger";
import { TimeoutError, withTimeout } from "./with-timeout";

/** Per-call budget for the session lookup and each sync attempt. */
export const AT_MERGE_CALL_TIMEOUT_MS = 15_000;

/** Backoff between sync attempts that report a partial failure. */
export const SYNC_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000, 9_000];

export type ApplyPostMergeSyncFn = (
  params: PostMergeStateSyncParams
) => Promise<PostMergeStateSyncResult>;

/** Domain services the at-merge sync needs. */
export interface AtMergeSyncDeps {
  sessionProvider: SessionProviderInterface;
  taskService: TaskServiceInterface;
  persistenceProvider?: BasePersistenceProvider;
  /**
   * Test seam for `applyPostMergeStateSync`. Production leaves it undefined
   * and the real domain function runs against `sessionProvider` and
   * `taskService`.
   */
  applySyncFn?: ApplyPostMergeSyncFn;
  /** Test seam for the per-call budget. Defaults to AT_MERGE_CALL_TIMEOUT_MS. */
  callTimeoutMs?: number;
  /** Test seam for the environment. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
}

/** What a sync asks for about the workspace: nothing, or to leave it alone. */
export function workspaceCleanupParam(
  env: Record<string, string | undefined> = process.env
): Pick<PostMergeStateSyncParams, "cleanupSession"> {
  const keep = env[REVIEWER_CALLTIME_ENV_VAR_NAMES.WORKSPACE_CLEANUP] === "false";
  return keep ? { cleanupSession: false } : {};
}

export interface AtMergeSyncInput {
  taskId: string;
  mergeSha?: string;
  mergedAt?: string;
  deliveryId: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function defaultApplySync(
  deps: AtMergeSyncDeps,
  params: PostMergeStateSyncParams
): Promise<PostMergeStateSyncResult> {
  // Loaded lazily, as merge-state-sweeper.ts does, so importing this module
  // does not pull the domain session-merge graph into every importer.
  const { applyPostMergeStateSync } = await import(
    "@minsky/domain/session/session-merge-operations"
  );
  return applyPostMergeStateSync(params, {
    sessionDB: deps.sessionProvider,
    taskService: deps.taskService,
    persistenceProvider: deps.persistenceProvider,
  });
}

/**
 * Look up the session for `taskId` and apply the post-merge state sync to it.
 * Never throws for an expected failure; each one is logged and left to the
 * merge-state sweeper.
 */
export async function runAtMergeStateSync(
  deps: AtMergeSyncDeps,
  input: AtMergeSyncInput
): Promise<void> {
  const { taskId, mergeSha, mergedAt, deliveryId } = input;
  const timeoutMs = deps.callTimeoutMs ?? AT_MERGE_CALL_TIMEOUT_MS;

  let sessionId: string | null;
  try {
    const record = await withTimeout("at_merge_handler.session_lookup", timeoutMs, () =>
      deps.sessionProvider.getSessionByTaskId(taskId)
    );
    sessionId = record?.sessionId ?? null;
  } catch (err: unknown) {
    log.warn("at_merge_handler.session_lookup_failed", {
      event: "at_merge_handler.session_lookup_failed",
      delivery_id: deliveryId,
      taskId,
      reason: err instanceof TimeoutError ? "timeout" : "error",
      error: errorMessage(err),
    });
    return;
  }

  if (!sessionId) {
    log.warn("at_merge_handler.session_not_found", {
      event: "at_merge_handler.session_not_found",
      delivery_id: deliveryId,
      taskId,
    });
    return;
  }

  const syncParams: PostMergeStateSyncParams = {
    sessionId,
    trigger: "webhook",
    ...workspaceCleanupParam(deps.env),
  };
  if (mergeSha) syncParams.mergeSha = mergeSha;
  if (mergedAt) syncParams.mergedAt = mergedAt;

  const applySync: ApplyPostMergeSyncFn =
    deps.applySyncFn ?? ((params) => defaultApplySync(deps, params));
  const maxAttempts = SYNC_RETRY_DELAYS_MS.length + 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // Held outside withTimeout so a timeout can still wait on the mutation.
    const attemptPromise = applySync(syncParams);
    let result: PostMergeStateSyncResult;
    try {
      result = await withTimeout(
        "at_merge_handler.apply_post_merge_state_sync",
        timeoutMs,
        () => attemptPromise
      );
    } catch (err: unknown) {
      // A thrown or timed-out call is not a partial failure: there is no
      // result saying which effects landed. Retrying would repeat the same
      // call; the sweeper picks it up instead. Same event name the MCP path
      // used when the tool returned nothing.
      const timedOut = err instanceof TimeoutError;
      log.warn("at_merge_handler.sync_tool_unavailable", {
        event: "at_merge_handler.sync_tool_unavailable",
        delivery_id: deliveryId,
        taskId,
        sessionId,
        attempt,
        reason: timedOut ? "timeout" : "error",
        error: errorMessage(err),
        message:
          "applyPostMergeStateSync threw or timed out. The merge-state sweeper will catch this.",
      });
      if (timedOut) {
        // Keep the mutation inside the caller's inflight tracking (see the
        // module header) and record how it ended.
        await attemptPromise.then(
          (late) =>
            log.info("at_merge_handler.sync_settled_after_timeout", {
              event: "at_merge_handler.sync_settled_after_timeout",
              delivery_id: deliveryId,
              taskId,
              sessionId,
              partialFailure: late.partialFailure,
            }),
          (lateErr: unknown) =>
            log.warn("at_merge_handler.sync_settled_after_timeout", {
              event: "at_merge_handler.sync_settled_after_timeout",
              delivery_id: deliveryId,
              taskId,
              sessionId,
              error: errorMessage(lateErr),
            })
        );
      }
      return;
    }

    const { sessionUpdateError, taskUpdateError } = result;
    const partialFailure =
      result.partialFailure || sessionUpdateError !== undefined || taskUpdateError !== undefined;

    if (!partialFailure) {
      log.info("at_merge_handler.sync_complete", {
        event: "at_merge_handler.sync_complete",
        delivery_id: deliveryId,
        taskId,
        sessionId,
        mergeSha,
        mergedAt,
        attempt,
      });
      return;
    }

    const attemptsRemaining = maxAttempts - 1 - attempt;
    if (attemptsRemaining > 0) {
      const delayMs = SYNC_RETRY_DELAYS_MS[attempt] ?? 0;
      log.warn("at_merge_handler.sync_partial_failure_retry", {
        event: "at_merge_handler.sync_partial_failure_retry",
        delivery_id: deliveryId,
        taskId,
        sessionId,
        mergeSha,
        mergedAt,
        attempt,
        attemptsRemaining,
        delayMs,
        sessionUpdateError,
        taskUpdateError,
      });
      await sleep(delayMs);
      continue;
    }

    log.error("at_merge_handler.sync_retry_exhausted", {
      event: "at_merge_handler.sync_retry_exhausted",
      delivery_id: deliveryId,
      taskId,
      sessionId,
      mergeSha,
      mergedAt,
      attempts: maxAttempts,
      sessionUpdateError,
      taskUpdateError,
      message:
        "applyPostMergeStateSync reported partial failure on every retry. " +
        "The merge-state sweeper will backstop on its next cycle (mt#1752).",
    });
    return;
  }
}
