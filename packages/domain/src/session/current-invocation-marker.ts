import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Current-invocation marker (mt#2831 R1 BLOCKING #1) — the "thread the invocation
 * id" mechanism that lets the SubagentStop hook name a `subagent_invocations`
 * row, instead of guessing by `subagentSessionId` (ambiguous once a dispatch has
 * been auto-resumed and a session hosts more than one attempt's row).
 *
 * Convention: a plain-text file at
 * `<sessionDir>/.minsky/sessions/<sessionId>/current-invocation-id`, sibling to
 * the `handoff.md` convention the dispatch-recovery probe already reads
 * (`packages/domain/src/session/dispatch-recovery-probe.ts`). Written at
 * dispatch time (the ORIGINAL attempt) and overwritten at recovery time (each
 * RESUMED attempt). Nothing else writes it and nothing clears it, so after a
 * launch by another route it still names an earlier row; the tracker therefore
 * puts the launch's own key first (mt#6144). The SubagentStop hook reads it once at
 * Stop time and passes the id through as `SubagentInvocationInput.id`, which
 * `SubagentDispatchTracker.recordSubagentInvocation`'s strong-binding path
 * consumes directly (see that method's docstring).
 *
 * Fail-safe by design: a missing or unreadable marker is not an error — it just
 * means the caller falls back to the tracker's heuristic (subagentSessionId +
 * open-row-first) upsert path, same as before this mechanism existed.
 *
 * @see mt#2831 — this task
 * @see src/mcp/subagent-dispatch-tracker.ts — the strong-binding consumer
 * @see .minsky/hooks/record-subagent-invocation.ts — the SubagentStop reader
 * @see src/adapters/shared/commands/tasks/dispatch-command.ts — dispatch-time writer
 * @see src/adapters/shared/commands/tasks/dispatch-recover-command.ts — recovery-time writer
 */

/**
 * Resolve the marker file's path for a given session workspace + session id.
 * Exported for testing and for callers that need the path without performing I/O.
 */
export function getCurrentInvocationMarkerPath(sessionDir: string, sessionId: string): string {
  return `${sessionDir}/.minsky/sessions/${sessionId}/current-invocation-id`;
}

/**
 * Write (or overwrite) the current-invocation marker. Fail-safe: swallows any
 * write error and returns `false` rather than throwing — writing this marker is
 * a best-effort deterministic-attribution aid, not a correctness-critical write
 * (the tracker's heuristic fallback still functions if this never lands).
 *
 * mt#2831 R3 BLOCKING #1: `.minsky/sessions/<sessionId>/` does not necessarily
 * exist yet — a fresh session (or one that has never had a handoff.md written)
 * has no `.minsky/sessions/` tree at all under its workspace root. `Bun.write`
 * does NOT create missing parent directories, so the first marker write for
 * such a session would fail with ENOENT. `mkdir(..., { recursive: true })`
 * first makes this idempotent and safe regardless of whether the directory
 * already exists.
 */
export async function writeCurrentInvocationMarker(
  sessionDir: string,
  sessionId: string,
  invocationId: string
): Promise<boolean> {
  try {
    const path = getCurrentInvocationMarkerPath(sessionDir, sessionId);
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(path, invocationId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the current-invocation marker. Returns `null` when the file is absent,
 * unreadable, or empty — callers treat that as "no strong binding available,"
 * not an error.
 */
export async function readCurrentInvocationMarker(
  sessionDir: string,
  sessionId: string
): Promise<string | null> {
  try {
    const path = getCurrentInvocationMarkerPath(sessionDir, sessionId);
    const file = Bun.file(path);
    if (!(await file.exists())) return null;
    const content = (await file.text()).trim();
    return content.length > 0 ? content : null;
  } catch {
    return null;
  }
}
