/** The main goal set for one chat, looked up by a reader that has seconds. All tasks are made up. */
import { describe, expect, test } from "bun:test";

import { chatMainGoal, type ChatMainGoal, type ChatMainGoalSources } from "./chat-main-goal";

const CHAT = "chat-1";
const SHED = {
  id: "mt#1",
  title: "Paint the shed",
  status: "IN-PROGRESS",
  tags: ["main-goal:Garden"],
  chat: "Garden",
};
const LINES = { home: "mt#1", lines: ['D1 2026-12-01: "green, not red"'], more: 2 };
const never = () => new Promise<never>(() => undefined);

const sources = (changes: Partial<ChatMainGoalSources> = {}): ChatMainGoalSources => ({
  chatName: () => Promise.resolve("Garden"),
  markedTasks: () => Promise.resolve([SHED]),
  directionLines: () => Promise.resolve(LINES),
  timeUp: never,
  ...changes,
});

describe("the main goal set for a chat", () => {
  test("is the open task that carries the chat's mark, with the lines of its direction", async () => {
    expect(await chatMainGoal(CHAT, sources())).toEqual({
      kind: "task",
      id: "mt#1",
      title: "Paint the shed",
      status: "IN-PROGRESS",
      lines: LINES.lines,
      more: 2,
    });
  });

  test("asks for the name of this chat and the lines of that task", async () => {
    const asked: string[] = [];

    await chatMainGoal(
      CHAT,
      sources({
        chatName: (chat) => (asked.push(chat), Promise.resolve("Garden")),
        directionLines: (task) => (asked.push(task), Promise.resolve(LINES)),
      })
    );

    expect(asked).toEqual([CHAT, "mt#1"]);
  });

  test.each(["DONE", "CLOSED"])("a task that is %s is no main goal any more", async (status) => {
    const marked = () => Promise.resolve([{ ...SHED, status }]);

    expect(await chatMainGoal(CHAT, sources({ markedTasks: marked }))).toEqual({ kind: "none" });
  });

  test("another chat's mark does not count", async () => {
    const marked = () => Promise.resolve([{ ...SHED, chat: "Kitchen" }]);

    expect(await chatMainGoal(CHAT, sources({ markedTasks: marked }))).toEqual({ kind: "none" });
  });

  test("a second open task with the mark is named, not passed over", async () => {
    const marked = () => Promise.resolve([SHED, { ...SHED, id: "mt#2", title: "Paint the gate" }]);

    expect(await chatMainGoal(CHAT, sources({ markedTasks: marked }))).toMatchObject({
      id: "mt#1",
      also: ["mt#2"],
    });
  });

  test("a direction list that could not be read is passed on as such", async () => {
    const unread = {
      home: "mt#1",
      lines: [],
      more: 0,
      couldNotLook: "no line of it could be read",
    };

    expect(
      await chatMainGoal(CHAT, sources({ directionLines: () => Promise.resolve(unread) }))
    ).toMatchObject({ kind: "task", lines: [], couldNotLook: "no line of it could be read" });
  });
});

describe("a main goal that could not be looked up", () => {
  test("a chat without a name among the running chats", async () => {
    expect(await chatMainGoal(CHAT, sources({ chatName: () => Promise.resolve(null) }))).toEqual({
      kind: "not-looked-up",
      reason: "this chat has no name among the running chats",
    });
  });

  test("a lookup that fails gives its reason, and never throws", async () => {
    const down = () => Promise.reject(new Error("no database"));

    expect(await chatMainGoal(CHAT, sources({ markedTasks: down }))).toEqual({
      kind: "not-looked-up",
      reason: expect.stringContaining("no database"),
    });
  });

  test("a lookup that does not answer in its time is given up", async () => {
    const slow = sources({ markedTasks: never, timeUp: () => Promise.resolve() });

    expect(await chatMainGoal(CHAT, slow)).toEqual({
      kind: "not-looked-up",
      reason: "no answer in the time it had",
    });
  });
});

describe("a task whose direction is late or cannot be read", () => {
  const named: ChatMainGoal = {
    kind: "task",
    id: "mt#1",
    title: "Paint the shed",
    status: "IN-PROGRESS",
    lines: [],
    more: 0,
  };

  test("is named all the same when the time is up before its direction arrives", async () => {
    // The time is up only once the task is found, and its direction never arrives.
    let timeIsUp = (): void => undefined;
    const late = sources({
      directionLines: () => {
        timeIsUp();
        return never();
      },
      timeUp: () =>
        new Promise((resolve) => {
          timeIsUp = resolve;
        }),
    });

    expect(await chatMainGoal(CHAT, late)).toEqual({
      ...named,
      couldNotLook: "no answer in the time it had",
    });
  });

  test("is named all the same when reading its direction fails", async () => {
    const failing = sources({ directionLines: () => Promise.reject(new Error("no graph")) });

    expect(await chatMainGoal(CHAT, failing)).toEqual({
      ...named,
      couldNotLook: expect.stringContaining("no graph"),
    });
  });
});
