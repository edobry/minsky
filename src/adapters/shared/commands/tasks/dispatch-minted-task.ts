/**
 * What `tasks.dispatch` does with a task around its session start: walks it to
 * where a session may start, and closes a task the call created itself when no
 * worker comes of it (mt#6105).
 */
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import { getErrorMessage, getLoggableErrorSummary } from "@minsky/domain/errors";
import { log } from "@minsky/shared/logger";

export interface DispatchTaskDeps {
  persistenceProvider: PersistenceProvider;
  taskService: TaskServiceInterface;
}

/** What this call has created so far. Empty for a dispatch of an existing task. */
export interface MintedTask {
  taskId?: string;
  spec?: string;
  sessionId?: string;
  /** A managed checkout must be reconciled before anyone recommends removal. */
  managed?: boolean;
}

export async function walkTaskToReady(
  taskId: string,
  deps: DispatchTaskDeps
): Promise<{ status: string | undefined; walked: string[] }> {
  const { getTaskStatusFromParams, setTaskStatusFromParams } = await import("@minsky/domain/tasks");
  // mt#3010: the walk's shape comes from the "implementation" workflow's
  // transition graph, the registry the spec-read guard keys on.
  const { computeStatusWalkPath, BIND_ADVANCE_SEAM_STATUS } = await import(
    "@minsky/domain/tasks/workflows"
  );

  let status = await getTaskStatusFromParams({ taskId }, deps);
  const walked: string[] = [];
  const path = status ? (computeStatusWalkPath(status, BIND_ADVANCE_SEAM_STATUS) ?? []) : [];
  for (const nextStatus of path) {
    await setTaskStatusFromParams({ taskId, status: nextStatus }, deps);
    walked.push(nextStatus);
    status = nextStatus;
  }
  return { status, walked };
}

/** Closes the created task and returns the failure, its message now saying so. */
async function closeMintedTask(
  taskId: string,
  minted: MintedTask,
  cause: unknown,
  deps: DispatchTaskDeps
): Promise<Error> {
  const { setTaskStatusFromParams, updateTaskFromParams } = await import("@minsky/domain/tasks");
  const { TASK_STATUS } = await import("@minsky/domain/tasks/taskConstants");
  const reason = getErrorMessage(cause).replace(/\.$/, "");

  let fate = "has been closed";
  try {
    await setTaskStatusFromParams({ taskId, status: TASK_STATUS.CLOSED }, deps);
  } catch (error) {
    fate = `could not be closed (${getErrorMessage(error)}), so close it by hand`;
  }
  try {
    const note = `## No worker was started\n\n${reason}`;
    await updateTaskFromParams({ taskId, spec: `${minted.spec}\n\n${note}\n` }, deps);
  } catch (error) {
    log.warn("[tasks.dispatch] Could not record why the created task was closed", {
      taskId,
      error: getLoggableErrorSummary(error),
    });
  }

  const session = minted.sessionId
    ? ` Session ${minted.sessionId} had already been started for it and holds no work; ` +
      `delete it with session_delete.`
    : "";
  const message = `No worker was started: ${reason}. ${taskId} was created by this call and ${fate}.${session}`;
  if (!(cause instanceof Error)) return new Error(message);
  // The same object goes back, so its class, code and causes survive. A new error holding it
  // as `cause` would print the reason twice, since the server appends the cause chain.
  cause.message = message;
  return cause;
}

export function closingMintedTask<P, C, R>(
  deps: () => DispatchTaskDeps,
  run: (params: P, context: C | undefined, minted: MintedTask) => Promise<R>
): (params: P, context?: C) => Promise<R> {
  return async (params, context) => {
    const minted: MintedTask = {};
    try {
      return await run(params, context, minted);
    } catch (error) {
      if (!minted.taskId) throw error;
      if (minted.managed) {
        throw new Error(
          `Dispatch failed for ${minted.taskId}. Verify retained workspace ${minted.sessionId} before retrying.`,
          { cause: error }
        );
      }
      throw await closeMintedTask(minted.taskId, minted, error, deps());
    }
  };
}
