import { describe, expect, test } from "bun:test";
import {
  decideGoal,
  decideGoals,
  mainGoalChat,
  moveMainGoal,
  type GoalReading,
  type StepReading,
} from "./standing-goals";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-22T08:00:00Z");
const CHAT = "Area supervisor";

function step(overrides: Partial<StepReading> = {}): StepReading {
  return {
    id: "mt#11",
    title: "A step",
    status: "TODO",
    kind: "implementation",
    tags: "[]",
    spec: "",
    openDependencies: 0,
    openAskIds: [],
    workerRunning: false,
    lastWorkMs: null,
    pullRequestOpenedMs: null,
    editedMs: null,
    claimedMs: null,
    ...overrides,
  };
}

function goal(overrides: Partial<GoalReading> = {}): GoalReading {
  return {
    id: "mt#10",
    title: "A goal",
    status: "IN-PROGRESS",
    chat: CHAT,
    createdMs: START - 24 * HOUR,
    steps: [],
    workerRunning: false,
    lastWorkMs: START,
    lastStepClosedMs: null,
    chatRunning: true,
    busyStretches: 12,
    explained: new Map(),
    ...overrides,
  };
}

describe("a day in the shape of 2026-12-22", () => {
  test("a goal without an open child task stands still from the third hour on, while its chat is busy", () => {
    const reading = goal();
    const after = (hours: number) => decideGoal(reading, START + hours * HOUR);
    expect(after(1)).toMatchObject({ state: "no-open-child", sinceMs: START, overdue: false });
    expect(after(2)).toMatchObject({ state: "no-open-child", overdue: false, tellChat: false });
    expect(after(3)).toMatchObject({ state: "no-open-child", overdue: true, tellChat: true });
  });

  test("a goal with a worker on one child moves, whatever the other children do", () => {
    const reading = goal({
      steps: [step({ id: "mt#11", workerRunning: true }), step({ id: "mt#12" })],
    });
    expect(decideGoal(reading, START + 9 * HOUR)).toMatchObject({ state: "moving", by: ["mt#11"] });
  });

  test("a goal whose only step waits for an ask is waiting, and nobody tells the chat", () => {
    const reading = goal({ steps: [step({ openAskIds: ["ask#7"] })] });
    expect(decideGoal(reading, START + 9 * HOUR)).toMatchObject({
      state: "waiting",
      reason: "ask",
      steps: ["mt#11"],
      tellChat: false,
    });
  });

  test("a goal without an open child that waits for a question on itself is waiting", () => {
    const reading = goal({ openAsks: [{ id: "ask#9", taskId: "mt#10", createdMs: START }] });
    expect(decideGoal(reading, START + 9 * HOUR)).toMatchObject({
      state: "waiting",
      reason: "ask",
      steps: ["mt#10"],
      tellChat: false,
    });
  });

  test("a goal that waits says since when it has not moved", () => {
    const reading = goal({ steps: [step({ status: "BLOCKED", lastWorkMs: START + HOUR })] });
    expect(decideGoal(reading, START + 9 * HOUR)).toMatchObject({
      state: "waiting",
      reason: "blocked",
      sinceMs: START + HOUR,
    });
  });

  test("open steps that could start, none with a worker: standing still, the steps by name", () => {
    const reading = goal({
      steps: [step({ id: "mt#11" }), step({ id: "mt#12", openDependencies: 1 })],
    });
    expect(decideGoal(reading, START + 4 * HOUR)).toMatchObject({
      state: "standing-still",
      sinceMs: START,
      steps: ["mt#11"],
      overdue: true,
      tellChat: true,
    });
  });
});

describe("the clock", () => {
  test("a new worker on a child restarts it", () => {
    const stood = goal({ steps: [step()] });
    expect(decideGoal(stood, START + 5 * HOUR)).toMatchObject({
      state: "standing-still",
      overdue: true,
    });

    const working = goal({ steps: [step({ workerRunning: true, lastWorkMs: START + 5 * HOUR })] });
    expect(decideGoal(working, START + 5 * HOUR + 10 * MINUTE).state).toBe("moving");

    const ended = START + 6 * HOUR;
    const after = goal({ steps: [step({ lastWorkMs: ended })] });
    expect(decideGoal(after, ended + 2 * HOUR)).toMatchObject({
      state: "standing-still",
      sinceMs: ended,
      overdue: false,
    });
    expect(decideGoal(after, ended + 3 * HOUR)).toMatchObject({ sinceMs: ended, overdue: true });
  });

  test("an opened pull request counts as movement for two hours, then no longer", () => {
    const opened = START + HOUR;
    const reading = goal({ steps: [step({ lastWorkMs: opened, pullRequestOpenedMs: opened })] });
    expect(decideGoal(reading, opened + 90 * MINUTE).state).toBe("moving");
    expect(decideGoal(reading, opened + 150 * MINUTE).state).toBe("standing-still");
  });

  test("a closed step counts from the moment it closed", () => {
    const reading = goal({ lastStepClosedMs: START + 2 * HOUR });
    expect(decideGoal(reading, START + 4 * HOUR)).toMatchObject({
      state: "no-open-child",
      sinceMs: START + 2 * HOUR,
      overdue: false,
    });
  });
});

describe("signals that are no movement", () => {
  const at = START + 5 * HOUR;
  const justNow = at - MINUTE;

  test("an edit of the step", () => {
    const reading = goal({ steps: [step({ editedMs: justNow })] });
    expect(decideGoal(reading, at)).toMatchObject({ state: "standing-still", sinceMs: START });
  });

  test("a claim on the step", () => {
    const reading = goal({ steps: [step({ claimedMs: justNow })] });
    expect(decideGoal(reading, at)).toMatchObject({ state: "standing-still", sinceMs: START });
  });

  test("a busy chat: its workers and merges elsewhere", () => {
    const reading = goal({ steps: [step()], busyStretches: 12 });
    expect(decideGoal(reading, at)).toMatchObject({ state: "standing-still", tellChat: true });
  });
});

describe("who is told", () => {
  const at = START + 5 * HOUR;

  test("an idle chat is not told: the watch for idle chats owns it", () => {
    expect(decideGoal(goal({ steps: [step()], busyStretches: 1 }), at)).toMatchObject({
      overdue: true,
      tellChat: false,
    });
  });

  test("a chat that is not running cannot be told", () => {
    const reading = goal({ steps: [step()], chatRunning: false, busyStretches: null });
    expect(decideGoal(reading, at)).toMatchObject({ overdue: true, tellChat: false });
  });

  test("a step the chat said something waits for is waiting for twelve hours", () => {
    const said = START + HOUR;
    const reading = goal({ steps: [step()], explained: new Map([["mt#11", said]]) });
    expect(decideGoal(reading, said + 11 * HOUR)).toMatchObject({
      state: "waiting",
      reason: "stated",
    });
    expect(decideGoal(reading, said + 13 * HOUR).state).toBe("standing-still");
  });

  test("a step filed for later, or blocked, is not named", () => {
    const reading = goal({
      steps: [
        step({ id: "mt#11", title: "After the move: tidy up" }),
        step({ id: "mt#12", status: "BLOCKED" }),
        step({ id: "mt#13", spec: "Backlog. Do not start before the pilot." }),
      ],
    });
    expect(decideGoal(reading, at)).toMatchObject({ state: "waiting", reason: "blocked" });
  });
});

describe("a look at all goals", () => {
  test("a reading that failed is 'could not look', never 'all fine'", () => {
    const look = decideGoals({ ok: false, reason: "the database: connection refused" }, START);
    expect(look).toEqual({ state: "could-not-look", reason: "the database: connection refused" });
  });

  test("returns one verdict per goal", () => {
    const look = decideGoals(
      { ok: true, value: [goal(), goal({ id: "mt#20", steps: [step({ workerRunning: true })] })] },
      START + 4 * HOUR
    );
    if (look.state !== "looked") throw new Error("expected a look");
    expect(look.goals.map(({ goal: g, verdict }) => [g.id, verdict.state])).toEqual([
      ["mt#10", "no-open-child"],
      ["mt#20", "moving"],
    ]);
  });
});

describe("the mark", () => {
  test("is a tag that names the chat", () => {
    expect(mainGoalChat(["process", "main-goal:Area supervisor"])).toBe(CHAT);
    expect(mainGoalChat(["process"])).toBeNull();
  });

  test("moves: the chat's earlier goal loses it, other tags and other chats' marks stay", () => {
    const tasks = [
      { id: "mt#10", tags: ["process", `main-goal:${CHAT}`] },
      { id: "mt#20", tags: ["main-goal:Other supervisor"] },
      { id: "mt#30", tags: ["infra"] },
    ];
    expect(moveMainGoal(tasks, "mt#30", CHAT)).toEqual({
      replaced: "mt#10",
      changes: [
        { id: "mt#10", tags: ["process"] },
        { id: "mt#30", tags: ["infra", `main-goal:${CHAT}`] },
      ],
    });
  });

  test("setting the same mark again changes nothing", () => {
    const tasks = [{ id: "mt#10", tags: [`main-goal:${CHAT}`] }];
    expect(moveMainGoal(tasks, "mt#10", CHAT)).toEqual({ replaced: null, changes: [] });
  });

  test("a task that carries another chat's mark gets the new chat's instead", () => {
    const tasks = [{ id: "mt#10", tags: ["main-goal:Other supervisor"] }];
    expect(moveMainGoal(tasks, "mt#10", CHAT).changes).toEqual([
      { id: "mt#10", tags: [`main-goal:${CHAT}`] },
    ]);
  });
});
