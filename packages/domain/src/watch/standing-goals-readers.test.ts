import { stillBound } from "./standing-goals-owners";
import { describe, expect, test } from "bun:test";
import { decideGoal, decideGoals } from "./standing-goals";
import { messageText, planSpeak } from "./standing-goals-speak";
import {
  assembleGoals,
  readGoals,
  type GoalRows,
  type GoalsSources,
  type ResolvedMark,
  type TaskRow,
} from "./standing-goals-readers";

const STATUS_CHANGED = "task.status_changed";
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

describe("steps named for a stalled goal", () => {
  const last = NOW - 8 * HOUR;
  const closed = (id: string, updatedMs = last) => task(id, { status: "DONE", updatedMs });

  function named(children: TaskRow[], dependencies: GoalRows["dependencies"]) {
    const goal = only(
      rows({
        tasks: [task(GOAL), ...children],
        children: children.map(({ id }) => ({ goal: GOAL, step: id })),
        dependencies,
        asks: [{ task: "asked", id: "ask-1" }],
      })
    );
    const verdict = decideGoal(goal, NOW);
    if (verdict.state !== "standing-still") throw new Error("expected eligible steps");
    const look = decideGoals({ ok: true, value: [goal] }, NOW);
    const { lines } = planSpeak(look, new Map(), NOW, { state: "on" });
    return {
      text: messageText(goal, verdict, NOW),
      ids: lines.find((line) => line.kind === "chat-idle")?.steps?.map(({ id }) => id),
    };
  }

  test("the last closure unlocks an old step ahead of recent filings in either input order", () => {
    const children = [
      task("older"),
      task(STEP),
      task("recent", { createdMs: last }),
      task("new", { createdMs: last + HOUR }),
      task("asked", { createdMs: NOW }),
      task("waiting", { createdMs: NOW }),
      closed("before", last - HOUR),
      closed("last"),
      closed("future", NOW + HOUR),
    ];
    const dependencies = [
      { step: STEP, on: "last" },
      { step: "older", on: "before" },
      { step: "waiting", on: "future" },
    ];
    for (const order of [children, [...children].reverse()]) {
      const { text, ids } = named(order, dependencies);
      expect(ids).toEqual([STEP, "new", "recent"]);
      // Both "older" and the predecessor that closes tomorrow are still eligible.
      expect(text).toContain(
        `${STEP} "Task ${STEP}"; new "Task new"; recent "Task recent" (2 more)`
      );
    }
  });

  for (const parent of [{ ...closed("group", last - HOUR), kind: "umbrella" }, task("leaf")]) {
    test(`a closure beneath ${parent.id} changes ranking alone, even with a cycle`, () => {
      const goal = only(
        rows({
          tasks: [
            task(GOAL),
            parent,
            closed("before"),
            closed("nested", last + HOUR),
            task("other", { createdMs: last }),
            task(STEP),
          ],
          children: [
            ...[parent.id, "before", "other", STEP].map((step) => ({ goal: GOAL, step })),
            { goal: parent.id, step: "nested" },
            { goal: "nested", step: parent.id },
          ],
          dependencies: [
            { step: STEP, on: "nested" },
            { step: "other", on: "before" },
          ],
        })
      );
      const verdict = decideGoal(goal, NOW);
      if (verdict.state !== "standing-still") throw new Error("expected a stalled goal");
      expect(verdict.sinceMs).toBe(last);
      expect(verdict.steps).toEqual(
        parent.status === "DONE" ? ["other", STEP] : [parent.id, "other", STEP]
      );
      expect(messageText(goal, verdict, NOW)).toContain(`Could start: ${STEP} "Task ${STEP}"`);
    });
  }

  test("a reopened predecessor keeps its dependent out of the message", () => {
    const predecessor = "reopened";
    const goal = only(
      rows({
        tasks: [task(GOAL), task(STEP), task(predecessor)],
        children: [STEP, predecessor].map((step) => ({ goal: GOAL, step })),
        dependencies: [{ step: STEP, on: predecessor }],
        events: [
          { task: predecessor, kind: "pr.merged", status: null, earliestMs: last, latestMs: last },
        ],
      })
    );
    const verdict = decideGoal(goal, NOW);
    expect(goal.lastStepClosedMs).toBeNull();
    expect(verdict).toMatchObject({ state: "standing-still", steps: [predecessor] });
  });

  test("both closures at the latest time count, with the newer unlocked step first", () => {
    const { ids } = named(
      [
        task("new", { createdMs: NOW }),
        task(STEP),
        task("later", { createdMs: last }),
        closed("first"),
        closed("second"),
      ],
      [
        { step: STEP, on: "first" },
        { step: "later", on: "second" },
      ]
    );
    expect(ids).toEqual(["later", STEP, "new"]);
  });
});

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
            kind: STATUS_CHANGED,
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
            kind: STATUS_CHANGED,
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

  const rules = "Rules supervisor";
  const holder = "11111111-1111-4111-8111-111111111111";
  const since = new Date(NOW - 2 * HOUR).toISOString();
  const active = { holder, since, phase: "active", app: "codex", log: [] };
  const registered = (overrides: Partial<GoalsSources> = {}) =>
    sources({
      marks: async () => [{ taskId: GOAL, chat: rules }],
      register: async () => JSON.stringify({ rules: active }),
      ...overrides,
    });

  test("changing the holder between reading and sending cancels delivery", async () => {
    const binding = {
      conversationId: holder,
      chat: rules,
      owner: { area: "rules", holder, app: "codex" as const, since },
    };
    expect(await stillBound(binding, registered(), NOW)).toBe(true);
    const changed = registered({
      register: async () =>
        JSON.stringify({
          rules: { ...active, since: new Date(NOW).toISOString() },
        }),
    });
    expect(await stillBound(binding, changed, NOW)).toBe(false);
    expect(await stillBound(binding, registered({ register: async () => null }), NOW)).toBe(false);
  });

  test("a registered Codex supervisor is busy from its own Minsky calls, without a Claude chat", async () => {
    const fire = (ago: number, id = holder, toolName = "mcp__minsky__tasks_get") =>
      JSON.stringify({
        sessionId: id,
        guardName: "two-strikes-record",
        event: "PostToolUse",
        toolName,
        timestamp: new Date(NOW - ago * STRETCH).toISOString(),
      });
    const activity = [
      fire(1),
      fire(2),
      fire(3),
      fire(3),
      fire(4, CONVERSATION),
      fire(5, holder, "Bash"),
      fire(13),
      fire(-1),
    ].join("\n");
    const reading = await readGoals(
      { nowMs: NOW },
      registered({
        activity: async () => activity,
        explained: async () => {
          throw new Error("a Codex owner has no Claude transcript");
        },
      })
    );

    expect(reading).toMatchObject({
      ok: true,
      value: [
        {
          conversationId: holder,
          owner: { area: "rules", app: "codex", since },
          chatRunning: true,
          busyStretches: 3,
        },
      ],
    });
    const plan = planSpeak(decideGoals(reading, NOW), new Map(), NOW, { state: "on" });
    expect(plan.messages).toMatchObject([{ conversationId: holder, goalId: GOAL }]);
  });

  test("a registered Grok supervisor resolves its holder id, uses hook activity, and skips Claude transcripts", async () => {
    const grokActive = { ...active, app: "grok" };
    const fire = (ago: number) =>
      JSON.stringify({
        sessionId: holder,
        guardName: "two-strikes-record",
        event: "PostToolUse",
        toolName: "mcp__minsky__tasks_get",
        timestamp: new Date(NOW - ago * STRETCH).toISOString(),
      });
    const reading = await readGoals(
      { nowMs: NOW },
      registered({
        register: async () => JSON.stringify({ rules: grokActive }),
        activity: async () => [fire(1), fire(2), fire(3)].join("\n"),
        explained: async () => {
          throw new Error("a Grok owner has no Claude transcript");
        },
      })
    );

    expect(reading).toMatchObject({
      ok: true,
      value: [
        {
          conversationId: holder,
          owner: { area: "rules", app: "grok", since },
          chatRunning: true,
          busyStretches: 3,
        },
      ],
    });
    const plan = planSpeak(decideGoals(reading, NOW), new Map(), NOW, { state: "on" });
    expect(plan.messages).toMatchObject([{ conversationId: holder, goalId: GOAL }]);
  });

  test("a matching Claude name cannot take over a registered Grok mark", async () => {
    const grokActive = { ...active, app: "grok" };
    const reading = await readGoals(
      { nowMs: NOW },
      registered({
        register: async () => JSON.stringify({ rules: grokActive }),
        conversations: async () => ({
          ok: true,
          conversations: [{ name: rules, conversationId: CONVERSATION }],
        }),
      })
    );
    expect(reading).toMatchObject({
      ok: true,
      value: [{ conversationId: null, ambiguousChat: true }],
    });
  });

  test("a missing register does not make the Claude namesake a supervisor", async () => {
    const reading = await readGoals(
      { nowMs: NOW },
      registered({
        register: async () => null,
        conversations: async () => ({
          ok: true,
          conversations: [{ name: rules, conversationId: CONVERSATION }],
        }),
      })
    );
    expect(reading).toMatchObject({
      ok: true,
      value: [{ conversationId: null, unreadable: expect.any(String) }],
    });
  });

  test("a matching Claude name cannot take over a registered Codex mark", async () => {
    const reading = await readGoals(
      { nowMs: NOW },
      registered({
        conversations: async () => ({
          ok: true,
          conversations: [{ name: rules, conversationId: CONVERSATION }],
        }),
      })
    );
    expect(reading).toMatchObject({
      ok: true,
      value: [{ conversationId: null, ambiguousChat: true }],
    });
  });

  test("the register cannot authorize a shared, invalid or changing holder", async () => {
    for (const entries of [
      { rules: active, design: active },
      { rules: { ...active, phase: "preparing", next: { id: CONVERSATION, app: "claude" } } },
      { rules: { ...active, holder: "shared-process" } },
      { rules: { ...active, since: new Date(NOW + HOUR).toISOString() } },
    ]) {
      const reading = await readGoals(
        { nowMs: NOW },
        registered({
          register: async () => JSON.stringify(entries),
        })
      );
      expect(reading).toMatchObject({
        ok: true,
        value: [{ conversationId: null, unreadable: expect.any(String) }],
      });
    }
  });

  test("a failed ownership read reports uncertainty without addressing a chat", async () => {
    const reading = await readGoals(
      { nowMs: NOW },
      registered({
        register: async () => {
          throw new Error("register offline");
        },
      })
    );
    const plan = planSpeak(decideGoals(reading, NOW), new Map(), NOW, { state: "on" });
    expect(plan.messages).toEqual([]);
    expect(plan.lines).toMatchObject([
      { kind: "could-not-look", text: expect.stringContaining("register offline") },
    ]);
  });

  const first = { name: CHAT, conversationId: CONVERSATION };
  const second = { name: CHAT, conversationId: "conversation-b" };

  for (const pair of [
    [first, second],
    [second, first],
  ]) {
    test(`skips both chats sharing a name when ${pair[0]?.conversationId} comes first`, async () => {
      const other = { name: "Other supervisor", conversationId: "conversation-c" };
      const queried: string[][] = [];
      const explained: string[] = [];
      const reading = await readGoals(
        { nowMs: NOW },
        sources({
          marks: async () => [
            { taskId: GOAL, chat: CHAT },
            { taskId: STEP, chat: other.name },
          ],
          conversations: async () => ({ ok: true, conversations: [...pair, other] }),
          rows: async (_, ids) => {
            queried.push(ids);
            return rows();
          },
          explained: async (id) => {
            explained.push(id);
            return new Map();
          },
        })
      );

      expect(queried).toEqual([[other.conversationId]]);
      expect(explained).toEqual([other.conversationId]);
      expect(reading).toMatchObject({
        ok: true,
        value: [
          { id: GOAL, conversationId: null, chatRunning: false, busyStretches: null },
          { id: STEP, conversationId: other.conversationId, chatRunning: true },
        ],
      });
      const plan = planSpeak(decideGoals(reading, NOW), new Map(), NOW, { state: "on" });
      expect(plan.messages).toEqual([]);
      const line = plan.lines.find((entry) => entry.goalId === GOAL);
      expect(line?.kind).toBe("cannot-reach");
      expect(line?.text).toContain(`More than one running chat is called "${CHAT}"`);
      expect(line?.text).not.toContain("No running chat");
    });
  }

  test("repeated rows for one chat still resolve to that chat", async () => {
    const reading = await readGoals(
      { nowMs: NOW },
      sources({ conversations: async () => ({ ok: true, conversations: [first, first] }) })
    );
    expect(reading).toMatchObject({
      ok: true,
      value: [{ conversationId: CONVERSATION, chatRunning: true }],
    });
  });

  test("an explicit replay id takes precedence over a shared name", async () => {
    const reading = await readGoals(
      { nowMs: NOW, marks: [MARK] },
      sources({ conversations: async () => ({ ok: true, conversations: [first, second] }) })
    );
    expect(reading).toMatchObject({
      ok: true,
      value: [{ conversationId: CONVERSATION, chatRunning: true }],
    });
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

test("closed asks and lifted blocks count as answers without appearing as open waits", () => {
  const at = NOW - MINUTE;
  const goal = only(
    rows({
      asks: [{ task: GOAL, id: "ask#34", createdMs: at, closed: true }],
      events: [
        {
          task: STEP,
          kind: STATUS_CHANGED,
          status: "BLOCKED",
          earliestMs: at,
          latestMs: at,
        },
      ],
    })
  );
  expect(goal.openAsks).toEqual([]);
  expect(goal.steps[0]?.blockedMs).toBeNull();
  expect(goal.waits).toContainEqual({ id: GOAL, atMs: at });
  expect(goal.waits).toContainEqual({ id: STEP, atMs: at });
});
