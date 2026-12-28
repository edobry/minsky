import { ResourceNotFoundError, ValidationError } from "../errors/index";
import { taskIdSchema as TaskIdSchema } from "../schemas/common";
import type {
  SessionGetParams,
  SessionListParams,
  SessionDeleteParams,
  SessionDirParams,
} from "../schemas/session";
import {
  describeMissingTaskSession,
  resolveSessionContextWithFeedback,
} from "./session-context-resolver";
import { getCurrentSessionContext } from "../workspace";
import type { SessionProviderInterface, Session } from "./";
import {
  deriveSessionLiveness,
  SESSION_SHORT_ID_PREFIX,
  SessionStatus,
  type SessionRecord,
} from "./types";
import { formatShortId } from "../utils/short-id";
import { classifyEntityIdInput } from "../utils/id-prefix-resolver";
import { isManagedPath } from "../utils/managed-workspace-path";
import { releaseCloveWorkspace, type confirmCloveRelease } from "./clove/storage";
import { log } from "@minsky/shared/logger";
import { getErrorMessage } from "../errors";
import { existsSync } from "node:fs";
import { directoryRemains, removeDirectory } from "../utils/directory-jobs";
import { getSessionsDir } from "@minsky/shared/paths";
import type { GitServiceInterface } from "../git/types";
import type { PersistenceProvider } from "../persistence/types";
import { checkWorkspaceGitStateForDelete } from "./session-workspace-git-state-guard";
import {
  resolveSessionActor,
  presenceRepositoryFromProvider,
  type SessionActorResult,
} from "./session-actor";
import {
  resolveDestructiveOverride,
  isValidDestructiveOverride,
  recordDestructiveOverride,
} from "../safety/destructive-override";

/**
 * Gets session details based on parameters
 * Using proper dependency injection for better testability
 * Now includes auto-detection capabilities via unified session context resolver
 */
export async function getSessionImpl(
  params: SessionGetParams,
  deps: {
    sessionDB: SessionProviderInterface;
  }
): Promise<Session | null> {
  const { sessionId, task, repo } = params;

  try {
    // Use unified session context resolver with auto-detection support
    const resolvedContext = await resolveSessionContextWithFeedback({
      sessionId,
      task: task,
      repo: repo,
      sessionProvider: deps.sessionDB,
      allowAutoDetection: true,
    });

    // Get the session details using the resolved session ID
    const session = await deps.sessionDB.getSession(resolvedContext.sessionId);
    if (!session) return null;
    const liveness = deriveSessionLiveness(session);
    return { ...session, liveness } as Session;
  } catch (error) {
    // If error is about missing session requirements, provide better user guidance
    if (error instanceof ValidationError) {
      // The original message is APPENDED, not replaced (mt#4307). The guidance is
      // the right thing to lead with — this `try` is narrow enough that a
      // ValidationError here really is session resolution — but discarding the
      // specific reason is how a precise diagnosis becomes a generic one, and the
      // sibling site in `commands/pr-command.ts` showed what that costs when the
      // scope is wider.
      throw new ResourceNotFoundError(
        "No session detected. Please provide a session ID (--sessionId), task ID (--task), " +
          `or run this command from within a session workspace. (${getErrorMessage(error)})`
      );
    }
    throw error;
  }
}

/**
 * Lists sessions based on parameters, with pagination and ordering pushed
 * down to the storage layer so we never load every session record into memory.
 *
 * Default ordering is by recency (lastActivityAt desc, falling back to
 * createdAt desc) so the most recently-touched sessions appear first.
 */
export async function listSessionsImpl(
  params: SessionListParams,
  deps: {
    sessionDB: SessionProviderInterface;
  }
): Promise<Session[]> {
  const orderBy: Array<{ field: string; direction: "asc" | "desc" }> = [
    { field: "lastActivityAt", direction: "desc" },
    { field: "createdAt", direction: "desc" },
  ];

  const sessions = await deps.sessionDB.listSessions({
    taskId: params.task,
    limit: params.limit ?? 20,
    offset: params.offset ?? 0,
    createdAfter: params.since,
    createdBefore: params.until,
    orderBy,
    projectScope: params.projectScope,
  });

  return sessions.map((s) => ({ ...s, liveness: deriveSessionLiveness(s) })) as Session[];
}

export interface WorkspaceCleanupGuards {
  managed?: {
    isManaged(path: string, id?: string): boolean;
    release: typeof releaseCloveWorkspace;
    confirmRelease?: typeof confirmCloveRelease;
  };
  persistenceProvider?: PersistenceProvider;
  resolveActor?: (id: string) => Promise<SessionActorResult>;
}

const localBacking = { isManaged: isManagedPath, release: releaseCloveWorkspace };

/**
 * A managed checkout has its own stricter Git guard inside the ownership lock.
 * Never run the ordinary Git probe against an unverified link, or fall through
 * to recursive removal on any failure, including loss of the owner marker.
 */
async function releaseManaged(
  id: string,
  record: SessionRecord | null,
  deps: WorkspaceCleanupGuards,
  directories: string[] = [],
  preview = false
): Promise<boolean> {
  const { isManaged, release } = deps.managed ?? localBacking;
  const logical = `${getSessionsDir()}/${id}`;
  const path = record?.repoPath || logical;
  const other = directories.filter((dir) => dir !== logical);
  if (other.some((dir) => isManaged(dir))) {
    throw new Error("Refusing to remove a managed workspace through a legacy path");
  }
  if (!isManaged(path, id) && (logical === path || !isManaged(logical, id))) return false;
  if (!record || record.sessionId !== id || other.length) {
    throw new Error("Ambiguous managed workspace record or cleanup paths");
  }
  if (preview) return true;

  const checkPresence = async () => {
    const actor = deps.resolveActor
      ? await deps.resolveActor(id)
      : await resolveSessionActor(id, {
          getRepository: () => presenceRepositoryFromProvider(deps.persistenceProvider),
        });
    if (
      actor.verdict !== "not-live" &&
      !(actor.verdict === "inconclusive" && actor.cause === "no-claim")
    ) {
      throw new Error(`Refusing managed workspace release: ${actor.reason}`);
    }
  };
  await checkPresence();
  const disposition = await release(
    id,
    path,
    { repository: record.repoUrl, prNumber: record.pullRequest?.number },
    checkPresence
  );
  if (disposition !== "released") throw new Error("Managed workspace ownership changed");
  return true;
}

/**
 * Structured result returned by deleteSessionImpl.
 */
export interface DeleteSessionResult {
  deleted: boolean;
  error?: string;
}

/**
 * Deletes a session based on parameters
 * Using proper dependency injection for better testability
 *
 * Returns a structured result so callers can surface error messages.
 * Also removes the session's workspace directory from the filesystem. The
 * session's branch on the remote is left alone: it can be the only copy of
 * somebody's work (mt#6040).
 */
export async function deleteSessionImpl(
  params: SessionDeleteParams,
  deps: WorkspaceCleanupGuards & {
    sessionDB: SessionProviderInterface;
    gitService?: GitServiceInterface;
    fs?: { existsSync: typeof existsSync; removeDirectory: typeof removeDirectory };
  }
): Promise<DeleteSessionResult> {
  const { sessionId, task, repo } = params;
  const fsOps = deps.fs ?? { existsSync, removeDirectory };

  // Delete is destructive — require explicit identification, never auto-detect
  if (!sessionId && !task && !repo) {
    return {
      deleted: false,
      error: "Session delete requires a session name (--sessionId) or task ID (--task)",
    };
  }

  let resolvedSessionId: string;

  try {
    const resolvedContext = await resolveSessionContextWithFeedback({
      sessionId,
      task: task,
      repo: repo,
      sessionProvider: deps.sessionDB,
      allowAutoDetection: false,
    });
    resolvedSessionId = resolvedContext.sessionId;
  } catch (error) {
    // Non-existent session is not an error for delete — return structured false
    if (error instanceof ResourceNotFoundError) {
      const msg = `Session not found: ${sessionId || task || repo}`;
      log.debug(msg);
      return { deleted: false, error: msg };
    }
    if (error instanceof ValidationError) {
      const msg = `No session context resolved for deletion: ${sessionId || task || repo}`;
      log.debug(msg);
      return { deleted: false, error: msg };
    }
    throw error;
  }

  // Retrieve the session record so we can determine the branch name
  const sessionRecord = await deps.sessionDB.getSession(resolvedSessionId);
  resolvedSessionId = sessionRecord?.sessionId ?? resolvedSessionId;
  let managed: boolean;
  try {
    managed = await releaseManaged(resolvedSessionId, sessionRecord, deps);
  } catch (error) {
    return { deleted: false, error: getErrorMessage(error) };
  }

  // Compute the workspace dir once — used by the guard below and by directory removal
  const sessionWorkspaceDir = `${getSessionsDir()}/${resolvedSessionId}`;

  // mt#3021 SC2: MERGE_HEAD/uncommitted-changes guard — runs INSIDE this
  // function (not only at the `session cleanup` command layer, which is the
  // ONLY existing safety check and which this incident's actual deletion
  // path bypassed entirely by calling deleteSessionImpl directly). Gates
  // the local removal below — unconditionally
  // with respect to any caller-supplied `force`: an agent that has already
  // reasoned itself into "safe to force" is exactly the failure mode this
  // guard exists to stop (see the mt#3021 spec's design decision). Only the
  // shared destructive-override contract lifts it.
  //
  // Terminal status skips these ordinary workspace checks (mt#3021).
  // releaseManaged has already checked liveness, Git state and publication
  // for a managed allocation, including after merge or closure.
  const isTerminalSession =
    sessionRecord?.status === SessionStatus.MERGED ||
    sessionRecord?.status === SessionStatus.CLOSED;
  if (!managed && !isTerminalSession) {
    const guardGitService = deps.gitService ?? (await (await import("../git")).createGitService());
    const gitState = await checkWorkspaceGitStateForDelete(
      guardGitService,
      sessionWorkspaceDir,
      fsOps
    );
    if (gitState.blocked) {
      const override = resolveDestructiveOverride(params.overrideReason);
      if (!isValidDestructiveOverride(override)) {
        return {
          deleted: false,
          error:
            `${gitState.message} — refusing to delete session '${resolvedSessionId}' without ` +
            `an explicit overrideReason.`,
        };
      }
      await recordDestructiveOverride({
        guard: "session-delete-git-state",
        reason: override.reason,
        details: { sessionId: resolvedSessionId, reasonCode: gitState.reasonCode },
        persistenceProvider: deps.persistenceProvider,
        relatedSessionId: resolvedSessionId,
        relatedTaskId: sessionRecord?.taskId,
      });
    }

    // mt#3105: live-ACTOR gate — the second, independently-failing axis next
    // to the git-state guard above (AND, not OR: file-state evidence can be
    // reasoned past — the 2026-07-21 incident's deleting agent used accurate
    // git-state evidence as a reason TO delete; a live-actor check fails
    // independently). Consults the mt#3103 presence primitive fresh, at the
    // moment of the call.
    //
    // Verdict handling (four branches, operator ruling ask#6273 — recorded in
    // the mt#3105 spec §Resolution and mem#749):
    //   live                              → refuse (names actor + last activity)
    //   inconclusive / store-unavailable  → refuse (fail closed — not knowing
    //                                       because we could not LOOK is never
    //                                       permission)
    //   inconclusive / no-claim           → ABSTAIN: the git-state guard above
    //                                       already decided. The claim
    //                                       mechanism began 2026-07-16, so
    //                                       claimless ≈ legacy — the routine
    //                                       deletion population. Refusing it
    //                                       would demand overrideReason on
    //                                       ~99% of deletes and train reflex
    //                                       flag-passing.
    //   not-live                          → proceed
    // Any OTHER inconclusive (claim-derived gray state, untagged cause) is
    // refuse-class — abstention is opt-in on the explicit "no-claim" cause
    // only, so future inconclusive branches default to the safe treatment.
    //
    // Only the shared destructive-override contract lifts a refusal; when it
    // does, the use is recorded as its own guard.overridden audit event —
    // separate from the git-state guard's record above, so the audit trail
    // names each independently-tripped gate.
    const resolveActor =
      deps.resolveActor ??
      ((sessionId: string) =>
        resolveSessionActor(sessionId, {
          getRepository: () => presenceRepositoryFromProvider(deps.persistenceProvider),
        }));
    const actor = await resolveActor(resolvedSessionId);
    const livenessRefuses =
      actor.verdict === "live" || (actor.verdict === "inconclusive" && actor.cause !== "no-claim");
    if (livenessRefuses) {
      const override = resolveDestructiveOverride(params.overrideReason);
      if (!isValidDestructiveOverride(override)) {
        return {
          deleted: false,
          error:
            `Refusing to delete session '${resolvedSessionId}': ${actor.reason} — ` +
            `pass an explicit overrideReason to delete anyway.`,
        };
      }
      await recordDestructiveOverride({
        guard: "session-delete-liveness",
        reason: override.reason,
        details: {
          sessionId: resolvedSessionId,
          verdict: actor.verdict,
          cause: actor.cause,
          actorId: actor.actorId,
          lastRefreshedAt: actor.lastRefreshedAt,
        },
        persistenceProvider: deps.persistenceProvider,
        relatedSessionId: resolvedSessionId,
        relatedTaskId: sessionRecord?.taskId,
      });
    }
  }

  // Remove workspace directory from filesystem (if it exists)
  try {
    if (!managed && directoryRemains(sessionWorkspaceDir, fsOps.existsSync)) {
      log.debug(`Removing session workspace directory: ${sessionWorkspaceDir}`);
      await fsOps.removeDirectory(sessionWorkspaceDir);
      log.debug(`Successfully removed session workspace directory: ${sessionWorkspaceDir}`);
    } else {
      log.debug(`Session workspace directory does not exist, skipping: ${sessionWorkspaceDir}`);
    }
  } catch (error) {
    // Filesystem removal failed — do NOT delete the DB record, as that would
    // create an orphan directory with no tracking. Surface the error to the caller.
    const msg = `Failed to remove session workspace directory '${sessionWorkspaceDir}': ${getErrorMessage(error)}`;
    log.error(msg);
    return {
      deleted: false,
      error: `${msg}. DB record preserved to prevent orphan directory.`,
    };
  }

  // Update status to CLOSED before deleting the record (best-effort)
  try {
    await deps.sessionDB.updateSession(resolvedSessionId, {
      lastActivityAt: new Date().toISOString(),
      status: SessionStatus.CLOSED,
    });
  } catch (e) {
    log.debug("Failed to update session status to CLOSED before deletion", { error: e });
  }

  // Delete the session record from the database
  const deleted = await deps.sessionDB.deleteSession(resolvedSessionId);
  return { deleted };
}

function matchesWorkspaceAlias(input: string, record: SessionRecord): boolean {
  const alias = classifyEntityIdInput(input);
  if (alias.kind === "prefix") return record.sessionId.startsWith(alias.normalized);
  return (
    alias.kind === "short_id" &&
    alias.prefix === SESSION_SHORT_ID_PREFIX &&
    record.shortId === formatShortId(alias.prefix, alias.n)
  );
}

/**
 * Gets session directory based on parameters
 * Using proper dependency injection for better testability
 */
export async function getSessionDirImpl(
  params: SessionDirParams,
  deps: {
    sessionDB: SessionProviderInterface;
  }
): Promise<string> {
  if (params.task && !params.sessionId) {
    const validatedTaskId = TaskIdSchema.parse(params.task);
    const session = await deps.sessionDB.getSessionByTaskId(validatedTaskId);
    if (!session) {
      throw new ResourceNotFoundError(describeMissingTaskSession(validatedTaskId));
    }
    return deps.sessionDB.getRepoPath(session);
  }

  if (!params.sessionId) {
    throw new ResourceNotFoundError(`🚫 Session Directory: Missing Required Parameter

You must provide either a session ID or task ID to get the session directory.

📖 Usage Examples:

  # Get directory by session ID
  minsky session dir <session-id>

  # Get directory by task ID
  minsky session dir --task <task-id>
  minsky session dir -t <task-id>

💡 Tips:
  • List available sessions: minsky session list
  • Get session by task ID: minsky session get --task <task-id>
  • Check current session: minsky session inspect`);
  }

  const session = await deps.sessionDB.getSession(params.sessionId);
  if (!session) {
    throw new ResourceNotFoundError(`Session "${params.sessionId}" not found`);
  }

  if (session.sessionId !== params.sessionId && !matchesWorkspaceAlias(params.sessionId, session)) {
    // A repair can reconstruct a different legacy directory for the same task.
    // Recheck the original ID unless the selected record confirms the alias.
    return deps.sessionDB.getSessionWorkdir(params.sessionId);
  }
  // getRepoPath still validates the checkout through the provider's backing store.
  return deps.sessionDB.getRepoPath(session);
}

/**
 * Inspects current session based on workspace location
 */
export async function inspectSessionImpl(
  _params: { json?: boolean },
  deps: {
    sessionDB: SessionProviderInterface;
  }
): Promise<Session | null> {
  // Auto-detect the current session from the workspace
  const context = await getCurrentSessionContext(process.cwd(), {
    sessionDbOverride: deps.sessionDB,
  });

  if (!context?.sessionId) {
    throw new ResourceNotFoundError("No session detected for the current workspace");
  }

  const session = await deps.sessionDB.getSession(context.sessionId);

  return session as Session | null;
}

/**
 * Comprehensive session cleanup with filesystem directory removal
 * This function handles complete cleanup including session directory deletion
 */
export async function cleanupSessionImpl(
  params: {
    sessionId: string;
    taskId?: string;
    dryRun?: boolean;
    /**
     * mt#3021 SC2 + mt#3104: justification required to clean up a workspace
     * with an in-progress merge / uncommitted changes (git-state guard) or a
     * live/unknown actor (liveness gate). The former `force` flag is REMOVED
     * (mt#3104 criterion 4, strong form): its only effect was skipping the
     * validateSessionSafeForCleanup no-op stub, and the incident this family
     * closes was a caller (`applyPostMergeStateSync`) passing `force: true`
     * unconditionally — the exact "already reasoned itself into safe, passes
     * a bare flag without pausing" failure mode the shared override contract
     * exists to stop. This override reason is the ONLY lifter.
     */
    overrideReason?: string;
  },
  deps: WorkspaceCleanupGuards & {
    sessionDB: SessionProviderInterface;
    gitService?: GitServiceInterface;
  }
): Promise<{
  sessionDeleted: boolean;
  directoriesRemoved: string[];
  errors: string[];
}> {
  const { taskId, dryRun = false } = params;
  let { sessionId } = params;
  const directoriesRemoved: string[] = [];
  const errors: string[] = [];

  log.debug("Starting session cleanup", { sessionId, taskId, dryRun });

  try {
    // 1. Get session record before deletion
    const sessionRecord = await deps.sessionDB.getSession(sessionId);
    sessionId = sessionRecord?.sessionId ?? sessionId;
    if (!sessionRecord) {
      log.debug(`Session ${sessionId} not found in database, skipping database cleanup`);
    }

    // 2. Determine session directories to clean up
    const sessionDirectories = await getSessionDirectoriesToCleanup(sessionId, taskId);
    let managed: boolean;
    try {
      managed = await releaseManaged(sessionId, sessionRecord, deps, sessionDirectories, dryRun);
    } catch (error) {
      return { sessionDeleted: false, directoriesRemoved, errors: [getErrorMessage(error)] };
    }

    if (dryRun) {
      log.debug("Dry run mode: would remove directories", { directories: sessionDirectories });
      return {
        sessionDeleted: false,
        directoriesRemoved: sessionDirectories,
        errors: [],
      };
    }

    // mt#3021 SC2: MERGE_HEAD/uncommitted-changes guard — unconditional with
    // respect to `force` (see the params doc comment above). Checks every
    // directory this call would remove; if any is blocked, refuse the whole
    // cleanup (fail closed) rather than partially clean up.
    //
    // As in deleteSessionImpl, terminal status skips only the ordinary
    // workspace checks. A managed allocation has to pass releaseManaged
    // before any record can be removed, even after a successful merge.
    const isTerminalSession =
      sessionRecord?.status === SessionStatus.MERGED ||
      sessionRecord?.status === SessionStatus.CLOSED;
    if (!managed && !isTerminalSession) {
      const guardGitService =
        deps.gitService ?? (await (await import("../git")).createGitService());
      for (const directory of sessionDirectories) {
        const gitState = await checkWorkspaceGitStateForDelete(guardGitService, directory);
        if (gitState.blocked) {
          const override = resolveDestructiveOverride(params.overrideReason);
          if (!isValidDestructiveOverride(override)) {
            const msg =
              `${gitState.message} — refusing to clean up session '${sessionId}' without ` +
              `an explicit overrideReason.`;
            log.warn(msg);
            return {
              sessionDeleted: false,
              directoriesRemoved: [],
              errors: [msg],
            };
          }
          await recordDestructiveOverride({
            guard: "session-cleanup-git-state",
            reason: override.reason,
            details: { sessionId, taskId, reasonCode: gitState.reasonCode, directory },
            persistenceProvider: deps.persistenceProvider,
            relatedSessionId: sessionId,
            relatedTaskId: taskId,
          });
        }
      }

      // mt#3104: live-ACTOR gate — same four-branch verdict handling as the
      // deleteSessionImpl gate above (operator ruling ask#6273; recorded in
      // the mt#3105 spec §Resolution and mem#749): live → refuse;
      // inconclusive/store-unavailable → refuse (fail closed);
      // inconclusive/no-claim → abstain (the git-state loop above already
      // decided); not-live → proceed. Any untagged inconclusive is
      // refuse-class — abstention is opt-in on the explicit "no-claim" cause.
      // One per-SESSION check (the actor holds the session, not a directory),
      // after the per-directory git-state loop, before any removal. Replaces
      // the deleted validateSessionSafeForCleanup no-op stub (mt#3104
      // criterion 1) — and unlike the stub, it is unconditional: the removed
      // `force` flag cannot skip it, closing the applyPostMergeStateSync
      // blanket bypass (criterion 4; that caller's post-merge path passes
      // through the terminal-state bypass above instead, since effect (b)
      // sets MERGED before effect (e) triggers cleanup).
      const resolveActor =
        deps.resolveActor ??
        ((id: string) =>
          resolveSessionActor(id, {
            getRepository: () => presenceRepositoryFromProvider(deps.persistenceProvider),
          }));
      const actor = await resolveActor(sessionId);
      const livenessRefuses =
        actor.verdict === "live" ||
        (actor.verdict === "inconclusive" && actor.cause !== "no-claim");
      if (livenessRefuses) {
        const override = resolveDestructiveOverride(params.overrideReason);
        if (!isValidDestructiveOverride(override)) {
          const msg =
            `Refusing to clean up session '${sessionId}': ${actor.reason} — ` +
            `pass an explicit overrideReason to clean up anyway.`;
          log.warn(msg);
          return {
            sessionDeleted: false,
            directoriesRemoved: [],
            errors: [msg],
          };
        }
        await recordDestructiveOverride({
          guard: "session-cleanup-liveness",
          reason: override.reason,
          details: {
            sessionId,
            taskId,
            verdict: actor.verdict,
            cause: actor.cause,
            actorId: actor.actorId,
            lastRefreshedAt: actor.lastRefreshedAt,
          },
          persistenceProvider: deps.persistenceProvider,
          relatedSessionId: sessionId,
          relatedTaskId: taskId,
        });
      }
    }

    // 3. Only ordinary directories may go through recursive removal.
    if (managed) directoriesRemoved.push(...sessionDirectories);
    for (const directory of managed ? [] : sessionDirectories) {
      try {
        if (directoryRemains(directory)) {
          log.debug(`Removing session directory: ${directory}`);
          await removeDirectory(directory);
          directoriesRemoved.push(directory);
          log.debug(`Successfully removed directory: ${directory}`);
        } else {
          log.debug(`Directory does not exist, skipping: ${directory}`);
        }
      } catch (error) {
        const errorMsg = `Failed to remove directory ${directory}: ${getErrorMessage(error)}`;
        log.error(errorMsg, { directory, error });
        errors.push(errorMsg);
      }
    }

    // 4. Remove session from database — only if all directory removals succeeded.
    // If any directory removal failed, preserving the DB record prevents orphan directories.
    let sessionDeleted = false;
    if (sessionRecord && errors.length === 0) {
      try {
        sessionDeleted = await deps.sessionDB.deleteSession(sessionId);
        if (sessionDeleted) {
          log.debug(`Successfully removed session record: ${sessionId}`);
        } else {
          log.warn(`Failed to remove session record: ${sessionId}`);
        }
      } catch (error) {
        const errorMsg = `Failed to remove session from database: ${getErrorMessage(error)}`;
        log.error(errorMsg, { sessionId, error });
        errors.push(errorMsg);
      }
    } else if (errors.length > 0) {
      log.warn(
        `Skipping DB record deletion for session ${sessionId} — filesystem cleanup had errors. DB record preserved to prevent orphan directories.`
      );
    }

    log.debug("Session cleanup completed", {
      sessionId,
      sessionDeleted,
      directoriesRemoved: directoriesRemoved.length,
      errors: errors.length,
    });

    return {
      sessionDeleted,
      directoriesRemoved,
      errors,
    };
  } catch (error) {
    const errorMsg = `Session cleanup failed: ${getErrorMessage(error)}`;
    log.error(errorMsg, { sessionId, error });
    throw new ValidationError(errorMsg);
  }
}

/**
 * Get all session directories that should be cleaned up
 */
async function getSessionDirectoriesToCleanup(
  sessionId: string,
  taskId?: string
): Promise<string[]> {
  const directories: string[] = [];

  // Use getSessionsDir() to respect XDG_STATE_HOME
  const baseSessionPath = getSessionsDir();

  // Try different naming patterns that might exist.
  // The sessionId entry handles UUID session IDs directly.
  // Legacy patterns use the taskId to find old-style directories.
  const possibleDirs = [
    `${baseSessionPath}/${sessionId}`,
    taskId ? `${baseSessionPath}/task-${taskId}` : null,
    taskId ? `${baseSessionPath}/task#${taskId}` : null,
  ].filter(Boolean) as string[];

  // Deduplicate
  const uniqueDirs = [...new Set(possibleDirs)];

  for (const dir of uniqueDirs) {
    if (directoryRemains(dir)) {
      directories.push(dir);
    }
  }

  log.debug("Found session directories for cleanup", { sessionId, taskId, directories });
  return directories;
}

// NOTE (mt#3104 criterion 1): the former `validateSessionSafeForCleanup`
// no-op stub is DELETED, not extended — its role (a real safety check on
// cleanup) is filled by the unconditional git-state guard (mt#3021) and
// live-actor gate (mt#3104) inside cleanupSessionImpl, which no force-style
// flag can skip.
