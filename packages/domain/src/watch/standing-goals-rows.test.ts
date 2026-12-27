/**
 * The rows behind the check of main goals (mt#6134): several workers on one step, a step that
 * was closed, reopened and closed again, child tasks that hold steps of their own, and the
 * shape of the queries that fetch those rows. All data is made up.
 */
import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { MAX_ROWS } from "./hourly-watch-readers";
import { decideGoal } from "./standing-goals";
import {
  assembleGoals,
  goalsToRead,
  queryGoalQuestions,
  queryGoalRows,
  queryMarkedTasks,
  TASKS_PER_LOOK,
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
/** How the statement begins that walks the tree below the goals, and the one for what a step needs. */
const LINKS_QUERY = "to_task_id as goal, from_task_id as step";
const NEEDS_QUERY = "to_task_id as needs";
const WORKSPACES_QUERY = "from sessions";

describe("the queries read by the ids of the goals' tasks, whatever the history holds", () => {
  /** With the blank: the statement for the workers of the chats has no name for the table. */
  const WORKER_ROWS = `${WORKERS_QUERY} `;
  /** The table of the links between tasks. Only the walk and the statement for needs read it. */
  const LINKS_TABLE = "task_relationships";
  const ASKS = "from asks";
  const DEEPER = "mt#12";
  const NEEDED = "mt#90";
  const OLDEST_WORKSPACE = NOW - 9 * DAY;
  const WORKSPACES = [
    { workspace: "ws-1", task: STEP, created: NOW - 2 * DAY, used: NOW - HOUR },
    { workspace: "ws-2", task: DEEPER, created: OLDEST_WORKSPACE, used: null },
  ];
  const LINKS = [
    { goal: GOAL, step: STEP },
    { goal: STEP, step: DEEPER },
  ];
  interface Statement {
    text: string;
    params: unknown[];
  }

  /** A goal with a step, a step below that one, and a task the lower step needs. */
  function fakeTree(
    answers: {
      workspaces?: unknown[];
      links?: unknown[];
      workers?: unknown[];
      members?: unknown[];
      asks?: unknown[];
    } = {}
  ) {
    const dialect = new PgDialect();
    const seen: Statement[] = [];
    const tx = {
      execute: async (query: SQL) => {
        const built = dialect.sqlToQuery(query);
        const text = built.sql.replace(/\s+/g, " ");
        seen.push({ text, params: built.params });
        if (text.includes(ASKS)) return answers.asks ?? [];
        if (answers.members && text.includes("with recursive")) return answers.members;
        if (text.includes(LINKS_QUERY)) return answers.links ?? LINKS;
        if (text.includes(NEEDS_QUERY)) return [{ step: DEEPER, needs: NEEDED }];
        if (text.includes(WORKSPACES_QUERY)) return answers.workspaces ?? WORKSPACES;
        if (text.includes(WORKERS_QUERY)) return answers.workers ?? [];
        return [];
      },
    };
    const db = {
      transaction: async <T>(work: (inner: typeof tx) => Promise<T>) => work(tx),
    } as unknown as PostgresJsDatabase;
    return { db, seen };
  }
  const single = (seen: Statement[], part: string): Statement => {
    const found = seen.filter((entry) => entry.text.includes(part));
    if (found.length !== 1) throw new Error(`${found.length} statements with ${part}`);
    return found[0] as Statement;
  };
  /** The task ids a statement was given as values. */
  const taskIds = (statement: Statement): string[] =>
    [
      ...new Set(
        statement.params.filter(
          (value): value is string => typeof value === "string" && value.startsWith("mt#")
        )
      ),
    ].sort();
  const walks = (seen: Statement[]): Statement[] =>
    seen.filter((entry) => entry.text.includes("with recursive"));

  test("only the hourly read retains a closed question as evidence of a wait", async () => {
    const at = NOW - MINUTE;
    const full = fakeTree({ asks: [{ task: STEP, id: null, created: at }] });
    const home = fakeTree({ members: [{ goal: GOAL, tasks: [GOAL, STEP] }] });

    const hourly = await queryGoalRows(full.db, [GOAL], [], NOW);
    const refreshed = await queryGoalQuestions(home.db, [GOAL], NOW);

    expect(hourly.asks).toContainEqual({ task: STEP, id: "", closed: true, createdMs: at });
    expect(single(full.seen, ASKS).text).toContain("max(created_at)");
    expect(single(home.seen, ASKS).text).not.toContain("max(created_at)");
    // GoalQuestions omits goals without open questions. Null would mean an incomplete read.
    expect(refreshed.has(GOAL)).toBe(false);
  });

  test("a tool check reads only open asks or waits since the notice without grouping old history", async () => {
    const noticeMs = NOW - HOUR;
    const at = NOW - MINUTE;
    const { db, seen } = fakeTree({ asks: [{ task: STEP, id: null, created: at }] });
    const rows = await queryGoalRows(db, [GOAL], [], NOW, noticeMs);
    expect(rows.asks).toContainEqual({ task: STEP, id: "", closed: true, createdMs: at });
    const query = single(seen, ASKS);
    expect(query.params).toContain(noticeMs);
    expect(query.text).toContain("created_at >=");
    expect(query.text).toContain("coalesce(responded_at, closed_at");
    expect(query.text).not.toMatch(/group by|max\(created_at\)/i);
    expect(query.params).toContain(MAX_ROWS);
  });

  test("refresh reads open questions once by task and keeps the owner for nested goals", async () => {
    const question = { id: "ask#1", task: DEEPER, created: NOW - MINUTE };
    const { db, seen } = fakeTree({
      members: [
        { goal: GOAL, tasks: [GOAL, STEP, DEEPER] },
        { goal: STEP, tasks: [STEP, DEEPER] },
      ],
      asks: [question],
    });

    const refreshed = await queryGoalQuestions(db, [GOAL, STEP], NOW);

    const expected = [{ id: question.id, taskId: DEEPER, createdMs: question.created }];
    expect(refreshed.get(GOAL)).toEqual(expected);
    expect(refreshed.get(STEP)).toEqual(expected);
    expect(walks(seen)).toHaveLength(1);
    const questions = single(seen, ASKS);
    expect(taskIds(questions)).toEqual([GOAL, STEP, DEEPER]);
    expect(questions.text).toContain("parent_task_id in ($");
    expect(questions.text).toContain("coalesce(responded_at, closed_at");
    expect(questions.text).toContain("kind <> 'quality.review'");
    expect(questions.text).toContain("title not like 'Commit authorization:%'");
    expect(questions.params).toContain(NOW);
  });

  test("the question read limits rows before sorting by time and then id", async () => {
    const { db, seen } = fakeTree({
      members: [{ goal: GOAL, tasks: [GOAL, STEP] }],
      asks: [
        { task: STEP, id: "ask#6", created: NOW },
        { task: GOAL, id: "ask#7", created: NOW - MINUTE },
        { task: STEP, id: "ask#5", created: NOW },
      ],
    });

    const refreshed = await queryGoalQuestions(db, [GOAL], NOW);

    expect(refreshed.get(GOAL)?.map((ask) => ask.id)).toEqual(["ask#7", "ask#5", "ask#6"]);
    const questions = single(seen, ASKS);
    expect(questions.text).toContain("limit $");
    expect(questions.params).toContain(MAX_ROWS);
    expect(questions.text).not.toMatch(/order by/i);
  });

  test("the question read rejects overflow instead of showing a partial list", async () => {
    const { db } = fakeTree({
      members: [{ goal: GOAL, tasks: [GOAL] }],
      asks: Array.from({ length: MAX_ROWS }, (_, i) => ({
        task: GOAL,
        id: `ask#${i + 1}`,
        created: NOW,
      })),
    });

    await expect(queryGoalQuestions(db, [GOAL], NOW)).rejects.toThrow("incomplete");
  });

  function growth(descendants: number) {
    const children = Array.from({ length: descendants }, (_, i) => `mt#${100 + i}`);
    const question = { id: "ask#23", task: DEEPER, created: NOW };
    const { db, seen } = fakeTree({
      members: [
        { goal: GOAL, tasks: [GOAL, ...children] },
        { goal: STEP, tasks: [STEP, DEEPER] },
      ],
      asks: [question],
    });
    return { db, seen, question };
  }

  test("a goal that grows past the limit is unread while a small goal keeps its question", async () => {
    const { db, seen, question } = growth(TASKS_PER_LOOK + 1);

    const refreshed = await queryGoalQuestions(db, [GOAL, STEP], NOW);

    expect(refreshed.get(GOAL)).toBeNull();
    expect(refreshed.get(STEP)).toEqual([{ id: question.id, taskId: DEEPER, createdMs: NOW }]);
    expect(taskIds(single(seen, ASKS))).toEqual([STEP, DEEPER]);
    expect(walks(seen)).toHaveLength(1);
  });

  test("the question read shares the limit across goals and counts only descendants", async () => {
    const fits = growth(TASKS_PER_LOOK - 1);
    const over = growth(TASKS_PER_LOOK);

    const atLimit = await queryGoalQuestions(fits.db, [GOAL, STEP], NOW);
    const aboveLimit = await queryGoalQuestions(over.db, [GOAL, STEP], NOW);

    expect(atLimit.has(GOAL)).toBe(false);
    expect(taskIds(single(fits.seen, ASKS))).toHaveLength(TASKS_PER_LOOK + 2);
    expect(aboveLimit.get(GOAL)).toBeNull();
    expect(taskIds(single(over.seen, ASKS))).toEqual([STEP, DEEPER]);
  });

  test("the events are read by the ids of the goals' tasks, in one statement", async () => {
    const { db, seen } = fakeTree();
    await queryGoalRows(db, [GOAL], [], NOW);
    const events = single(seen, EVENTS_QUERY);
    // Asked for through a walk of the tree, the index on the task column cannot be used, and
    // every event on record is read once an hour.
    expect(events.text).toContain("where related_task_id in ($");
    expect(events.text).not.toContain("with recursive");
    expect(events.text).not.toContain(LINKS_TABLE);
    expect(taskIds(events)).toEqual([GOAL, STEP, DEEPER, NEEDED].sort());
  });

  test("the workers are read by task, and those without a task by workspace and start", async () => {
    const { db, seen } = fakeTree();
    await queryGoalRows(db, [GOAL], [], NOW);
    const workers = single(seen, WORKER_ROWS);
    expect(workers.text).not.toContain("with recursive");
    expect(workers.text).not.toContain(LINKS_TABLE);
    const [byTask, byWorkspace, ...more] = workers.text.split(" union all ");
    expect(more).toEqual([]);
    expect(byTask).toContain("where w.task_id in ($");
    expect(byTask).not.toContain("sessions");
    expect(byWorkspace).toContain("w.subagent_session_id in ($");
    expect(byWorkspace).toContain("w.started_at >= to_timestamp($");
    expect(taskIds(workers)).toEqual([GOAL, STEP, DEEPER, NEEDED].sort());
    expect(workers.params).toContain("ws-1");
    expect(workers.params).toContain("ws-2");
    // No worker can have been given a workspace more than its own eight hours before the
    // oldest of these workspaces was made.
    expect(workers.params).toContain(OLDEST_WORKSPACE - 8 * HOUR);
  });

  test("a worker that names no task counts for the step whose workspace it was given", async () => {
    // Updating test expectation: this was one statement with an `or` across the workers and
    // their workspaces, which no index could serve. It is now the second of two branches.
    const { db, seen } = fakeTree({
      workers: [{ task: STEP, started: NOW - 20 * MINUTE, active: NOW - 5 * MINUTE, ended: null }],
    });
    const found = await queryGoalRows(db, [GOAL], [], NOW);
    const byWorkspace = single(seen, WORKER_ROWS).text.split(" union all ")[1];
    expect(byWorkspace).toContain("select s.task_id as task");
    expect(byWorkspace).toContain("join sessions s on s.session = w.subagent_session_id");
    expect(byWorkspace).toContain("w.task_id not like '%#%'");
    expect(byWorkspace).toContain("group by w.id, s.task_id");
    expect(found.workers[0]?.task).toBe(STEP);
  });

  test("without a workspace of these tasks, the workers are read by task alone", async () => {
    const { db, seen } = fakeTree({ workspaces: [] });
    await queryGoalRows(db, [GOAL], [], NOW);
    const workers = single(seen, WORKER_ROWS);
    expect(workers.text).toContain("where w.task_id in ($");
    expect(workers.text).not.toContain("union all");
    expect(workers.text).not.toContain("sessions");
  });

  test("the tree is walked once per look, and no statement is repeated per step", async () => {
    const few = fakeTree();
    await queryGoalRows(few.db, [GOAL], [], NOW);
    const many = fakeTree({
      links: Array.from({ length: 40 }, (_, index) => ({ goal: GOAL, step: `mt#${100 + index}` })),
    });
    await queryGoalRows(many.db, [GOAL], [], NOW);
    // One walk counts the tasks below each goal, so that a goal too large is left out; the
    // other reads the links. Every other statement gets ids.
    expect(walks(few.seen)).toHaveLength(2);
    expect(walks(few.seen).filter((entry) => entry.text.includes(LINKS_QUERY))).toHaveLength(1);
    for (const part of ["from tasks t", "from asks", "from presence_claims", WORKSPACES_QUERY])
      expect(single(few.seen, part).text).not.toContain(LINKS_TABLE);
    expect(many.seen).toHaveLength(few.seen.length);
    expect(taskIds(single(many.seen, EVENTS_QUERY))).toHaveLength(42);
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
    // Updating test expectation: the walk below a goal is one statement of its own, and the
    // tasks are then asked for by id. Before, the statement for the tasks walked the tree
    // itself, as did every other one.
    expect(find(texts, LINKS_QUERY)).toContain("with recursive");
    expect(find(texts, "from tasks t")).not.toContain("with recursive");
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
      text.includes("from sessions")
        ? [{ workspace: "ws-1", task: STEP, created: NOW - DAY, used: "the day before yesterday" }]
        : []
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
    // Updating test expectation: the workspaces come one row each, because the statement for
    // the workers needs their ids. Each use is still turned into a time by the database, and
    // the latest of them is taken over numbers when the readings are put together.
    const { db, texts } = fake((text) =>
      text.includes("from sessions")
        ? [
            { workspace: "ws-1", task: STEP, created: NOW - 3 * DAY, used: NOW - 2 * HOUR },
            { workspace: "ws-2", task: STEP, created: NOW - 2 * DAY, used: NOW - 9 * HOUR },
            { workspace: "ws-3", task: STEP, created: NOW - DAY, used: null },
          ]
        : []
    );
    const found = await queryGoalRows(db, [GOAL], [], NOW);
    expect(texts.find((entry) => entry.includes("from sessions"))).toContain(
      "last_activity_at::timestamptz"
    );
    expect(found.workspaces).toEqual([
      { task: STEP, usedMs: NOW - 2 * HOUR },
      { task: STEP, usedMs: NOW - 9 * HOUR },
    ]);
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
