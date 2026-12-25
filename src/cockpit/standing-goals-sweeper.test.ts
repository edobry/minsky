/**
 * The hourly look at the main goals in the Cockpit (mt#6195): what one tick keeps and reports,
 * and what the first page is served. All data is made up.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "http";
import express from "express";
import type { LookOutcome, StandingGoalsList } from "@minsky/domain/watch/standing-goals-look";
import { mountStandingGoalsRoutes, type StandingGoalsResponse } from "./routes/standing-goals";
import {
  _resetStandingGoalsListForTest,
  getStandingGoalsList,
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

const outcome = (found: StandingGoalsList): LookOutcome => ({
  list: found,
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
    expect(getStandingGoalsList()).toBeNull();
  });

  test("a look that worked is kept for the first page, and the tick succeeded", async () => {
    const found = list();
    expect(await runStandingGoalsTick(async () => outcome(found))).toEqual({ ok: true });
    expect(getStandingGoalsList()).toBe(found);
  });

  test("a look that failed is kept as that, and the tick reports the failure", async () => {
    const failed = list({ state: "could-not-look", reason: "no database", goals: 0 });
    expect(await runStandingGoalsTick(async () => outcome(failed))).toEqual({ ok: false });
    expect(getStandingGoalsList()?.state).toBe("could-not-look");
  });
});

describe("GET /api/standing-goals", () => {
  async function get(found: StandingGoalsList | null, now: number): Promise<StandingGoalsResponse> {
    const app = express();
    mountStandingGoalsRoutes(app, { getList: () => found, now: () => now });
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
    const body = await get(list(), LOOKED_AT + 60_000);
    expect(body.list?.goals).toBe(2);
    expect(body.now).toBe(LOOKED_AT + 60_000);
    expect(body.staleAfterMs).toBe(90 * 60 * 1000);
  });

  test("a Cockpit that has not looked yet says so with null", async () => {
    expect((await get(null, LOOKED_AT)).list).toBeNull();
  });
});
