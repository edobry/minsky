import type { LocalFs } from "../capacity/local-sources";
import { describe, expect, test } from "bun:test";
import { readCodexReceipt, handleGoalCall, type GoalCallDeps } from "./standing-goals-call";
import { decideGoals, type GoalReading, type StepReading } from "./standing-goals";
import { planSpeak, type ToldRecord } from "./standing-goals-speak";
import { considerStart, noticeRecipient, type StartCheck } from "./standing-goals-notice";

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const CHAT = "Rules supervisor";
const GOAL = "mt#10";
const NAMED = "mt#11";
const SIDE = "mt#12";
const ON = { state: "on" } as const;
const at = (clock: string) => Date.parse(`2026-12-24T${clock}:00`);
const LAST = Date.parse("2026-12-23T21:18:00");
const TOLD = at("05:19");
const NOW = at("05:21");
const OWNER = { area: "rules", app: "codex" as const, holder: ID, since: "2026-12-01T00:00:00Z" };

function step(id: string): StepReading {
  return {
    id,
    title: id,
    kind: "implementation",
    status: "READY",
    tags: "[]",
    spec: "",
    openDependencies: 0,
    openAskIds: [],
    workerRunning: false,
    lastWorkMs: null,
    pullRequestOpenedMs: null,
    editedMs: null,
    claimedMs: null,
    createdMs: LAST,
  };
}

function replay(overrides: Partial<GoalReading> = {}) {
  const goal: GoalReading = {
    id: GOAL,
    title: "Short rules",
    status: "TODO",
    chat: CHAT,
    conversationId: ID,
    owner: OWNER,
    chatRunning: true,
    busyStretches: 3,
    createdMs: LAST,
    lastWorkMs: null,
    lastStepClosedMs: LAST,
    workerRunning: false,
    explained: new Map(),
    steps: [step(NAMED)],
    ...overrides,
  };
  const look = decideGoals({ ok: true, value: [goal] }, TOLD);
  const message = planSpeak(look, new Map(), TOLD, ON).messages[0];
  return { goal, message };
}

function check(): StartCheck {
  const { goal, message } = replay();
  if (!message?.notice) throw new Error("No standstill sent");
  const record: ToldRecord = {
    key: message.key,
    notice: message.notice,
    toldMs: TOLD,
    pickedUpMs: TOLD,
    receivedMs: TOLD,
  };
  return { goal, record, caller: { app: OWNER.app, conversationId: ID }, taskId: SIDE, nowMs: NOW };
}

describe("the December 23–24 standstill", () => {
  test("the first side start pauses once and the later side PR cannot reset the deadline", async () => {
    const input = check();
    const claimed = new Set<string>();
    const take = async (record: ToldRecord) => {
      if (claimed.has(record.key)) return false;
      claimed.add(record.key);
      return true;
    };
    const results = await Promise.all([considerStart(input, take), considerStart(input, take)]);
    const pauses = results.filter((entry) => entry !== null);
    expect(pauses).toHaveLength(1);
    for (const phrase of [GOAL, NAMED, "21:18", "Priority", "ask", "BLOCKED"]) {
      expect(pauses[0]).toContain(phrase);
    }

    const side = { ...step(SIDE), pullRequestOpenedMs: at("05:52") };
    const after = { ...input.goal, steps: [...input.goal.steps, side] };
    const later = at("08:00");
    const plan = planSpeak(
      decideGoals({ ok: true, value: [after] }, later),
      new Map([[input.record.key, input.record]]),
      later,
      ON
    );
    expect(plan.lines).toMatchObject([{ goalId: GOAL, sinceMs: LAST, toldMs: TOLD }]);
    expect(plan.messages).toEqual([]);
  });

  test("a worker on the next step needs neither a message nor a pause", async () => {
    const { goal, message } = replay({ steps: [{ ...step(NAMED), workerRunning: true }] });
    expect(message).toBeUndefined();
    expect(await considerStart({ ...check(), goal }, async () => true)).toBeNull();
  });

  test("an unreadable goal reports the failure and allows a start", async () => {
    const { goal } = replay({ unreadable: "owner missing" });
    const plan = planSpeak(decideGoals({ ok: true, value: [goal] }, NOW), new Map(), NOW, ON);
    expect(plan.lines).toMatchObject([{ kind: "could-not-look" }]);
    expect(await considerStart({ ...check(), goal }, async () => true)).toBeNull();
  });
});

test("the hook offers Codex context and requires proof from that chat before a single pause", async () => {
  const { goal, record, caller } = check();
  const signal = { ...caller, key: record.key, chat: CHAT, goalId: GOAL };
  const row: ToldRecord = {
    ...record,
    body: "Your goal is waiting",
    rowId: OTHER,
    agent: `com.openai.codex:conv:${ID}`,
    receivedMs: undefined,
    pickedUpMs: null,
  };
  const actions: string[] = [];
  const deps: GoalCallDeps = {
    read: async () => ({ goal, record: row }),
    current: async () => true,
    receipt: async () => false,
    advance: async (_record, action) => {
      actions.push(action);
      if (action === "offer") row.pickedUpMs = NOW;
      if (action === "receive") row.receivedMs = NOW;
      if (action === "pause") row.paused = true;
      return true;
    },
  };
  const post = { event: "result" as const, response: {} };
  const start = { event: "start" as const, taskId: SIDE };
  expect(await handleGoalCall(signal, post, deps, NOW)).toMatchObject({
    context: expect.stringContaining(row.body ?? ""),
  });
  expect(await handleGoalCall(signal, start, deps, NOW)).toEqual({});
  expect(actions).toEqual(["offer"]);
  const delivered = { ...deps, receipt: async () => true };
  expect(
    await handleGoalCall(signal, start, { ...delivered, current: async () => false }, NOW)
  ).toEqual({});
  expect(await handleGoalCall(signal, start, delivered, NOW)).toMatchObject({
    deny: expect.stringContaining(GOAL),
  });
  expect(await handleGoalCall(signal, start, delivered, NOW)).toEqual({});
  expect(actions).toEqual(["offer", "receive", "pause"]);
});

test("no receipt, handover, wrong app and legacy notices cannot pause a start", async () => {
  const input = check();
  const { goal, record } = input;
  const successor = { ...OWNER, holder: OTHER };
  const renewed = { ...OWNER, since: "2026-12-24T10:20:00Z" };
  expect(noticeRecipient({ ...goal, owner: renewed })).not.toBe(noticeRecipient(goal));
  const variants: Partial<StartCheck>[] = [
    { record: { ...record, receivedMs: undefined } },
    { record: { ...record, receivedMs: NOW + 1 } },
    { record: { ...record, notice: undefined } },
    { record: { ...record, uncertain: true } },
    { record: { ...record, key: "other" } },
    { goal: { ...goal, owner: successor, conversationId: OTHER } },
    { goal: { ...goal, owner: renewed } },
    { goal: { ...goal, ambiguousChat: true } },
    { goal: { ...goal, steps: [] } },
    { caller: { app: "claude", conversationId: ID } },
    { caller: { app: OWNER.app, conversationId: OTHER } },
  ];
  let attempts = 0;
  for (const variant of variants) {
    expect(
      await considerStart({ ...input, ...variant }, async () => {
        attempts++;
        return true;
      })
    ).toBeNull();
  }
  expect(attempts).toBe(0);
});

test("an unnamed sibling under the same goal still pauses, even if it was just filed", async () => {
  const input = check();
  for (const createdMs of [LAST, NOW]) {
    const goal = { ...input.goal, steps: [step(NAMED), { ...step(SIDE), createdMs }] };
    expect(await considerStart({ ...input, goal }, async () => true)).toContain(NAMED);
  }
});

test("a side worker cannot hide an unanswered notice when the holder is gone or ambiguous", async () => {
  const input = check();
  const later = at("08:00");
  const told = new Map([[input.record.key, input.record]]);
  const missing = {
    ...input.goal,
    conversationId: null,
    owner: undefined,
    chatRunning: false,
    busyStretches: null,
  };
  for (const binding of [
    missing,
    { ...missing, ambiguousChat: true },
    { ...missing, unreadable: "unreadable register" },
  ]) {
    const goal = { ...binding, steps: [step(NAMED), { ...step(SIDE), workerRunning: true }] };
    const plan = planSpeak(decideGoals({ ok: true, value: [goal] }, later), told, later, ON);
    expect(plan.lines).toMatchObject([{ goalId: GOAL, sinceMs: LAST, toldMs: TOLD }]);
    expect(plan.messages).toEqual([]);
    expect(await considerStart({ ...input, goal }, async () => true)).toBeNull();
  }
  const answered = { ...missing, steps: [{ ...step(NAMED), lastWorkMs: later }] };
  expect(
    planSpeak(decideGoals({ ok: true, value: [answered] }, later), told, later, ON).lines
  ).toEqual([]);
});

test("a goal step, a filed wait or a stated priority never consumes the one pause", async () => {
  const input = check();
  const { goal } = input;
  const variants: Partial<StartCheck>[] = [
    { taskId: NAMED },
    { taskId: GOAL },
    // Only a verified descendant of a named step belongs to the delivered scope.
    { taskId: SIDE, goal: { ...goal, steps: [{ ...step(SIDE), above: [step(NAMED)] }] } },
    { goal: { ...goal, steps: [{ ...step(NAMED), openAskIds: ["ask#9"] }] } },
    { goal: { ...goal, steps: [{ ...step(NAMED), status: "BLOCKED" }] } },
    { goal: { ...goal, spec: `Priority ${TOLD}: live incident` } },
    { goal: { ...goal, openAsks: [{ taskId: GOAL, id: "ask#9", createdMs: NOW }] } },
  ];
  let attempts = 0;
  for (const variant of variants)
    expect(
      await considerStart({ ...input, ...variant }, async () => {
        attempts++;
        return true;
      })
    ).toBeNull();
  expect(attempts).toBe(0);
});

test("a priority explanation is visible until work on a named step resumes", () => {
  const { goal, record } = check();
  const given = { ...goal, spec: `Priority ${TOLD}: active incident` };
  const plan = (current: GoalReading) =>
    planSpeak(
      decideGoals({ ok: true, value: [current] }, NOW),
      new Map([[record.key, record]]),
      NOW,
      ON
    );
  expect(plan(given).lines[0]?.text).toContain("active incident");
  const resumed = { ...given, steps: [{ ...step(NAMED), workerRunning: true }] };
  expect(plan(resumed).lines).toEqual([]);
});

test("an answer does not vanish when its ask closes or a recorded block lifts", async () => {
  const input = check();
  const goal = { ...input.goal, waits: [{ id: NAMED, atMs: NOW }] };
  expect(await considerStart({ ...input, goal }, async () => true)).toBeNull();
  const side = { ...goal, waits: [{ id: SIDE, atMs: NOW }] };
  expect(await considerStart({ ...input, goal: side }, async () => true)).toContain(GOAL);
});

test("receipt lookup reads only the current file for the exact conversation and verifies its header", async () => {
  const name = `rollout-2026-12-24T05-20-00-${ID}.jsonl`;
  const event = JSON.stringify({
    type: "response_item",
    timestamp: new Date(NOW).toISOString(),
    payload: {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "proof" }],
    },
  });
  const reads: string[] = [];
  let owner = OTHER;
  const fs: LocalFs = {
    readdir: async (path) => {
      const component = ["2026", "12", "24"][path.split("/").length - 1];
      return component ? [{ name: component, kind: "dir" }] : [{ name, kind: "file" }];
    },
    read: async (path, window) => {
      reads.push(path);
      return {
        text:
          window.from === "start"
            ? `${JSON.stringify({ type: "session_meta", payload: { id: owner } })}\n`
            : event,
        coversFile: true,
      };
    },
  };
  const checkReceipt = () =>
    readCodexReceipt(fs, "root", ID, "proof", TOLD, new AbortController().signal, NOW);
  expect(await checkReceipt()).toBe(false);
  expect(reads).toHaveLength(1);
  owner = ID;
  expect(await checkReceipt()).toBe(true);
  expect(new Set(reads)).toEqual(new Set([`root/2026/12/24/${name}`]));
});
