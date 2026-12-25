import { resolveCallerActorId } from "@minsky/domain/agent-identity/index";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import type { SqlCapablePersistenceProvider } from "@minsky/domain/persistence/types";
import { log } from "@minsky/shared/logger";

/** Only the CLI's environment belongs to the caller. */
export function workspaceActor(id: unknown, source?: string): string | null {
  const actor = typeof id === "string" ? id.trim() : "";
  return actor || (source === "cli" ? resolveCallerActorId() : null);
}

/**
 * Emit a `session.started` system event (best-effort, informational — mt#2487).
 *
 * Mirrors `emitTaskStatusChangedEvent` (mt#2340): resolves the DB from the
 * SQL-capable persistence provider and skips silently when none is available
 * (e.g., CLI without a DB) — never fabricating a provider (no DI fallback).
 * Never throws — event emission must not affect the session-start outcome.
 *
 * `actor` (mt#5086) is the creating process's resolved agentId, or null when no
 * source names one. The row used to carry no actor at all, so
 * `warn-peer-task-activity` could only say "a session you may not have caused"
 * — and on 2026-09-10 a conversation read that as its own subagent's doing when
 * a different, principal-launched conversation had started the session (the
 * mt#5055 retraction). A null is written as null, never as a fabricated id: the
 * advisory says when it could not compare, rather than guessing.
 */
export async function emitSessionStartedEvent(
  getProvider: (() => unknown) | undefined,
  payload: { sessionId: string; taskId?: string },
  actor: string | null
): Promise<void> {
  try {
    const sqlProvider = getProvider?.() as SqlCapablePersistenceProvider | undefined;
    if (!sqlProvider?.getDatabaseConnection) return;
    const db = await sqlProvider.getDatabaseConnection();
    if (!db) return;
    const { DrizzleEventEmitter } = await import("@minsky/domain/events/emitter");
    await new DrizzleEventEmitter(db).emit({
      eventType: "session.started",
      payload,
      relatedTaskId: payload.taskId,
      relatedSessionId: payload.sessionId,
      // Present only when resolved: a null is left OFF the row (the emitter then
      // persists `actor: null`), never coerced into a placeholder string.
      ...(actor !== null ? { actor } : {}),
    });
  } catch (err: unknown) {
    log.warn("session.started: event emission failed (best-effort, swallowed)", {
      sessionId: payload.sessionId,
      error: getLoggableErrorSummary(err),
    });
  }
}
