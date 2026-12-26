import { describe, expect, test } from "bun:test";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TaskStatus } from "@minsky/domain/tasks/taskConstants";
import { type SizingReader } from "@minsky/domain/tasks/task-sizing";
import { CommandCategory, createSharedCommandRegistry } from "../../command-registry";
import { createTasksEstimateCommand } from "./context-commands";
import { TasksListCommand } from "./crud-commands";
import { createTasksStatusSetCommand } from "./status-commands";
import { sizingFrom } from "./task-sizing";

const taskId = "mt#111";
const second = "mt#123";
const spec = "## Summary\nMake export atomic.\n## Acceptance Tests\n- Verify a cancelled export.";
const planned = { id: taskId, title: "Export once", status: TaskStatus.READY, spec };
const read: SizingReader = async () =>
  new Map([
    [
      taskId,
      { ...planned, parent: false, dependencies: 0, kind: "implementation", started: false },
    ],
  ]);

function commands(reader: SizingReader) {
  const tasks = new FakeTaskService({
    initialTasks: [planned, { id: second, title: "No details", status: TaskStatus.TODO }],
  });
  const registry = createSharedCommandRegistry();
  const graphCalls: number[] = [];
  const graph = () => {
    graphCalls.push(1);
    throw new Error("No graph service");
  };
  registry.registerCommand(
    new TasksListCommand(undefined, undefined, () => tasks, undefined, reader)
  );
  // ModularTasksCommandManager supplies the category for plain-object handlers.
  registry.registerCommand({
    ...createTasksEstimateCommand(graph, () => tasks, reader),
    category: CommandCategory.TASKS,
  });
  const list = registry.getCommand("tasks.list");
  const estimate = registry.getCommand("tasks.estimate");
  if (!list || !estimate) throw new Error("Missing task commands");
  return {
    list: (params: Record<string, unknown>) => list.execute(params, { format: "json" }),
    graphCalls,
    estimate: (id: string, sizingOnly = false) => estimate.execute({ taskId: id, sizingOnly }, {}),
  };
}

function transition(reader: SizingReader) {
  const tasks = new FakeTaskService({
    initialTasks: [{ ...planned, status: TaskStatus.PLANNING }],
  });
  const writes: unknown[] = [];
  const db = {
    insert: () => ({
      values: async (row: unknown) => {
        writes.push(row);
      },
    }),
  };
  const provider = {
    capabilities: { sql: true },
    getDatabaseConnection: async () => db,
  } as unknown as PersistenceProvider;
  const registry = createSharedCommandRegistry();
  registry.registerCommand(
    createTasksStatusSetCommand(
      () => provider,
      () => tasks,
      undefined,
      { readSizing: reader }
    )
  );
  const set = registry.getCommand("tasks.status.set");
  if (!set) throw new Error("Missing status command");
  return {
    writes,
    ready: () => set.execute({ taskId, status: TaskStatus.READY, json: true }, {}),
  };
}

describe("task sizing at readiness", () => {
  const payload = { taskId, previousStatus: TaskStatus.PLANNING, newStatus: TaskStatus.READY };

  test("the status command saves one matching forecast and does nothing on a repeat", async () => {
    const reads: string[][] = [];
    const command = transition(async (ids) => {
      reads.push([...ids]);
      return read(ids);
    });
    const estimate = (await commands(read).estimate(taskId, true)) as { sizing: unknown };
    expect(await command.ready()).toMatchObject({ changed: true, ...payload });
    expect(await command.ready()).toMatchObject({ changed: false });
    expect(command.writes).toHaveLength(1);
    expect(command.writes[0]).toMatchObject({
      eventType: "task.status_changed",
      relatedTaskId: taskId,
      payload: { ...payload, sizing: estimate.sizing },
    });
    expect(reads).toEqual([[taskId]]);
  });

  test("persists a single READY event with an abstention if the estimator cannot read", async () => {
    const command = transition(async () => {
      throw new Error("unreadable task");
    });
    expect(await command.ready()).toMatchObject({ changed: true, ...payload });
    expect(command.writes).toHaveLength(1);
    expect(command.writes[0]).toMatchObject({
      relatedTaskId: taskId,
      payload: { ...payload, sizing: { state: "abstained", reason: "unavailable" } },
    });
  });
});

describe("shared task sizing commands", () => {
  test("the estimate preserves the legacy prompt and matches the opted-in list", async () => {
    const registry = commands(read);
    const single = await registry.estimate(taskId);
    const result = await registry.list({ showSizing: true });
    expect(single).toMatchObject({
      prompt: expect.stringContaining(planned.title),
      promptType: "estimate",
      context: { taskId },
      sizing: { state: "estimated", complexity: { signals: ["concurrency"] } },
      sizingReference: { target: "first-claude-implementer" },
    });
    expect(result).toMatchObject({
      tasks: [
        { id: taskId, sizing: (single as { sizing: unknown }).sizing },
        { id: second, sizing: { state: "abstained", reason: "missing-task" } },
      ],
      total: 2,
    });
  });

  test("ordinary lists do no extra reads and the enriched batch respects pagination", async () => {
    const seen: string[][] = [];
    const registry = commands(async (ids) => {
      seen.push([...ids]);
      return read(ids);
    });
    const plain = await registry.list({ limit: 1 });
    expect(plain).not.toHaveProperty("sizingReference");
    expect(plain).not.toHaveProperty("tasks.0.sizing");
    expect(seen).toEqual([]);
    expect(await registry.list({ limit: 1, showSizing: true })).toMatchObject({
      tasks: [{ id: taskId, sizing: { state: "estimated" } }],
      truncated: true,
      total: 2,
    });
    expect(seen).toEqual([[taskId]]);
  });

  test("the compact read omits the prompt, specification and legacy context lookups", async () => {
    const registry = commands(read);
    const result = await registry.estimate(taskId, true);
    expect(result).toMatchObject({ taskId, sizing: { state: "estimated" } });
    expect(result).not.toHaveProperty("prompt");
    expect(result).not.toHaveProperty("context");
    expect(registry.graphCalls).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("cancelled export");
  });

  test("a missing task never authorizes a second lookup on the requested ID", async () => {
    const queries: string[][] = [];
    const registry = commands(async (ids) => {
      queries.push([...ids]);
      return read(ids);
    });
    expect(await registry.estimate("mt#222")).toMatchObject({ sizing: { reason: "missing-task" } });
    expect(queries).toEqual([]);
  });

  test("unavailable persistence keeps the legacy output and order intact", async () => {
    const registry = commands(sizingFrom(undefined));
    expect(await registry.estimate(taskId)).toMatchObject({
      promptType: "estimate",
      sizing: { reason: "unavailable" },
    });
    expect(await registry.list({ showSizing: true })).toMatchObject({
      tasks: [{ id: taskId, sizing: { reason: "unavailable" } }, { id: second }],
    });
  });
});
