/**
 * Resolve a session record from an explicit session ID or a task ID.
 *
 * Shared by mergeSessionPr and approveSessionPr. Deliberately NOT
 * `resolveSessionRecord` (commands/resolve-session-record.ts): that helper
 * auto-detects the session from the cwd and throws different errors, whereas
 * this one only honors the IDs the caller passed.
 */

import { ValidationError, ResourceNotFoundError } from "../errors/index";
import type { SessionProviderInterface, SessionRecord } from "./types";

export interface SessionIdOrTaskParams {
  session?: string;
  task?: string;
}

export interface ResolvedSession {
  sessionId: string;
  sessionRecord: SessionRecord;
}

/**
 * `params.session` wins; otherwise `params.task` is looked up via
 * `getSessionByTaskId`.
 *
 * @throws ResourceNotFoundError when no session exists for the task, or the session ID is unknown
 * @throws ValidationError when neither a session nor a task ID is given
 */
export async function resolveSessionByIdOrTask(
  params: SessionIdOrTaskParams,
  sessionDB: SessionProviderInterface
): Promise<ResolvedSession> {
  let sessionId = params.session;

  if (params.task && !sessionId) {
    const sessionByTask = await sessionDB.getSessionByTaskId(params.task);
    if (!sessionByTask) {
      throw new ResourceNotFoundError(
        `No session found for task ${params.task}`,
        "session",
        params.task
      );
    }
    sessionId = sessionByTask.sessionId;
  }

  if (!sessionId) {
    throw new ValidationError("No session detected. Please provide a session ID or task ID");
  }

  const sessionRecord = await sessionDB.getSession(sessionId);
  if (!sessionRecord) {
    throw new ResourceNotFoundError(`Session "${sessionId}" not found`, "session", sessionId);
  }

  return { sessionId, sessionRecord };
}
