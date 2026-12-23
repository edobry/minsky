/**
 * The rows behind the check of main goals (mt#6134): several workers on one step, a step that
 * was closed, reopened and closed again, child tasks that hold steps of their own, and the
 * shape of the queries that fetch those rows. All data is made up.
 */
import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { decideGoal } from "./standing-goals";
import {
  assembleGoals,
  queryGoalRows,
  type EventRow,
  type GoalRows,
  type ResolvedMark,
  type TaskRow,
} from "./standing-goals-readers";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-22T16:00:00Z");
const GOAL = "mt#10";
const STEP = "mt#11";
const MARK: ResolvedMark = { taskId: GOAL, chat: "Area supervisor", conversationId: "chat-a" };

function task(id: string, overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id,
    title: `Task ${id}`,
    status: "TODO",
    kind: "implementation",
    tags: "[]",
    spec: "",
    createdMs: NOW - 30 * DAY,
    updatedMs: NOW - 30 * DAY,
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

/** One status change of a task, as one row. */
function status(id: string, to: string, atMs: number): EventRow {
  return { task: id, kind: "task.status_changed", status: to, earliestMs: atMs, latestMs: atMs };
}

describe("several workers on one step", () => {
  test("an older worker with tool calls does not hide a newer worker without any", () => {
    const goal = only(
      rows({
        workers: [
          {
            task: STEP,
            startedMs: NOW - 7 * HOUR,
            activeMs: NOW - 6 * HOUR,
            endedMs: NOW - 6 * HOUR,
            running: false,
          },
          {
            task: STEP,
            startedMs: NOW - 2 * HOUR,
            activeMs: null,
            endedMs: NOW - 10 * MINUTE,
            running: false,
          },
        ],
      })
    );
    expect(goal.steps[0]?.lastWorkMs).toBe(NOW - 10 * MINUTE);
    expect(decideGoal(goal, NOW).state).toBe("moving");
  });
});

describe("a worker of the chat without an end notice", () => {
  // More than half of the worker rows never get an end notice, so such a row is weak evidence.
  test("started six hours ago: it does not make the chat busy now", () => {
    const goal = only(
      rows({
        chatWorkers: [{ conversationId: "chat-a", startedMs: NOW - 6 * HOUR, endedMs: null }],
      })
    );
    expect(goal.busyStretches).toBe(0);
  });

  test("started half an hour ago: the chat is busy since then", () => {
    const goal = only(
      rows({
        chatWorkers: [{ conversationId: "chat-a", startedMs: NOW - 30 * MINUTE, endedMs: null }],
      })
    );
    expect(goal.busyStretches).toBe(6);
  });

  test("started ninety minutes ago: busy for its first hour only", () => {
    const goal = only(
      rows({
        chatWorkers: [{ conversationId: "chat-a", startedMs: NOW - 90 * MINUTE, endedMs: null }],
      })
    );
    expect(goal.busyStretches).toBe(6);
  });
});

describe("a step that was closed, reopened and closed again", () => {
  const closedStep = task(STEP, { status: "DONE", updatedMs: NOW - 5 * MINUTE });
  const history = [
    status(STEP, "CLOSED", NOW - 7 * DAY),
    status(STEP, "TODO", NOW - 6 * DAY),
    status(STEP, "IN-PROGRESS", NOW - 2 * HOUR),
    status(STEP, "DONE", NOW - 5 * MINUTE),
  ];
  const found = rows({
    tasks: [task(GOAL, { status: "IN-PROGRESS" }), closedStep],
    events: history,
  });

  test("counts as closed when it was last closed, not when it was first closed", () => {
    const goal = only(found);
    expect(goal.steps).toEqual([]);
    expect(goal.lastStepClosedMs).toBe(NOW - 5 * MINUTE);
    expect(decideGoal(goal, NOW)).toMatchObject({ state: "no-open-child", overdue: false });
  });

  test("looking back into the time it was open again: it is a step", () => {
    const then = NOW - DAY;
    expect(only(found, then).steps.map((step) => step.id)).toEqual([STEP]);
  });

  test("looking back into the time it was closed the first time: it is no step", () => {
    const then = NOW - 6 * DAY - 12 * HOUR;
    const goal = only(found, then);
    expect(goal.steps).toEqual([]);
    expect(goal.lastStepClosedMs).toBe(NOW - 7 * DAY);
  });

  test("closed three times with the same status: the last closing that holds", () => {
    const goal = only(
      rows({
        tasks: [task(GOAL, { status: "IN-PROGRESS" }), task(STEP, { status: "CLOSED" })],
        events: [
          status(STEP, "CLOSED", NOW - 7 * DAY),
          status(STEP, "TODO", NOW - 6 * DAY),
          status(STEP, "CLOSED", NOW - 3 * DAY),
          status(STEP, "TODO", NOW - 2 * DAY),
          status(STEP, "CLOSED", NOW - 5 * MINUTE),
        ],
      })
    );
    expect(goal.lastStepClosedMs).toBe(NOW - 5 * MINUTE);
  });

  test("done and then closed, never reopened: closed since it was done", () => {
    const goal = only(
      rows({
        tasks: [task(GOAL, { status: "IN-PROGRESS" }), task(STEP, { status: "CLOSED" })],
        events: [status(STEP, "DONE", NOW - 4 * HOUR), status(STEP, "CLOSED", NOW - HOUR)],
      })
    );
    expect(goal.lastStepClosedMs).toBe(NOW - 4 * HOUR);
  });

  test("a merge and no status change: closed since the merge", () => {
    const merged = NOW - 2 * HOUR;
    const goal = only(
      rows({
        tasks: [task(GOAL, { status: "IN-PROGRESS" }), task(STEP, { status: "DONE" })],
        events: [
          { task: STEP, kind: "pr.merged", status: null, earliestMs: merged, latestMs: merged },
        ],
      })
    );
    expect(goal.lastStepClosedMs).toBe(merged);
  });
});

describe("a child task that holds steps of its own", () => {
  const PACKAGE = "mt#20";
  const LEAF = "mt#21";
  const nested = (overrides: Partial<GoalRows> = {}): GoalRows =>
    rows({
      tasks: [
        task(GOAL, { status: "IN-PROGRESS" }),
        task(PACKAGE, { kind: "umbrella" }),
        task(LEAF),
      ],
      children: [
        { goal: GOAL, step: PACKAGE },
        { goal: PACKAGE, step: LEAF },
      ],
      ...overrides,
    });

  test("an umbrella is no step that could start; its open child is", () => {
    const goal = only(nested());
    expect(goal.steps.map((step) => step.id)).toEqual([LEAF]);
    expect(decideGoal(goal, NOW)).toMatchObject({ state: "standing-still", steps: [LEAF] });
  });

  test("a worker on the umbrella's child moves the goal", () => {
    const goal = only(
      nested({
        workers: [
          { task: LEAF, startedMs: NOW - HOUR, activeMs: null, endedMs: null, running: true },
        ],
      })
    );
    expect(decideGoal(goal, NOW)).toMatchObject({ state: "moving", by: [LEAF] });
  });

  test("an umbrella without an open child is left out: the goal has no open step", () => {
    const goal = only(
      nested({
        tasks: [
          task(GOAL, { status: "IN-PROGRESS" }),
          task(PACKAGE, { kind: "umbrella" }),
          task(LEAF, { status: "DONE", updatedMs: NOW - 4 * HOUR }),
        ],
      })
    );
    expect(goal.steps).toEqual([]);
    expect(goal.lastStepClosedMs).toBe(NOW - 4 * HOUR);
    expect(decideGoal(goal, NOW).state).toBe("no-open-child");
  });

  test("a plain task with an open child is no step either; work on it counts for the goal", () => {
    const goal = only(
      nested({
        tasks: [task(GOAL, { status: "IN-PROGRESS" }), task(PACKAGE), task(LEAF)],
        workspaces: [{ task: PACKAGE, usedMs: NOW - 20 * MINUTE }],
      })
    );
    expect(goal.steps.map((step) => step.id)).toEqual([LEAF]);
    expect(goal.lastWorkMs).toBe(NOW - 20 * MINUTE);
    expect(decideGoal(goal, NOW).state).toBe("moving");
  });

  test("parent links in a circle end", () => {
    const goal = only(
      nested({
        children: [
          { goal: GOAL, step: PACKAGE },
          { goal: PACKAGE, step: LEAF },
          { goal: LEAF, step: PACKAGE },
        ],
      })
    );
    expect(goal.steps).toEqual([]);
  });
});

describe("the queries", () => {
  /** A database that records each query and answers the workers and events queries. */
  function fakeDatabase(answers: { workers?: unknown[]; events?: unknown[] }) {
    const dialect = new PgDialect();
    const texts: string[] = [];
    const tx = {
      execute: async (query: SQL) => {
        const text = dialect.sqlToQuery(query).sql.replace(/\s+/g, " ");
        texts.push(text);
        if (text.includes("from subagent_invocations w")) return answers.workers ?? [];
        if (text.includes("from system_events")) return answers.events ?? [];
        return [];
      },
    };
    const db = {
      transaction: async <T>(work: (inner: typeof tx) => Promise<T>) => work(tx),
    } as unknown as PostgresJsDatabase;
    return { db, texts };
  }
  const find = (texts: string[], part: string): string => {
    const text = texts.find((entry) => entry.includes(part));
    if (!text) throw new Error(`no query with ${part}`);
    return text;
  };

  test("ten queries in a transaction that cannot write, whatever the number of goals", async () => {
    const one = fakeDatabase({});
    await queryGoalRows(one.db, [GOAL], ["chat-a"], NOW);
    const many = fakeDatabase({});
    await queryGoalRows(many.db, [GOAL, "mt#30", "mt#40", "mt#50"], ["chat-a", "chat-b"], NOW);
    expect(one.texts[0]).toBe("set transaction read only");
    expect(
      one.texts.filter((text) => text.startsWith("select") || text.startsWith(" select"))
    ).toHaveLength(10);
    expect(many.texts).toHaveLength(one.texts.length);
  });

  test("workers come one row per worker, so each keeps its own last sign of work", async () => {
    const { db, texts } = fakeDatabase({
      workers: [
        { task: STEP, started: NOW - 7 * HOUR, active: NOW - 6 * HOUR, ended: NOW - 6 * HOUR },
        { task: STEP, started: NOW - 2 * HOUR, active: null, ended: NOW - 10 * MINUTE },
      ],
    });
    const found = await queryGoalRows(db, [GOAL], [], NOW);
    expect(find(texts, "from subagent_invocations w")).toContain("group by w.id");
    expect(found.workers).toEqual([
      {
        task: STEP,
        startedMs: NOW - 7 * HOUR,
        activeMs: NOW - 6 * HOUR,
        endedMs: NOW - 6 * HOUR,
        running: false,
      },
      {
        task: STEP,
        startedMs: NOW - 2 * HOUR,
        activeMs: null,
        endedMs: NOW - 10 * MINUTE,
        running: false,
      },
    ]);
  });

  test("status changes and merges come one row per event; starts of work stay grouped", async () => {
    const { db, texts } = fakeDatabase({});
    await queryGoalRows(db, [GOAL], [], NOW);
    expect(find(texts, "from system_events")).toContain(
      "case when event_type::text in ('task.status_changed', 'pr.merged') then id end"
    );
  });

  test("the steps are the child tasks at every depth", async () => {
    const { db, texts } = fakeDatabase({});
    await queryGoalRows(db, [GOAL], [], NOW);
    expect(find(texts, "from tasks t")).toContain("with recursive");
  });
});
