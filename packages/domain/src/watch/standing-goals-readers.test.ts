import { describe, expect, test } from "bun:test";
import { decideGoal } from "./standing-goals";
import {
  assembleGoals,
  readGoals,
  type GoalRows,
  type GoalsSources,
  type ResolvedMark,
  type TaskRow,
} from "./standing-goals-readers";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse("2026-12-22T16:00:00Z");
const STRETCH = 5 * MINUTE;
const GOAL = "mt#10";
const STEP = "mt#11";
const CHAT = "Area supervisor";
const CONVERSATION = "conversation-a";
const MARK: ResolvedMark = { taskId: GOAL, chat: CHAT, conversationId: CONVERSATION };

function task(id: string, overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id,
    title: `Task ${id}`,
    status: "TODO",
    kind: "implementation",
    tags: "[]",
    spec: "",
    createdMs: NOW - 48 * HOUR,
    updatedMs: NOW - 48 * HOUR,
    ...overrides,
  };
}

function rows(overrides: Partial<GoalRows> = {}): GoalRows {
  return {
    tasks: [task(GOAL, { status: "IN-PROGRESS" }), task(STEP)],
    children: [{ goal: GOAL, step: STEP }],
    dependencies: [],
    events: [],
    workers: [],
    workspaces: [],
    claims: [],
    asks: [],
    toolCalls: [],
    chatWorkers: [],
    ...overrides,
  };
}

function only(found: GoalRows, nowMs = NOW) {
  const [goal] = assembleGoals([MARK], found, nowMs);
  if (!goal) throw new Error("expected one goal");
  return goal;
}

describe("movement", () => {
  test("a running worker whose task is the step", () => {
    const goal = only(
      rows({
        workers: [
          { task: STEP, startedMs: NOW - HOUR, activeMs: null, endedMs: null, running: true },
        ],
      })
    );
    expect(goal.steps[0]).toMatchObject({ workerRunning: true });
    expect(decideGoal(goal, NOW).state).toBe("moving");
  });

  test("a worker that ended: work was last seen when it ended", () => {
    const ended = NOW - 4 * HOUR;
    const goal = only(
      rows({
        workers: [
          { task: STEP, startedMs: ended - HOUR, activeMs: null, endedMs: ended, running: false },
        ],
      })
    );
    expect(goal.steps[0]).toMatchObject({ workerRunning: false, lastWorkMs: ended });
    expect(decideGoal(goal, NOW)).toMatchObject({ state: "standing-still", sinceMs: ended });
  });

  test("a worker that was resumed a day later: its last tool call counts, not its start and end", () => {
    const active = NOW - 20 * HOUR;
    const goal = only(
      rows({
        workers: [
          {
            task: STEP,
            startedMs: NOW - 23 * HOUR,
            activeMs: active,
            endedMs: NOW - MINUTE,
            running: false,
          },
        ],
      })
    );
    expect(goal.steps[0]?.lastWorkMs).toBe(active);
  });

  test("use of the step's workspace, a started workspace and an opened pull request", () => {
    const used = only(rows({ workspaces: [{ task: STEP, usedMs: NOW - 10 * MINUTE }] }));
    expect(used.steps[0]?.lastWorkMs).toBe(NOW - 10 * MINUTE);

    const opened = NOW - 90 * MINUTE;
    const pullRequest = only(
      rows({
        events: [
          {
            task: STEP,
            kind: "session.started",
            status: null,
            earliestMs: opened - HOUR,
            latestMs: opened - HOUR,
          },
          {
            task: STEP,
            kind: "changeset.created",
            status: null,
            earliestMs: opened,
            latestMs: opened,
          },
        ],
      })
    );
    expect(pullRequest.steps[0]).toMatchObject({ lastWorkMs: opened, pullRequestOpenedMs: opened });
  });
});

describe("signals that are no movement", () => {
  const stoodStill = { state: "standing-still", sinceMs: NOW - 48 * HOUR };

  test("an edit of the step", () => {
    const goal = only(rows({ tasks: [task(GOAL), task(STEP, { updatedMs: NOW - MINUTE })] }));
    expect(goal.steps[0]).toMatchObject({ editedMs: NOW - MINUTE, lastWorkMs: null });
    expect(decideGoal(goal, NOW)).toMatchObject(stoodStill);
  });

  test("a claim on the step", () => {
    const goal = only(rows({ claims: [{ task: STEP, atMs: NOW - MINUTE }] }));
    expect(goal.steps[0]).toMatchObject({ claimedMs: NOW - MINUTE, lastWorkMs: null });
    expect(decideGoal(goal, NOW)).toMatchObject(stoodStill);
  });

  test("a status change that only plans the step", () => {
    const at = NOW - MINUTE;
    const goal = only(
      rows({
        events: [
          {
            task: STEP,
            kind: "task.status_changed",
            status: "PLANNING",
            earliestMs: at,
            latestMs: at,
          },
        ],
      })
    );
    expect(decideGoal(goal, NOW)).toMatchObject(stoodStill);
  });

  test("workers of the chat on other tasks: the chat is busy, the goal does not move", () => {
    const goal = only(
      rows({
        chatWorkers: [
          { conversationId: CONVERSATION, startedMs: NOW - 50 * MINUTE, endedMs: null },
        ],
      })
    );
    expect(goal.busyStretches).toBe(10);
    expect(decideGoal(goal, NOW)).toMatchObject({ ...stoodStill, tellChat: true });
  });

  test("a merge and a workspace of a task that is no step of the goal", () => {
    const at = NOW - MINUTE;
    const goal = only(
      rows({
        tasks: [task(GOAL), task(STEP), task("mt#99")],
        events: [{ task: "mt#99", kind: "pr.merged", status: null, earliestMs: at, latestMs: at }],
        workspaces: [{ task: "mt#99", usedMs: at }],
      })
    );
    expect(goal.lastStepClosedMs).toBeNull();
    expect(decideGoal(goal, NOW)).toMatchObject(stoodStill);
  });
});

describe("steps", () => {
  test("a closed step is no step; its closing is when the goal last moved", () => {
    const merged = NOW - 5 * HOUR;
    const goal = only(
      rows({
        tasks: [task(GOAL), task(STEP, { status: "DONE", updatedMs: NOW - MINUTE })],
        events: [
          { task: STEP, kind: "pr.merged", status: null, earliestMs: merged, latestMs: merged },
        ],
      })
    );
    expect(goal.steps).toEqual([]);
    expect(goal.lastStepClosedMs).toBe(merged);
    expect(decideGoal(goal, NOW)).toMatchObject({
      state: "no-open-child",
      sinceMs: merged,
      overdue: true,
    });
  });

  test("looking back: a step that was closed later is still open", () => {
    const merged = NOW + 2 * HOUR;
    const goal = only(
      rows({
        // The query leaves the later merge out; the task's last change shows it was closed later.
        tasks: [task(GOAL), task(STEP, { status: "DONE", updatedMs: merged })],
        events: [
          { task: STEP, kind: "pr.merged", status: null, earliestMs: merged, latestMs: merged },
        ],
      })
    );
    expect(goal.steps.map((step) => step.id)).toEqual([STEP]);
  });

  test("a step filed after the moment looked at is not there yet", () => {
    const goal = only(rows({ tasks: [task(GOAL), task(STEP, { createdMs: NOW + HOUR })] }));
    expect(goal.steps).toEqual([]);
  });

  test("counts the tasks a step depends on that are still open, and its open asks", () => {
    const goal = only(
      rows({
        tasks: [task(GOAL), task(STEP), task("mt#12", { status: "DONE" }), task("mt#13")],
        dependencies: [
          { step: STEP, on: "mt#12" },
          { step: STEP, on: "mt#13" },
        ],
        asks: [{ task: STEP, id: "ask#7" }],
      })
    );
    expect(goal.steps[0]).toMatchObject({ openDependencies: 1, openAskIds: ["ask#7"] });
  });

  test("every open question below the goal is read, the goal's own too, with when it was filed", () => {
    const goal = only(
      rows({
        asks: [
          { task: GOAL, id: "ask#9", createdMs: NOW - HOUR },
          { task: STEP, id: "ask#7", createdMs: NOW - 2 * HOUR },
        ],
      })
    );
    expect(goal.openAsks).toEqual([
      { id: "ask#9", taskId: GOAL, createdMs: NOW - HOUR },
      { id: "ask#7", taskId: STEP, createdMs: NOW - 2 * HOUR },
    ]);
  });

  test("a goal without an open child that has an open question on itself waits for the answer", () => {
    const goal = only(
      rows({ tasks: [task(GOAL)], children: [], asks: [{ task: GOAL, id: "ask#9" }] })
    );
    expect(decideGoal(goal, NOW)).toMatchObject({ state: "waiting", reason: "ask", steps: [GOAL] });
  });

  test("since when a task is BLOCKED: the status change on record, else its last edit", () => {
    const blocked = task(STEP, { status: "BLOCKED", updatedMs: NOW - HOUR });
    const recorded = only(
      rows({
        tasks: [task(GOAL), blocked],
        events: [
          {
            task: STEP,
            kind: "task.status_changed",
            status: "BLOCKED",
            earliestMs: NOW - 5 * HOUR,
            latestMs: NOW - 2 * HOUR,
          },
        ],
      })
    );
    expect(recorded.steps[0]?.blockedMs).toBe(NOW - 2 * HOUR);
    expect(only(rows({ tasks: [task(GOAL), blocked] })).steps[0]?.blockedMs).toBe(NOW - HOUR);
    expect(only(rows()).steps[0]?.blockedMs).toBeNull();
  });

  test("a goal that is BLOCKED itself carries since when, and its spec for the reason", () => {
    const goal = only(
      rows({
        tasks: [
          task(GOAL, {
            status: "BLOCKED",
            updatedMs: NOW - HOUR,
            spec: "Blocked: no budget yet\n",
          }),
          task(STEP),
        ],
      })
    );
    expect(goal).toMatchObject({ blockedMs: NOW - HOUR, spec: "Blocked: no budget yet\n" });
  });
});

describe("looking back", () => {
  test("a goal that was filed later, or closed before, is no goal at that moment", () => {
    const later = rows({ tasks: [task(GOAL, { createdMs: NOW + HOUR }), task(STEP)] });
    expect(assembleGoals([MARK], later, NOW)).toEqual([]);
    const closed = rows({
      tasks: [task(GOAL, { status: "DONE", updatedMs: NOW - HOUR }), task(STEP)],
    });
    expect(assembleGoals([MARK], closed, NOW)).toEqual([]);
  });
});

describe("the chat", () => {
  test("counts the 5-minute stretches of the last hour with a tool call or a running worker", () => {
    const base = Math.floor(NOW / STRETCH);
    const goal = only(
      rows({
        toolCalls: [
          { conversationId: CONVERSATION, stretch: base - 1 },
          { conversationId: CONVERSATION, stretch: base - 2 },
          { conversationId: "another", stretch: base - 3 },
        ],
        chatWorkers: [
          {
            conversationId: CONVERSATION,
            startedMs: NOW - 31 * MINUTE,
            endedMs: NOW - 19 * MINUTE,
          },
        ],
      })
    );
    expect(goal.busyStretches).toBe(6);
    expect(goal.chatRunning).toBe(true);
  });

  test("a mark whose chat is not running", () => {
    const [goal] = assembleGoals([{ ...MARK, conversationId: null }], rows(), NOW);
    expect(goal).toMatchObject({ chatRunning: false, busyStretches: null });
  });
});

describe("reading", () => {
  const sources = (overrides: Partial<GoalsSources>): GoalsSources => ({
    marks: async () => [{ taskId: GOAL, chat: CHAT }],
    conversations: async () => ({ ok: true, conversations: [] }),
    rows: async () => rows(),
    explained: async () => new Map(),
    ...overrides,
  });

  test("returns the goals", async () => {
    const reading = await readGoals({ nowMs: NOW }, sources({}));
    expect(reading).toMatchObject({
      ok: true,
      value: [{ id: GOAL, chat: CHAT, chatRunning: false }],
    });
  });

  test("a database that does not answer: could not look", async () => {
    const reading = await readGoals(
      { nowMs: NOW },
      sources({
        rows: async () => {
          throw new Error("connection refused");
        },
      })
    );
    expect(reading).toEqual({ ok: false, reason: "the goals and their steps: connection refused" });
  });

  test("an unreadable list of running chats: could not look", async () => {
    const reading = await readGoals(
      { nowMs: NOW },
      sources({ conversations: async () => ({ ok: false, reason: "one entry is not readable" }) })
    );
    expect(reading).toEqual({
      ok: false,
      reason: "the list of running chats: one entry is not readable",
    });
  });

  test("a marked task that is gone: could not look, never one goal fewer", async () => {
    const reading = await readGoals(
      { nowMs: NOW },
      sources({ rows: async () => rows({ tasks: [] }) })
    );
    expect(reading).toEqual({ ok: false, reason: "the goals and their steps: no task mt#10" });
  });

  test("no marked goal is an empty list, not a failure", async () => {
    const reading = await readGoals({ nowMs: NOW }, sources({ marks: async () => [] }));
    expect(reading).toEqual({ ok: true, value: [] });
  });
});
