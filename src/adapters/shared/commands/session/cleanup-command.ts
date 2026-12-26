/**
 * Session Cleanup Command
 *
 * Identifies and removes stale/orphaned sessions.
 * Default is dryRun=true — safe by default.
 */
import { CommandCategory, type CommandDefinition } from "../../command-registry";
import { type LazySessionDeps, withErrorLogging } from "./types";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import { isManagedPath } from "@minsky/domain/utils/managed-workspace-path";
import { sessionCleanupCommandParams } from "./session-parameters";

export function createSessionCleanupCommand(
  getDeps: LazySessionDeps,
  /**
   * Optional (non-throwing) persistence provider — mt#2487 adapter pattern.
   * Carries the presence-claim read for the mt#3105 live-actor gate and the
   * mt#3021 guard.overridden audit sink on each per-candidate delete.
   */
  getPersistenceProvider?: () => PersistenceProvider | undefined,
  isManaged: (path: string, id: string) => boolean = isManagedPath
): CommandDefinition {
  return {
    id: "session.cleanup",
    category: CommandCategory.SESSION,
    name: "cleanup",
    description:
      "Identify and remove stale/orphaned sessions (dry-run by default; pass --no-dry-run --yes to delete)",
    parameters: sessionCleanupCommandParams,
    execute: withErrorLogging("session.cleanup", async (params: Record<string, unknown>) => {
      const {
        identifyCleanupCandidates,
        identifyFilesystemOrphanDirs,
        parseDuration,
        checkWorkspaceForUnsavedChanges,
      } = await import("@minsky/domain/session/session-cleanup");
      const { deleteSessionImpl } = await import(
        "@minsky/domain/session/session-lifecycle-operations"
      );
      const { log } = await import("@minsky/shared/logger");
      const { existsSync } = await import("node:fs");
      const { removeDirectory, DELETING_SUFFIX } = await import(
        "@minsky/domain/utils/directory-jobs"
      );
      const { getSessionsDir } = await import("@minsky/shared/paths");

      const deps = await getDeps();
      const sessionProvider = deps.sessionProvider;

      // Parse olderThan duration if provided
      const olderThanStr = params.olderThan as string | undefined;
      let olderThanMs: number | undefined;
      if (olderThanStr) {
        const parsed = parseDuration(olderThanStr);
        if (parsed === null) {
          throw new Error(
            `Invalid duration format '${olderThanStr}'. Use formats like: 7d, 24h, 30m, 60s, 1500ms, 2w`
          );
        }
        olderThanMs = parsed;
      }

      const includeStale = (params.stale as boolean | undefined) ?? false;
      const includeOrphaned = (params.orphaned as boolean | undefined) ?? false;
      const dryRun = (params.dryRun as boolean | undefined) ?? true;
      const yes = (params.yes as boolean | undefined) ?? false;

      // Identify DB-tracked candidates (stale sessions, DB-orphans with no dir, etc.)
      const candidates = await identifyCleanupCandidates(sessionProvider, {
        includeStale,
        includeOrphaned,
        olderThanMs,
      });

      // Identify filesystem orphan dirs (dirs on disk with no DB record) when --orphaned.
      // This is the mt#1941 failure mode: workspace dir persists after DB record is deleted.
      const protectedIds: string[] = [];
      const fsOrphans = includeOrphaned
        ? await identifyFilesystemOrphanDirs(sessionProvider, {
            isManaged,
            onProtected: (id) => protectedIds.push(id),
          })
        : [];

      if (candidates.length === 0 && fsOrphans.length === 0 && protectedIds.length === 0) {
        return {
          success: true,
          found: 0,
          skipped: 0,
          deleted: 0,
          candidates: [],
          message: "No sessions matching the cleanup criteria were found.",
        };
      }

      // Check every workspace for unsaved changes before it may be deleted. A
      // check that cannot answer skips the workspace, with the reason.
      const safeToDelete: typeof candidates = [];
      const skippedDueToChanges: Array<{ sessionId: string; reason: string }> = [];
      const skip = (sessionId: string, reason: string) => {
        log.warn(`Skipping session '${sessionId}': ${reason}`);
        skippedDueToChanges.push({ sessionId, reason });
      };

      for (const id of protectedIds) skip(id, "managed workspace requires explicit release");
      for (const candidate of candidates) {
        const sessionId = candidate.session.sessionId;
        const path = `${getSessionsDir()}/${sessionId}`;
        if (
          isManaged(path, sessionId) ||
          (candidate.session.repoPath && isManaged(candidate.session.repoPath, sessionId))
        ) {
          skip(sessionId, "managed workspace requires explicit release");
          continue;
        }
        const check = await checkWorkspaceForUnsavedChanges(path, deps.gitService);
        if (check.deletable) safeToDelete.push(candidate);
        else skip(sessionId, check.reason);
      }

      // A folder without a record can hold unsaved work too. What an interrupted
      // delete left behind is half removed already and was checked before that.
      const orphansToDelete: typeof fsOrphans = [];
      for (const orphan of fsOrphans) {
        if (isManaged(orphan.dirPath, orphan.sessionId)) {
          skip(orphan.sessionId, "managed workspace has no record");
          continue;
        }
        const check = orphan.dirPath.endsWith(DELETING_SUFFIX)
          ? ({ deletable: true } as const)
          : await checkWorkspaceForUnsavedChanges(orphan.dirPath, deps.gitService);
        if (check.deletable) orphansToDelete.push(orphan);
        else skip(orphan.sessionId, check.reason);
      }

      const candidateSummary = safeToDelete.map((c) => ({
        sessionId: c.session.sessionId,
        taskId: c.session.taskId,
        reason: c.reason,
        liveness: c.liveness,
        lastActivityAt: c.session.lastActivityAt ?? c.session.createdAt,
        status: c.session.status,
      }));

      // Filesystem orphans summary (no DB record — no taskId/status/liveness metadata)
      const fsOrphanSummary = orphansToDelete.map((o) => ({
        sessionId: o.sessionId,
        taskId: undefined as string | undefined,
        reason: "filesystem-orphan" as const,
        liveness: "orphaned" as const,
        lastActivityAt: undefined as string | undefined,
        status: "unknown" as const,
        dirPath: o.dirPath,
      }));

      const totalFound = candidates.length + fsOrphans.length + protectedIds.length;
      const totalWouldDelete = safeToDelete.length + orphansToDelete.length;

      // Dry-run: print candidates + fs orphans, don't delete
      if (dryRun) {
        return {
          success: true,
          dryRun: true,
          found: totalFound,
          skipped: skippedDueToChanges.length,
          wouldDelete: totalWouldDelete,
          candidates: [...candidateSummary, ...fsOrphanSummary],
          skippedDetails: skippedDueToChanges,
          message: `Found ${totalWouldDelete} session(s) that would be deleted (dry-run). Pass --no-dry-run --yes to delete.`,
        };
      }

      // Without --yes: require confirmation
      if (!yes) {
        return {
          success: false,
          found: totalFound,
          skipped: skippedDueToChanges.length,
          wouldDelete: totalWouldDelete,
          candidates: [...candidateSummary, ...fsOrphanSummary],
          skippedDetails: skippedDueToChanges,
          message:
            `Found ${totalWouldDelete} session(s) to delete. ` +
            `Pass --yes to confirm deletion, or use --dry-run (default) to preview.`,
          requiresConfirmation: true,
        };
      }

      // Delete each DB-tracked candidate
      let deleted = 0;
      const deletionErrors: Array<{ sessionId: string; error: string }> = [];

      for (const candidate of safeToDelete) {
        const sessionId = candidate.session.sessionId;
        try {
          const result = await deleteSessionImpl(
            { sessionId },
            {
              sessionDB: sessionProvider,
              gitService: deps.gitService,
              persistenceProvider: getPersistenceProvider?.(),
            }
          );
          if (result.deleted) {
            deleted++;
            log.debug(`Deleted session '${sessionId}' (reason: ${candidate.reason})`);
          } else {
            deletionErrors.push({ sessionId, error: result.error ?? "unknown error" });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          deletionErrors.push({ sessionId, error: msg });
          log.warn(`Failed to delete session '${sessionId}': ${msg}`);
        }
      }

      // Remove filesystem orphan dirs (no DB record to delete — just remove the dir)
      for (const orphan of orphansToDelete) {
        try {
          if (isManaged(orphan.dirPath, orphan.sessionId)) {
            throw new Error("Refusing to remove a managed workspace");
          }
          if (existsSync(orphan.dirPath)) {
            await removeDirectory(orphan.dirPath);
            deleted++;
            log.debug(`Removed filesystem orphan workspace dir '${orphan.dirPath}' (no DB record)`);
          } else {
            // Dir disappeared between scan and delete — count as success (already gone)
            deleted++;
            log.debug(`Filesystem orphan dir already gone: ${orphan.dirPath}`);
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          deletionErrors.push({ sessionId: orphan.sessionId, error: msg });
          log.warn(`Failed to remove filesystem orphan dir '${orphan.dirPath}': ${msg}`);
        }
      }

      return {
        success: deletionErrors.length === 0,
        found: totalFound,
        skipped: skippedDueToChanges.length + deletionErrors.length,
        deleted,
        candidates: [...candidateSummary, ...fsOrphanSummary],
        skippedDetails: [
          ...skippedDueToChanges,
          ...deletionErrors.map((e) => ({
            sessionId: e.sessionId,
            reason: `deletion-failed: ${e.error}`,
          })),
        ],
        message: `Deleted ${deleted} of ${totalWouldDelete} session(s).`,
      };
    }),
  };
}
