/**
 * The session start behind `tasks.dispatch`, as a value the command is handed: it
 * builds real git services, so a test replaces it and keeps the start rule.
 */
import type { ClovePilot, WorkspaceSetup } from "@minsky/domain/session/clove/workspace";
import type { SessionProviderInterface } from "@minsky/domain/session/types";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";

export interface DispatchSessionStartArgs {
  taskId: string;
  clove?: ClovePilot;
  callerDir: string | undefined;
  sessionProvider: SessionProviderInterface;
  taskService: TaskServiceInterface;
}

export type DispatchSessionStarter = (
  args: DispatchSessionStartArgs
) => Promise<{ sessionId?: string; setup?: WorkspaceSetup } | null | undefined>;

export const startDispatchSession: DispatchSessionStarter = async ({
  taskId,
  callerDir,
  clove,
  sessionProvider,
  taskService,
}) => {
  const { SessionService } = await import("@minsky/domain/session/session-service");
  const { createGitService } = await import("@minsky/domain/git");
  const { createWorkspaceUtils, getCurrentSession } = await import("@minsky/domain/workspace");
  const { getRepositoryBackendFromConfig } = await import(
    "@minsky/domain/session/repository-backend-detection"
  );
  const { execAsync } = await import("@minsky/shared/exec");

  const service = new SessionService({
    sessionProvider,
    gitService: createGitService(),
    taskService,
    workspaceUtils: createWorkspaceUtils(sessionProvider),
    getCurrentSession: async (repoPath: string) =>
      (await getCurrentSession(repoPath, execAsync, sessionProvider)) ?? null,
    getRepositoryBackend: getRepositoryBackendFromConfig,
  });

  return service.start(
    { task: taskId, quiet: true, skipInstall: false, noStatusUpdate: false, callerDir },
    clove
  );
};
