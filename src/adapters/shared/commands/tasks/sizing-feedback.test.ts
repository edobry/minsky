import { expect, test } from "bun:test";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TaskStatus } from "@minsky/domain/tasks/taskConstants";
import type { PersistenceProvider } from "@minsky/domain/persistence/types";
import { buildSizingFeedback, type FeedbackTask } from "@minsky/domain/tasks/task-sizing-feedback";
import { createSharedCommandRegistry } from "../../command-registry";
import {
  createTasksSizingFeedbackCommand,
  feedbackFrom,
  type FeedbackReader,
} from "./sizing-feedback";
import { TasksListCommand } from "./crud-commands";

const id = "mt#111";
const privateUnavailable = "local-usage-unavailable";
const task: FeedbackTask = {
  taskId: id,
  ready: 10,
  status: "DONE",
  forecast: { state: "abstained" },
  launches: [],
  workspaces: [],
  pulls: [],
};
const projectId = "01000000-0000-7001-8800-000000000002";
const scope = { kind: "scoped", source: "cwd", projectId } as const;

function commands(read: FeedbackReader) {
  const tasks = new FakeTaskService({
    initialTasks: [{ id, title: "Existing scope", status: TaskStatus.READY }],
  });
  const registry = createSharedCommandRegistry();
  registry.registerCommand(
    new TasksListCommand(
      undefined,
      undefined,
      () => tasks,
      undefined,
      async () => new Map(),
      read
    )
  );
  registry.registerCommand(createTasksSizingFeedbackCommand(read));
  const list = registry.getCommand("tasks.list");
  const feedback = registry.getCommand("tasks.sizing-feedback");
  if (!list || !feedback) throw new Error("Missing sizing commands");
  const ctx = { format: "json", interface: "cli" } as const;
  return {
    list: (showSizing: boolean) => list.execute({ showSizing }, ctx),
    details: (details: boolean) => feedback.execute({ details }, ctx),
    history: (args: Record<string, unknown>) => feedback.execute(args, ctx),
  };
}

test("a sized list refreshes one compact comparison while the detailed read expands cases on request", async () => {
  const tasks: FeedbackTask[] = [];
  let calls = 0;
  const c = commands(async () => {
    calls++;
    return buildSizingFeedback({ tasks, workers: [], truncated: false, issues: [] });
  });
  expect(await c.list(false)).not.toHaveProperty("sizingFeedback");
  expect(calls).toBe(0);
  expect(await c.list(true)).toMatchObject({ sizingFeedback: { coverage: { tasks: 0 } } });
  expect(calls).toBe(1);
  tasks.push(task);
  const result = await c.list(true);
  expect(result).toMatchObject({ sizingFeedback: { coverage: { tasks: 1, abstained: 1 } } });
  expect(result).not.toHaveProperty("sizingFeedback.cases");
  expect(await c.details(false)).not.toHaveProperty("cases");
  expect(await c.details(true)).toMatchObject({ cases: [{ taskId: id, excluded: "abstained" }] });
});

test("storage failure reports unavailable and leaves the task and existing estimate untouched", async () => {
  const c = commands(async () => {
    throw new Error("private location");
  });
  const result = await c.list(true);
  expect(result).toMatchObject({ tasks: [{ id }], sizingFeedback: { state: "unavailable" } });
  expect(JSON.stringify(result)).not.toContain("private location");
  expect(await c.details(true)).toMatchObject({ summary: { state: "unavailable" } });
});

test("one resolved project is required and only local callers can read private usage", async () => {
  let reads = 0;
  const provider = {
    capabilities: { sql: true },
    getDatabaseConnection: async () => ({
      execute: async () => {
        reads++;
        return [];
      },
    }),
  } as unknown as PersistenceProvider;
  let meters = 0;
  const collect = async () => {
    meters++;
    return { workers: [], issues: [] };
  };
  const shared = feedbackFrom(() => provider, { transports: () => new Set(["http"]), collect });
  const onlyLocal = feedbackFrom(() => provider, { transports: () => new Set(["stdio"]), collect });
  expect(await shared({ scope, caller: "mcp" })).toMatchObject({
    summary: { issues: [privateUnavailable] },
  });
  expect(
    await onlyLocal({ scope: { kind: "all", source: "all-projects" }, caller: "cli" })
  ).toMatchObject({
    summary: { state: "unavailable", reason: "single-project-required" },
  });
  expect(reads).toBe(1);
  expect(meters).toBe(0);
  await onlyLocal({ scope, caller: "mcp" });
  await onlyLocal({ scope, caller: "cli" });
  expect(meters).toBe(2);
});

test("history is opt-in, bounded by creation dates and private worker records stay local", async () => {
  let reads = 0,
    meters = 0;
  const provider = {
    capabilities: { sql: true },
    getDatabaseConnection: async () => ({
      execute: async () => {
        reads++;
        return [];
      },
    }),
  } as unknown as PersistenceProvider;
  const read = feedbackFrom(() => provider, {
    transports: () => new Set(["http"]),
    collect: async () => {
      meters++;
      return { workers: [], issues: [] };
    },
  });
  const c = commands(async (params) => read({ ...params, scope, caller: "mcp" }));
  const since = "2026-12-01";
  expect(await c.history({ since })).toMatchObject({
    summary: { state: "unavailable", reason: "history-required" },
  });
  expect(reads).toBe(0);
  const result = await c.history({ history: true, since });
  expect(result).toMatchObject({
    summary: { window: { since }, issues: [privateUnavailable] },
    byForecast: [],
  });
  expect(result).not.toHaveProperty("cases");
  expect(await c.history({ history: true, details: true })).toHaveProperty("cases", []);
  expect(meters).toBe(0);
  expect(reads).toBe(2);
});

test("direct response scans require history and stay off on shared transports", async () => {
  let scans = 0;
  const store = {
    capabilities: { sql: true },
    getDatabaseConnection: async () => ({ execute: async () => [] }),
  } as unknown as PersistenceProvider;
  const shared = feedbackFrom(() => store, {
    transports: () => new Set(["http"]),
    collect: async () => {
      scans++;
      return { workers: [], issues: [] };
    },
  });
  const c = commands((params) => shared({ ...params, scope, caller: "mcp" }));
  expect(await c.history({ direct: true })).toMatchObject({
    summary: { state: "unavailable", reason: "history-required" },
  });
  expect(await c.history({ history: true, direct: true })).toMatchObject({
    summary: { issues: [privateUnavailable] },
  });
  expect(scans).toBe(0);
});
