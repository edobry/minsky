/**
 * Task Command Shared Helpers
 *
 * Common utilities used across task command sub-modules.
 */

import { resolveRepoPath as resolveRepoPathBase } from "../../repo-utils";
import type { SessionProviderInterface } from "../../session/index";
import type { BasePersistenceProvider } from "../../persistence/types";
import {
  createConfiguredTaskService,
  type TaskServiceInterface,
  type TaskServiceOptions,
} from "../taskService";

// Re-export task status constants and schemas for callers that import from taskCommands
export { TASK_STATUS } from "../taskConstants";
export type { TaskStatus } from "../taskConstants";

/**
 * Module-level wrapper that resolves a repo path using a session provider.
 *
 * When `options.session` is set, `sessionProvider` is required to resolve
 * the session to a repo path. When `options.session` is not set, the
 * provider is unused and may be omitted.
 */
export async function resolveRepoPath(
  options: { repo?: string; session?: string },
  sessionProvider?: SessionProviderInterface
): Promise<string> {
  if (options.session && !sessionProvider) {
    throw new Error(
      "sessionProvider is required when resolving a repo path from a session. " +
        "Pass sessionProvider from the DI container."
    );
  }
  if (!sessionProvider) {
    // No session in options and no provider — resolve without session lookup.
    // When repo is specified, use it directly. Otherwise fall back to cwd.
    if (options.repo) return options.repo;
    return process.cwd();
  }
  return resolveRepoPathBase(options, { sessionProvider });
}

/**
 * Normalize task ID inputs to qualified form when appropriate.
 */
export function normalizeTaskIdInput(input: unknown): string {
  const raw = Array.isArray(input) ? String(input[0] ?? "").trim() : String(input ?? "").trim();
  if (!raw) return raw;
  // Already qualified like mt#123 or gh#456
  if (/^[a-z-]+#\d+$/.test(raw)) return raw;
  // Accept forms like "#123" or "123" and normalize to mt#123 (minsky is the default backend)
  const numeric = raw.startsWith("#") ? raw.slice(1) : raw;
  return `mt#${numeric}`;
}

export function requirePersistence(
  provider: BasePersistenceProvider | undefined
): BasePersistenceProvider {
  if (!provider) {
    throw new Error(
      "persistenceProvider is required when taskService is not injected. " +
        "Provide one of: deps.taskService or deps.persistenceProvider."
    );
  }
  return provider;
}

/**
 * Factory signature for the test-injection seam. Persistence is NOT required
 * here because test mocks don't use it — they return pre-built mock services.
 * The real `createConfiguredTaskService` requires persistence and is called
 * directly on the production path with `requirePersistence(deps?.persistenceProvider)`.
 */
export type InjectedTaskServiceFactory = (
  options: Omit<TaskServiceOptions, "persistenceProvider">
) => Promise<TaskServiceInterface>;

/**
 * Dependencies a task command may inject to control how its task service is
 * resolved. Every field is optional; each command's own `deps` type is a
 * structural subset of this one.
 */
export interface TaskServiceResolutionDeps {
  taskService?: TaskServiceInterface;
  createConfiguredTaskService?: InjectedTaskServiceFactory;
  persistenceProvider?: BasePersistenceProvider;
  resolveRepoPath?: typeof resolveRepoPath;
  resolveMainWorkspacePath?: () => Promise<string>;
}

/**
 * Which workspace-path overrides a call site has always honored. A command's
 * `deps` type may be widened by callers, so the helper must not infer these from
 * the object it receives: a site that never consulted an override must keep
 * ignoring it, and a flag set to `false` means the field is never read.
 */
export interface TaskServiceResolutionOverrides {
  /** Consult `deps.resolveMainWorkspacePath` before the repo resolver. */
  mainWorkspacePath: boolean;
  /** Use `deps.resolveRepoPath` in place of the built-in `resolveRepoPath`. */
  repoPathOverride: boolean;
}

/**
 * Resolve the task service a command should use.
 *
 * Precedence: an injected `deps.taskService` wins. Otherwise the workspace path is
 * `deps.resolveMainWorkspacePath()` when `honor.mainWorkspacePath` is set and it
 * returns a value, else `(deps.resolveRepoPath || resolveRepoPath)({ session, repo })`
 * (the injected resolver only when `honor.repoPathOverride` is set). The service is
 * then built by `deps.createConfiguredTaskService` when injected, or by the real
 * `createConfiguredTaskService` with the (required) persistence provider.
 */
export async function resolveTaskService(
  deps: TaskServiceResolutionDeps | undefined,
  params: { session?: string; repo?: string; backend?: string },
  honor: TaskServiceResolutionOverrides
): Promise<TaskServiceInterface> {
  if (deps?.taskService) return deps.taskService;

  const mainPath = honor.mainWorkspacePath ? await deps?.resolveMainWorkspacePath?.() : undefined;
  // Resolver selection stays on the right of `??` so deps.resolveRepoPath is only
  // read when no main workspace path was produced, as in the original blocks.
  const workspacePath =
    mainPath ??
    (await ((honor.repoPathOverride ? deps?.resolveRepoPath : undefined) || resolveRepoPath)({
      session: params.session,
      repo: params.repo,
    }));

  return deps?.createConfiguredTaskService
    ? await deps.createConfiguredTaskService({ workspacePath, backend: params.backend })
    : await createConfiguredTaskService({
        workspacePath,
        backend: params.backend,
        persistenceProvider: requirePersistence(deps?.persistenceProvider),
      });
}
