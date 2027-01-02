import type {
  Task,
  TaskListOptions,
  CreateTaskOptions,
  DeleteTaskOptions,
  TaskBackend as TaskBackendInterface,
  StatusWriteOutcome,
  TaskServiceOptions,
} from "./types";
import { createMinskyTaskBackend } from "./minskyTaskBackend";
import { createGitHubIssuesTaskBackend } from "./githubIssuesTaskBackend";
import { getGitHubBackendConfig } from "./githubBackendConfig";
import { createTaskService } from "./multi-backend-service";
import type { TaskOwnershipConfig } from "./task-conversation-identity";
import { TaskBackend } from "../configuration/backend-detection";
import { log } from "@minsky/shared/logger";
import { getErrorMessage, getLoggableErrorSummary } from "../errors/index";
import { resolveProjectIdentity } from "../project/identity";
import { resolveProjectScope, type ScopeResolverDb } from "../project/scope-resolver";
import { isAllProjects } from "../project/scope";
import { UnconfiguredPersistenceProvider } from "../persistence/unconfigured-provider";

/**
 * Returns true for any string that identifies the github-issues backend.
 * Covers enum values ("github", "github-issues") and enum member names
 * ("GITHUB", "GITHUB_ISSUES") so callers cannot bypass the disabled gate
 * by using either form.
 */
const GITHUB_BACKEND_IDENTIFIERS: ReadonlySet<string> = new Set([
  TaskBackend.GITHUB, // "github"
  TaskBackend.GITHUB_ISSUES, // "github-issues"
  "GITHUB",
  "GITHUB_ISSUES",
]);

function isGithubBackendIdentifier(backend: string): boolean {
  return GITHUB_BACKEND_IDENTIFIERS.has(backend);
}

/**
 * Resolve the current project's uuid for stamping `project_id` on Minsky-backend
 * inserts (ADR-021, mt#2416). Mirrors the read-side resolution used in
 * `tasks.ts`. Returns `undefined` when the project is unidentified or resolves
 * to ALL_PROJECTS, so inserts stay nullable in those cases (e.g. the hosted
 * server / cockpit daemon, which have no single repo cwd).
 */
async function resolveCurrentProjectId(
  workspacePath: string,
  db: ScopeResolverDb
): Promise<string | undefined> {
  const scope = await resolveProjectScope(
    resolveProjectIdentity({ repoPath: workspacePath }),
    db,
    "taskService.currentProjectId"
  );
  return isAllProjects(scope) ? undefined : scope;
}

/**
 * Result of a spec-content read.
 *
 * `specUpdatedAt` is the SPEC-CONTENT timestamp (`task_specs.updated_at`): it
 * advances only when the spec's TEXT is written. It is deliberately distinct
 * from `task.updatedAt`, the tasks-table row timestamp that ANY mutation bumps
 * — status, title, tags, kind. Callers that need "when did this spec last
 * change" must read this field; reading `task.updatedAt` for that question is
 * the mt#4415 defect, where a status transition moved the baseline to ~now and
 * silently suppressed every drift row.
 *
 * Optional because a backend need not track one (the GitHub-issues path stores
 * no separate spec row). Absent means "no spec-content baseline available",
 * which consumers must distinguish from "baseline is old" — never collapse the
 * two into a clean pass.
 *
 * `specCreatedAt` is the spec's AUTHORING timestamp (`task_specs.created_at`),
 * and the two are not interchangeable — that is the whole reason both are here
 * (mt#4420). `specUpdatedAt` moves on EVERY spec write, including one that
 * touched an unrelated section, so a drift check baselined on it goes blind to
 * everything that changed before the reader's own edit. `specCreatedAt` is
 * written once at insert and is never re-set by the update paths, so it is a
 * floor an incidental edit cannot move.
 *
 * Measured on prod before this field existed: of 566 specs whose freshness
 * check reported a clean pass, 244 (43%) had at least one ref that HAD drifted
 * since authoring; on specs authored in the last 7 days — the population where
 * the check actually runs — 29 of 41 clean passes (71%) were false.
 */
export interface TaskSpecContentResult {
  task: Task;
  specPath: string;
  content: string;
  section?: string;
  specUpdatedAt?: Date;
  specCreatedAt?: Date;
}

// Define the base TaskService interface used across the domain
export interface TaskServiceInterface {
  /** Only true when this service checks the verified conversation on every active start. */
  readonly conversationOwnershipEnabled?: boolean;
  listTasks(options?: TaskListOptions): Promise<Task[]>;
  getTask(taskId: string): Promise<Task | null>;
  getTaskStatus(taskId: string): Promise<string | undefined>;
  setTaskStatus(taskId: string, status: string): Promise<StatusWriteOutcome>;
  getTaskStatusSnapshot?: TaskBackendInterface["getTaskStatusSnapshot"];
  /** Refuse if the routed backend cannot check the expected row in the write itself. */
  setTaskStatusIfUnchanged?: TaskBackendInterface["setTaskStatusIfUnchanged"];
  createTaskFromTitleAndSpec(
    title: string,
    spec: string,
    options?: CreateTaskOptions
  ): Promise<Task>;
  deleteTask(taskId: string, options?: DeleteTaskOptions): Promise<boolean>;
  getTasks(ids: string[]): Promise<Task[]>;
  getTaskSpecContent(taskId: string, section?: string): Promise<TaskSpecContentResult>;
  /**
   * The texts of several tasks by id, in one read. An id without a text is
   * absent from the answer. Optional: a caller falls back to
   * `getTaskSpecContent` per task where a service does not have it.
   */
  getTaskSpecTexts?(taskIds: string[]): Promise<Record<string, string>>;
  getWorkspacePath(): string;
  getBackendForTask?(taskId: string): Promise<string>;
  listBackends?(): Pick<TaskBackendInterface, "name" | "prefix">[];
  updateTask?(taskId: string, updates: Partial<Task>): Promise<Task>;
  /**
   * Replace a task's text only if it still is `expected`. `replaced: false`
   * means somebody else changed it in between and nothing was written. Used by
   * `spec-write-gate.ts`, so that the text it compared is the text it replaces.
   */
  replaceTaskSpec?(taskId: string, expected: string, next: string): Promise<{ replaced: boolean }>;
  setDefaultBackend?(backendName: string): void;
}

// Declared in ./types; re-exported for importers of this module
export type { TaskServiceOptions };

// ---- Factory Functions ----

/** Injectable warn/error sink for createConfiguredTaskService (mt#3628). */
export interface TaskServiceLogSink {
  error: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}

const defaultTaskServiceLogSink: TaskServiceLogSink = { error: log.error, warn: log.warn };

/**
 * Pure decision core for the mt#2949 severity split (mt#3628 extraction): a
 * Postgres connection that was configured but failed to initialize is a
 * genuine outage ("error"); one that was never configured at all is the
 * expected local/dev degraded mode ("warn"). No I/O, no logger — testable
 * entirely by return value.
 */
export function classifyBackendUnavailableSeverity(
  configuredButUnavailable: boolean
): "error" | "warn" {
  return configuredButUnavailable ? "error" : "warn";
}

async function loadTaskConfiguration() {
  const { getConfiguration } = await import("../configuration");
  return getConfiguration();
}

export async function createConfiguredTaskService(
  options: {
    workspacePath: string;
    backend?: string;
    persistenceProvider: import("../persistence/types").BasePersistenceProvider;
    /** Injectable warn/error sink (mt#3628); defaults to the real shared logger. */
    logSink?: TaskServiceLogSink;
    /** Check and record the verified conversation on status writes. Off when omitted. */
    ownership?: TaskOwnershipConfig;
  },
  deps = { createTaskService, loadTaskConfiguration }
): Promise<TaskServiceInterface> {
  const logSink = options.logSink ?? defaultTaskServiceLogSink;
  const ownershipOption =
    options.ownership === undefined ? undefined : { ownership: options.ownership };
  // Create task service - handles single or multiple backends based on options
  const service = deps.createTaskService({
    workspacePath: options.workspacePath,
    ...ownershipOption,
  });

  // If specific backend requested, only register that backend
  if (options.backend) {
    if (isGithubBackendIdentifier(options.backend)) {
      // Check if the github-issues backend is enabled via config flag (default: false).
      // Covers "github", "github-issues", "GITHUB", "GITHUB_ISSUES".
      let githubBackendEnabled = false;
      try {
        const appConfig = await deps.loadTaskConfiguration();
        githubBackendEnabled = appConfig.tasks.githubBackend.enabled;
      } catch (error) {
        log.debug("Could not read configuration for github backend flag", {
          error: getLoggableErrorSummary(error),
        });
      }
      if (!githubBackendEnabled) {
        throw new Error(
          "GitHub-issues task backend is disabled. Set tasks.githubBackend.enabled=true in your Minsky config to use it."
        );
      }
      const config = getGitHubBackendConfig(options.workspacePath, { logErrors: true });
      if (!config || !config.githubToken || !config.owner || !config.repo) {
        throw new Error(
          "GitHub backend configuration not available. Ensure GitHub token, owner, and repo are configured."
        );
      }
      const githubBackend = createGitHubIssuesTaskBackend({
        name: TaskBackend.GITHUB,
        workspacePath: options.workspacePath,
        githubToken: config.githubToken,
        owner: config.owner,
        repo: config.repo,
        statusLabels: config.statusLabels,
      });
      githubBackend.prefix = "gh";
      service.registerBackend(githubBackend);
      log.debug("GitHub backend registered successfully");
    } else {
      switch (options.backend) {
        case TaskBackend.MINSKY: {
          try {
            if (!options.persistenceProvider) {
              throw new Error("Minsky backend requires a persistenceProvider to be injected");
            }
            const persistence =
              options.persistenceProvider as import("../persistence/types").SqlCapablePersistenceProvider;
            const db = await persistence.getDatabaseConnection?.();
            if (!db) {
              throw new Error(
                "Minsky backend requires a database connection, but none was available"
              );
            }

            const minskyBackend = createMinskyTaskBackend({
              name: TaskBackend.MINSKY,
              workspacePath: options.workspacePath,
              db,
              currentProjectId: await resolveCurrentProjectId(options.workspacePath, db),
              ...ownershipOption,
            });
            minskyBackend.prefix = "mt";
            service.registerBackend(minskyBackend);
            log.debug("Minsky backend registered successfully");
          } catch (error) {
            log.debug("Minsky backend not available", { error: getLoggableErrorSummary(error) });
            throw new Error(
              `Minsky backend requested but not available: ${getErrorMessage(error)}`
            );
          }
          break;
        }

        default: {
          const { getAvailableBackendsString } = await import("./taskConstants");
          throw new Error(
            `Unknown backend: ${options.backend}. Available backends: ${getAvailableBackendsString()}`
          );
        }
      }
    }
  } else {
    // No specific backend requested - register all available backends for multi-backend mode
    try {
      const persistenceProvider = options.persistenceProvider;
      log.debug("Using injected persistence provider for multi-backend mode");

      // Add GitHub backend (gh# prefix) - requires both the config flag AND GitHub credentials
      try {
        // Check the config flag first (default: false — github backend is disabled by default)
        let githubBackendEnabled = false;
        try {
          const appConfig = await deps.loadTaskConfiguration();
          githubBackendEnabled = appConfig.tasks.githubBackend.enabled;
        } catch (error) {
          log.debug("Could not read configuration for github backend flag", {
            error: getLoggableErrorSummary(error),
          });
        }
        if (!githubBackendEnabled) {
          log.info(
            "GitHub-issues task backend disabled by configuration (tasks.githubBackend.enabled=false). Skipping registration."
          );
        } else {
          const config = getGitHubBackendConfig(options.workspacePath, { logErrors: false });
          if (config && config.githubToken && config.owner && config.repo) {
            const githubBackend = createGitHubIssuesTaskBackend({
              name: TaskBackend.GITHUB,
              workspacePath: options.workspacePath,
              githubToken: config.githubToken,
              owner: config.owner,
              repo: config.repo,
              statusLabels: config.statusLabels,
            });
            githubBackend.prefix = "gh";
            service.registerBackend(githubBackend);
            log.debug("GitHub backend registered successfully");
          }
        }
      } catch (error) {
        log.debug("GitHub backend not available", { error: getLoggableErrorSummary(error) });
      }

      // Add minsky backend (mt# prefix) - persistence is guaranteed
      // EXEMPT from mt#4543's capability conversion, deliberately — do not "fix" this to
      // `isSqlCapable`. Admitting the unconfigured placeholder here is the POINT: it
      // defines `getDatabaseConnection` and throws the verbatim boot reason, the catch
      // below carries that reason into `setBackendUnavailable`, and `listTasks` then
      // raises with it. A capability guard short-circuits before the throw and the cause
      // is replaced by a generic "not configured" string — which
      // `taskService.test.ts`'s "carries the boot reason end-to-end" (mt#3636) exists to
      // prevent, and which is what caught the attempt.
      //
      // The method-presence check is load-bearing at THIS site rather than insufficient.
      if (
        "getDatabaseConnection" in persistenceProvider &&
        typeof persistenceProvider.getDatabaseConnection === "function"
      ) {
        try {
          const db = await persistenceProvider.getDatabaseConnection();
          if (db) {
            const minskyBackend = createMinskyTaskBackend({
              name: TaskBackend.MINSKY,
              workspacePath: options.workspacePath,
              db,
              currentProjectId: await resolveCurrentProjectId(options.workspacePath, db),
              ...ownershipOption,
            });
            minskyBackend.prefix = "mt";
            service.registerBackend(minskyBackend);
            log.debug("Minsky backend registered successfully");
          } else {
            log.debug("Minsky backend database connection returned null");
            service.setBackendUnavailable({
              reason: "the persistence provider returned no database connection",
              configured: true,
              backend: "postgres",
            });
          }
        } catch (error) {
          // mt#2949: distinguish "deliberately unconfigured" (local/dev, no
          // Postgres connection anywhere — expected, quiet) from "configured
          // but unavailable" (a connection string WAS configured but
          // persistence failed to initialize — a genuine outage). The
          // latter used to swallow silently into this same log.warn, and
          // the "mt" task backend simply wasn't registered — surfacing only
          // much later, and confusingly, as "No backends registered" from
          // multi-backend-service.ts when something finally tried to use
          // the task service. Surface it loudly instead so a
          // configured-but-down backend doesn't degrade silently.
          const configuredButUnavailable =
            persistenceProvider instanceof UnconfiguredPersistenceProvider &&
            persistenceProvider.configuredButUnavailable;
          const severity = classifyBackendUnavailableSeverity(configuredButUnavailable);
          if (severity === "error") {
            logSink.error(
              "Minsky task backend unavailable: Postgres is configured but persistence " +
                "failed to initialize — the 'mt' task backend will NOT be registered. " +
                "This is a genuine outage, not the expected local/dev degraded mode.",
              { error: getLoggableErrorSummary(error) }
            );
          } else {
            logSink.warn("Minsky backend database connection failed", {
              error: getLoggableErrorSummary(error),
            });
          }

          // mt#3636: the log.error above goes to stderr, which an MCP client
          // never sees — so the failure was invisible at the tool surface and a
          // later read answered `{tasks: [], total: 0}`. Record the cause on the
          // service so the zero-backend guard can name it in the error it
          // raises instead.
          service.setBackendUnavailable(
            persistenceProvider instanceof UnconfiguredPersistenceProvider
              ? {
                  reason: persistenceProvider.reason,
                  configured: persistenceProvider.configuredButUnavailable,
                  backend: "postgres",
                }
              : { reason: getErrorMessage(error), configured: true, backend: "postgres" }
          );
        }
      } else {
        // No `getDatabaseConnection` at all — the provider cannot back a task
        // backend, so nothing will be registered from this path either. NOT
        // `configured: true`: this provider never claimed SQL capability, so
        // describing it as "configured but failed to initialize at boot" would
        // fabricate a boot failure that did not happen.
        service.setBackendUnavailable({
          reason: "the active persistence provider does not expose a database connection",
          configured: false,
        });
      }

      // Set the configured default backend (respect tasks.backend configuration with fallback to 'minsky')
      let configuredBackend: string | undefined;
      try {
        const config = await deps.loadTaskConfiguration();
        configuredBackend = config.tasks.backend; // Config system handles default fallback
        if (configuredBackend) {
          service.setDefaultBackend?.(configuredBackend);
        }
        log.debug(`Set default backend to '${configuredBackend}' from configuration`);
      } catch (error) {
        log.debug("Could not read configuration for default backend", {
          error: getLoggableErrorSummary(error),
        });
        // Fallback to 'minsky' if config system fails
        configuredBackend = TaskBackend.MINSKY;
        service.setDefaultBackend?.(TaskBackend.MINSKY);
      }

      // Verify the configured default backend was actually registered.
      // If not, the service will silently fail on every operation — fail loudly instead.
      const registeredBackends = service.listBackends?.() ?? [];
      if (
        configuredBackend &&
        registeredBackends.length > 0 &&
        !registeredBackends.some((b) => b.name === configuredBackend)
      ) {
        const registered = registeredBackends.map((b) => b.name).join(", ");
        log.warn(
          `Configured default backend '${configuredBackend}' was not registered ` +
            `(registered: ${registered || "none"}). ` +
            `Tasks with '${configuredBackend === TaskBackend.MINSKY ? "mt" : configuredBackend}#' prefix will fail. ` +
            `Ensure persistenceProvider is injected when creating the task service.`
        );
      }
    } catch (error) {
      log.warn("Failed to register some backends", { error: getLoggableErrorSummary(error) });
    }
  }

  return service;
}

// ---- Utility functions used by tests (GitHub URL parsing) ----
export function extractGitHubInfoFromRepoUrl(url: string): { owner: string; repo: string } | null {
  try {
    // SSH: git@github.com:owner/repo.git
    const sshMatch = url.match(/^git@github.com:([^/]+)\/(.+?)(\.git)?$/);
    if (sshMatch) {
      return { owner: sshMatch[1] || "", repo: sshMatch[2] || "" };
    }
    // HTTPS: https://github.com/owner/repo(.git)?
    const httpsMatch = url.match(/^https?:\/\/github.com\/([^/]+)\/(.+?)(\.git)?$/);
    if (httpsMatch) {
      return { owner: httpsMatch[1] || "", repo: httpsMatch[2] || "" };
    }
    return null;
  } catch {
    return null;
  }
}

export function parseGitHubRepoString(input: string): { owner: string; repo: string } | null {
  const trimmed = (input || "").trim();
  if (!trimmed) return null;
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!owner || !repo) return null;
  return { owner, repo };
}

// ---- Type Exports ----
// TaskServiceOptions is already exported above as `export interface TaskServiceOptions`
