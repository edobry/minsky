/**
 * Server-side pieces shared by the task-graph and workstreams widgets: both
 * read the same task + dependency-graph services, collapse task statuses to
 * the same union, and bootstrap their deps the same way.
 *
 * Server-only. The frontend twins (TaskGraph.tsx, Workstreams.tsx) cannot
 * import from here and mirror the shapes by hand.
 */
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import type { ScopeResolverDb } from "@minsky/domain/project/scope-resolver";
import { createEpochKeyedCache, getSharedPersistenceService } from "../shared-persistence";

/** Task status union rendered by both widgets */
export type TaskStatus =
  | "TODO"
  | "READY"
  | "IN-PROGRESS"
  | "IN-REVIEW"
  | "DONE"
  | "BLOCKED"
  | "CLOSED"
  | "PLANNING";

const KNOWN_STATUSES: ReadonlySet<string> = new Set<TaskStatus>([
  "TODO",
  "READY",
  "IN-PROGRESS",
  "IN-REVIEW",
  "DONE",
  "BLOCKED",
  "CLOSED",
  "PLANNING",
]);

/** Upper-cases `raw` and falls back to "TODO" for anything outside the union. */
export function normaliseStatus(raw: string): TaskStatus {
  const upper = raw.toUpperCase();
  if (KNOWN_STATUSES.has(upper)) {
    return upper as TaskStatus;
  }
  return "TODO";
}

/** Deps injected into the task-graph and workstreams widget factories. */
export interface TaskGraphWidgetDeps {
  taskService: TaskServiceInterface;
  taskGraphService: TaskGraphService;
  /**
   * Optional test seam (mt#4727, mirrors task-list.ts's mt#3016 seam):
   * overrides `resolveCockpitProjectScope`'s own db-fetch. Production
   * callers never set this — the default factory omits it, so
   * `resolveCockpitProjectScope` falls back to its own `defaultGetDb` (the
   * real `getContextInspectorDb()` singleton).
   */
  getDb?: () => Promise<ScopeResolverDb | null>;
}

/**
 * Builds a deps factory backed by the cockpit-wide PersistenceService
 * singleton (shared-persistence.ts). Each call returns a NEW cache, so each
 * widget owns its own cached deps.
 *
 * Deps are cached per persistence epoch (mt#3721). Both `taskService` and
 * `taskGraphService` close over the provider (and, for the graph service, the
 * raw Drizzle connection) they were constructed from, so a pool recycle
 * (`recycleSharedPersistence`, mt#3638) leaves them querying a torn-down pool
 * — which postgres-js rejects forever, since `CONNECTION_ENDED` is raised off
 * an `ending` flag nothing clears. Without the epoch check a widget would
 * serve `degraded` indefinitely after a recycle that had already restored the
 * pool.
 */
export function createTaskGraphDepsFactory(): () => Promise<TaskGraphWidgetDeps> {
  return createEpochKeyedCache(async (): Promise<TaskGraphWidgetDeps> => {
    const { createConfiguredTaskService } = await import("@minsky/domain/tasks/taskService");
    const { TaskGraphService } = await import("@minsky/domain/tasks/task-graph-service");

    const svc = await getSharedPersistenceService();
    const provider = svc.getProvider();

    const taskService = await createConfiguredTaskService({
      workspacePath: process.cwd(),
      persistenceProvider: provider,
    });

    // TaskGraphService needs a raw Drizzle DB connection
    const sqlProvider =
      provider as import("@minsky/domain/persistence/types").SqlCapablePersistenceProvider;
    const db = await sqlProvider.getDatabaseConnection();
    const taskGraphService = new TaskGraphService(
      db as import("drizzle-orm/postgres-js").PostgresJsDatabase
    );

    return { taskService, taskGraphService };
  });
}
