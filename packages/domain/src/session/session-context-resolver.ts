/**
 * Unified Session Context Resolver
 *
 * This module provides a single, unified interface for session auto-detection
 * across all session commands, replacing the inconsistent implementations
 * currently scattered throughout the codebase.
 */

import { log } from "@minsky/shared/logger";
import { ValidationError, ResourceNotFoundError, getLoggableErrorSummary } from "../errors/index";
import { taskIdSchema } from "../schemas/common";
import { getCurrentSession, getCurrentSessionContext } from "../workspace";
import type { SessionProviderInterface } from "../session";
import { execAsync } from "@minsky/shared/exec";

/**
 * Session context resolution options
 */
export interface SessionContextOptions {
  /** Explicit session ID provided by user */
  sessionId?: string;
  /** Explicit task ID provided by user */
  task?: string;
  /** Repository path for context detection */
  repo?: string;
  /** Working directory for context detection */
  cwd?: string;
  /** Whether to allow auto-detection */
  allowAutoDetection?: boolean;
  /** Session provider — required, must be injected by caller */
  sessionProvider: SessionProviderInterface;
  /** Custom getCurrentSession function (for testing) */
  getCurrentSessionFn?: (cwd: string) => Promise<string | undefined>;
  /** Custom getCurrentSessionContext function (for testing) */
  getCurrentSessionContextFn?: (
    cwd: string,
    dependencies?: { sessionDbOverride?: SessionProviderInterface }
  ) => Promise<{ sessionId: string; taskId?: string } | null>;
}

/**
 * Resolved session context
 */
export interface ResolvedSessionContext {
  /** The resolved session ID */
  sessionId: string;
  /** The task ID associated with the session (if any) */
  taskId?: string;
  /** How the session was resolved */
  resolvedBy: "explicit-session" | "explicit-task" | "auto-detection";
  /** The working directory used for resolution */
  workingDirectory: string;
  /** Auto-detection feedback message for user */
  autoDetectionMessage?: string;
}

/**
 * The error text for "this task has no session record".
 *
 * Bounded by construction (mt#5438, taking over mt#1171): it used to append
 * the ID of every live session, so its size grew with the number of sessions
 * and a single failed lookup could return tens of kilobytes to an agent that
 * asked about one task. It now names the most common cause instead and points
 * at the reads that answer the question without a session.
 *
 * The opening words are kept verbatim: callers and tests match on them. The
 * whole message is one line, because the CLI error handler prints only the
 * first line of an error message.
 */
export function describeMissingTaskSession(taskId: string): string {
  return (
    `No session found for task ID "${displayTaskId(taskId)}". A session is removed once its ` +
    `pull request merges, so a finished task has none. To read its pull request, use ` +
    `session_pr_get or session_pr_list with the task ID: both work without a session. ` +
    `session_list shows the sessions that exist.`
  );
}

/**
 * Flatten `text` to one line of at most `maxLength` characters, for an error
 * message a person reads. Every run of whitespace or control characters becomes
 * one space, and a cut is marked with a trailing `...` inside the limit.
 *
 * The CLI error handler prints only the first line of an error message, so a
 * newline inside interpolated text hides everything after it. Exception text
 * and caller input can both carry one.
 */
export function toSingleLine(text: string, maxLength: number): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is being removed
  const flat = text.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
  if (flat.length <= maxLength) return flat;
  return `${flat.slice(0, Math.max(0, maxLength - 3))}...`;
}

/** The longest a task id is shown in an error message. Real ids are far shorter. */
export const MAX_DISPLAYED_TASK_ID_LENGTH = 32;

/**
 * A task id as it is SHOWN in an error message: one line, bounded.
 *
 * The task id schema accepts any non-empty string, so a caller can pass one
 * with a newline in it or one that is thousands of characters long. This is for
 * display only. The lookup itself always uses the id exactly as given.
 */
export function displayTaskId(taskId: string): string {
  return toSingleLine(taskId, MAX_DISPLAYED_TASK_ID_LENGTH);
}

/**
 * Unified session context resolver
 *
 * This function consolidates all session auto-detection logic into a single,
 * consistent interface. It handles:
 * - Explicit session IDs
 * - Task ID to session resolution
 * - Auto-detection from working directory
 * - Consistent error handling and feedback
 */
export async function resolveSessionContext(
  options: SessionContextOptions
): Promise<ResolvedSessionContext> {
  const {
    sessionId,
    task,
    repo,
    cwd = process.cwd(),
    allowAutoDetection = true,
    sessionProvider: sessionProviderInput,
    getCurrentSessionFn,
    getCurrentSessionContextFn,
  } = options;

  const sessionProvider = sessionProviderInput;

  // Wrap workspace functions to inject sessionProvider when no custom fn is provided
  const resolvedGetCurrentSessionFn =
    getCurrentSessionFn ?? (async (p: string) => getCurrentSession(p, execAsync, sessionProvider));
  const resolvedGetCurrentSessionContextFn =
    getCurrentSessionContextFn ??
    (async (p: string, deps?: { sessionDbOverride?: SessionProviderInterface }) =>
      getCurrentSessionContext(p, {
        sessionDbOverride: deps?.sessionDbOverride ?? sessionProvider,
      }));

  log.debug("Resolving session context", {
    task,
    sessionId,
    repo,
    // mt#2945: guard this diagnostic read with optional chaining. Right after
    // a server reload, `sessionProvider` may be the DI container's deferred-
    // failure placeholder (or, defensively, genuinely undefined) if a
    // required resource (Postgres) was unavailable when the provider was
    // constructed. A bare `sessionProvider.constructor.name` crashes the
    // WHOLE call with an opaque "undefined is not an object (evaluating
    // 'sessionProvider.constructor.name')" TypeError before the provider's
    // own clear "service unavailable" error (thrown when it's actually used,
    // a few lines below) ever gets a chance to fire. See
    // `packages/domain/src/composition/container.ts`'s
    // `makeDeferredFailurePlaceholder` for the companion fix.
    sessionProviderType: sessionProvider?.constructor?.name ?? "unknown",
  });

  const workingDirectory = repo || cwd;

  // Option 1: Explicit session ID provided
  if (sessionId) {
    log.debug("Using explicit session ID", { sessionId });

    // Validate session exists. `getSession` resolves `ws#N` short ids and
    // hex-prefixes as well as a full uuid or legacy custom name (mt#2967) —
    // so `sessionId` here may be any of those input shapes.
    const sessionRecord = await sessionProvider.getSession(sessionId);
    if (!sessionRecord) {
      throw new ResourceNotFoundError(`Session '${sessionId}' not found`, "session", sessionId);
    }

    return {
      // mt#2967: return the CANONICAL resolved id (sessionRecord.sessionId),
      // not the raw input — the raw input may have been a `ws#N` short id or
      // hex prefix, and downstream consumers (filesystem path construction,
      // updateSession/deleteSession calls) require the real uuid/name.
      // Falls back to the raw `sessionId` when the returned record has no
      // `.sessionId` (defends against malformed records — every real
      // persisted row always has one).
      sessionId: sessionRecord.sessionId ?? sessionId,
      taskId: sessionRecord.taskId,
      resolvedBy: "explicit-session",
      workingDirectory,
    };
  }

  // Option 2: Task ID provided - resolve to session
  if (task) {
    log.debug("Resolving session from task ID", { task });

    const validatedTaskId = taskIdSchema.parse(task);
    const sessionRecord = await sessionProvider.getSessionByTaskId(validatedTaskId);

    if (!sessionRecord) {
      throw new ResourceNotFoundError(
        describeMissingTaskSession(validatedTaskId),
        "task",
        validatedTaskId
      );
    }

    return {
      sessionId: sessionRecord.sessionId,
      taskId: task, // ✅ BACKWARD COMPATIBILITY: Return original task ID format
      resolvedBy: "explicit-task",
      workingDirectory,
    };
  }

  // Option 3: Auto-detection from working directory
  if (allowAutoDetection) {
    log.debug("Attempting session auto-detection", { workingDirectory });

    try {
      // Try to get full session context (session + task)
      const sessionContext = await resolvedGetCurrentSessionContextFn(workingDirectory, {
        sessionDbOverride: sessionProvider,
      });

      if (sessionContext?.sessionId) {
        const taskLabel = sessionContext.taskId
          ? `for task ${sessionContext.taskId}`
          : `(session ${sessionContext.sessionId})`;
        const autoDetectionMessage = `Auto-detected session ${taskLabel}`;
        log.debug("Session auto-detection successful", {
          sessionId: sessionContext.sessionId,
          taskId: sessionContext.taskId,
          workingDirectory,
        });

        return {
          sessionId: sessionContext.sessionId,
          taskId: sessionContext.taskId,
          resolvedBy: "auto-detection",
          workingDirectory,
          autoDetectionMessage,
        };
      }

      // Fallback to basic session detection
      const sessionId = await resolvedGetCurrentSessionFn(workingDirectory);
      if (sessionId) {
        // Get task ID from session record to show human-friendly message
        const sessionRecord = await sessionProvider.getSession(sessionId);
        const taskLabel = sessionRecord?.taskId
          ? `for task ${sessionRecord.taskId}`
          : `(session ${sessionId})`;
        const autoDetectionMessage = `Auto-detected session ${taskLabel}`;
        log.debug("Basic session auto-detection successful", {
          sessionId,
          workingDirectory,
        });

        return {
          sessionId,
          taskId: sessionRecord?.taskId,
          resolvedBy: "auto-detection",
          workingDirectory,
          autoDetectionMessage,
        };
      }
    } catch (error) {
      log.debug("Session auto-detection failed", {
        error: getLoggableErrorSummary(error as Error),
        workingDirectory,
      });
    }
  }

  // No session could be resolved
  throw new ValidationError(
    "No session detected. Please provide a session ID or task ID, or run this command from within a session workspace."
  );
}

/**
 * Simplified session resolution for commands that only need the session ID
 */
export async function resolveSessionId(options: SessionContextOptions): Promise<string> {
  const context = await resolveSessionContext(options);
  return context.sessionId;
}

/**
 * Session resolution with user feedback
 *
 * This function resolves the session context and provides user feedback
 * when auto-detection is used.
 */
export async function resolveSessionContextWithFeedback(
  options: SessionContextOptions
): Promise<ResolvedSessionContext> {
  const context = await resolveSessionContext(options);

  // Provide user feedback for auto-detection
  if (context?.autoDetectionMessage) {
    // Only call log.cli if it exists (may not be available in test environments)
    if (typeof log.cli === "function") {
      log.cli(context.autoDetectionMessage);
    } else {
      log.debug(context.autoDetectionMessage);
    }
  }

  return context;
}

/**
 * Validate that a session context can be resolved
 *
 * This function checks if session resolution would succeed without
 * actually performing the resolution. Useful for command validation.
 */
export async function validateSessionContext(options: SessionContextOptions): Promise<boolean> {
  try {
    await resolveSessionContext(options);
    return true;
  } catch (error) {
    return false;
  }
}

/**
 * Resolve a definite session ID from `{sessionId, task}` params — the
 * convenience-resolution semantics `session_start` / `session_exec` already
 * expose (mt#2816: closes the session_* param-alias drift where
 * `session_commit` accepted `sessionId` but silently rejected `task`, and
 * `session_start({ taskId })` silently rejected wanting `task`).
 *
 * No auto-detection, no repo/cwd fallback — this resolver is for MUTATING
 * commands that must act on an EXPLICITLY identified session, never a
 * guessed one:
 *
 * - Explicit `sessionId` always wins outright. Existence validation is left
 *   to the caller/domain layer (matching each command's pre-existing
 *   behavior — duplicating it here would risk diverging wording).
 * - `task` resolves via `sessionProvider.listSessions({ taskId })` (the same
 *   canonical unscoped-by-project taskId-filtered query mt#2697 established
 *   for session.start's "is this task already in use" collision probe and
 *   session.list's task-filtered query, so this resolver can never
 *   structurally diverge from what those two surfaces consider "the active
 *   session(s) for this task"):
 *     - exactly one match -> resolve to it
 *     - zero matches -> `ResourceNotFoundError`
 *     - more than one match -> `ValidationError` naming every candidate
 *       session ID. This is deliberately an ambiguity ERROR, not a silent
 *       first-match pick — unlike the legacy `getSessionByTaskId` lookup
 *       other call sites use (`.find()` under the hood), which returns the
 *       first session on multiple matches with no signal to the caller that
 *       a choice was made on its behalf.
 * - Neither `sessionId` nor `task` provided -> returns `undefined` so each
 *   call site keeps its own "session identifier required" wording (several
 *   pre-existing commands already differ here; a single generic message
 *   would either diverge from or shadow them).
 */
export async function resolveSessionIdForCommand(options: {
  sessionId?: string;
  task?: string;
  sessionProvider: SessionProviderInterface;
}): Promise<string | undefined> {
  const { sessionId, task, sessionProvider } = options;

  if (sessionId) {
    // mt#2967: resolve a `ws#N` short id / hex-prefix / uuid to the
    // canonical sessionId via the same lookup `getSession()` uses, so
    // mutating commands (session_commit, session_edit_file, ...) that pass
    // a short id or prefix operate against the correct on-disk workspace
    // directory (named by the canonical uuid), not the raw short-id token.
    // Existence validation is intentionally left to the caller/domain layer
    // (matches pre-existing behavior): if resolution finds no matching row,
    // fall back to the raw input unchanged so the caller's own not-found
    // error message/path is unaffected.
    const record = await sessionProvider.getSession(sessionId);
    return record?.sessionId ?? sessionId;
  }

  if (!task) {
    return undefined;
  }

  const validatedTaskId = taskIdSchema.parse(task);
  const candidates = await sessionProvider.listSessions({ taskId: validatedTaskId });

  if (candidates.length === 0) {
    throw new ResourceNotFoundError(
      describeMissingTaskSession(validatedTaskId),
      "task",
      validatedTaskId
    );
  }

  if (candidates.length > 1) {
    const candidateSessionIds = candidates.map((s) => s.sessionId);
    throw new ValidationError(
      `Multiple sessions found for task ID "${validatedTaskId}": ${candidateSessionIds.join(", ")}. ` +
        `Specify sessionId explicitly to disambiguate which one to use.`,
      { taskId: validatedTaskId, candidateSessionIds }
    );
  }

  const [onlyCandidate] = candidates;
  if (!onlyCandidate) {
    // Unreachable: the length === 0 branch above already returned. Narrows
    // the type without a non-null assertion.
    throw new ResourceNotFoundError(
      describeMissingTaskSession(validatedTaskId),
      "task",
      validatedTaskId
    );
  }
  return onlyCandidate.sessionId;
}
