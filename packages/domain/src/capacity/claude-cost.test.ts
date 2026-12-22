/** Every reading and token count here is invented. */
import { describe, expect, test } from "bun:test";
import {
  MAX_READING_GAP_MS,
  estimateClaudeCost,
  type Boost,
  type CostEstimate,
  type CostPeriod,
  type MeterReading,
} from "./claude-cost";
import type { ClaudeCostFigure, ClaudeCostScope } from "./claude-cost-figure";
import { weighMessage, type RawUsage } from "./transcript-usage";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const POLL = 6 * MINUTE;
const WEEK_MINUTES = 10_080;
const T0 = Date.UTC(2026, 0, 5);
const RENEWS = T0 + 6 * 24 * HOUR;
const SONNET = "claude-sonnet-5-6";
const OPUS = "claude-opus-5-6";
const FABLE = "claude-fable-5-2";
/** Points per million weighted tokens that the synthetic meters obey. */
const TRUE_RATIO = 2;

const oneDecimal = (n: number) => Math.round(n * 10) / 10;

function message(timeMs: number, over: Partial<RawUsage> = {}): RawUsage {
  return {
    messageId: `m-${timeMs}-${over.model ?? SONNET}`,
    model: SONNET,
    timeMs,
    input: 20,
    output: 400,
    cacheWrite: 800,
    cacheRead: 40_000,
    cacheWrite1h: 0,
    cacheWriteUnsplit: 0,
    fast: false,
    ...over,
  };
}

function reading(
  observedAt: number,
  usedPercent: number | null,
  over: Partial<MeterReading> = {}
): MeterReading {
  return {
    scope: "all",
    durationMinutes: WEEK_MINUTES,
    observedAt,
    usedPercent,
    resetAt: RENEWS,
    ...over,
  };
}

/** Three overlapping workers on two models, busy in turns: 48 hours stay below a full meter. */
function threeWorkers(hours: number): RawUsage[] {
  const messages: RawUsage[] = [];
  for (let minute = 1; minute < hours * 60; minute++) {
    const at = T0 + minute * MINUTE;
    messages.push(message(at));
    if (minute % 90 < 50) messages.push(message(at + 1_000, { model: OPUS, output: 600 }));
    if (minute % 140 > 60) messages.push(message(at + 2_000, { cacheRead: 18_000, output: 180 }));
  }
  return messages;
}

/** A meter that charges `TRUE_RATIO` for every message, plus use the transcripts do not hold. */
function meter(
  messages: readonly RawUsage[],
  hours: number,
  unseen: (at: number) => number = () => 0,
  over: Partial<MeterReading> = {}
): MeterReading[] {
  const readings: MeterReading[] = [];
  let weighted = 0;
  let next = 0;
  for (let at = T0; at <= T0 + hours * HOUR; at += POLL) {
    for (let m = messages[next]; m !== undefined && m.timeMs <= at; m = messages[++next]) {
      weighted += weighMessage(m) ?? 0;
    }
    readings.push(reading(at, oneDecimal(3.04 + (weighted / 1e6) * TRUE_RATIO + unseen(at)), over));
  }
  return readings;
}

/** One Sonnet input token weighs exactly one unit. */
const weighing = (timeMs: number, weighted: number) =>
  message(timeMs, { input: weighted, output: 0, cacheWrite: 0, cacheRead: 0 });

/** `count` windows of exactly one point and half a million weighted tokens each. */
function evenHistory(count: number, from = T0) {
  const readings = Array.from({ length: count + 1 }, (_, i) => reading(from + i * POLL, 10 + i));
  const messages = Array.from({ length: count }, (_, i) =>
    weighing(from + i * POLL + MINUTE, 500_000)
  );
  return { readings, messages };
}

function estimate(
  readings: readonly MeterReading[],
  messages: readonly RawUsage[],
  { scope = "all" as ClaudeCostScope, boosts = [] as Boost[], untilMs = T0 + 72 * HOUR } = {}
): CostEstimate {
  return estimateClaudeCost({
    scope,
    range: { sinceMs: T0, untilMs },
    readings,
    messages,
    boosts,
  });
}

function only(result: CostEstimate): CostPeriod {
  expect(result.periods).toHaveLength(1);
  return result.periods[0] as CostPeriod;
}

function measured(figure: ClaudeCostFigure | undefined) {
  if (figure?.kind !== "figure") throw new Error(`expected a figure, got ${figure?.kind}`);
  return figure;
}

const reasons = (period: CostPeriod) => period.windows.map((w) => w.excluded);

describe("the figure", () => {
  const HOURS = 48;
  const messages = threeWorkers(HOURS);

  test("recovers a known ratio from three overlapping workers on two models", () => {
    const period = only(estimate(meter(messages, HOURS), messages));
    const figure = measured(period.figure);
    expect(figure.windows).toBeGreaterThanOrEqual(20);
    expect(figure.provisional).toBe(false);
    expect(figure.low).toBeLessThanOrEqual(TRUE_RATIO);
    expect(figure.high).toBeGreaterThanOrEqual(TRUE_RATIO);
    expect(Math.abs(figure.pointsPerMillion - TRUE_RATIO)).toBeLessThan(0.05 * TRUE_RATIO);
    expect(period.missingWindows).toBe(0);
  });

  test("use from another device raises the unexplained share and leaves the low end alone", () => {
    const clean = only(estimate(meter(messages, HOURS), messages));
    // Two bursts elsewhere, worth 14 points that no local message accounts for.
    const elsewhere = (at: number) =>
      [10, 30].reduce(
        (sum, hour) => sum + Math.min(7, Math.max(0, (at - T0 - hour * HOUR) / (20 * MINUTE))),
        0
      );
    const mixed = only(estimate(meter(messages, HOURS, elsewhere), messages));
    expect(mixed.unexplainedShare ?? 0).toBeGreaterThan((clean.unexplainedShare ?? 1) + 0.05);
    expect(Math.abs(measured(mixed.figure).low - TRUE_RATIO)).toBeLessThan(0.15 * TRUE_RATIO);
    expect(measured(mixed.figure).pointsPerMillion).toBeGreaterThan(
      measured(clean.figure).pointsPerMillion
    );
  });

  test("divides all points by all tokens instead of averaging the windows", () => {
    const { readings, messages: even } = evenHistory(5);
    // A sixth window: three points on half the tokens.
    readings.push(reading(T0 + 6 * POLL, 18));
    even.push(weighing(T0 + 5 * POLL + MINUTE, 250_000));
    const figure = measured(only(estimate(readings, even)).figure);
    expect(figure.pointsPerMillion).toBeCloseTo(8 / 2.75, 10);
  });

  test("the range is the quartiles, widened by the rounding of the meter", () => {
    const { readings, messages: even } = evenHistory(8);
    const figure = measured(only(estimate(readings, even)).figure);
    expect(figure.pointsPerMillion).toBeCloseTo(2, 10);
    expect(figure.low).toBeCloseTo(0.9 / 0.5, 10);
    expect(figure.high).toBeCloseTo(1.1 / 0.5, 10);
  });

  test("a rise of one point counts despite binary fractions", () => {
    const readings = Array.from({ length: 6 }, (_, i) => reading(T0 + i * POLL, 1.3 + i));
    expect(2.3 - 1.3).toBeLessThan(1);
    expect(only(estimate(readings, evenHistory(5).messages)).figure.windows).toBe(5);
  });

  test("Fable's week uses Fable tokens only, and the shared week uses all", () => {
    const { messages: even, readings } = evenHistory(6);
    const fable = even.map((m) => ({ ...m, messageId: `f${m.messageId}`, model: FABLE }));
    const both = [...even, ...fable];
    const scoped = readings.map((r) => ({ ...r, scope: "model:fable" }));
    const all = [...readings, ...scoped];
    // A Fable input token weighs four Sonnet ones.
    expect(measured(only(estimate(all, both)).figure).pointsPerMillion).toBeCloseTo(1 / 2.5, 10);
    const own = only(estimate(all, both, { scope: "model:fable" }));
    expect(measured(own.figure).pointsPerMillion).toBeCloseTo(1 / 2, 10);
    expect(own.figure.scope).toBe("model:fable");
  });

  test("ignores readings of the five-hour allowance", () => {
    const { readings, messages: even } = evenHistory(6);
    const session = readings.map((r) => ({ ...r, durationMinutes: 300, usedPercent: 50 }));
    const result = estimate([...session, ...readings], even);
    expect(result.readings).toBe(7);
    expect(only(result).figure.windows).toBe(6);
  });
});

describe("how much evidence is enough", () => {
  const withWindows = (n: number) => {
    const { readings, messages } = evenHistory(n);
    return only(estimate(readings, messages));
  };

  test("four windows give no figure and say why", () => {
    const period = withWindows(4);
    expect(period.figure).toMatchObject({
      kind: "abstained",
      reason: "too-few-windows",
      windows: 4,
    });
    expect(period.missingWindows).toBe(16);
    expect(period.unexplainedShare).toBeNull();
  });

  test("nineteen windows give a provisional figure and twenty a settled one", () => {
    expect(measured(withWindows(5).figure).provisional).toBe(true);
    expect(measured(withWindows(19).figure).provisional).toBe(true);
    expect(withWindows(19).missingWindows).toBe(1);
    expect(measured(withWindows(20).figure).provisional).toBe(false);
  });

  test("a period without a known reading says so", () => {
    const result = estimate([reading(T0, null)], []);
    expect(result.unknownReadings).toBe(1);
    expect(only(result).figure).toMatchObject({ kind: "abstained", reason: "no-readings" });
  });
});

describe("windows that cannot be used", () => {
  /** One broken stretch between two good windows. */
  function around(broken: readonly MeterReading[], boosts: Boost[] = []) {
    const readings = [reading(T0, 10), reading(T0 + POLL, 11), ...broken];
    const messages = Array.from({ length: 200 }, (_, i) => message(T0 + i * MINUTE + 1));
    return estimate(readings, messages, { boosts });
  }

  function neverNegative(result: CostEstimate) {
    for (const w of result.periods.flatMap((p) => p.windows)) {
      expect(w.points ?? 0).toBeGreaterThanOrEqual(0);
      expect(w.pointsPerMillion ?? 0).toBeGreaterThanOrEqual(0);
    }
  }

  test("a renewal between two readings drops the window", () => {
    const renews = T0 + 1.5 * POLL;
    const readings = [
      reading(T0, 10, { resetAt: renews }),
      reading(T0 + POLL, 11, { resetAt: renews }),
      reading(T0 + 2 * POLL, 0.5, { resetAt: RENEWS }),
      reading(T0 + 3 * POLL, 1.5),
    ];
    const result = estimate(readings, []);
    expect(only(result).excluded.renewal).toBe(1);
    neverNegative(result);
  });

  test("a renewal is seen even when the meter is higher afterwards", () => {
    const renews = T0 + 1.5 * POLL;
    const readings = [
      reading(T0 + POLL, 1, { resetAt: renews }),
      reading(T0 + 2 * POLL, 4, { resetAt: RENEWS }),
    ];
    const period = only(estimate(readings, [message(T0 + POLL + 1)]));
    expect(reasons(period)).toEqual(["renewal"]);
    expect(period.windows[0]?.points).toBeNull();
  });

  test("a used reset drops the window, whether or not the renewal time moves", () => {
    for (const resetAt of [RENEWS, RENEWS + 24 * HOUR]) {
      const result = around([
        reading(T0 + 2 * POLL, 0, { resetAt }),
        reading(T0 + 3 * POLL, 1, { resetAt }),
      ]);
      expect(reasons(only(result))).toEqual([null, "meter-fell", null]);
      neverNegative(result);
    }
  });

  test("a few seconds of drift in the renewal time is not a renewal", () => {
    const result = around([reading(T0 + 2 * POLL, 12, { resetAt: RENEWS + 5_000 })]);
    expect(reasons(only(result))).toEqual([null, null]);
  });

  test("a boost boundary between two readings drops the window", () => {
    const boost = { from: T0 + 1.5 * POLL, to: T0 + 60 * HOUR };
    const result = around([reading(T0 + 2 * POLL, 12), reading(T0 + 3 * POLL, 13)], [boost]);
    const [before, during] = result.periods;
    expect(before?.windows.map((w) => w.excluded)).toEqual([null, "boost-boundary"]);
    expect(during?.windows.map((w) => w.excluded)).toEqual([null]);
  });

  test("a gap longer than the limit drops the window, and one at the limit does not", () => {
    const at = T0 + POLL + MAX_READING_GAP_MS;
    expect(reasons(only(around([reading(at, 12)])))).toEqual([null, null]);
    expect(reasons(only(around([reading(at + 1, 12)])))).toEqual([null, "gap"]);
  });

  test("counts every rise of a point, also those that a gap or a boundary spoils", () => {
    const boost = { from: T0 + 1.5 * POLL, to: T0 + 60 * HOUR };
    const late = T0 + 3 * POLL + 2 * MAX_READING_GAP_MS;
    const result = around(
      [reading(T0 + 2 * POLL, 12), reading(T0 + 3 * POLL, 13), reading(late, 14)],
      [boost]
    );
    const during = result.periods[1];
    expect(during?.windows.map((w) => w.excluded)).toEqual([null, "gap"]);
    expect(result.periods.map((p) => p.onePointRises)).toEqual([1, 2, 0]);
  });

  test("a meter that reached its top is dropped: it may have wanted to rise further", () => {
    const readings = [reading(T0, 98), reading(T0 + POLL, 100)];
    const period = only(estimate(readings, [message(T0 + MINUTE)]));
    expect(reasons(period)).toEqual(["meter-full"]);
  });

  test("tokens that have no list price drop the window instead of counting as nothing", () => {
    const readings = [reading(T0, 10), reading(T0 + POLL, 11)];
    const unknown = message(T0 + MINUTE, { model: "claude-unlisted-9" });
    const period = only(estimate(readings, [message(T0 + MINUTE), unknown]));
    expect(reasons(period)).toEqual(["unpriced-tokens"]);
    expect(JSON.stringify(period)).not.toContain("unlisted-9");
  });

  test("a rise without local tokens is reported and never divided by zero", () => {
    const { readings, messages } = evenHistory(6);
    const period = only(estimate(readings, messages.slice(1)));
    expect(period.windows[0]).toMatchObject({
      excluded: "no-local-tokens",
      points: 1,
      weighted: 0,
      pointsPerMillion: null,
    });
    expect(period.figure.windows).toBe(5);
    expect(period.unexplainedShare ?? 0).toBeGreaterThan(0.1);
  });

  test("tokens without a rise are reported and never read as free", () => {
    const readings = [reading(T0, 10), reading(T0 + POLL, 10), reading(T0 + 2 * POLL, 10)];
    const period = only(estimate(readings, [message(T0 + MINUTE)]));
    expect(period.windows).toHaveLength(1);
    expect(period.windows[0]).toMatchObject({
      excluded: "under-one-point",
      points: 0,
      pointsPerMillion: null,
    });
    expect(period.windows[0]?.weighted).toBeGreaterThan(0);
  });
});

describe("periods", () => {
  test("before, during and after a boost each get their own figure", () => {
    const step = 8 * HOUR;
    const parts = [0, 1, 2].map((i) => evenHistory(6, T0 + i * step));
    const readings = parts.flatMap((p) => p.readings);
    // The boosted meter moves at half the price.
    const messages = parts.flatMap((p, i) =>
      p.messages.map((m) => ({ ...m, input: i === 1 ? m.input * 2 : m.input }))
    );
    const boost = { from: T0 + step, to: T0 + 2 * step };
    const result = estimate(readings, messages, { boosts: [boost] });
    expect(result.periods.map((p) => p.boost)).toEqual([false, true, false]);
    expect(result.periods.map((p) => measured(p.figure).pointsPerMillion)).toEqual([2, 1, 2]);
    expect(result.periods.map((p) => [p.figure.periodStart, p.figure.periodEnd])).toEqual([
      [T0, boost.from],
      [boost.from, boost.to],
      [boost.to, T0 + 72 * HOUR],
    ]);
  });

  test("a reading taken at the very start of a boost belongs to the boost", () => {
    const { readings, messages } = evenHistory(1);
    const boost = { from: T0 + POLL, to: T0 + 60 * HOUR };
    const result = estimate(readings, messages, { boosts: [boost] });
    expect(result.periods.map((p) => p.readings)).toEqual([1, 1, 0]);
    expect(result.periods[0]?.excluded).toEqual({ "boost-boundary": 1 });
  });
});

describe("comparisons", () => {
  test("the flat hourly rate covers the same windows", () => {
    const { readings, messages } = evenHistory(6);
    const rate = only(estimate(readings, messages)).pointsPerHour;
    expect(rate?.overall).toBeCloseTo(10, 10);
    expect(rate?.low).toBeCloseTo(9, 10);
    expect(rate?.high).toBeCloseTo(11, 10);
  });

  test("shows how the ratio varies with cached tokens and with the model mix", () => {
    const { readings, messages } = evenHistory(6);
    // The last three windows add cached reads and Opus work that this meter does not charge for.
    const extra = messages
      .slice(3)
      .map((m) =>
        message(m.timeMs + 1, { model: OPUS, input: 0, output: 0, cacheWrite: 0, cacheRead: 5e6 })
      );
    const check = only(estimate(readings, [...messages, ...extra])).listPriceCheck;
    expect(check?.cachedShare?.min).toBe(0);
    expect(check?.cachedShare?.max).toBeCloseTo(5 / 5.5, 10);
    expect(check?.cachedShare?.whereLower).toBeCloseTo(2, 10);
    expect(check?.cachedShare?.whereHigher).toBeCloseTo(2 / 2, 10);
    expect(check?.mainModel).toBe(SONNET);
    expect(check?.mainModelShare?.whereLower).toBeLessThan(check?.mainModelShare?.whereHigher ?? 0);
  });

  test("a share that never varies shows nothing", () => {
    const { readings, messages } = evenHistory(6);
    const check = only(estimate(readings, messages)).listPriceCheck;
    expect(check?.cachedShare).toBeNull();
    expect(check?.mainModelShare).toBeNull();
  });
});
