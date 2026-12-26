import { describe, expect, test } from "bun:test";
import { measureResetGain, type ResetGainInput, type ResetGainWindow } from "./reset-gain";

const START = Date.parse("2026-12-25T21:50:00Z");
const PUSH_MS = 3_400_000;
const ADJACENT_MS = 2_145_000;
const LAST = START + PUSH_MS;
const REFILL = Date.parse("2026-12-25T22:49:10.875Z");
const STOP = REFILL + 12_345;
const HOUR = 3_600_000;
const PERIOD = "private-allowance-epoch";
const MONTHLY = 91;

function interval(
  at: number,
  duration: number,
  before: number,
  after: number,
  period = PERIOD
): ResetGainWindow {
  return {
    start: { at, usedPercent: before, period },
    end: { at: at + duration, usedPercent: after, period },
    resolutionPoints: 1,
  };
}

const push = interval(START, PUSH_MS, 50, 73);
const adjacent = interval(START - ADJACENT_MS, ADJACENT_MS, 48, 50);
const comparable = interval(START - 48 * HOUR, PUSH_MS, 20, 26, "independent-period");
const episode: ResetGainInput = {
  kind: "weekly",
  pushStartedAt: START,
  stoppedAt: STOP,
  firstRefillAt: REFILL,
  accelerated: push,
  adjacent,
  comparable,
  monthlyFeeUsd: MONTHLY,
  billChangeUsd: 0,
  displacedCostUsd: 0,
};

describe("measureResetGain", () => {
  test("normalizes both ordinary rates to the exact old-period observation interval", () => {
    const result = measureResetGain(episode);

    expect(result.accelerated).toMatchObject({
      startAt: START,
      endAt: LAST,
      durationMs: PUSH_MS,
      consumedPoints: 23,
      startingRoomPoints: 50,
      unusedPoints: 27,
      fractionOfStartingRoom: 0.46,
      resolutionPoints: 1,
    });
    expect(result.accelerated?.pointsPerHour).toBeCloseTo((23 * HOUR) / PUSH_MS);
    expect(result.adjacent?.pointsPerHour).toBeCloseTo((2 * HOUR) / ADJACENT_MS);
    expect(result.comparable?.pointsPerHour).toBeCloseTo((6 * HOUR) / PUSH_MS);
    expect(result.incrementalPoints?.low).toBe(17);
    expect(result.incrementalPoints?.high).toBeCloseTo(19.82983683, 7);
    expect(result.confidence).toBe("observational");
  });

  test("allocates weekly subscription value without turning utilization into savings", () => {
    const result = measureResetGain(episode);

    const weeklyFee = (MONTHLY * 12) / 52;
    expect(result.planValueUsd?.low).toBeCloseTo(weeklyFee * 0.17, 8);
    expect(result.planValueUsd?.high).toBeCloseTo(weeklyFee * 0.1982983683, 8);
    expect(result.billChangeUsd).toBe(0);
    expect(result.displacedCostUsd).toBe(0);
    expect(result.cashChangeUsd).toBe(0);
    expect(result).not.toHaveProperty("monthlyFeeUsd");
    expect(JSON.stringify(result)).not.toContain(PERIOD);
    expect(JSON.stringify(result)).not.toContain(comparable.start.period);
  });

  test("unknown fee, bill change or displaced payment stays unknown independently", () => {
    const gain = measureResetGain({ ...episode, monthlyFeeUsd: null, displacedCostUsd: null });
    expect(gain.incrementalPoints?.low).toBe(17);
    expect(gain.planValueUsd).toBeNull();
    expect(gain.billChangeUsd).toBe(0);
    expect(gain.displacedCostUsd).toBeNull();
    expect(gain.cashChangeUsd).toBeNull();

    expect(measureResetGain({ ...episode, billChangeUsd: null }).cashChangeUsd).toBeNull();
    const verified = measureResetGain({ ...episode, billChangeUsd: 3, displacedCostUsd: 5 });
    expect(verified.cashChangeUsd).toBe(-2);
  });

  test("counts lag from the first observed local refill, excluding it from the old period", () => {
    const gain = measureResetGain(episode);

    expect(gain.firstRefillAt).toBe(REFILL);
    expect(gain.refillGapMs).toBe(150_875);
    expect(gain.stopLagMs).toBe(12_345);
    expect(gain.acceleratedAfterRefillMs).toBe(12_345);
    expect(gain.accelerated?.durationMs).toBe(PUSH_MS);
  });

  test("stopping before refill has a signed lag and no new-period acceleration", () => {
    const gain = measureResetGain({ ...episode, stoppedAt: LAST });

    expect(gain.stopLagMs).toBe(-150_875);
    expect(gain.acceleratedAfterRefillMs).toBe(0);
  });

  test("does not infer the first refill or stop from the final meter reading", () => {
    const missed = measureResetGain({ ...episode, firstRefillAt: null });
    expect(missed.refillGapMs).toBeNull();
    expect(missed.stopLagMs).toBeNull();
    expect(missed.acceleratedAfterRefillMs).toBeNull();
    expect(missed.confidence).not.toBe("observational");

    const interrupted = measureResetGain({ ...episode, stoppedAt: null });
    expect(interrupted.stopLagMs).toBeNull();
    expect(interrupted.acceleratedAfterRefillMs).toBeNull();
    expect(interrupted.accelerated?.consumedPoints).toBe(23);
  });

  test("does not credit work beyond the stop or after an early refill to expiring room", () => {
    for (const timing of [{ stoppedAt: LAST - 1 }, { firstRefillAt: LAST }]) {
      const gain = measureResetGain({ ...episode, ...timing });

      expect(gain.incrementalPoints).toBeNull();
      expect(gain.planValueUsd).toBeNull();
      expect(gain.confidence).toBe("unknown");
    }
  });

  test("an impossible stop before the dispatch is not an early successful stop", () => {
    const gain = measureResetGain({ ...episode, stoppedAt: START - 1 });

    expect(gain.stopLagMs).toBeNull();
    expect(gain.acceleratedAfterRefillMs).toBeNull();
    expect(gain.incrementalPoints).toBeNull();
    expect(gain.flags).toContain("outside-push");
  });

  test("a push begun after the observed refill has only new-period acceleration", () => {
    const gain = measureResetGain({ ...episode, firstRefillAt: START - 1 });

    expect(gain.acceleratedAfterRefillMs).toBe(STOP - START);
    expect(gain.refillGapMs).toBeNull();
    expect(gain.incrementalPoints).toBeNull();
  });

  test("a partly observed push does not fill missing time or invent meter precision", () => {
    const partial = interval(START + PUSH_MS / 2, PUSH_MS / 2, 55, 65);

    const gain = measureResetGain({
      ...episode,
      accelerated: { ...partial, resolutionPoints: null },
    });

    expect(gain.accelerated?.resolutionPoints).toBeNull();
    expect(gain.flags).toContain("censored");
    expect(gain.flags).toContain("unknown-resolution");
    expect(gain.confidence).toBe("limited");
    expect(gain.incrementalPoints?.low).toBe(7);
  });

  test("meter and work evidence remain independent with incomplete receipts", () => {
    const gain = measureResetGain({
      ...episode,
      accelerated: {
        ...push,
        start: { ...push.start, usedPercent: null },
        tokens: 1,
        usefulCompletions: -1,
      },
      adjacent: { ...adjacent, tokens: 0, usefulCompletions: 1 },
      comparable: { ...comparable, tokens: 2, usefulCompletions: 1 },
    });

    expect(gain.accelerated?.unusedPoints).toBe(27);
    expect(gain.incrementalPoints).toBeNull();
    expect(gain.tokenDelta).toEqual({ low: -1, high: 1 });
    expect(gain.usefulCompletionDelta).toBeNull();
  });

  test("a missing push sample and invalid financial inputs leave no value estimate", () => {
    const gain = measureResetGain({
      ...episode,
      accelerated: null,
      billChangeUsd: Number.NaN,
      displacedCostUsd: -1,
    });

    expect(gain.accelerated).toBeNull();
    expect(gain.planValueUsd).toBeNull();
    expect(gain.billChangeUsd).toBeNull();
    expect(gain.displacedCostUsd).toBeNull();
    expect(gain.cashChangeUsd).toBeNull();
    expect(gain.confidence).toBe("unknown");
  });

  test("caps incremental use by the usable room even if more consumption was observed", () => {
    const result = measureResetGain({ ...episode, usableRoomPoints: 4 });

    expect(result.incrementalPoints).toEqual({ low: 4, high: 4 });
    expect(result.accelerated?.consumedPoints).toBe(23);
    expect(measureResetGain({ ...episode, usableRoomPoints: 80 }).usableRoomPoints).toBe(50);
    expect(measureResetGain({ ...episode, usableRoomPoints: null }).incrementalPoints).toBeNull();
  });

  test("ordinary pace equal to or faster than the observed pace adds no plan value", () => {
    const control = interval(START, PUSH_MS, 50, 51);
    const gain = measureResetGain({ ...episode, accelerated: control });

    expect(gain.incrementalPoints).toEqual({ low: 0, high: 0 });
    expect(gain.planValueUsd).toEqual({ low: 0, high: 0 });
  });

  test("a no-push control cannot claim a gain from a rising meter", () => {
    const gain = measureResetGain({ ...episode, pushStartedAt: null, stoppedAt: null });

    expect(gain.incrementalPoints).toBeNull();
    expect(gain.planValueUsd).toBeNull();
    expect(gain.acceleratedAfterRefillMs).toBeNull();
    expect(gain.cashChangeUsd).toBe(0);
  });

  test("missing either independent baseline leaves the measured consumption only", () => {
    for (const missing of [{ adjacent: null }, { comparable: null }]) {
      const gain = measureResetGain({ ...episode, ...missing });

      expect(gain.accelerated?.consumedPoints).toBe(23);
      expect(gain.incrementalPoints).toBeNull();
      expect(gain.planValueUsd).toBeNull();
      expect(gain.confidence).toBe("unknown");
    }
  });

  test("rejects duplicate and overlapping controls, including one inside the push", () => {
    for (const repeated of [adjacent, interval(START - 1, PUSH_MS, 1, 2), push]) {
      expect(measureResetGain({ ...episode, comparable: repeated }).incrementalPoints).toBeNull();
    }
  });

  test("a change of period invalidates a rising pair as well as a falling one", () => {
    const mixed = { ...push, end: { ...push.end, period: "new" } };
    const gain = measureResetGain({ ...episode, accelerated: mixed });

    expect(gain.incrementalPoints).toBeNull();
    expect(gain.flags).toContain("mixed-period");
    expect(measureResetGain({ ...episode, adjacent: mixed }).planValueUsd).toBeNull();
  });

  test("missing, impossible, reversed and undated observations give no comparison", () => {
    for (const end of [
      { ...push.end, usedPercent: null },
      { ...push.end, usedPercent: 101 },
      { ...push.end, usedPercent: Number.NaN },
      { ...push.end, usedPercent: 49 },
      { ...push.end, at: START },
      { ...push.end, at: Number.POSITIVE_INFINITY },
      { ...push.end, period: "" },
    ]) {
      const gain = measureResetGain({ ...episode, accelerated: { ...push, end } });
      expect(gain.incrementalPoints).toBeNull();
      expect(gain.confidence).toBe("unknown");
    }
  });

  test("zero starting room is not a defined fraction of room used", () => {
    const full = interval(START, PUSH_MS, 100, 100);
    const gain = measureResetGain({ ...episode, accelerated: full });

    expect(gain.accelerated?.fractionOfStartingRoom).toBeNull();
    expect(gain.accelerated?.unusedPoints).toBe(0);
    expect(gain.usableRoomPoints).toBe(0);
  });

  test("reports separate daily and shorter windows without allocating the weekly fee again", () => {
    const daily = measureResetGain({ ...episode, kind: "daily" });
    const shorter = measureResetGain({
      ...episode,
      kind: "shorter",
      accelerated: interval(START, PUSH_MS, 1, 4),
    });

    expect(daily.accelerated?.consumedPoints).toBe(23);
    expect(shorter.accelerated?.consumedPoints).toBe(3);
    expect(daily.planValueUsd).toBeNull();
    expect(shorter.planValueUsd).toBeNull();
  });

  test("keeps a normalized token increase separate from unchanged useful throughput", () => {
    const work = {
      ...episode,
      adjacent: { ...adjacent, tokens: 2145, usefulCompletions: 0 },
      comparable: { ...comparable, tokens: 3400, usefulCompletions: 0 },
      accelerated: { ...push, tokens: 5400, usefulCompletions: 0 },
    };
    const moreTokens = measureResetGain(work);
    expect(moreTokens.tokenDelta).toEqual({ low: 2000, high: 2000 });
    expect(moreTokens.usefulCompletionDelta).toEqual({ low: 0, high: 0 });

    const useful = measureResetGain({
      ...work,
      accelerated: { ...work.accelerated, usefulCompletions: 2 },
    });
    expect(useful.usefulCompletionDelta).toEqual({ low: 2, high: 2 });
    expect(useful.tokenDelta).toEqual(moreTokens.tokenDelta);
    expect(measureResetGain(episode).usefulCompletionDelta).toBeNull();
  });

  test("retains comparison limitations across all three samples and lowers confidence", () => {
    const gain = measureResetGain({
      ...episode,
      adjacent: { ...adjacent, flags: ["outage", "censored"] },
      comparable: { ...comparable, flags: ["workload-mix", "settings-change"] },
      accelerated: { ...push, flags: ["host-contention", "censored"] },
    });

    expect(gain.confidence).toBe("limited");
    expect([...gain.flags].sort()).toEqual([
      "censored",
      "host-contention",
      "outage",
      "settings-change",
      "workload-mix",
    ]);
  });
});
