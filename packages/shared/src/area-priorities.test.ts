import { describe, expect, test } from "bun:test";
import {
  isAreaOrder,
  modelKey,
  previewAreas,
  trialFor,
  type TrialArea,
  type AreaTrial,
} from "./area-priorities";

const CORE = "core";
const WEB = "web";
const DOCS = "docs";
const rank = "rank";
const CLAUDE = "Claude";
const FABLE = "Fable";
const first = (trial: AreaTrial) => previewAreas(trial, rank).rows[0];
function scenario(...requests: Partial<TrialArea>[]): AreaTrial {
  const trial = trialFor([CORE, WEB, DOCS].slice(0, requests.length));
  return {
    ...trial,
    slots: 1,
    machine: 4,
    areas: trial.areas.map((area, i) => ({ ...area, jobs: 1, minutes: 10, ...requests[i] })),
  };
}

describe("advisory allocation for the next hour", () => {
  test("awards the last place once, and respects both physical and requested concurrency", () => {
    const trial = scenario({}, {});
    const run = (slots: number, machine = 4) => previewAreas({ ...trial, slots, machine }, rank);
    expect(run(1).rows.map((r) => [r.starts, r.eligibleWait])).toEqual([
      [[0], 0],
      [[10], 10],
    ]);
    expect(run(2).rows.map((r) => r.starts)).toEqual([[0], [0]]);
    expect(run(4).rows.map((r) => r.starts)).toEqual([[0], [0]]);
    expect(run(2, 1).rows[1]?.reason).toBe("machine");
    expect(run(2, 0).rows.every((r) => r.starts.length === 0)).toBe(true);
  });

  test("lends to ready work until a returning dependency can take the next safe opening", () => {
    const trial = scenario({ readyAt: 5 }, { jobs: 2 }, { paused: true });
    const { rows } = previewAreas(trial, rank);
    expect(rows[0]).toMatchObject({ reason: "dependency", starts: [10], eligibleWait: 5 });
    expect(rows[1]).toMatchObject({ starts: [0, 20], workerMinutes: 20 });
    expect(rows[2]).toMatchObject({ reason: "paused", starts: [], eligibleWait: 0 });
  });

  test("a start interval never blocks other areas and still applies with multiple slots", () => {
    const trial = scenario({ jobs: 3, gap: 25 }, { jobs: 2 });
    const { rows } = previewAreas({ ...trial, slots: 2 }, rank);
    expect(rows[0]?.starts).toEqual([0, 25, 50]);
    expect(rows[1]?.starts).toEqual([0, 10]);
  });

  test("existing commitments survive holds and never grant an extra place", () => {
    const trial = scenario({ paused: true, running: 15 }, { minutes: 60 });
    const { rows } = previewAreas({ ...trial, hold: 7 }, rank);
    expect(rows[0]).toMatchObject({ starts: [], workerMinutes: 15 });
    expect(rows[1]).toMatchObject({
      reason: "hold",
      starts: [15],
      eligibleWait: 8,
      workerMinutes: 45,
    });
  });

  test("each group's two allowances must both cover a start, even with unused weekly room", () => {
    const trial = scenario({ group: "Gemini" }, { group: "Other" }, { group: "Gemini" });
    trial.pools.Gemini = { short: 1, week: 9 };
    trial.pools.Other = { short: 5, week: 0 };
    const { rows } = previewAreas({ ...trial, slots: 3 }, rank);
    expect(rows[0]?.starts).toEqual([0]);
    expect(rows[1]).toMatchObject({ reason: "week", starts: [] });
    expect(rows[2]).toMatchObject({ reason: "short", starts: [] });
    expect(trial.pools.Gemini).toEqual({ short: 1, week: 9 });
  });

  test("stale or missing readings do not send pinned work to a different group", () => {
    const trial = scenario({ group: "Gemini" }, { group: "Other" });
    trial.pools.Gemini = null;
    const { rows } = previewAreas(trial, rank);
    expect(rows[0]).toMatchObject({ starts: [], reason: "unknown" });
    expect(rows[1]?.starts).toEqual([0]);
  });

  test("leaves an exhausted model pinned while ordinary work can use the same group", () => {
    const trial = scenario({ group: CLAUDE, model: FABLE }, { group: CLAUDE });
    const key = modelKey(CLAUDE, FABLE);
    expect(first(trial)).toMatchObject({ model: FABLE, starts: [], reason: "modelUnknown" });
    trial.models.set(key, { short: 5, week: 0 });
    for (const policy of [rank, "equal", "weighted"] as const) {
      const { rows } = previewAreas(trial, policy);
      expect(rows[0]).toMatchObject({ starts: [], reason: "modelWeek", eligibleWait: 0 });
      expect(rows[1]?.starts).toEqual([0]);
    }
    trial.models.set(key, { short: 0, week: 1 });
    expect(first(trial)?.reason).toBe("modelShort");
  });

  test("charges both ceilings once and shares a model allowance across areas within its group", () => {
    const trial = scenario(
      { group: CLAUDE, model: FABLE },
      { group: CLAUDE, model: " fable " },
      { group: "Other", model: FABLE }
    );
    trial.slots = 3;
    trial.models.set(modelKey(CLAUDE, FABLE), { short: 1, week: 2 });
    trial.models.set(modelKey("Other", FABLE), { short: 1, week: 1 });
    const { rows } = previewAreas(trial, rank);
    expect(rows.map((r) => r.starts)).toEqual([[0], [], [0]]);
    expect(rows[1]?.reason).toBe("modelShort");
    expect(trial.models.get(modelKey(CLAUDE, FABLE))).toEqual({ short: 1, week: 2 });

    trial.pools.Claude = { short: 8, week: 1 };
    expect(previewAreas(trial, rank).rows[1]?.reason).toBe("week");
    trial.pools.Claude = null;
    expect(first(trial)?.reason).toBe("unknown");
  });

  test("counts only the part of an existing reservation inside the hour and separates new work", () => {
    const trial = scenario({ running: 20 }, { running: 90 });
    trial.hold = 60;
    expect(previewAreas(trial, rank).rows).toMatchObject([
      { starts: [], workerMinutes: 20, runningMinutes: 20 },
      { starts: [], workerMinutes: 60, runningMinutes: 60 },
    ]);
    expect(first(scenario({ running: 20 }))).toMatchObject({
      starts: [20],
      workerMinutes: 30,
      runningMinutes: 20,
    });
  });

  test("weights are inputs, not derived from rank, and charge time rather than starts", () => {
    const trial = scenario({ jobs: 6, weight: 2 }, { jobs: 6 });
    const minutes = (policy: "rank" | "equal" | "weighted") =>
      previewAreas(trial, policy).rows.map((r) => r.workerMinutes);
    expect(minutes("rank")).toEqual([60, 0]);
    expect(minutes("equal")).toEqual([30, 30]);
    expect(minutes("weighted")).toEqual([40, 20]);
    expect(first(trial)?.starts[0]).toBe(0);
    const unequal = scenario({ minutes: 30, jobs: 2 }, { jobs: 6 });
    expect(previewAreas(unequal, "equal").rows.map((r) => r.starts)).toEqual([[0], [30, 40, 50]]);
  });

  test("charges recent service, running work and each new reservation before comparing again", () => {
    const trial = scenario({ jobs: 3 }, { jobs: 2, recent: 5 }, { running: 40 });
    const { rows } = previewAreas({ ...trial, slots: 3 }, "weighted");
    expect(rows.map((r) => r.starts[0])).toEqual([0, 0, 20]);
    expect(rows[0]?.starts).toEqual([0, 10, 20]);
  });
});

test("the browser and the store accept only ordered, unique register keys", () => {
  expect(isAreaOrder([])).toBe(true);
  expect(isAreaOrder([CORE, WEB])).toBe(true);
  for (const invalid of [[CORE, CORE], [""], ["  x"], ["a\nb"], [3], {}, null]) {
    expect(isAreaOrder(invalid)).toBe(false);
  }
});
