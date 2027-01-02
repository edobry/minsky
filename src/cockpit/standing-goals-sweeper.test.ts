/**
 * The hourly look at the main goals in the Cockpit (mt#6195): what one tick keeps and reports,
 * and what the first page is served. All data is made up.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "http";
import express from "express";
import type { GoalQuestions } from "@minsky/domain/watch/standing-goals";
import type { ListLine } from "@minsky/domain/watch/standing-goals-speak";
import type { LookOutcome, StandingGoalsList } from "@minsky/domain/watch/standing-goals-look";
import { mountStandingGoalsRoutes, type StandingGoalsResponse } from "./routes/standing-goals";
import {
  _resetStandingGoalsListForTest,
  getStandingGoalsSnapshot,
  runStandingGoalsTick,
  STANDING_GOALS_SWEEP_INTERVAL_MS,
} from "./standing-goals-sweeper";

const LOOKED_AT = Date.parse("2026-12-22T16:00:00Z");

function list(overrides: Partial<StandingGoalsList> = {}): StandingGoalsList {
  return {
    lookedAtMs: LOOKED_AT,
    state: "looked",
    goals: 2,
    toldWaiting: 0,
    messages: "on",
    lines: [],
    notes: [],
    ...overrides,
  };
}

const GOAL = { id: "mt#10", title: "Review the comparison", chat: "Rules supervisor" };
const NOW = LOOKED_AT + 20 * 60_000;
const STEP = "mt#11";
const FIRST = "ask#1";
const SECOND = "ask#2";
const WAIT = "waits-for-answer";
const separate: ListLine = {
  goalId: GOAL.id,
  title: GOAL.title,
  chat: GOAL.chat,
  kind: "cannot-reach",
  toldMs: null,
  sinceMs: null,
  text: "Cannot reach this chat.",
  steps: [],
  askIds: [],
};
const waiting: ListLine = {
  ...separate,
  kind: WAIT,
  text: `Waits for an answer: ${FIRST} on ${STEP}, ${SECOND} on ${STEP}.`,
  askIds: [FIRST, SECOND],
};

const outcome = (found: StandingGoalsList): LookOutcome => ({
  list: found,
  questionGoals: found.state === "looked" ? [GOAL] : [],
  sent: [],
  wouldSend: [],
});

const servers: Server[] = [];

afterEach(async () => {
  _resetStandingGoalsListForTest();
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
  );
});

describe("one tick", () => {
  test("it looks once an hour", () => {
    expect(STANDING_GOALS_SWEEP_INTERVAL_MS).toBe(60 * 60 * 1000);
  });

  test("before the first look there is no list, which is not an empty one", () => {
    expect(getStandingGoalsSnapshot()).toBeNull();
  });

  test("a look that worked is kept for the first page, and the tick succeeded", async () => {
    const found = list();
    expect(await runStandingGoalsTick(async () => outcome(found))).toEqual({ ok: true });
    // The snapshot pairs the original list with the goals that can receive new questions.
    expect(getStandingGoalsSnapshot()?.list).toBe(found);
    expect(getStandingGoalsSnapshot()?.questionGoals).toEqual([GOAL]);
  });

  test("a look that failed is kept as that, and the tick reports the failure", async () => {
    const failed = list({ state: "could-not-look", reason: "no database", goals: 0 });
    expect(await runStandingGoalsTick(async () => outcome(failed))).toEqual({ ok: false });
    expect(getStandingGoalsSnapshot()?.list.state).toBe("could-not-look");
  });
});

describe("GET /api/standing-goals", () => {
  async function get(
    now: number,
    readQuestions: (goalIds: string[], nowMs: number) => Promise<GoalQuestions> = async () =>
      new Map()
  ): Promise<StandingGoalsResponse> {
    const app = express();
    mountStandingGoalsRoutes(app, { readQuestions, now: () => now });
    const server = app.listen(0, "127.0.0.1");
    servers.push(server);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no ephemeral port");
    const res = await fetch(`http://127.0.0.1:${address.port}/api/standing-goals`);
    expect(res.status).toBe(200);
    return (await res.json()) as StandingGoalsResponse;
  }

  test("it serves the last look, the clock, and how old a look may be", async () => {
    await runStandingGoalsTick(async () => outcome(list()));
    const body = await get(LOOKED_AT + 60_000);
    expect(body.list?.goals).toBe(2);
    expect(body.now).toBe(LOOKED_AT + 60_000);
    expect(body.staleAfterMs).toBe(90 * 60 * 1000);
  });

  test("a Cockpit that has not looked yet says so with null", async () => {
    expect((await get(LOOKED_AT)).list).toBeNull();
  });

  // mt#6707: the hourly look named two asks even after the operator had answered both.
  test("each read drops answered questions from both text and links, leaving the hourly assessment intact", async () => {
    const found = list({ goals: 1, lines: [waiting, separate] });
    await runStandingGoalsTick(async () => outcome(found));

    const one = await get(
      NOW,
      async () => new Map([[GOAL.id, [{ id: SECOND, taskId: STEP, createdMs: LOOKED_AT }]]])
    );
    const none = await get(NOW + 60_000);

    expect(one.list?.lines).toEqual([
      { ...waiting, text: `Waits for an answer: ${SECOND} on ${STEP}.`, askIds: [SECOND] },
      separate,
    ]);
    expect(none.list).toEqual({ ...found, lines: [separate] });
    expect(getStandingGoalsSnapshot()?.list.lines).toEqual([waiting, separate]);
  });

  test("a new question can appear on a goal with no previous lines, in one read for all goals", async () => {
    const other = { ...GOAL, id: "mt#20", title: "Another goal" };
    await runStandingGoalsTick(async () => ({ ...outcome(list()), questionGoals: [GOAL, other] }));
    const calls: Array<[string[], number]> = [];

    const body = await get(NOW, async (ids, now) => {
      calls.push([ids, now]);
      return new Map([[other.id, [{ id: "ask#3", taskId: "mt#21", createdMs: NOW }]]]);
    });

    expect(calls).toEqual([[[GOAL.id, other.id], NOW]]);
    expect(body.list?.lines).toEqual([
      expect.objectContaining({
        kind: WAIT,
        goalId: other.id,
        title: other.title,
        text: "Waits for an answer: ask#3 on mt#21.",
        askIds: ["ask#3"],
      }),
    ]);
    expect(body.list?.lookedAtMs).toBe(LOOKED_AT);
  });

  test("only the goal that outgrew the task limit loses its old question links", async () => {
    const small = { ...GOAL, id: "mt#22" };
    await runStandingGoalsTick(async () => ({
      ...outcome(list({ lines: [waiting, separate] })),
      questionGoals: [GOAL, small],
    }));

    const body = await get(
      NOW,
      async () =>
        new Map([
          [GOAL.id, null],
          [small.id, [{ id: SECOND, taskId: small.id, createdMs: NOW }]],
        ])
    );

    expect(body.list?.lines).toEqual([
      expect.objectContaining({
        kind: "could-not-look",
        goalId: GOAL.id,
        text: expect.stringContaining("tasks"),
        askIds: [],
      }),
      separate,
      expect.objectContaining({ kind: WAIT, goalId: small.id, askIds: [SECOND] }),
    ]);
  });

  test("a failed question read leaves a visible warning, retains other lines and recovers on the next read", async () => {
    const found = list({ goals: 1, lines: [waiting, separate] });
    await runStandingGoalsTick(async () => outcome(found));

    const failed = await get(NOW, async () => {
      throw new Error("private database detail");
    });
    const recovered = await get(NOW + 60_000);

    expect(failed.list?.lines).toEqual([
      expect.objectContaining({
        kind: "could-not-look",
        goalId: GOAL.id,
        text: expect.stringContaining("questions"),
        askIds: [],
      }),
      separate,
    ]);
    expect(JSON.stringify(failed.list)).not.toContain("private database detail");
    expect(recovered.list?.lines).toEqual([separate]);
  });
});
