/**
 * Every option of `tasks available` changes the result (mt#5824).
 *
 * Each case parses a real command line through the CLI bridge and runs the real
 * command over a real TaskRoutingService. Only the task store is a fake, which
 * filters as the database backend does, and the printed text is collected
 * instead of written to the terminal.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import type { TaskGraphService } from "@minsky/domain/tasks/task-graph-service";
import { TaskRoutingService } from "@minsky/domain/tasks/task-routing-service";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import type { Task, TaskListOptions } from "@minsky/domain/tasks/types";
import { isHiddenByDefaultStatus } from "@minsky/domain/tasks/workflows";
import { createModularCliBridge } from "../../shared/bridges/cli-bridge-modular";
import { CommandCategory, sharedCommandRegistry } from "../../shared/command-registry";
import {
  createTasksAvailableCommand,
  createTasksRouteCommand,
} from "../../shared/commands/tasks/routing-commands";
import { getTasksCustomizations, renderRoutingResult } from "./tasks-customizations";

const task = (id: string, status: string, kind = "implementation"): Task => ({
  id,
  title: `Title of ${id}`,
  status,
  kind,
});

/** 25 ready tasks, then one of each thing an option can select. */
const TASKS: Task[] = [
  ...Array.from({ length: 25 }, (_, i) => task(`mt#${100 + i}`, "TODO")),
  task("mt#200", "TODO"), // depends on one open and one done task: readiness 0.5
  task("mt#201", "TODO"), // depends on an open task: readiness 0
  task("mt#300", "DONE"),
  task("mt#301", "CLOSED"),
  task("mt#400", "TODO", "state-ops"),
  task("gh#500", "TODO"),
];

const DEPENDS: Record<string, string[]> = { "mt#200": ["mt#100", "mt#300"], "mt#201": ["mt#100"] };

function listTasks(options: TaskListOptions = {}): Task[] {
  return TASKS.filter((t) => {
    if (options.kind && t.kind !== options.kind) return false;
    if (options.status) return t.status === options.status;
    return options.all || !isHiddenByDefaultStatus(t.status);
  });
}

const taskService = {
  listTasks: async (options?: TaskListOptions) => listTasks(options),
  getTask: async (id: string) => TASKS.find((t) => t.id === id) ?? null,
  getTaskSpecContent: async () => ({ content: "" }),
} as unknown as TaskServiceInterface;

const taskGraphService = {
  listDependencies: async (id: string) => DEPENDS[id] ?? [],
  getRelationshipsForTasks: async (ids: string[]) =>
    ids.flatMap((from) => (DEPENDS[from] ?? []).map((to) => ({ fromTaskId: from, toTaskId: to }))),
} as unknown as TaskGraphService;

/** Runs `tasks available <argv>` and returns the text it printed. */
async function run(argv: string[], { sql = true } = {}): Promise<string> {
  const routing = new TaskRoutingService(taskGraphService, taskService, {
    loadSpecSignals: async (ids) =>
      new Map(ids.map((id) => [id, { scope: null, summary: null, origin: null }])),
  });
  const definition = createTasksAvailableCommand(
    () => ({ capabilities: { sql } }) as unknown as PersistenceProvider,
    () => routing,
    () => taskService
  );
  sharedCommandRegistry.registerCommand(
    { ...definition, category: CommandCategory.TASKS, requiresSetup: false },
    { allowOverwrite: true }
  );

  let printed = "";
  const bridge = createModularCliBridge();
  const customization = getTasksCustomizations().options?.commandOptions?.available;
  bridge.registerCommandCustomization("tasks.available", {
    ...customization,
    outputFormatter: (result) => {
      printed = renderRoutingResult(result as Record<string, unknown>, "nothing");
    },
  });
  const command = bridge.generateCommand("tasks.available", { viaFactory: true });
  if (!command) throw new Error("tasks.available was not generated");
  command.exitOverride().configureOutput({ writeErr: () => {} });
  await command.parseAsync(argv, { from: "user" });
  return printed;
}

const listedIds = (output: string) =>
  [...output.matchAll(/^ {3}((?:mt|gh)#\d+):/gm)].map((m) => m[1]);
const ids = async (argv: string[], options?: { sql?: boolean }) =>
  listedIds(await run(argv, options));
const EVERY = ["--limit", "100"];

describe("tasks available: every option changes the result (mt#5824)", () => {
  // The bridge reads only the process-wide registry, so put back what was there.
  let previous: ReturnType<typeof sharedCommandRegistry.getCommand>;
  beforeEach(() => {
    previous = sharedCommandRegistry.getCommand("tasks.available");
  });
  afterEach(() => {
    if (previous) sharedCommandRegistry.registerCommand(previous, { allowOverwrite: true });
    else sharedCommandRegistry.unregisterCommand("tasks.available");
  });

  test("--status selects by status, including DONE and CLOSED named in a list", async () => {
    expect(await ids(EVERY)).not.toContain("mt#300");
    expect(await ids([...EVERY, "--status", "DONE"])).toEqual(["mt#300"]);
    expect(await ids([...EVERY, "--status", "DONE,CLOSED"])).toEqual(["mt#300", "mt#301"]);
  });

  test("--status with DONE and CLOSED also works without a SQL backend", async () => {
    expect(await ids(["--status", "DONE,CLOSED"], { sql: false })).toEqual(["mt#300", "mt#301"]);
  });

  test("--backend keeps one backend's tasks", async () => {
    expect(await ids([...EVERY, "--backend", "gh"])).toEqual(["gh#500"]);
  });

  test("--kind keeps one kind", async () => {
    // A state-ops task is principal-gated, so it is withheld and only counted.
    const output = await run([...EVERY, "--kind", "state-ops"]);
    expect(listedIds(output)).toEqual([]);
    expect(output).toContain("Withheld by autonomy class: 1 principal-gated");
  });

  test("--limit sets how many tasks are printed, past ten", async () => {
    expect(await ids([])).toHaveLength(20);
    expect(await ids(["--limit", "3"])).toHaveLength(3);
    expect(await ids(["--limit", "24"])).toHaveLength(24);
  });

  test("--min-readiness moves the threshold", async () => {
    expect(await ids(EVERY)).toContain("mt#200");
    expect(await ids(EVERY)).not.toContain("mt#201");
    expect(await ids([...EVERY, "--min-readiness", "0"])).toContain("mt#201");
    expect(await ids([...EVERY, "--min-readiness", "1"])).not.toContain("mt#200");
  });

  test("--json prints the data", async () => {
    const parsed = JSON.parse(await run(["--json", "--limit", "2"]));
    expect(parsed.data.count).toBe(2);
    expect(parsed.data.availableTasks[0].taskId).toBe("mt#100");
  });

  for (const flag of ["--show-priority", "--show-effort"]) {
    test(`${flag} is no longer accepted`, async () => {
      await expect(run([flag])).rejects.toThrow(`unknown option '${flag}'`);
    });
  }

  test("the command offers no option that is not covered above", () => {
    const definition = createTasksAvailableCommand(
      () => ({}) as PersistenceProvider,
      () => ({}) as TaskRoutingService,
      () => taskService
    );
    expect(Object.keys(definition.parameters).sort()).toEqual([
      "backend",
      "json",
      "kind",
      "limit",
      "minReadiness",
      "status",
    ]);
  });
});

test("tasks route --json prints the data (mt#5824)", async () => {
  const route = createTasksRouteCommand(
    () => ({ capabilities: { sql: true } }) as unknown as PersistenceProvider,
    () => new TaskRoutingService(taskGraphService, taskService)
  );
  const result = await route.execute({ target: "mt#100", strategy: "ready-first", json: true });
  const printed = renderRoutingResult(result, "nothing");
  expect(JSON.parse(printed).data.targetTaskId).toBe("mt#100");
});
