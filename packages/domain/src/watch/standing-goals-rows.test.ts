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
  goalsToRead,
  queryGoalRows,
  queryMarkedTasks,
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

describe("a task between the goal and its steps that waits", () => {
  const PACKAGE = "mt#20";
  const LEAF = "mt#21";
  const OTHER = "mt#99";
  const held = (between: Partial<TaskRow>, overrides: Partial<GoalRows> = {}): GoalRows =>
    rows({
      tasks: [
        task(GOAL, { status: "IN-PROGRESS" }),
        task(PACKAGE, { kind: "umbrella", ...between }),
        task(LEAF),
        task(OTHER),
      ],
      children: [
        { goal: GOAL, step: PACKAGE },
        { goal: PACKAGE, step: LEAF },
      ],
      ...overrides,
    });

  test("it is blocked: its child waits, the goal does not stand still", () => {
    const goal = only(held({ status: "BLOCKED" }));
    expect(decideGoal(goal, NOW)).toMatchObject({
      state: "waiting",
      reason: "blocked",
      steps: [LEAF],
    });
  });

  test("it waits for another task that is open", () => {
    const goal = only(held({}, { dependencies: [{ step: PACKAGE, on: OTHER }] }));
    expect(decideGoal(goal, NOW)).toMatchObject({ state: "waiting", reason: "blocked" });
  });

  test("an ask about it is open", () => {
    const goal = only(held({}, { asks: [{ task: PACKAGE, id: "ask#7" }] }));
    expect(decideGoal(goal, NOW)).toMatchObject({ state: "waiting", reason: "ask" });
  });

  test("it is filed for later, by its title or its spec", () => {
    expect(decideGoal(only(held({ title: "After the move: tidy up" })), NOW)).toMatchObject({
      state: "waiting",
      reason: "blocked",
    });
    expect(decideGoal(only(held({ spec: "Do not start before the move." })), NOW)).toMatchObject({
      state: "waiting",
      reason: "blocked",
    });
  });

  test("its chat said what it waits for", () => {
    const goal = only(held({}));
    const said = { ...goal, explained: new Map([[PACKAGE, NOW - HOUR]]) };
    expect(decideGoal(said, NOW)).toMatchObject({ state: "waiting", reason: "stated" });
  });

  test("a worker on its child still moves the goal", () => {
    const goal = only(
      held(
        { status: "BLOCKED" },
        {
          workers: [
            { task: LEAF, startedMs: NOW - HOUR, activeMs: null, endedMs: null, running: true },
          ],
        }
      )
    );
    expect(decideGoal(goal, NOW).state).toBe("moving");
  });

  test("nothing above it waits: its child could start", () => {
    expect(decideGoal(only(held({})), NOW)).toMatchObject({
      state: "standing-still",
      steps: [LEAF],
    });
  });
});

describe("a goal with too many tasks below it", () => {
  test("the smallest goals are read together; the one that does not fit is named", () => {
    const sizes = [
      { goal: "mt#1", tasks: 40 },
      { goal: "mt#2", tasks: 900 },
      { goal: "mt#3", tasks: 60 },
    ];
    expect(goalsToRead(["mt#1", "mt#2", "mt#3", "mt#4"], sizes, 250)).toEqual({
      read: ["mt#4", "mt#1", "mt#3"],
      tooLarge: [{ goal: "mt#2", tasks: 900 }],
    });
  });

  test("only that goal reads as could not look; the other goal is judged", () => {
    const BIG = "mt#50";
    const found = rows({
      tasks: [task(GOAL, { status: "IN-PROGRESS" }), task(STEP)],
      tooLarge: [{ goal: BIG, tasks: 900 }],
    });
    const goals = assembleGoals(
      [MARK, { taskId: BIG, chat: "Other supervisor", conversationId: null }],
      found,
      NOW
    );
    expect(goals.map((goal) => decideGoal(goal, NOW).state)).toEqual([
      "standing-still",
      "could-not-look",
    ]);
    const [, big] = goals;
    if (!big) throw new Error("expected two goals");
    expect(decideGoal(big, NOW)).toMatchObject({
      reason: "900 tasks below it, too many to read in one look",
      tellChat: false,
    });
  });
});

/** How the query for the workers begins. */
const WORKERS_QUERY = "from subagent_invocations w";
const EVENTS_QUERY = "from system_events";

describe("the queries", () => {
  /** A database that records each query and answers the workers and events queries. */
  function fakeDatabase(answers: { workers?: unknown[]; events?: unknown[] }) {
    const dialect = new PgDialect();
    const texts: string[] = [];
    const tx = {
      execute: async (query: SQL) => {
        const text = dialect.sqlToQuery(query).sql.replace(/\s+/g, " ");
        texts.push(text);
        if (text.includes(WORKERS_QUERY)) return answers.workers ?? [];
        if (text.includes(EVENTS_QUERY)) return answers.events ?? [];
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

  test("eleven queries in a transaction that cannot write, whatever the number of goals", async () => {
    const one = fakeDatabase({});
    await queryGoalRows(one.db, [GOAL], ["chat-a"], NOW);
    const many = fakeDatabase({});
    await queryGoalRows(many.db, [GOAL, "mt#30", "mt#40", "mt#50"], ["chat-a", "chat-b"], NOW);
    expect(one.texts[0]).toBe("set transaction read only");
    expect(
      one.texts.filter((text) => text.startsWith("select") || text.startsWith(" select"))
    ).toHaveLength(11);
    expect(many.texts).toHaveLength(one.texts.length);
  });

  test("a worker that names no task counts for the step whose workspace it was given", async () => {
    const { db, texts } = fakeDatabase({
      workers: [{ task: STEP, started: NOW - 20 * MINUTE, active: NOW - 5 * MINUTE, ended: null }],
    });
    const found = await queryGoalRows(db, [GOAL], [], NOW);
    const text = find(texts, WORKERS_QUERY);
    expect(text).toContain("case when w.task_id like '%#%' then w.task_id else s.task_id end");
    expect(text).toContain(
      "left join sessions s on s.session = w.subagent_session_id and w.task_id not like '%#%'"
    );
    expect(text).toContain("group by w.id, s.task_id");
    expect(found.workers[0]?.task).toBe(STEP);
  });

  test("workers come one row per worker, so each keeps its own last sign of work", async () => {
    const { db, texts } = fakeDatabase({
      workers: [
        { task: STEP, started: NOW - 7 * HOUR, active: NOW - 6 * HOUR, ended: NOW - 6 * HOUR },
        { task: STEP, started: NOW - 2 * HOUR, active: null, ended: NOW - 10 * MINUTE },
      ],
    });
    const found = await queryGoalRows(db, [GOAL], [], NOW);
    expect(find(texts, WORKERS_QUERY)).toContain("group by w.id");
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

  test("closings come one row per event; reopenings and starts of work stay grouped", async () => {
    const { db, texts } = fakeDatabase({});
    await queryGoalRows(db, [GOAL], [], NOW);
    const text = find(texts, EVENTS_QUERY);
    // A closing comes one row each; the status changes that reopen come as one row per task.
    expect(text).toContain("then 'OPEN'");
    expect(text).toContain("then id end");
  });

  test("a change to BLOCKED keeps a row of its own, and a question comes with when it was filed", async () => {
    const { db, texts } = fakeDatabase({});
    await queryGoalRows(db, [GOAL], [], NOW);
    // Grouped under 'OPEN' with the other reopenings, the moment of the block could not be read.
    expect(find(texts, EVENTS_QUERY)).toContain("= 'BLOCKED' then 'BLOCKED'");
    expect(find(texts, "from asks")).toContain("as created");
  });

  test("the steps are the child tasks at every depth", async () => {
    const { db, texts } = fakeDatabase({});
    await queryGoalRows(db, [GOAL], [], NOW);
    expect(find(texts, "from tasks t")).toContain("with recursive");
  });
});

describe("a task below a goal whose row is missing", () => {
  test("the goal reads as could not look, not as a goal with one step fewer", () => {
    const goal = only(
      rows({
        children: [
          { goal: GOAL, step: STEP },
          { goal: GOAL, step: "mt#77" },
        ],
      })
    );
    expect(decideGoal(goal, NOW)).toMatchObject({
      state: "could-not-look",
      reason: "mt#77 is below it, but its task could not be read",
    });
  });
});

describe("what a row cannot say", () => {
  const fake = (answer: (text: string) => unknown[]) => {
    const dialect = new PgDialect();
    const texts: string[] = [];
    const tx = {
      execute: async (query: SQL) => {
        const text = dialect.sqlToQuery(query).sql.replace(/\s+/g, " ");
        texts.push(text);
        return answer(text);
      },
    };
    const db = {
      transaction: async <T>(work: (inner: typeof tx) => Promise<T>) => work(tx),
      execute: tx.execute,
    } as unknown as PostgresJsDatabase;
    return { db, texts };
  };

  test("a time that cannot be read fails the look; it is not a use that never happened", async () => {
    const { db } = fake((text) =>
      text.includes("from sessions") ? [{ task: STEP, used: "the day before yesterday" }] : []
    );
    await expect(queryGoalRows(db, [GOAL], [], NOW)).rejects.toThrow(
      'not a time: "the day before yesterday"'
    );
  });

  test("the spec of a task is left out only if it was closed at the time of the look", async () => {
    const { db, texts } = fake(() => []);
    await queryGoalRows(db, [GOAL], [], NOW);
    const text = texts.find((entry) => entry.includes("from tasks t"));
    expect(text).toContain("and t.updated_at <= to_timestamp(");
  });

  test("the latest use of a workspace is the latest time, not the last text", async () => {
    const { db, texts } = fake(() => []);
    await queryGoalRows(db, [GOAL], [], NOW);
    expect(texts.find((entry) => entry.includes("from sessions"))).toContain(
      "max(last_activity_at::timestamptz)"
    );
  });

  test("tags of a marked task that are no list fail the read; the mark does not vanish", async () => {
    const { db } = fake(() => [
      { id: "mt#1", title: "Task", status: "TODO", tags: '["main-goal:Area supervisor"' },
    ]);
    await expect(queryMarkedTasks(db)).rejects.toThrow("the tags of mt#1 are not a list");
  });
});

describe("the queries leave out what is too large", () => {
  test("a goal over the limit is not in the queries for rows, and is named", async () => {
    const dialect = new PgDialect();
    const seen: Array<{ text: string; params: unknown[] }> = [];
    const tx = {
      execute: async (query: SQL) => {
        const built = dialect.sqlToQuery(query);
        seen.push({ text: built.sql.replace(/\s+/g, " "), params: built.params });
        if (built.sql.includes("count(*)"))
          return [
            { goal: "mt#10", tasks: 12 },
            { goal: "mt#50", tasks: 5000 },
          ];
        return [];
      },
    };
    const db = {
      transaction: async <T>(work: (inner: typeof tx) => Promise<T>) => work(tx),
    } as unknown as PostgresJsDatabase;
    const found = await queryGoalRows(db, ["mt#10", "mt#50"], [], NOW);
    expect(found.tooLarge).toEqual([{ goal: "mt#50", tasks: 5000 }]);
    const tasksQuery = seen.find((entry) => entry.text.includes("from tasks t"));
    expect(tasksQuery?.params).toContain("mt#10");
    expect(tasksQuery?.params).not.toContain("mt#50");
  });
});
