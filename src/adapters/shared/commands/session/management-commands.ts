/**
 * Session Management Commands
 *
 * Factories for session management operations (delete, update, migrate-backend).
 */
import { CommandCategory, type CommandDefinition } from "../../command-registry";
import { ValidationError } from "@minsky/domain/errors/index";
import type { SessionService } from "@minsky/domain/session/session-service";
import type { deleteSessionImpl } from "@minsky/domain/session/session-lifecycle-operations";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import { type LazySessionDeps, type SessionCommandDependencies, withErrorLogging } from "./types";
import { assertTaskNamesOneSession } from "./pr-shared-helpers";
import {
  sessionDeleteCommandParams,
  sessionUpdateCommandParams,
  sessionMigrateBackendCommandParams,
  sessionMigrateCommandParams,
} from "./session-parameters";

export function createSessionDeleteCommand(
  getDeps: LazySessionDeps,
  /**
   * Optional (non-throwing) persistence provider — mt#2487 adapter pattern.
   * Carries the presence-claim read for the mt#3105 live-actor gate and the
   * mt#3021 guard.overridden audit sink. Absent (e.g. CLI without a DB), the
   * liveness gate fail-closes for non-terminal sessions.
   */
  getPersistenceProvider?: () => PersistenceProvider | undefined,
  loadDelete: () => Promise<typeof deleteSessionImpl> = async () =>
    (await import("@minsky/domain/session/session-lifecycle-operations")).deleteSessionImpl
): CommandDefinition {
  return {
    id: "session.delete",
    category: CommandCategory.SESSION,
    name: "delete",
    // mt#3924: drift-gated — removes a workspace and its record irreversibly.
    mutating: true,
    description: "Delete a session",
    parameters: sessionDeleteCommandParams,
    validate: async (params: Record<string, unknown>) => {
      const sessionId = params.sessionId as string | undefined;
      const task = params.task as string | undefined;
      if (!sessionId && !task) {
        throw new ValidationError(
          "Session identifier required. Provide either --sessionId (session ID) or --task (task ID)."
        );
      }
    },
    execute: withErrorLogging("session.delete", async (params: Record<string, unknown>) => {
      // Direct impl call (mirroring cleanup-command) so the optional
      // persistence provider reaches the domain gates — SessionService's dep
      // bundle deliberately excludes persistence (see session.ts's
      // getOptionalPersistenceProvider note).
      const remove = await loadDelete();
      const deps = await getDeps();

      const result = await remove(
        {
          sessionId: params.sessionId as string | undefined,
          task: params.task as string | undefined,
          repo: params.repo as string | undefined,
          json: (params.json as boolean | undefined) ?? false,
          // mt#3021 SC2 git-state guard + mt#3105 liveness gate override.
          overrideReason: params.overrideReason as string | undefined,
        },
        {
          sessionDB: deps.sessionProvider,
          gitService: deps.gitService,
          persistenceProvider: getPersistenceProvider?.(),
        }
      );

      return {
        success: result.deleted,
        session: params.sessionId || params.task,
        ...(result.error ? { error: result.error } : {}),
      };
    }),
  };
}

type UpdateService = new (deps: SessionCommandDependencies) => Pick<SessionService, "update">;

export function createSessionUpdateCommand(
  getDeps: LazySessionDeps,
  loadService: () => Promise<UpdateService> = async () =>
    (await import("@minsky/domain/session/session-service")).SessionService
): CommandDefinition {
  return {
    id: "session.update",
    category: CommandCategory.SESSION,
    name: "update",
    description: "Update a session",
    parameters: sessionUpdateCommandParams,
    mutating: true,
    execute: withErrorLogging(
      "session.update",
      async (params: Record<string, unknown>, context) => {
        const Service = await loadService();
        const deps = await getDeps();
        await assertTaskNamesOneSession(deps, {
          sessionId: params.sessionId as string | undefined,
          task: params.task as string | undefined,
        });
        const service = new Service(deps);

        const updateResult = await service.update(
          {
            sessionId: params.sessionId as string | undefined,
            task: params.task as string | undefined,
            repo: params.repo as string | undefined,
            branch: params.branch as string | undefined,
            noStash: (params.noStash as boolean | undefined) ?? false,
            noPush: (params.noPush as boolean | undefined) ?? false,
            force: (params.force as boolean | undefined) ?? false,
            json: (params.json as boolean | undefined) ?? false,
            skipConflictCheck: (params.skipConflictCheck as boolean | undefined) ?? false,
            autoResolveDeleteConflicts:
              (params.autoResolveDeleteConflicts as boolean | undefined) ?? false,
            dryRun: (params.dryRun as boolean | undefined) ?? false,
            skipIfAlreadyMerged: (params.skipIfAlreadyMerged as boolean | undefined) ?? false,
            // mt#3205: forward the operator-supplied push-phase timeout override
            // — undefined here falls through to updateSessionImpl's own
            // DEFAULT_PUSH_CONFIRM_TIMEOUT_MS default.
            pushTimeoutMs: params.pushTimeoutMs as number | undefined,
          },
          context.callSignal
        );

        const payload: Record<string, unknown> = {
          success: true,
          session: params.sessionId || params.task,
        };

        // Surface the stash lifecycle so parked work is never silent (mt#2325).
        // When the update stashed an initially-dirty tree, report whether the
        // changes were restored — and, if not, where they are parked + how to
        // recover them — instead of returning a bare `{success: true}`.
        const stashRestore = updateResult.stashRestore;
        if (stashRestore) {
          payload.stashRestore = stashRestore;
          if (!stashRestore.restored) {
            const parked = (stashRestore.parkedFiles ?? []).join(", ");
            payload.warning =
              `Session updated, but your uncommitted changes could NOT be restored and ` +
              `remain parked in ${stashRestore.stashRef}${
                parked ? ` (files: ${parked})` : ""
              }${`. ${stashRestore.recovery ?? ""}`.trim()}`;
          }
        }

        // What generating the files compiled from `.minsky/` did after the merge (mt#6301).
        if (updateResult.compile) payload.compile = updateResult.compile;

        // Whether the remote branch holds what the workspace holds (mt#6396).
        if (updateResult.remoteState) payload.remoteState = updateResult.remoteState;

        return payload;
      }
    ),
  };
}

/**
 * Session Migrate Backend Command
 *
 * Migrates a session's repository backend from local to GitHub by discovering
 * the upstream origin URL from the session workspace and updating the session
 * DB record.
 */
export function createSessionMigrateBackendCommand(getDeps: LazySessionDeps): CommandDefinition {
  return {
    id: "session.migrate-backend",
    category: CommandCategory.SESSION,
    name: "migrate-backend",
    // mt#3924: drift-gated — rewrites a session's backend binding.
    mutating: true,
    description: "Migrate a session's repository backend to GitHub by following origin remote",
    requiresSetup: false,
    parameters: sessionMigrateBackendCommandParams,
    execute: withErrorLogging(
      "session.migrate-backend",
      async (params: Record<string, unknown>) => {
        const deps = await getDeps();
        const { resolveSessionContextWithFeedback } = await import(
          "@minsky/domain/session/session-context-resolver"
        );
        const { extractGitHubInfoFromUrl } = await import(
          "@minsky/domain/session/repository-backend-detection"
        );

        const sessionProvider = deps.sessionProvider;
        const gitService = deps.gitService;

        const resolved = await resolveSessionContextWithFeedback({
          sessionId: params.sessionId as string | undefined,
          task: params.task as string | undefined,
          repo: params.repo as string | undefined,
          sessionProvider,
          allowAutoDetection: true,
        });

        const sessionId = resolved.sessionId;
        const record = await sessionProvider.getSession(sessionId);
        if (!record) {
          throw new Error(`Session '${sessionId}' not found`);
        }

        const workdir = await sessionProvider.getSessionWorkdir(sessionId);
        if (!workdir) {
          throw new Error(`Could not resolve session workspace for '${sessionId}'`);
        }

        const originUrlOutput = await gitService.execInRepository(
          workdir,
          "git remote get-url origin"
        );
        const firstHop = originUrlOutput.toString().trim();

        if (!firstHop) {
          throw new Error("Failed to retrieve origin URL from git");
        }

        const isLocalPath = (p: string) => p.startsWith("/") || p.startsWith("file://");
        let resolvedRemote = firstHop;

        if (isLocalPath(firstHop)) {
          const upstreamPath = firstHop.replace(/^file:\/\//, "");
          const upstreamOriginOut = await gitService.execInRepository(
            upstreamPath,
            "git remote get-url origin"
          );
          const secondHop = upstreamOriginOut.toString().trim();
          if (secondHop) {
            resolvedRemote = secondHop;
          }
        }

        const targetBackend = (params.to as string) || "github";

        if (targetBackend === "github" && !resolvedRemote.includes("github.com")) {
          throw new Error(
            `Resolved origin is not a GitHub URL: ${resolvedRemote}. Only local→GitHub migration is supported.`
          );
        }

        if (targetBackend !== "github") {
          throw new Error(
            `Unsupported target backend: "${targetBackend}". Only "github" is supported.`
          );
        }

        const gh = extractGitHubInfoFromUrl(resolvedRemote);

        const finalTargetUrl = resolvedRemote;

        if (params.dryRun) {
          const currentBackend = record.backendType || "github";
          const needsMigration =
            currentBackend !== targetBackend || record.repoUrl !== finalTargetUrl;

          const preview = {
            success: true,
            preview: true,
            session: sessionId,
            from: currentBackend,
            to: targetBackend,
            detected: {
              firstHopOrigin: firstHop,
              secondHopOrigin: isLocalPath(firstHop) ? resolvedRemote : undefined,
            },
            proposed: {
              repoUrl: finalTargetUrl,
              backendType: targetBackend,
            },
          };

          if (!needsMigration) {
            return {
              ...preview,
              message: `No migration needed - session already uses '${targetBackend}' backend`,
            };
          }

          return {
            ...preview,
            message: `Will set backend to '${targetBackend}' and repoUrl to '${finalTargetUrl}'`,
          };
        }

        const shouldUpdateRemote = params.updateRemote !== false;
        if (shouldUpdateRemote) {
          await gitService
            .execInRepository(workdir, `git remote remove prev-origin || true`)
            .catch(() => {});
          await gitService.execInRepository(workdir, `git remote add prev-origin origin`);

          await gitService.execInRepository(workdir, `git remote set-url origin ${finalTargetUrl}`);

          if (targetBackend === "github" && isLocalPath(firstHop)) {
            await gitService
              .execInRepository(workdir, `git remote remove local-origin || true`)
              .catch(() => {});
            await gitService.execInRepository(workdir, `git remote add local-origin ${firstHop}`);
          }
        }

        const currentBackend = record.backendType || "github";
        const needsMigration =
          currentBackend !== targetBackend || record.repoUrl !== finalTargetUrl;

        if (!needsMigration) {
          return {
            success: true,
            session: sessionId,
            backendType: targetBackend,
            repoUrl: finalTargetUrl,
            message: "No migration needed - session already uses the correct backend",
            ...(gh ? { github: gh } : {}),
          };
        }

        const sessionUpdates: Record<string, unknown> = {
          repoUrl: finalTargetUrl,
          backendType: targetBackend,
        };

        // GitHub backend: clear local-only PR state fields
        sessionUpdates.prBranch = undefined;
        sessionUpdates.prState = undefined;

        if (gh?.owner && gh?.repo) {
          sessionUpdates.repoName = `${gh.owner}/${gh.repo}`;
        }

        await sessionProvider.updateSession(sessionId, sessionUpdates);

        return {
          success: true,
          session: sessionId,
          backendType: targetBackend,
          repoUrl: finalTargetUrl,
          ...(gh ? { github: gh } : {}),
        };
      }
    ),
  };
}

/**
 * Session Migrate Command
 *
 * Migrates legacy session IDs (task-mt#XXX, task-md#XXX, etc.) to UUID format.
 * Renames both DB records and filesystem directories.
 */
export function createSessionMigrateCommand(getDeps: LazySessionDeps): CommandDefinition {
  return {
    id: "session.migrate",
    category: CommandCategory.SESSION,
    name: "migrate",
    // mt#3924: drift-gated — rewrites session ids across the store.
    mutating: true,
    description: "Migrate legacy session IDs to UUID format",
    requiresSetup: false,
    parameters: sessionMigrateCommandParams,
    execute: withErrorLogging("session.migrate", async (params: Record<string, unknown>) => {
      const deps = await getDeps();
      const { SessionMigrationService } = await import("@minsky/domain/session/migration-command");

      const service = new SessionMigrationService(deps.sessionProvider);

      const dryRun = (params.dryRun as boolean) ?? false;
      const report = await service.migrate({ dryRun, backup: false });

      return {
        success: true,
        dryRun,
        total: report.progress.total,
        needsMigration: report.progress.needsMigration,
        migrated: report.progress.migrated,
        failed: report.progress.failed,
        results: report.results.map((r) => ({
          oldId: r.original.sessionId,
          newId: r.migrated?.sessionId ?? r.original.sessionId,
          taskId: r.original.taskId,
          sessionIdChanged: r.changes.sessionIdChanged,
          success: r.success,
          ...(r.error ? { error: r.error } : {}),
        })),
        executionTime: `${report.executionTime}ms`,
      };
    }),
  };
}
