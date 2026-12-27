import { describe, expect, test } from "bun:test";
import { clock, pass } from "@minsky/shared/test-support/fake-clock";
import type { TaskServiceInterface } from "@minsky/domain/tasks/taskService";
import type { MarkedTask } from "@minsky/domain/watch/standing-goals-readers";
import type { CommandExecutionContext } from "../../command-registry";
import {
  createTasksMainGoalClearCommand,
  createTasksMainGoalListCommand,
  createTasksMainGoalSetCommand,
} from "./main-goal-commands";

const CTX = { format: "json" } as CommandExecutionContext;
const CHAT = "Area supervisor";
const MARK = `main-goal:${CHAT}`;
const noProvider = () => undefined;

/** A task service over a map of tags, which records every write. */
function fakeService(
  tags: Record<string, string[]>,
  options: { statuses?: Record<string, string>; failOn?: string } = {}
) {
  const writes: Array<{ id: string; tags: string[] }> = [];
  const service = {
    getTask: async (id: string) =>
      id in tags
        ? { id, title: `Task ${id}`, status: options.statuses?.[id] ?? "TODO", tags: tags[id] }
        : null,
    updateTask: async (id: string, updates: { tags?: string[] }) => {
      if (id === options.failOn) throw new Error("the write was refused");
      writes.push({ id, tags: updates.tags ?? [] });
      return { id };
    },
  } as unknown as TaskServiceInterface;
  const marked = async (): Promise<MarkedTask[]> =>
    Object.entries(tags).flatMap(([id, list]) => {
      const mark = list.find((tag) => tag.startsWith("main-goal:"));
      if (!mark) return [];
      return [
        {
          id,
          title: `Task ${id}`,
          status: "TODO",
          tags: list,
          chat: mark.slice("main-goal:".length),
        },
      ];
    });
  return { service, writes, marked };
}

const ROOT = "mt#1";
const LEFT = "mt#2";
const RIGHT = "mt#3";
const REQUEST = { taskId: ROOT, chat: CHAT };
const branches = [
  { step: LEFT, link: ROOT, kind: "parent", status: "BLOCKED" },
  { step: RIGHT, link: ROOT, kind: "parent", status: "TODO" },
];

describe("main goal advice", () => {
  const closed = { step: "mt#4", link: ROOT, kind: "parent", status: "DONE" };
  const nested = { step: LEFT, link: closed.step, kind: "parent", status: "BLOCKED" };
  const right = { step: RIGHT, link: ROOT, kind: "parent", status: "TODO" };

  test("walks through closed parents and cycles but never connects through the marked root", async () => {
    const { service, marked } = fakeService({ [ROOT]: [] });
    const command = createTasksMainGoalSetCommand(
      noProvider,
      () => service,
      marked,
      async () => [
        closed,
        nested,
        right,
        { ...closed, link: LEFT },
        { ...closed, step: "mt#5" },
        { ...right, step: ROOT, link: RIGHT },
        { ...right, step: "mt#6", link: "mt#7" },
      ]
    );
    expect(await command.execute(REQUEST, CTX)).toMatchObject({
      advisory: { groups: 2, candidate: RIGHT },
    });
  });

  test.each([
    { name: "empty goal", links: [] },
    { name: "single chain", links: [closed, nested, { ...right, link: LEFT }] },
    { name: "dependency", links: [...branches, { ...right, kind: "depends", link: LEFT }] },
    {
      name: "reverse dependency",
      links: [...branches, { ...nested, kind: "depends", link: RIGHT }],
    },
  ])("no warning for $name", async ({ links }) => {
    const { service, marked } = fakeService({ [ROOT]: [] });
    const command = createTasksMainGoalSetCommand(
      noProvider,
      () => service,
      marked,
      async () => links
    );
    const result = await command.execute(REQUEST, CTX);
    expect(result).not.toHaveProperty("advisory");
    expect(result).not.toHaveProperty("advisoryUnavailable");
  });

  test("missing parent data for an internal dependency suppresses advice", async () => {
    const { service, marked } = fakeService({ [ROOT]: [] });
    const command = createTasksMainGoalSetCommand(
      noProvider,
      () => service,
      marked,
      async () => [...branches, { ...right, kind: "depends", link: "mt#9" }]
    );
    const result = await command.execute(REQUEST, CTX);
    expect(result).toMatchObject({ success: true, advisoryUnavailable: true });
    expect(result).not.toHaveProperty("advisory");
  });

  test.each([2, 200, 2_000])(
    "reads %i links in one batch and flags the row limit",
    async (count) => {
      const { service, marked } = fakeService({ [ROOT]: [] });
      const rows = Array.from({ length: count }, (_, i) => ({ ...right, step: `mt#${i + 2}` }));
      let statements = 0;
      const tx = {
        execute: async () => {
          statements++;
          return rows;
        },
      };
      const db = { transaction: async (work: (t: typeof tx) => unknown) => work(tx) };
      const provider = () => ({ getDatabaseConnection: async () => db });
      const command = createTasksMainGoalSetCommand(provider, () => service, marked);
      const result = await command.execute(REQUEST, CTX);
      // Two transaction settings and one graph query, regardless of the number of tasks.
      expect(statements).toBe(3);
      if (count === 2_000) {
        expect(result).toMatchObject({ advisoryUnavailable: true });
        expect(result).not.toHaveProperty("advisory");
      } else {
        expect(result).toMatchObject({ advisory: { groups: count } });
      }
    }
  );

  test.each([true, false])(
    "suggests a narrower mark without moving it (repeat %s)",
    async (repeat) => {
      const { service, writes, marked } = fakeService({ [ROOT]: repeat ? [MARK] : [] });
      const command = createTasksMainGoalSetCommand(
        noProvider,
        () => service,
        marked,
        async (id) => (id === ROOT ? branches : [])
      );
      const result = await command.execute(REQUEST, CTX);
      expect(result).toMatchObject({
        success: true,
        changed: !repeat,
        advisory: { groups: 2, candidate: LEFT },
        message: expect.stringContaining("recorded links"),
      });
      expect(writes).toEqual(repeat ? [] : [{ id: ROOT, tags: [MARK] }]);
    }
  );

  test.each([
    {
      reason: "missing status",
      read: async () => [...branches, { step: "mt#4", link: ROOT, kind: "parent", status: null }],
    },
    {
      reason: "rejection",
      read: async () => {
        throw new Error("offline");
      },
    },
    { reason: "timeout", read: () => new Promise<never>(() => {}) },
  ])("keeps the move and reports unavailable on $reason", async ({ read }) => {
    const { service, marked, writes } = fakeService({ [ROOT]: [], [LEFT]: [MARK] });
    const command = createTasksMainGoalSetCommand(noProvider, () => service, marked, read);
    clock.useFakeTimers();
    try {
      const pending = command.execute(REQUEST, CTX);
      await pass(30_000, { stepMs: 30_000 });
      const result = await pending;
      expect(result).toMatchObject({
        success: true,
        changed: true,
        replaced: LEFT,
        advisoryUnavailable: true,
      });
      expect(result).not.toHaveProperty("advisory");
      expect(writes).toEqual([
        { id: ROOT, tags: [MARK] },
        { id: LEFT, tags: [] },
      ]);
    } finally {
      clock.useRealTimers();
    }
  });
});

describe("tasks main-goal set", () => {
  test("marks the task and keeps its other tags", async () => {
    const { service, writes, marked } = fakeService({ "mt#1": ["infra"] });
    const command = createTasksMainGoalSetCommand(noProvider, () => service, marked);
    const result = await command.execute({ taskId: "mt#1", chat: CHAT }, CTX);
    expect(writes).toEqual([{ id: "mt#1", tags: ["infra", MARK] }]);
    expect(result).toMatchObject({ replaced: null, changed: true });
  });

  test("a new mark replaces the chat's old one and says so", async () => {
    const { service, writes, marked } = fakeService({
      "mt#1": [MARK, "infra"],
      "mt#2": [],
      "mt#3": ["main-goal:Other supervisor"],
    });
    const command = createTasksMainGoalSetCommand(noProvider, () => service, marked);
    const result = await command.execute({ taskId: "mt#2", chat: CHAT }, CTX);
    expect(writes).toEqual([
      { id: "mt#2", tags: [MARK] },
      { id: "mt#1", tags: ["infra"] },
    ]);
    expect(result).toMatchObject({
      replaced: "mt#1",
      message: 'mt#2 is now the main goal of "Area supervisor". It was mt#1 before.',
    });
  });

  test("the same mark again writes nothing", async () => {
    const { service, writes, marked } = fakeService({ "mt#1": [MARK] });
    const command = createTasksMainGoalSetCommand(noProvider, () => service, marked);
    expect(await command.execute({ taskId: "mt#1", chat: CHAT }, CTX)).toMatchObject({
      changed: false,
    });
    expect(writes).toEqual([]);
  });

  test("refuses a task that does not exist", async () => {
    const { service, marked } = fakeService({});
    const command = createTasksMainGoalSetCommand(noProvider, () => service, marked);
    await expect(command.execute({ taskId: "mt#9", chat: CHAT }, CTX)).rejects.toThrow(
      "No task mt#9."
    );
  });

  test.each(["DONE", "CLOSED"])(
    "refuses a task that is %s, and leaves the chat's mark where it is",
    async (status) => {
      const { service, writes, marked } = fakeService(
        { "mt#1": [MARK], "mt#2": [] },
        { statuses: { "mt#2": status } }
      );
      const command = createTasksMainGoalSetCommand(noProvider, () => service, marked);
      await expect(command.execute({ taskId: "mt#2", chat: CHAT }, CTX)).rejects.toThrow(
        `mt#2 is ${status}, so it cannot be a main goal. Nothing changed.`
      );
      expect(writes).toEqual([]);
    }
  );

  test("the new mark could not be written: the old one stays, nothing changed", async () => {
    const { service, writes, marked } = fakeService(
      { "mt#1": [MARK], "mt#2": [] },
      { failOn: "mt#2" }
    );
    const command = createTasksMainGoalSetCommand(noProvider, () => service, marked);
    await expect(command.execute({ taskId: "mt#2", chat: CHAT }, CTX)).rejects.toThrow(
      "the write was refused"
    );
    expect(writes).toEqual([]);
  });

  test("the old mark could not be taken off: says that two tasks carry it and how to repair", async () => {
    const { service, writes, marked } = fakeService(
      { "mt#1": [MARK], "mt#2": [] },
      { failOn: "mt#1" }
    );
    const command = createTasksMainGoalSetCommand(noProvider, () => service, marked);
    await expect(command.execute({ taskId: "mt#2", chat: CHAT }, CTX)).rejects.toThrow(
      'mt#2 is now the main goal of "Area supervisor", but the mark could not be taken off mt#1 ' +
        "(the write was refused). Both carry it now. Run the same command again to repair."
    );
    expect(writes).toEqual([{ id: "mt#2", tags: [MARK] }]);
  });

  test("the same command again after that failure takes the old mark off", async () => {
    const { service, writes, marked } = fakeService({ "mt#1": [MARK], "mt#2": [MARK] });
    const command = createTasksMainGoalSetCommand(noProvider, () => service, marked);
    const result = await command.execute({ taskId: "mt#2", chat: CHAT }, CTX);
    expect(writes).toEqual([{ id: "mt#1", tags: [] }]);
    expect(result).toMatchObject({ replaced: "mt#1", changed: true });
  });
});

describe("tasks main-goal clear and list", () => {
  test("clear takes the mark off and leaves the other tags", async () => {
    const { service, writes } = fakeService({ "mt#1": ["infra", MARK] });
    const result = await createTasksMainGoalClearCommand(() => service).execute(
      { taskId: "mt#1" },
      CTX
    );
    expect(writes).toEqual([{ id: "mt#1", tags: ["infra"] }]);
    expect(result).toMatchObject({ chat: CHAT, changed: true });
  });

  test("clear on a task without a mark writes nothing", async () => {
    const { service, writes } = fakeService({ "mt#1": ["infra"] });
    const result = await createTasksMainGoalClearCommand(() => service).execute(
      { taskId: "mt#1" },
      CTX
    );
    expect(result).toMatchObject({ changed: false });
    expect(writes).toEqual([]);
  });

  test("list names each marked task with its chat", async () => {
    const { marked } = fakeService({ "mt#1": [MARK], "mt#2": ["infra"] });
    const result = await createTasksMainGoalListCommand(noProvider, marked).execute({}, CTX);
    expect(result).toMatchObject({ count: 1, goals: [{ taskId: "mt#1", chat: CHAT }] });
  });
});
