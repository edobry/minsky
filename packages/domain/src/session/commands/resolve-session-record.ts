/**
 * Resolve the session a PR subcommand operates on and load its record.
 *
 * Shared by every session PR subcommand that accepts `sessionId` / `task` /
 * `repo` and then needs the full session record.
 */

import {
  resolveSessionContextWithFeedback,
  type ResolvedSessionContext,
} from "../session-context-resolver";
import type { SessionProviderInterface, SessionRecord } from "../types";
import { ResourceNotFoundError } from "../../errors/index";

export interface ResolvedSessionRecord {
  resolvedContext: ResolvedSessionContext;
  sessionRecord: SessionRecord;
}

/**
 * Resolves the session context (explicit id, task, or auto-detection) and
 * fetches the matching record. Throws `ResourceNotFoundError` when the resolved
 * id has no record; resolver errors propagate unchanged.
 */
export async function resolveSessionRecord(
  params: { sessionId?: string; task?: string; repo?: string },
  sessionDB: SessionProviderInterface
): Promise<ResolvedSessionRecord> {
  const resolvedContext = await resolveSessionContextWithFeedback({
    sessionId: params.sessionId,
    task: params.task,
    repo: params.repo,
    sessionProvider: sessionDB,
    allowAutoDetection: true,
  });

  const sessionRecord = await sessionDB.getSession(resolvedContext.sessionId);
  if (!sessionRecord) {
    throw new ResourceNotFoundError(`Session '${resolvedContext.sessionId}' not found`);
  }

  return { resolvedContext, sessionRecord };
}
