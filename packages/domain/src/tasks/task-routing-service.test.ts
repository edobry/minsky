/**
 * Regression tests for TaskRoutingService.findAvailableTasks' kind filter (mt#2762).
 *
 * `tasks_available` forwards its `kind` param into `findAvailableTasks`, which in turn
 * forwards it to `taskService.listTasks({ kind })` — the same server-side filtering
 * contract as `tasks_list` (listTasksFromParams). This test verifies the forwarding
 * with a stubbed TaskServiceInterface (`listTasks` records the options it was called
 * with) and a minimal TaskGraphService stub, since findAvailableTasks does not
 * validate `kind` itself — validation happens upstream (assertKnownKind) in the
 * command handler (routing-commands.ts).
 */
import { describe, test, expect, mock } from "bun:test";
import { TaskRoutingService } from "./task-routing-service";
import { isHiddenByDefaultStatus } from "./workflows";
import type { TaskGraphService } from "./task-graph-service";
import type { TaskServiceInterface } from "./taskService";
import type { Task } from "./types";
import type { AutonomySignalSource } from "./autonomy-class-store";

/**
 * mt#5130: without a signal source every candidate not gated by its row is
 * `unknown` and withheld — the default-deny under test in containment.test.ts.
 * These tests are about the kind filter and dependency terminality, so give
 * every id a well-formed (empty-section) spec and let them resolve pull-only.
 */
function stubSignalSource(): AutonomySignalSource {
  return {
    loadSpecSignals: async (ids) =>
      new Map(ids.map((id) => [id, { scope: null, summary: null, origin: null }])),
  };
}

function makeStubTaskGraphService(): TaskGraphService {
  return {
    getRelationshipsForTasks: async () => [],
  } as unknown as TaskGraphService;
}

describe("TaskRoutingService.findAvailableTasks kind filter (mt#2762)", () => {
  test("forwards kind to taskService.listTasks (server-side)", async () => {
    const listTasksMock = mock(() => Promise.resolve([] as Task[]));
    const taskService = {
      listTasks: listTasksMock,
      getTask: async () => null,
    } as unknown as TaskServiceInterface;

    const service = new TaskRoutingService(
      makeStubTaskGraphService(),
      taskService,
      stubSignalSource()
    );

    await service.findAvailableTasks({
      statusFilter: ["TODO"],
      kind: "umbrella",
    });

    expect(listTasksMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: "TODO", kind: "umbrella" })
    );
  });

  test("kind is undefined when not requested (no filter applied)", async () => {
    const listTasksMock = mock(() => Promise.resolve([] as Task[]));
    const taskService = {
      listTasks: listTasksMock,
      getTask: async () => null,
    } as unknown as TaskServiceInterface;

    const service = new TaskRoutingService(
      makeStubTaskGraphService(),
      taskService,
      stubSignalSource()
    );

    await service.findAvailableTasks({ statusFilter: ["TODO"] });

    expect(listTasksMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: "TODO", kind: undefined })
    );
  });

  test('a single status is left to listTasks, so "all" serves all that is not hidden', async () => {
    const tasks: Task[] = [
      { id: "mt#10", title: "Not started", status: "TODO" },
      { id: "mt#11", title: "Ready to start", status: "READY" },
      { id: "mt#12", title: "Finished", status: "DONE" },
    ];
    // Like the real backend: "all" is not a status name, and without `all: true` the
    // hidden-by-default statuses (DONE, CLOSED) still stay out (mt#6055).
    const taskService = {
      listTasks: async ({ status }: { status?: string }) =>
        status === "all"
          ? tasks.filter((t) => !isHiddenByDefaultStatus(t.status))
          : tasks.filter((t) => t.status === status),
      getTask: async () => null,
    } as unknown as TaskServiceInterface;

    const service = new TaskRoutingService(
      makeStubTaskGraphService(),
      taskService,
      stubSignalSource()
    );

    const result = await service.findAvailableTasks({ statusFilter: ["all"] });

    expect(result.map((t) => t.taskId).sort()).toEqual(["mt#10", "mt#11"]);
  });

  test("results are scoped to whatever taskService.listTasks returns for the kind filter", async () => {
    const umbrellaTasks: Task[] = [
      { id: "mt#1552", title: "Umbrella A", status: "IN-PROGRESS", kind: "umbrella" },
      { id: "mt#2230", title: "Umbrella B", status: "TODO", kind: "umbrella" },
    ];
    const listTasksMock = mock(() => Promise.resolve(umbrellaTasks));
    const taskService = {
      listTasks: listTasksMock,
      getTask: async (id: string) => umbrellaTasks.find((t) => t.id === id) ?? null,
    } as unknown as TaskServiceInterface;

    const service = new TaskRoutingService(
      makeStubTaskGraphService(),
      taskService,
      stubSignalSource()
    );

    const result = await service.findAvailableTasksWithClass({
      statusFilter: ["TODO", "IN-PROGRESS"],
      kind: "umbrella",
    });

    // The kind reached listTasks (the forwarding contract this file is about)…
    expect(listTasksMock).toHaveBeenCalledWith(expect.objectContaining({ kind: "umbrella" }));
    // …and then the computed autonomy class withheld both (mt#5130): an
    // umbrella is principal-gated however it was asked for. Unlike ADR-046's
    // work-package carve-out, an explicit kind does not bypass the class —
    // the exclusion is reported, not silent.
    expect(result.tasks).toEqual([]);
    expect(result.excludedByClass).toEqual({ principalGated: 2, unknown: 0 });
  });
});

/**
 * Regression tests for mt#3011: the dependency-completeness checks previously treated a
 * dependency as satisfied only when its status was "DONE" or the nonexistent "CANCELLED"
 * status. "CANCELLED" has never been a valid Minsky task status — the cancellation/terminal
 * state is "CLOSED". As a result, a CLOSED dependency was (incorrectly) still treated as an
 * active blocker by both findAvailableTasks (tasks_available) and generateRoute (tasks_route).
 *
 * These tests fail on the pre-fix code (CLOSED dependencies block) and pass once the checks
 * treat DONE and CLOSED as the two non-blocking terminal statuses.
 */
describe("TaskRoutingService dependency-completeness treats CLOSED as terminal (mt#3011)", () => {
  test("findAvailableTasks: a task whose sole dependency is CLOSED is available (not blocked)", async () => {
    const dependent: Task = { id: "mt#100", title: "Dependent task", status: "TODO" };
    const closedDep: Task = { id: "mt#99", title: "Closed dependency", status: "CLOSED" };

    const taskGraphService = {
      getRelationshipsForTasks: async () => [{ fromTaskId: "mt#100", toTaskId: "mt#99" }],
    } as unknown as TaskGraphService;

    const taskService = {
      listTasks: async () => [dependent],
      getTask: async (id: string) => (id === closedDep.id ? closedDep : null),
    } as unknown as TaskServiceInterface;

    const service = new TaskRoutingService(taskGraphService, taskService, stubSignalSource());

    const result = await service.findAvailableTasks({ statusFilter: ["TODO"] });

    expect(result).toHaveLength(1);
    expect(result[0]?.blockedBy).toEqual([]);
    expect(result[0]?.readinessScore).toBe(1.0);
  });

  test("generateRoute: a task whose sole dependency is CLOSED is routable (not blocked)", async () => {
    const target: Task = { id: "mt#200", title: "Target task", status: "TODO" };
    const closedDep: Task = { id: "mt#199", title: "Closed dependency", status: "CLOSED" };

    const taskGraphService = {
      listDependencies: async (taskId: string) => (taskId === target.id ? [closedDep.id] : []),
    } as unknown as TaskGraphService;

    const taskService = {
      getTask: async (id: string) => {
        if (id === target.id) return target;
        if (id === closedDep.id) return closedDep;
        return null;
      },
    } as unknown as TaskServiceInterface;

    const service = new TaskRoutingService(taskGraphService, taskService, stubSignalSource());

    const route = await service.generateRoute(target.id);

    expect(route.totalTasks).toBe(2);
    expect(route.blockedTasks).toBe(0);
    expect(route.readyTasks).toBe(2);
  });
});

/**
 * ADR-046 (mt#2911): tasks_available excludes kind "work-package" by default —
 * a package is claimed deliberately, never auto-served (consumer-side
 * default-deny). An explicit kind filter includes it (AT6).
 */
describe("TaskRoutingService.findAvailableTasks work-package default-deny (ADR-046)", () => {
  const fixture: Task[] = [
    { id: "mt#900", title: "Cockpit polish bundle", status: "READY", kind: "work-package" },
    { id: "mt#901", title: "Ordinary task", status: "TODO", kind: "implementation" },
  ];

  function makeService(tasks: Task[]) {
    const taskService = {
      listTasks: mock((opts: { kind?: string }) =>
        Promise.resolve(opts?.kind ? tasks.filter((t) => t.kind === opts.kind) : tasks)
      ),
      getTask: async (id: string) => tasks.find((t) => t.id === id) ?? null,
    } as unknown as TaskServiceInterface;
    return new TaskRoutingService(makeStubTaskGraphService(), taskService, stubSignalSource());
  }

  test("no kind filter: zero work-packages in the result (AT6 first half)", async () => {
    const result = await makeService(fixture).findAvailableTasks({
      statusFilter: ["TODO", "READY"],
    });
    expect(result.map((t) => t.taskId)).toEqual(["mt#901"]);
  });

  test('explicit kind "work-package" returns the package (AT6 second half)', async () => {
    const result = await makeService(fixture).findAvailableTasks({
      statusFilter: ["TODO", "READY"],
      kind: "work-package",
    });
    expect(result.map((t) => t.taskId)).toEqual(["mt#900"]);
  });

  test("another explicit kind is untouched by the exclusion branch", async () => {
    const result = await makeService(fixture).findAvailableTasks({
      statusFilter: ["TODO", "READY"],
      kind: "implementation",
    });
    expect(result.map((t) => t.taskId)).toEqual(["mt#901"]);
  });
});
