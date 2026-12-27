/**
 * Tests for the running-work summary (mt#5588). Synthetic sources and windows only: no file,
 * clock or provider is read.
 */
import { describe, expect, test } from "bun:test";
import type { WindowFit } from "./recommendation";
import { runningWorkView, summarizeRunningWork, type RunningWork } from "./running-workers";
import { createFileAccumulator, type SourceUsage } from "./transcript-usage";

const FABLE = "claude-fable-5-2";
const OPUS = "claude-opus-5-6";
const AT = "2026-12-22T12:00:00.000Z";

interface Said {
  readonly id: string;
  readonly model?: string;
  readonly stop?: string;
  readonly output?: number;
}

const line = ({ id, model = FABLE, stop = "tool_use", output = 1_000 }: Said) =>
  JSON.stringify({
    type: "assistant",
    timestamp: AT,
    message: { id, model, stop_reason: stop, usage: { input_tokens: 0, output_tokens: output } },
  });

/** A source built by the real line reader, so its end marks are the real ones. */
function source(
  id: string,
  said: readonly Said[],
  extra: Partial<SourceUsage> & { readonly tail?: string } = {}
): SourceUsage {
  const { tail, ...rest } = extra;
  const file = createFileAccumulator();
  for (const s of said) file.push(line(s));
  if (tail !== undefined) file.push(tail);
  return {
    id,
    kind: "worker",
    order: 1,
    agentType: "private-agent-name",
    metaModel: null,
    metaFinished: false,
    ...file.finish(),
    ...rest,
  };
}

const known = (sources: readonly SourceUsage[]) => {
  const work = summarizeRunningWork({ kind: "read", sources });
  if (work.status !== "known") throw new Error(`unexpected ${work.status}`);
  return work;
};

describe("summarizeRunningWork", () => {
  test("a finished worker is left out and one whose file ends partway is running", () => {
    const work = known([
      source("ended", [{ id: "m1", stop: "end_turn" }]),
      source("marked", [{ id: "m2" }], { metaFinished: true }),
      source("partway", [{ id: "m3", stop: "end_turn" }], { tail: '{"type":"assis' }),
    ]);
    expect(work.workers).toBe(1);
    expect(work.workersByModel).toEqual([
      // 1,000 output tokens at 40 against a reference input price of 2.
      { model: "fable", count: 1, weightedTokens: 20_000 },
    ]);
  });

  test("groups workers by the model they use now, largest use first", () => {
    const work = known([
      // 500.03 output tokens at 20 against 2 is 5,000.3, shown whole.
      source("a", [{ id: "m1", model: OPUS, output: 500.03 }]),
      source("b", [{ id: "m2" }]),
      source("c", [{ id: "m3", model: OPUS }, { id: "m4" }]),
      source("d", [], { metaModel: "sonnet" }),
      source("e", [{ id: "m5", model: "private-model-name" }]),
    ]);
    expect(work.workers).toBe(5);
    expect(work.workersByModel).toEqual([
      { model: "fable", count: 2, weightedTokens: 50_000 },
      { model: "opus", count: 1, weightedTokens: 5_000 },
      // A model with no listed price has unknown use, never zero use.
      { model: "other", count: 1, weightedTokens: null },
      { model: "sonnet", count: 1, weightedTokens: 0 },
    ]);
  });

  test("main chats are counted apart, whether or not their last turn ended", () => {
    const work = known([
      source("chat", [{ id: "m1", stop: "end_turn" }], { kind: "main" }),
      source("w", [{ id: "m2" }]),
    ]);
    expect([work.workers, work.mainChats]).toEqual([1, 1]);
    expect(work.mainChatsByModel).toEqual([{ model: "fable", count: 1, weightedTokens: 20_000 }]);
  });

  test("a message present in two transcripts is counted once", () => {
    const work = known([
      source("first", [{ id: "shared" }, { id: "m1" }], { order: 1 }),
      source("copy", [{ id: "shared" }, { id: "m2" }], { order: 2 }),
    ]);
    expect(work.workersByModel).toEqual([{ model: "fable", count: 2, weightedTokens: 60_000 }]);
  });

  test("a failed read is unknown with its reason, never a zero", () => {
    for (const reason of ["unreadable", "time-limit"] as const) {
      expect(summarizeRunningWork({ kind: "unknown", reason })).toEqual({
        status: "unknown",
        reason,
      });
    }
  });

  test("no id, agent type or unlisted model name is returned", () => {
    const text = JSON.stringify(
      known([source("secret-worker-id", [{ id: "secret-message", model: "private-model-name" }])])
    );
    expect(text).not.toMatch(/secret|private/);
  });
});

const window = (
  scope: string,
  durationMinutes: number,
  headroomPercent: number,
  recentPerHour: number | null,
  demand: number | null = 5
): WindowFit => ({
  allowance: { limitId: "claude", scope, durationMinutes },
  verdict: "fits",
  reasons: [],
  usedPercent: 100 - headroomPercent,
  plannedUsedPercent: 100 - headroomPercent,
  lastReading: null,
  headroomPercent,
  demandPercent: demand === null ? null : { low: 1, median: 2, high: demand },
  demandBasis: "manual",
  projectedPercent: null,
  coverage: null,
  riskBand: null,
  resetAt: null,
  remainingMs: null,
  pace: {
    sustainablePerHour: null,
    recentPerHour,
    recentVsSustainable: "unknown",
    requiredPerHour: null,
  },
  evidence: { observedAt: null, expiresAt: null, freshness: "fresh" },
});

const FIVE: RunningWork = {
  status: "known",
  workers: 5,
  mainChats: 1,
  workersByModel: [{ model: "fable", count: 5, weightedTokens: 9 }],
  mainChatsByModel: [{ model: "opus", count: 1, weightedTokens: 1 }],
};
const SESSION = window("all", 300, 40, 20);
const WEEK = window("all", 10_080, 30, 2);
const NINETY = { durationMinutes: 90, bound: "high" } as const;

describe("runningWorkView", () => {
  test("shows the shared draw over the stated duration beside the stated demand", () => {
    const view = runningWorkView(FIVE, [{ windows: [WEEK, SESSION] }], NINETY);
    // The allowance left with the fewest points: 40 - 30 - 5 against 30 - 3 - 5.
    expect(view.summary).toBe(
      "5 Claude workers and 1 main chat are active on this machine, yours included; at the " +
        "recent pace all use together would draw 30 points of the all 300-minute allowance in " +
        "90 minutes, beside 5 stated for this job, with 40 left."
    );
    expect(view.sharedDraw).toEqual([
      {
        allowance: { scope: "all", durationMinutes: 10_080 },
        recentPerHour: 2,
        drawPercent: 3,
        statedDemandPercent: 5,
        headroomPercent: 30,
      },
      {
        allowance: { scope: "all", durationMinutes: 300 },
        recentPerHour: 20,
        drawPercent: 30,
        statedDemandPercent: 5,
        headroomPercent: 40,
      },
    ]);
  });

  test("the stated demand is read at the bound that decided the fit", () => {
    const view = runningWorkView(FIVE, [{ windows: [SESSION] }], { ...NINETY, bound: "low" });
    expect(view.summary).toContain("beside 1 stated for this job");
  });

  test("an unknown pace is said, and no draw is invented", () => {
    const view = runningWorkView(FIVE, [{ windows: [window("all", 300, 40, null)] }], NINETY);
    expect(view.summary).toBe(
      "5 Claude workers and 1 main chat are active on this machine, yours included; " +
        "recent pace unknown."
    );
    expect(view.sharedDraw[0]).toMatchObject({ recentPerHour: null, drawPercent: null });
  });

  test("without a duration the pace is shown and no total", () => {
    const view = runningWorkView(FIVE, [{ windows: [SESSION] }], {
      durationMinutes: null,
      bound: "high",
    });
    expect(view.summary).toEndWith(
      "; use of the all 300-minute allowance is growing 20 points an hour."
    );
    expect(view.sharedDraw[0]?.drawPercent).toBeNull();
  });

  test("a job with no stated demand is not given one", () => {
    const view = runningWorkView(FIVE, [{ windows: [window("all", 300, 40, 20, null)] }], NINETY);
    expect(view.summary).toEndWith("in 90 minutes, with 40 left.");
    expect(view.sharedDraw[0]?.statedDemandPercent).toBeNull();
  });

  test("one allowance shared by several options is listed once", () => {
    const fable = window("model:fable", 10_080, 8, 1);
    const view = runningWorkView(
      FIVE,
      [{ windows: [SESSION, fable] }, { windows: [SESSION] }],
      NINETY
    );
    expect(view.sharedDraw.map((d) => d.allowance.scope)).toEqual(["all", "model:fable"]);
  });

  test("the draw stops at the renewal, which the sentence says", () => {
    // 20 points left, renewing in 10 minutes, at 20 points an hour, under a 90-minute job.
    const renewing = { ...window("all", 300, 20, 20), remainingMs: 10 * 60_000 };
    const view = runningWorkView(FIVE, [{ windows: [renewing] }], NINETY);
    expect(view.summary).toEndWith(
      "; at the recent pace all use together would draw 3.3 points of the all 300-minute " +
        "allowance in the 10 minutes before it renews, beside 0.6 of the 5 stated for this " +
        "job, the part before it renews, with 20 left."
    );
    expect(view.sharedDraw[0]?.drawPercent).toBeCloseTo(10 / 3, 10);
  });

  test("an allowance about to renew does not hide the one that is the constraint", () => {
    const renewing = { ...SESSION, remainingMs: 10 * 60_000 };
    const view = runningWorkView(FIVE, [{ windows: [renewing, WEEK] }], NINETY);
    expect(view.summary).toContain("of the all 10080-minute allowance in 90 minutes");
  });

  const renewingIn = (minutes: number, headroom: number, demand: number) => ({
    ...window("all", 300, headroom, 10, demand),
    remainingMs: minutes * 60_000,
  });
  const TWO_HOURS = { durationMinutes: 120, bound: "high" } as const;

  test("only the stated demand that falls before the renewal is charged", () => {
    const view = runningWorkView(FIVE, [{ windows: [renewingIn(30, 40, 8)] }], TWO_HOURS);
    expect(view.summary).toContain("beside 2 of the 8 stated for this job, the part before");
    expect(view.sharedDraw[0]).toMatchObject({
      statedDemandPercent: 8,
      statedBeforeRenewalPercent: 2,
    });
  });

  test("a job that fits what is left before the renewal is not shown as short", () => {
    // 5 drawn and all 8 stated would pass the 10 left; 5 and 2 do not.
    const view = runningWorkView(FIVE, [{ windows: [renewingIn(30, 10, 8)] }], TWO_HOURS);
    expect(view.summary).toEndWith(
      "would draw 5 points of the all 300-minute allowance in the 30 minutes before it renews, " +
        "beside 2 of the 8 stated for this job, the part before it renews, with 10 left."
    );
  });

  test.each([
    [1, "in the 1 minute before it renews"],
    [1.04, "in the 1 minute before it renews"],
    [0.4, "in less than a minute before it renews"],
    [0.01, "in less than a minute before it renews"],
  ])("a renewal %p minutes away is worded as one", (minutes, said) => {
    const view = runningWorkView(FIVE, [{ windows: [renewingIn(minutes, 40, 8)] }], TWO_HOURS);
    expect(view.summary).toContain(said);
  });

  test("a renewal after the job ends changes nothing", () => {
    const later = { ...SESSION, remainingMs: 91 * 60_000 };
    const view = runningWorkView(FIVE, [{ windows: [later] }], NINETY);
    expect(view.summary).toContain("would draw 30 points");
    expect(view.summary).toContain("in 90 minutes");
  });

  test("unknown running work names the cause, gives no count and keeps the pace", () => {
    const say = (reason: "unreadable" | "time-limit") =>
      runningWorkView({ status: "unknown", reason }, [{ windows: [SESSION] }], NINETY).summary;
    expect(say("unreadable")).toStartWith(
      "Running work unknown: the local transcripts could not be read; at the recent pace"
    );
    expect(say("time-limit")).toStartWith(
      "Running work unknown: the local transcripts took longer than 3 seconds to read; "
    );
    expect(say("unreadable")).not.toMatch(/\b0\b/);
  });
});
