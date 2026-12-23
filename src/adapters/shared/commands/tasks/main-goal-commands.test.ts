import { describe, expect, test } from "bun:test";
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
