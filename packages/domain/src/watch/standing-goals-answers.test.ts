/**
 * Main goals that stand still (mt#6195): what a chat can answer after it was told and how the
 * principal's list shows each answer, that every open question is on the list, and that "told"
 * holds for the chat that carries the mark now. All data is made up.
 */
import { describe, expect, test } from "bun:test";
import { MAX_WAKE_BODY_CHARS } from "../ask/wake-pending-repository";
import type { Reading } from "./stalled-chats";
import { decideGoals, type GoalReading, type OpenAsk, type StepReading } from "./standing-goals";
import {
  planSpeak,
  standstillKey,
  when,
  type GoalMessage,
  type MessagesSwitch,
  type ToldRecord,
} from "./standing-goals-speak";
import {
  lookAtStandingGoals,
  onlyChats,
  type LookDeps,
  type LookMemory,
} from "./standing-goals-look";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The last work on the goal, 08:00 on the made-up day. */
const START = Date.parse("2026-12-22T08:00:00Z");
const at = (hour: number): number => START + (hour - 8) * HOUR;
const FIRST_CHAT = "11111111-1111-4111-8111-111111111111";
const SECOND_CHAT = "22222222-2222-4222-8222-222222222222";
const ON: MessagesSwitch = { state: "on" };
const SECOND_NAME = "Second supervisor";
const NOTHING_FOLLOWED = "nothing followed";
const WAITS = "waits-for-answer";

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
    chat: "Area supervisor",
    conversationId: FIRST_CHAT,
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

/** A step that its chat set BLOCKED at `hour`, with this line in its spec. */
function blockedStep(id: string, hour: number, specLine: string): StepReading {
  return step({ id, status: "BLOCKED", blockedMs: at(hour), spec: `${specLine}\n\n## Summary\n` });
}

function ask(id: string, taskId: string, hour: number): OpenAsk {
  return { id, taskId, createdMs: at(hour) };
}

/** That the first chat was told of the standstill since 08:00, at `hour`. */
function toldAt(hour: number, conversationId = FIRST_CHAT): ToldRecord[] {
  return [
    { key: standstillKey("mt#10", START, conversationId), toldMs: at(hour), pickedUpMs: at(hour) },
  ];
}

function plan(goals: GoalReading[], nowMs: number, told: ToldRecord[] = []) {
  const look = decideGoals({ ok: true, value: goals }, nowMs);
  return planSpeak(look, new Map(told.map((record) => [record.key, record])), nowMs, ON);
}

const kinds = (lines: Array<{ kind: string }>): string[] => lines.map((line) => line.kind);

describe("what the chat is asked for", () => {
  test("three answers the list can see, and no statement in the chat's own text", () => {
    const [message] = plan([goal({ steps: [step()] })], at(11)).messages;
    const text = message?.text ?? "";
    expect(text).toContain("start a step");
    expect(text).toContain("as an ask");
    expect(text).toContain('BLOCKED with a line "Blocked: <reason>" in its spec');
    expect(text).not.toContain("say what it waits for");
  });

  test("a goal without an open child task is asked for answers the list can see too", () => {
    const text = plan([goal()], at(11)).messages[0]?.text ?? "";
    expect(text).toContain("no open child task");
    expect(text).toContain("as an ask");
    expect(text).toContain("BLOCKED");
    expect(text).not.toContain("say what it waits for");
  });

  test("long titles and many steps do not cut the end of the message off", () => {
    const steps = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) =>
      step({ id: `mt#1234${n}`, title: `A step with a long title, number ${n} `.repeat(4) })
    );
    const long = goal({ id: "mt#12345", title: "A goal with a long title ".repeat(8), steps });
    const text = plan([long], at(11) + 100 * HOUR).messages[0]?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(MAX_WAKE_BODY_CHARS);
    expect(text.endsWith("Said once.")).toBe(true);
  });
});

describe("what the list shows of the chat's answer", () => {
  test("no answer at all: 'nothing followed'", () => {
    const [line] = plan([goal({ steps: [step()] })], at(13), toldAt(11)).lines;
    expect(line?.kind).toBe("stands-still");
    expect(line?.text).toContain(NOTHING_FOLLOWED);
  });

  test("a step set BLOCKED after the message, while another could start", () => {
    const steps = [step(), blockedStep("mt#12", 12, "Blocked: waits for the new certificate")];
    // Two more hours from the answer, as for a child task that was filed.
    expect(kinds(plan([goal({ steps })], at(13), toldAt(11)).lines)).toEqual([]);
    const [line] = plan([goal({ steps })], at(14), toldAt(11)).lines;
    expect(line?.kind).toBe("stands-still");
    expect(line?.text).toContain("mt#12");
    expect(line?.text).toContain("BLOCKED");
    expect(line?.text).toContain("waits for the new certificate");
    expect(line?.text).not.toContain(NOTHING_FOLLOWED);
  });

  test("the chat blocked the only step: the goal is on the list as blocked, with the reason", () => {
    const steps = [blockedStep("mt#11", 12, "**Blocked:** the supplier has not answered")];
    const nowMs = at(12) + 30 * MINUTE;
    const [line, ...rest] = plan([goal({ steps })], nowMs, toldAt(11)).lines;
    expect(rest).toEqual([]);
    expect(line?.kind).toBe("blocked");
    expect(line?.text).toContain("mt#11");
    expect(line?.text).toContain("the supplier has not answered");
    expect(line?.text).toContain(`told at ${when(at(11), nowMs)}`);
  });

  test("a goal that was set BLOCKED itself is on the list as blocked", () => {
    const blocked = goal({
      status: "BLOCKED",
      blockedMs: at(9),
      spec: "Blocked: the contract is not signed\n",
    });
    const { lines, messages } = plan([blocked], at(13));
    expect(messages).toEqual([]);
    expect(kinds(lines)).toEqual(["blocked"]);
    expect(lines[0]?.text).toContain("the contract is not signed");
  });

  test("a BLOCKED task without a reason in its spec is shown as that", () => {
    const steps = [
      step({ status: "BLOCKED", blockedMs: at(12), spec: "## Summary\nNo reason here." }),
    ];
    const [line] = plan([goal({ steps })], at(13), toldAt(11)).lines;
    expect(line?.kind).toBe("blocked");
    expect(line?.text).toContain('no "Blocked:" line');
  });

  test("a question filed after the message is named as what followed", () => {
    const steps = [step(), step({ id: "mt#12", openAskIds: ["ask#7"] })];
    const asked = goal({ steps, openAsks: [ask("ask#7", "mt#12", 12)] });
    const lines = plan([asked], at(14), toldAt(11)).lines;
    expect(kinds(lines)).toEqual([WAITS, "stands-still"]);
    expect(lines[1]?.text).toContain("ask#7");
    expect(lines[1]?.text).not.toContain(NOTHING_FOLLOWED);
  });

  test("a step started after the message: no line, and a note that the goal moves again", () => {
    const moving = goal({ steps: [step({ workerRunning: true, lastWorkMs: at(12) })] });
    const { lines, notes } = plan([moving], at(12), toldAt(11));
    expect(lines).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain("moves again");
    expect(notes[0]?.text).toContain("mt#11");
    // A day later the note is gone.
    const later = goal({ steps: [step({ workerRunning: true, lastWorkMs: at(12) + 26 * HOUR })] });
    expect(plan([later], at(12) + 26 * HOUR, toldAt(11)).notes).toEqual([]);
  });

  test("a goal that moves and was never told gives no note", () => {
    const moving = goal({ steps: [step({ workerRunning: true, lastWorkMs: at(12) })] });
    expect(plan([moving], at(12)).notes).toEqual([]);
  });
});

describe("every open question is on the list", () => {
  const waiting = step({ id: "mt#12", openAskIds: ["ask#7"] });

  test("a step waits for a question while another step could start", () => {
    const lines = plan([goal({ steps: [step(), waiting], lastWorkMs: at(9) })], at(10)).lines;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: WAITS, askIds: ["ask#7"] });
    expect(lines[0]?.text).toContain("mt#12");
  });

  test("a step waits for a question while another step moves", () => {
    const moving = step({ workerRunning: true, lastWorkMs: at(10) });
    const lines = plan([goal({ steps: [moving, waiting] })], at(10)).lines;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: WAITS, askIds: ["ask#7"] });
  });

  test("a question on the goal task itself, and the chat is not told to file steps", () => {
    const asked = goal({ openAsks: [ask("ask#9", "mt#10", 9)] });
    const { lines, messages } = plan([asked], at(11));
    expect(messages).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: WAITS, askIds: ["ask#9"] });
    expect(lines[0]?.text).toContain("the goal itself");
  });

  test("questions of the goal, of a step and of a task above a step, each once", () => {
    const above = [
      {
        id: "mt#40",
        title: "A package",
        status: "IN-PROGRESS",
        tags: "[]",
        spec: "",
        openDependencies: 0,
        openAskIds: ["ask#8"],
      },
    ];
    const asked = goal({
      steps: [step(), step({ id: "mt#12", openAskIds: ["ask#7"], above })],
      openAsks: [ask("ask#9", "mt#10", 9), ask("ask#7", "mt#12", 9)],
    });
    const [line] = plan([asked], at(10)).lines;
    expect([...(line?.askIds ?? [])].sort()).toEqual(["ask#7", "ask#8", "ask#9"]);
  });

  test("the line of the standstill and the line of the questions stand side by side", () => {
    const lines = plan([goal({ steps: [step(), waiting] })], at(13), toldAt(11)).lines;
    expect(kinds(lines)).toEqual([WAITS, "stands-still"]);
  });
});

/** Looks that follow each other, with a store in memory. */
function day(read: (nowMs: number) => Reading<GoalReading[]>) {
  const told = new Map<string, ToldRecord>();
  const sent: Array<{ atMs: number; message: GoalMessage }> = [];
  let memory: LookMemory | null = null;
  let saves = 0;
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
    messages: async () => ON,
    loadMemory: async () => memory,
    saveMemory: async (next) => {
      memory = next;
      saves++;
    },
  };
  return {
    deps,
    sent,
    saves: () => saves,
    lookAt: (hour: number, use: LookDeps = deps) => {
      nowMs = at(hour);
      return lookAtStandingGoals(use);
    },
  };
}

describe("goals whose open questions can change between looks", () => {
  test("includes moving goals without a line and leaves an unreadable goal alone", async () => {
    const moving = goal({ workerRunning: true });
    const unreadable = goal({ id: "mt#20", chat: SECOND_NAME, unreadable: "too many tasks" });
    const run = day(() => ({ ok: true, value: [moving, unreadable] }));

    const result = await run.lookAt(9);

    expect(result.questionGoals).toEqual([
      { id: moving.id, title: moving.title, chat: moving.chat },
    ]);
    expect(kinds(result.list.lines)).toEqual(["could-not-look"]);
  });
});

describe("who was told", () => {
  test("the key names the goal, the moment it last moved, and the chat", () => {
    expect(standstillKey("mt#10", 5, FIRST_CHAT)).toBe(`main-goal:mt#10:5:${FIRST_CHAT}`);
  });

  test("the mark moves to another chat during a standstill: that chat is told too", async () => {
    // Until 11:30 the first chat carries the mark, then the second. The goal never moves.
    const run = day((nowMs) => ({
      ok: true,
      value: [
        nowMs < at(11) + 30 * MINUTE
          ? goal()
          : goal({ chat: SECOND_NAME, conversationId: SECOND_CHAT }),
      ],
    }));
    await run.lookAt(11);
    await run.lookAt(12);
    expect(run.sent.map((entry) => [entry.atMs, entry.message.conversationId])).toEqual([
      [at(11), FIRST_CHAT],
      [at(12), SECOND_CHAT],
    ]);
    // 13:00 is two hours after the first chat was told, and one after the second.
    expect((await run.lookAt(13)).list.lines).toEqual([]);
    const [line] = (await run.lookAt(14)).list.lines;
    expect(line?.chat).toBe(SECOND_NAME);
    expect(line?.text).toContain(`told at ${when(at(12), at(14))}`);
  });

  test("a record for another chat does not make this chat 'told'", () => {
    const taken = goal({ chat: SECOND_NAME, conversationId: SECOND_CHAT });
    const { lines, messages } = plan([taken], at(13), toldAt(11, FIRST_CHAT));
    expect(messages.map((message) => message.conversationId)).toEqual([SECOND_CHAT]);
    expect(lines).toEqual([]);
  });

  test("a chat that is not running was not 'told', whoever carried its name before", () => {
    const gone = goal({ chatRunning: false, busyStretches: null, conversationId: null });
    const { lines } = plan([gone], at(13), toldAt(11, FIRST_CHAT));
    expect(kinds(lines)).toEqual(["cannot-reach"]);
    expect(lines[0]?.text).not.toContain("was told");
  });

  test("a look narrowed to some chats tells only those, and keeps no record of itself", async () => {
    const run = day(() => ({
      ok: true,
      value: [goal(), goal({ id: "mt#20", chat: SECOND_NAME, conversationId: SECOND_CHAT })],
    }));
    const { sent, list } = await run.lookAt(11, onlyChats(run.deps, [SECOND_CHAT]));
    expect(sent.map((message) => message.goalId)).toEqual(["mt#20"]);
    expect(list.goals).toBe(1);
    expect(run.saves()).toBe(0);
  });
});
