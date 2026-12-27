/**
 * Main goals that stand still, part 2 (mt#6195): when a chat is told, when a goal reaches the
 * principal's list, and what is shown when nobody could look. All data is made up.
 */
import { describe, expect, test } from "bun:test";
import { MAX_WAKE_BODY_CHARS } from "../ask/wake-pending-repository";
import type { Reading } from "./stalled-chats";
import {
  DEFAULT_STANDING_GOALS_CONFIG,
  decideGoals,
  type GoalReading,
  type StepReading,
} from "./standing-goals";
import {
  DEFAULT_SPEAK_CONFIG,
  planSpeak,
  standstillKey,
  type GoalMessage,
  type MessagesSwitch,
  type ToldRecord,
} from "./standing-goals-speak";
import {
  lookAtStandingGoals,
  rememberLook,
  type LookDeps,
  type LookMemory,
} from "./standing-goals-look";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The last work on the goal, 08:00 on the made-up day. */
const START = Date.parse("2026-12-22T08:00:00Z");
const at = (hour: number): number => START + (hour - 8) * HOUR;
const CHAT = "Area supervisor";
const CONVERSATION = "11111111-1111-4111-8111-111111111111";
const ON: MessagesSwitch = { state: "on" };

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
    createdMs: START - 48 * HOUR,
    ...overrides,
  };
}

function goal(overrides: Partial<GoalReading> = {}): GoalReading {
  return {
    id: "mt#10",
    title: "Move the services",
    status: "IN-PROGRESS",
    chat: CHAT,
    conversationId: CONVERSATION,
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

function plan(
  goals: GoalReading[],
  nowMs: number,
  told: ToldRecord[] = [],
  messages: MessagesSwitch = ON
) {
  const look = decideGoals({ ok: true, value: goals }, nowMs);
  return planSpeak(look, new Map(told.map((record) => [record.key, record])), nowMs, messages);
}

test("equally recent steps sort by id, before steps with no filing time", () => {
  const steps = [
    step({ id: "mt#21", createdMs: undefined }),
    step({ id: "mt#23" }),
    step({ id: "mt#22" }),
  ];
  const { lines } = plan([goal({ steps, busyStretches: 0 })], at(14));
  expect(lines[0]?.steps?.map(({ id }) => id)).toEqual(["mt#22", "mt#23", "mt#21"]);
});

/** A store and a clock in memory, for looks that follow each other. */
function day(read: (nowMs: number) => Reading<GoalReading[]>, messages: MessagesSwitch = ON) {
  const told = new Map<string, ToldRecord>();
  const sent: Array<{ atMs: number; message: GoalMessage }> = [];
  let memory: LookMemory | null = null;
  let nowMs = START;
  const deps: LookDeps = {
    now: () => nowMs,
    read: async (now) => read(now),
    told: async () => told,
    tell: async (message, now) => {
      if (told.has(message.key)) return false;
      told.set(message.key, { key: message.key, toldMs: now, pickedUpMs: null });
      sent.push({ atMs: now, message });
      return true;
    },
    messages: async () => messages,
    loadMemory: async () => memory,
    saveMemory: async (next) => {
      memory = next;
    },
  };
  return {
    sent,
    told,
    lookAt: (hour: number) => {
      nowMs = at(hour);
      return lookAtStandingGoals(deps);
    },
    memory: () => memory,
    setMemory: (next: LookMemory | null) => {
      memory = next;
    },
  };
}

test("a conflict in the hourly record withdraws the hook signal", async () => {
  const watch = day(() => ({ ok: true, value: [goal({ steps: [step()] })] }));
  await watch.lookAt(11);
  const [sent] = watch.sent;
  if (!sent) throw new Error("Expected a notice");
  const key = sent.message.key;
  expect(watch.memory()?.signals?.map((signal) => signal.key)).toEqual([key]);
  watch.told.set(key, { key, toldMs: at(11), pickedUpMs: at(11), uncertain: true });

  await watch.lookAt(12);

  expect(watch.memory()?.signals).toEqual([]);
  expect(watch.sent).toHaveLength(1);
});

test("the live hook index names only the intended chat and expires on an unreadable look", async () => {
  const watch = day((nowMs) =>
    nowMs === at(11)
      ? { ok: true, value: [goal({ steps: [step()] })] }
      : { ok: false, reason: "read failed" }
  );
  await watch.lookAt(11);
  const [sent] = watch.sent;
  if (!sent) throw new Error("The look did not send its first notice");
  expect(watch.memory()?.signals).toEqual([
    {
      conversationId: CONVERSATION,
      chat: CHAT,
      app: "claude",
      goalId: "mt#10",
      key: sent.message.key,
    },
  ]);
  expect(watch.memory()?.validUntilMs).toBe(at(12.5));
  await watch.lookAt(12);
  expect(watch.memory()?.signals ?? []).toEqual([]);
});

describe("a day in the shape of 2026-12-22", () => {
  /** One goal without an open child that last moved at 08:00, and one with a worker. */
  const read = (nowMs: number): Reading<GoalReading[]> => ({
    ok: true,
    value: [
      goal(),
      goal({
        id: "mt#20",
        title: "Keep the tests green",
        chat: "Tests supervisor",
        conversationId: "22222222-2222-4222-8222-222222222222",
        steps: [step({ id: "mt#21", workerRunning: true, lastWorkMs: nowMs })],
      }),
    ],
  });

  test("the chat is told at 11:00, once, and the goal is on the list at 13:00", async () => {
    const run = day(read);
    const lines = new Map<number, string[]>();
    for (let hour = 8; hour <= 14; hour++) {
      const { list } = await run.lookAt(hour);
      lines.set(
        hour,
        list.lines.map((line) => `${line.goalId}:${line.kind}`)
      );
    }
    expect(run.sent.map((entry) => [entry.atMs, entry.message.goalId])).toEqual([
      [at(11), "mt#10"],
    ]);
    expect(lines.get(11)).toEqual([]);
    expect(lines.get(12)).toEqual([]);
    expect(lines.get(13)).toEqual(["mt#10:stands-still"]);
    expect(lines.get(14)).toEqual(["mt#10:stands-still"]);
  });

  test("the goal that moves gives no message and no line", async () => {
    const run = day(read);
    for (let hour = 8; hour <= 14; hour++) {
      const { list } = await run.lookAt(hour);
      expect(list.lines.some((line) => line.goalId === "mt#20")).toBe(false);
    }
    expect(run.sent.some((entry) => entry.message.goalId === "mt#20")).toBe(false);
  });

  test("the line goes away when the goal moves", async () => {
    let movedMs: number | null = null;
    const run = day((nowMs) => ({
      ok: true,
      value: [goal({ lastWorkMs: movedMs !== null && movedMs <= nowMs ? movedMs : START })],
    }));
    for (const hour of [11, 13]) await run.lookAt(hour);
    movedMs = at(13) + 30 * MINUTE;
    expect((await run.lookAt(14)).list.lines).toEqual([]);
  });
});

describe("one look", () => {
  test("a second look in the same hour writes nothing", async () => {
    const run = day(() => ({ ok: true, value: [goal()] }));
    const first = await run.lookAt(11);
    const second = await run.lookAt(11);
    expect(first.sent).toHaveLength(1);
    expect(second.sent).toEqual([]);
    expect(run.told.size).toBe(1);
  });

  test("a failed read is 'could not look', and nobody is told", async () => {
    const run = day(() => ({ ok: false, reason: "the goals and their steps: timeout" }));
    const { list, sent } = await run.lookAt(12);
    expect(list.state).toBe("could-not-look");
    expect(list.reason).toContain("timeout");
    expect(list.lines).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("when what was told cannot be read, nobody is told and the list says so", async () => {
    const run = day(() => ({ ok: true, value: [goal()] }));
    const deps: LookDeps = {
      now: () => at(11),
      read: async () => ({ ok: true, value: [goal()] }),
      told: async () => {
        throw new Error("connection refused");
      },
      tell: async () => {
        throw new Error("must not be called");
      },
      messages: async () => ON,
      loadMemory: async () => null,
      saveMemory: async () => undefined,
    };
    const { list, sent } = await lookAtStandingGoals(deps);
    expect(list.state).toBe("could-not-look");
    expect(list.reason).toContain("connection refused");
    expect(sent).toEqual([]);
    expect(run.sent).toEqual([]);
  });

  test("a message that could not be written is named, and tried again at the next look", async () => {
    let fail = true;
    const told = new Map<string, ToldRecord>();
    const deps: LookDeps = {
      now: () => at(11),
      read: async () => ({ ok: true, value: [goal()] }),
      told: async () => told,
      tell: async (message, now) => {
        if (fail) throw new Error("disk full");
        told.set(message.key, { key: message.key, toldMs: now, pickedUpMs: null });
        return true;
      },
      messages: async () => ON,
      loadMemory: async () => null,
      saveMemory: async () => undefined,
    };
    const first = await lookAtStandingGoals(deps);
    expect(first.sent).toEqual([]);
    expect(first.list.notes.map((note) => note.kind)).toContain("could-not-tell");
    fail = false;
    expect((await lookAtStandingGoals(deps)).sent).toHaveLength(1);
  });

  test("a dry run says what it would send and writes nothing", async () => {
    const run = day(() => ({ ok: true, value: [goal()] }));
    const deps: LookDeps = {
      now: () => at(11),
      read: async () => ({ ok: true, value: [goal()] }),
      told: async () => run.told,
      tell: async () => {
        throw new Error("a dry run must not write");
      },
      messages: async () => ON,
      loadMemory: async () => null,
      saveMemory: async () => {
        throw new Error("a dry run must not write");
      },
    };
    const result = await lookAtStandingGoals(deps, { dryRun: true });
    expect(result.sent).toEqual([]);
    expect(result.wouldSend.map((message) => message.goalId)).toEqual(["mt#10"]);
  });
});

describe("what the chat is told", () => {
  test("it names at most three steps and fits into one message", () => {
    const steps = [1, 2, 3, 4, 5].map((n) =>
      step({ id: `mt#3${n}`, title: `Step number ${n} `.repeat(12) })
    );
    const { messages } = plan([goal({ steps, title: "A goal ".repeat(30) })], at(11));
    expect(messages).toHaveLength(1);
    const text = messages[0]?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(MAX_WAKE_BODY_CHARS);
    expect(text).toContain("mt#31");
    expect(text).toContain("mt#33");
    expect(text).not.toContain("mt#34");
    expect(text).toContain("2 more");
    expect(messages[0]?.key).toBe(standstillKey("mt#10", START, CONVERSATION));
  });

  test("a goal without an open child task is told to file its steps", () => {
    const { messages } = plan([goal()], at(11));
    expect(messages[0]?.text).toContain("no open child task");
  });

  test("a chat that was told is not told again for the same standstill", () => {
    const told = [
      { key: standstillKey("mt#10", START, CONVERSATION), toldMs: at(11), pickedUpMs: at(11) },
    ];
    expect(plan([goal()], at(12), told).messages).toEqual([]);
  });

  test("a new standstill after work is a new message", () => {
    const told = [
      { key: standstillKey("mt#10", START, CONVERSATION), toldMs: at(11), pickedUpMs: at(11) },
    ];
    const later = goal({ lastWorkMs: at(14) });
    expect(plan([later], at(17), told).messages).toHaveLength(1);
  });
});

describe("the original standstill", () => {
  const named = ["mt#11", "mt#12", "mt#13"];
  const steps = named.map((id) => step({ id }));
  const side = "mt#14";
  const told = {
    key: standstillKey("mt#10", START, CONVERSATION),
    toldMs: at(11),
    pickedUpMs: at(11),
    notice: { chat: CHAT, stepIds: named },
  };

  test("stores exactly the named steps in rank order", () => {
    const extra = step({ id: side, createdMs: START });
    const sent = plan([goal({ steps: [...steps, extra] })], at(11)).messages[0];
    expect(sent?.notice).toEqual({ chat: CHAT, stepIds: [side, "mt#11", "mt#12"] });
  });

  test("a side PR cannot reset the time or change the steps, even after its review window", () => {
    const extra = step({ id: side, createdMs: at(11.25), pullRequestOpenedMs: at(11.5) });
    for (const now of [at(13), at(14), at(15)]) {
      const result = plan([goal({ steps: [extra, ...steps] })], now, [told]);
      expect(result.messages).toEqual([]);
      expect(result.notes).toEqual([]);
      expect(result.lines).toHaveLength(1);
      expect(result.lines[0]).toMatchObject({
        kind: "stands-still",
        sinceMs: START,
        toldMs: at(11),
      });
      expect(result.lines[0]?.steps.map((s) => s.id)).toEqual(named);
    }
  });

  test("an unrelated worker does not count as an answer and a named worker does", () => {
    const unrelated = step({ id: side, workerRunning: true });
    expect(plan([goal({ steps: [...steps, unrelated] })], at(13), [told]).lines[0]?.kind).toBe(
      "stands-still"
    );
    const moving = plan(
      [goal({ steps: [step({ workerRunning: true }), ...steps.slice(1)] })],
      at(13),
      [told]
    );
    expect(moving.lines).toEqual([]);
    expect(moving.notes[0]?.kind).toBe("moved-after-told");
  });

  test("a lost step is not completion evidence", () => {
    const current = goal({ steps: steps.slice(1), lastStepClosedMs: at(12) });
    expect(plan([current], at(13), [told]).lines[0]?.kind).toBe("stands-still");
    const closed = { ...current, completed: [{ id: "mt#11", atMs: at(12) }] };
    expect(plan([closed], at(13), [told]).lines).toEqual([]);
  });

  test("one line for this notice explains the priority to the principal even with a side worker", () => {
    const priority = "Production incident";
    const current = goal({
      steps: [...steps, step({ id: side, workerRunning: true })],
      spec: `Priority ${told.toldMs}: ${priority}`,
    });
    expect(plan([current], at(12), [told]).lines[0]?.text).toContain(priority);
    expect(
      plan([{ ...current, spec: "Priority 4: unrelated" }], at(13), [told]).lines[0]?.text
    ).not.toContain("unrelated");
  });
});

describe("the principal's list", () => {
  const told = (toldMs: number, pickedUpMs: number | null = toldMs): ToldRecord[] => [
    { key: standstillKey("mt#10", START, CONVERSATION), toldMs, pickedUpMs },
  ];

  test("a child task filed after the message gives the chat two more hours", () => {
    const filed = goal({ steps: [step({ createdMs: at(12) })] });
    expect(plan([filed], at(13), told(at(11))).lines).toEqual([]);
    expect(plan([filed], at(14), told(at(11))).lines.map((line) => line.kind)).toEqual([
      "stands-still",
    ]);
  });

  test("a stated reason keeps the goal off the list", () => {
    const stated = goal({ explained: new Map([["mt#10", at(12)]]) });
    expect(plan([stated], at(13), told(at(11))).lines).toEqual([]);
  });

  test("a message nobody picked up is said to be so", () => {
    const [line] = plan([goal()], at(13), told(at(11), null)).lines;
    expect(line?.text).toContain("not picked up");
  });

  test("a step that waits for an open question goes there at once, with the question", () => {
    const waiting = goal({ steps: [step({ openAskIds: ["ask#7"] })], lastWorkMs: at(9) });
    const [line] = plan([waiting], at(10)).lines;
    expect(line).toMatchObject({ kind: "waits-for-answer", askIds: ["ask#7"] });
  });

  test("a told goal whose steps then wait for another task stays on the list, with what they wait for", () => {
    const waiting = goal({
      steps: [step({ openDependencies: 1, openDependencyIds: ["mt#90"] })],
    });
    const { lines, messages } = plan([waiting], at(13), told(at(11)));
    expect(messages).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: "blocked", goalId: "mt#10", toldMs: at(11) });
    expect(lines[0]?.sinceMs).toBe(START);
    expect(lines[0]?.text).toContain("Its chat was told at");
    expect(lines[0]?.text).toContain("No step can start: mt#11 waits for mt#90.");
  });

  test("a told goal whose steps were then filed for later says so, each task once", () => {
    const above = {
      id: "mt#20",
      title: "After the move: the clean-up",
      status: "TODO",
      tags: "[]",
      spec: "",
      openDependencies: 0,
      openAskIds: [],
    };
    const later = goal({
      steps: [
        step({ id: "mt#21", above: [above] }),
        step({ id: "mt#22", above: [above] }),
        step({ id: "mt#23", title: "Rename the folders", tags: '["later"]' }),
      ],
    });
    const { lines } = plan([later], at(13), told(at(11)));
    expect(lines.map((line) => line.kind)).toEqual(["blocked"]);
    const text = lines[0]?.text ?? "";
    expect(text).toContain('mt#20 is filed for later ("After the move: the clean-up")');
    expect(text.split("mt#20 is filed for later")).toHaveLength(2);
    expect(text).toContain('mt#23 is filed for later ("Rename the folders")');
  });

  test("a step whose open tasks were not read by id is named with their number", () => {
    const waiting = goal({ steps: [step({ openDependencies: 2 })] });
    const [line] = plan([waiting], at(13), told(at(11))).lines;
    expect(line?.text).toContain("mt#11 waits for 2 open tasks.");
  });

  test("an untold goal whose steps wait for another task shows the hold without sending a message", () => {
    const waiting = goal({
      steps: [step({ openDependencies: 1, openDependencyIds: ["mt#90"] })],
    });

    const { lines, messages, toldWaiting } = plan([waiting], at(13));

    expect(messages).toEqual([]);
    expect(toldWaiting).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      kind: "blocked",
      goalId: "mt#10",
      sinceMs: START,
      toldMs: null,
      text: "No step can start: mt#11 waits for mt#90.",
    });
  });

  test("a goal whose chat is not running is listed as that, after five hours", () => {
    const gone = goal({ chatRunning: false, busyStretches: null, conversationId: null });
    expect(plan([gone], at(12)).lines).toEqual([]);
    const { lines, messages } = plan([gone], at(13));
    expect(messages).toEqual([]);
    expect(lines.map((line) => line.kind)).toEqual(["cannot-reach"]);
    expect(lines[0]?.text).toContain("cannot reach this chat");
  });

  test("a shared chat name keeps the same five-hour wait before listing the goal", () => {
    const shared = goal({
      ambiguousChat: true,
      chatRunning: false,
      busyStretches: null,
      conversationId: null,
    });

    expect(plan([shared], at(12)).lines).toEqual([]);
    const { lines, messages } = plan([shared], at(13));
    expect(messages).toEqual([]);
    expect(lines.map((line) => line.kind)).toEqual(["cannot-reach"]);
    expect(lines[0]?.text).toContain("cannot tell which one to reach");
  });

  test("a chat with a few calls is reported below the threshold without claiming zero calls", () => {
    const { lines } = plan([goal({ busyStretches: 1 })], at(13));
    expect(lines[0]?.text).toContain("too little recent activity");
    expect(lines[0]?.text).not.toContain("makes no Minsky calls");
  });

  test("a goal whose chat is idle is listed as that, and the chat is not told", () => {
    const idle = goal({ busyStretches: 0 });
    const { lines, messages } = plan([idle], at(13));
    expect(messages).toEqual([]);
    expect(lines.map((line) => line.kind)).toEqual(["chat-idle"]);
  });

  test("a goal that could not be read is on the list as that", () => {
    const unread = goal({ unreadable: "300 tasks below it, too many to read in one look" });
    const [line] = plan([unread], at(9)).lines;
    expect(line).toMatchObject({ kind: "could-not-look" });
    expect(line?.text).toContain("300 tasks");
  });
});

describe("the switch", () => {
  test("switched off, no chat is told, and the list says why the goal is there", () => {
    const off: MessagesSwitch = { state: "off" };
    expect(plan([goal()], at(11), [], off).messages).toEqual([]);
    const { lines, messages } = plan([goal()], at(13), [], off);
    expect(messages).toEqual([]);
    expect(lines.map((line) => line.kind)).toEqual(["messages-off"]);
  });

  test("a setting that could not be read sends nothing", () => {
    const unknown: MessagesSwitch = { state: "unknown", reason: "bad yaml" };
    expect(plan([goal()], at(11), [], unknown).messages).toEqual([]);
  });

  test("the list carries the state of the switch", async () => {
    const run = day(() => ({ ok: true, value: [goal()] }), { state: "off" });
    const { list, sent } = await run.lookAt(11);
    expect(list.messages).toBe("off");
    expect(sent).toEqual([]);
  });
});

describe("what is remembered between looks", () => {
  const marks = [{ chat: CHAT, taskId: "mt#10" }];

  test("a look after a pause notes that nobody looked", () => {
    const before = rememberLook(null, marks, at(8));
    const after = rememberLook(before, marks, at(14));
    expect(after.gaps).toEqual([{ fromMs: at(8), toMs: at(14) }]);
    expect(rememberLook(before, marks, at(9)).gaps).toEqual([]);
  });

  test("a mark that was set, moved or taken off is noted, each once", () => {
    const first = rememberLook(null, marks, at(8));
    expect(first.markChanges).toEqual([]);
    const moved = rememberLook(first, [{ chat: CHAT, taskId: "mt#40" }], at(9));
    expect(moved.markChanges).toEqual([{ atMs: at(9), chat: CHAT, from: "mt#10", to: "mt#40" }]);
    const added = rememberLook(
      moved,
      [
        { chat: CHAT, taskId: "mt#40" },
        { chat: "Tests supervisor", taskId: "mt#20" },
      ],
      at(10)
    );
    expect(added.markChanges.at(-1)).toEqual({
      atMs: at(10),
      chat: "Tests supervisor",
      from: null,
      to: "mt#20",
    });
    const cleared = rememberLook(added, [{ chat: CHAT, taskId: "mt#40" }], at(11));
    expect(cleared.markChanges.at(-1)).toMatchObject({ from: "mt#20", to: null });
    expect(cleared.markChanges).toHaveLength(3);
  });

  test("a look that failed keeps the marks it knew, and old notes are dropped", () => {
    const first = rememberLook(null, marks, at(8));
    const failed = rememberLook(first, null, at(9));
    expect(failed.marks).toEqual({ [CHAT]: "mt#10" });
    expect(failed.markChanges).toEqual([]);
    const gap = rememberLook(first, marks, at(14));
    const muchLater = rememberLook(gap, marks, at(14) + DEFAULT_SPEAK_CONFIG.noteMs + HOUR);
    expect(muchLater.gaps.some((entry) => entry.toMs === at(14))).toBe(false);
  });

  test("the list shows the pause and the changed mark", async () => {
    const run = day(() => ({ ok: true, value: [goal()] }));
    run.setMemory({
      lastLookMs: at(2),
      marks: { [CHAT]: "mt#99" },
      gaps: [],
      markChanges: [],
    });
    const { list } = await run.lookAt(9);
    expect(list.notes.map((note) => note.kind).sort()).toEqual(["did-not-look", "mark-changed"]);
    expect(list.goals).toBe(1);
    expect(list.lookedAtMs).toBe(at(9));
  });
});

test("the times: three hours of standstill, two more for the chat", () => {
  expect(DEFAULT_STANDING_GOALS_CONFIG.stillMs).toBe(3 * HOUR);
  expect(DEFAULT_SPEAK_CONFIG.reactionMs).toBe(2 * HOUR);
});
