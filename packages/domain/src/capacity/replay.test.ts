/**
 * Unit tests for offline burst-detection replay (mt#5504).
 *
 * Plausible-but-wrong implementations these pin: a lead measured from receipt
 * while labelled as event time, a rise whose baseline sits in another account,
 * window or epoch, a late or stale reading that still triggers, and a trace that
 * ends at a reset reported as if exhaustion had been observed.
 */
import { describe, expect, test } from "bun:test";
import { replayCapacity, SYNTHETIC_LAGS_SECONDS } from "./replay";
import type { Lead, ReplayOptions, ReplayReport, SeriesReport, TimingBasis } from "./replay";
import { DAY, MINUTE, SECOND, SESSION_MINUTES, WEEK_MINUTES, bound, itemAt } from "./fixtures";
import type { AccountBinding, ProviderFrame, RawReading } from "./types";

const SOURCE = "claude-usage";
const RECEIPT_DELAY = 2 * SECOND;
const WIDE_HORIZONS = { [SOURCE]: 15 * MINUTE };
const NARROW_HORIZONS = { [SOURCE]: 90 * SECOND };
const EVENT: TimingBasis = { kind: "event" };
const RECEIPT: TimingBasis = { kind: "receipt" };

/** Eastern Standard Time (UTC-5) wall clock in December 2026. */
const et = (day: number, hour: number, minute: number, second: number): number =>
  Date.UTC(2026, 11, day, hour + 5, minute, second);

interface ReadingInput {
  readonly usedPercent: number | null;
  readonly observedAt: number | null;
  readonly resetAt: number;
  readonly durationMinutes?: number;
}

function reading(input: ReadingInput): RawReading {
  return {
    source: SOURCE,
    limitId: "claude",
    scope: "all",
    durationMinutes: input.durationMinutes ?? SESSION_MINUTES,
    usedPercent: input.usedPercent,
    observedAt: input.observedAt,
    resetAt: input.resetAt,
  };
}

interface FrameInput extends ReadingInput {
  readonly receivedAt?: number;
  readonly account?: AccountBinding;
  readonly complete?: boolean;
}

/** One-reading frame, received two seconds after observation unless stated. */
function frame(input: FrameInput): ProviderFrame {
  return {
    provider: "anthropic",
    account: input.account ?? bound("acct-A"),
    receivedAt: input.receivedAt ?? (input.observedAt ?? 0) + RECEIPT_DELAY,
    status: "answered",
    complete: input.complete ?? true,
    readings: [reading(input)],
  };
}

function resetFrame(confirmedAt: number, durationMinutes = SESSION_MINUTES): ProviderFrame {
  return {
    provider: "anthropic",
    account: bound("acct-A"),
    receivedAt: confirmedAt + RECEIPT_DELAY,
    status: "answered",
    complete: true,
    readings: [],
    resets: [{ limitId: "claude", scope: "all", durationMinutes, confirmedAt }],
  };
}

function options(basis: TimingBasis, overrides: Partial<ReplayOptions> = {}): ReplayOptions {
  return { basis, horizons: WIDE_HORIZONS, firstObservationBaseline: true, ...overrides };
}

function seriesFor(
  report: ReplayReport,
  accountRef: string,
  epoch: number,
  durationMinutes = SESSION_MINUTES
): SeriesReport {
  const found = report.series.find(
    (s) =>
      s.key.accountRef === accountRef &&
      s.key.durationMinutes === durationMinutes &&
      s.epoch === epoch
  );
  if (found === undefined) throw new Error(`no series ${accountRef}/${durationMinutes}/${epoch}`);
  return found;
}

type UnavailableReason = Extract<Lead, { kind: "unavailable" }>["reason"];
const available = (seconds: number): Lead => ({ kind: "available", ms: seconds * SECOND });
const unavailable = (reason: UnavailableReason): Lead => ({ kind: "unavailable", reason });

// Acceptance test 1: Dec 14 2026 ET, sanitized.
const D14_RESET = et(14, 20, 17, 5);
const D14_RISE = et(14, 15, 32, 52);
const D14_80 = et(14, 15, 40, 15);
const D14_EXHAUSTED = et(14, 15, 41, 36);

function dec14(): ProviderFrame[] {
  return [
    frame({ usedPercent: 22, observedAt: et(14, 15, 31, 57), resetAt: D14_RESET }),
    frame({ usedPercent: 27, observedAt: D14_RISE, resetAt: D14_RESET }),
    frame({ usedPercent: 80, observedAt: D14_80, resetAt: D14_RESET }),
    frame({ usedPercent: 100, observedAt: D14_EXHAUSTED, resetAt: D14_RESET }),
    resetFrame(D14_RESET),
  ];
}

// Acceptance test 2: Dec 15 2026 ET, sanitized; the trace ends at a reset.
const D15_RESET = et(15, 17, 0, 36);
const D15_RISE = et(15, 12, 2, 55);
const D15_80 = et(15, 12, 21, 28);

function dec15(): ProviderFrame[] {
  return [
    frame({ usedPercent: 0, observedAt: et(15, 12, 2, 1), resetAt: D15_RESET }),
    frame({ usedPercent: 5, observedAt: D15_RISE, resetAt: D15_RESET }),
    frame({ usedPercent: 80, observedAt: D15_80, resetAt: D15_RESET }),
    resetFrame(D15_RESET),
  ];
}

describe("replayCapacity — Dec 14 trace (observed exhaustion)", () => {
  test("first-observation baseline gives 524s of event lead vs 81s at 80%", () => {
    const report = replayCapacity(dec14(), options(EVENT));
    const series = itemAt(report.series, 0);

    expect(report.series).toHaveLength(1);
    expect(series.epoch).toBe(0);
    expect(series.threshold80At).toBe(D14_80);
    expect(series.exhaustion).toEqual({ kind: "observed", at: D14_EXHAUSTED });
    expect(series.rules["rise-5pp-60s"].detection).toEqual({
      observedAt: D14_RISE,
      at: D14_RISE,
      usedPercent: 27,
      baselinePercent: 22,
    });
    expect(series.rules["rise-5pp-60s"].leadToExhaustion).toEqual(available(524));
    expect(series.rules["rise-5pp-60s"].leadToThreshold80).toEqual(available(443));
    expect(series.rules["static-80"].leadToExhaustion).toEqual(available(81));
    expect(series.rules["static-80"].leadToThreshold80).toEqual(available(0));
    expect(series.rules["rise-10pp-120s"].detection?.at).toBe(D14_EXHAUSTED);
    expect(series.rules["rise-10pp-120s"].leadToExhaustion).toEqual(available(0));
  });

  test("without the first-observation baseline the 22% reading cannot anchor a rise", () => {
    const report = replayCapacity(dec14(), options(EVENT, { firstObservationBaseline: false }));
    const series = itemAt(report.series, 0);

    expect(report.firstObservationBaseline).toBe(false);
    expect(series.rules["rise-5pp-60s"].detection).toBeNull();
    expect(series.rules["rise-5pp-60s"].leadToExhaustion).toEqual(unavailable("not-detected"));
    expect(series.rules["rise-10pp-120s"].detection?.baselinePercent).toBe(80);
  });

  test("each synthetic lag shifts the detection, never the fixed event outcome", () => {
    const event = itemAt(replayCapacity(dec14(), options(EVENT)).series, 0);

    for (const lagSeconds of SYNTHETIC_LAGS_SECONDS) {
      const report = replayCapacity(dec14(), options({ kind: "synthetic-lag", lagSeconds }));
      const series = itemAt(report.series, 0);

      expect(report.timing).toEqual({
        basis: { kind: "synthetic-lag", lagSeconds },
        detectionTime: "synthetic-receipt",
        deliveryInferred: false,
      });
      expect(series.threshold80At).toBe(event.threshold80At);
      expect(series.exhaustion).toEqual(event.exhaustion);
      expect(series.rules["rise-5pp-60s"].detection).toEqual({
        observedAt: D14_RISE,
        at: D14_RISE + lagSeconds * SECOND,
        usedPercent: 27,
        baselinePercent: 22,
      });
      expect(series.rules["rise-5pp-60s"].leadToExhaustion).toEqual(available(524 - lagSeconds));
      expect(series.rules["static-80"].leadToExhaustion).toEqual(available(81 - lagSeconds));
    }
  });

  test("a lag past the explicit horizon makes readings stale, so nothing triggers", () => {
    const report = replayCapacity(
      dec14(),
      options({ kind: "synthetic-lag", lagSeconds: 600 }, { horizons: NARROW_HORIZONS })
    );
    const series = itemAt(report.series, 0);

    expect(series.exhaustion).toEqual({ kind: "observed", at: D14_EXHAUSTED });
    for (const rule of Object.values(series.rules)) {
      expect(rule.detection).toBeNull();
      expect(rule.leadToExhaustion).toEqual(unavailable("not-detected"));
    }
  });

  test("a source with no horizon cannot trigger", () => {
    const report = replayCapacity(dec14(), options(EVENT, { horizons: {} }));

    expect(itemAt(report.series, 0).rules["static-80"].detection).toBeNull();
  });

  test("recorded receipt measures leads from receivedAt and labels it", () => {
    const report = replayCapacity(dec14(), options(RECEIPT));
    const rise = itemAt(report.series, 0).rules["rise-5pp-60s"];

    expect(report.timing.detectionTime).toBe("recorded-receipt");
    expect(rise.detection?.at).toBe(D14_RISE + RECEIPT_DELAY);
    expect(rise.leadToExhaustion).toEqual(available(522));
  });

  test("event time is labelled as an observation, not a receivable warning", () => {
    const report = replayCapacity(dec14(), options(EVENT));

    expect(report.timing).toEqual({
      basis: EVENT,
      detectionTime: "observed-at",
      deliveryInferred: false,
    });
    expect(report.silent).toBe(true);
  });

  test("input order does not change the event-time report", () => {
    const forward = replayCapacity(dec14(), options(EVENT));
    const reversed = replayCapacity([...dec14()].reverse(), options(EVENT));

    expect(reversed).toEqual(forward);
  });
});

describe("replayCapacity — Dec 15 trace (censored)", () => {
  test("a trace ending at a reset is censored, with no invented exhaustion", () => {
    const series = itemAt(replayCapacity(dec15(), options(EVENT)).series, 0);

    expect(series.threshold80At).toBe(D15_80);
    expect(series.exhaustion).toEqual({ kind: "censored", by: "reset", at: D15_RESET });
    for (const rule of Object.values(series.rules)) {
      expect(rule.leadToExhaustion).toEqual(unavailable("censored"));
    }
    expect(series.rules["rise-5pp-60s"].detection?.at).toBe(D15_RISE);
    expect(series.rules["rise-5pp-60s"].leadToThreshold80).toEqual(available(1113));
  });

  test("a trace without a reset is censored at its last observation", () => {
    const frames = dec15().slice(0, 2);
    const series = itemAt(replayCapacity(frames, options(EVENT)).series, 0);

    expect(series.threshold80At).toBeNull();
    expect(series.exhaustion).toEqual({ kind: "censored", by: "end-of-trace", at: D15_RISE });
    expect(series.rules["static-80"].leadToThreshold80).toEqual(
      unavailable("threshold-not-observed")
    );
    expect(series.rules["rise-5pp-60s"].leadToThreshold80).toEqual(
      unavailable("threshold-not-observed")
    );
  });

  test("partial, offline, interrupted, repeat, delayed and cross-account frames stay apart", () => {
    const later = (minutes: number) => et(15, 12, 2, 1) + minutes * MINUTE;
    const weeklyReset = D15_RESET + 3 * DAY;
    const frames: ProviderFrame[] = [
      ...dec15(),
      // Partial: only the weekly window is named.
      frame({
        usedPercent: 40,
        observedAt: later(8),
        resetAt: weeklyReset,
        durationMinutes: WEEK_MINUTES,
      }),
      // Offline: no readings.
      {
        ...frame({ usedPercent: null, observedAt: later(13), resetAt: D15_RESET }),
        status: "offline",
        readings: [],
      },
      // Interrupted, quarantined and undated readings claiming exhaustion.
      frame({ usedPercent: 100, observedAt: later(25), resetAt: D15_RESET, complete: false }),
      frame({
        usedPercent: 100,
        observedAt: later(26),
        resetAt: D15_RESET,
        account: { kind: "anonymous" },
      }),
      frame({ usedPercent: 100, observedAt: null, resetAt: D15_RESET, receivedAt: later(27) }),
      // Repeat of the 80% frame.
      frame({ usedPercent: 80, observedAt: D15_80, resetAt: D15_RESET }),
      // Cross-account: a baseline 28s before acct-A's 80% would make a 10pp rise.
      frame({
        usedPercent: 70,
        observedAt: D15_80 - 28 * SECOND,
        resetAt: D15_RESET,
        account: bound("acct-B"),
      }),
      // Delayed pre-reset reading arriving after the reset evidence.
      frame({
        usedPercent: 95,
        observedAt: D15_RESET - MINUTE,
        resetAt: D15_RESET,
        receivedAt: D15_RESET + MINUTE,
      }),
    ];

    const report = replayCapacity(frames, options(RECEIPT));
    const session = seriesFor(report, "acct-A", 0);

    expect(report.series).toHaveLength(3);
    expect(session.exhaustion).toEqual({ kind: "censored", by: "reset", at: D15_RESET });
    expect(session.rules["static-80"].detection?.at).toBe(D15_80 + RECEIPT_DELAY);
    expect(session.rules["rise-10pp-120s"].detection).toBeNull();
    expect(session.rules["rise-5pp-60s"].detection?.at).toBe(D15_RISE + RECEIPT_DELAY);
    expect(seriesFor(report, "acct-A", 0, WEEK_MINUTES).rules["static-80"].detection).toBeNull();
    expect(seriesFor(report, "acct-B", 0).threshold80At).toBeNull();
    expect(report.series.some((s) => s.epoch === 1)).toBe(false);
  });

  test("a delayed pre-reset reading counts as event history but cannot trigger on receipt", () => {
    const frames = [
      ...dec15().slice(0, 2),
      resetFrame(D15_RESET),
      frame({
        usedPercent: 95,
        observedAt: D15_RESET - MINUTE,
        resetAt: D15_RESET + DAY,
        receivedAt: D15_RESET + MINUTE,
      }),
    ];

    const event = seriesFor(replayCapacity(frames, options(EVENT)), "acct-A", 0);
    const receipt = seriesFor(replayCapacity(frames, options(RECEIPT)), "acct-A", 0);

    expect(event.threshold80At).toBe(D15_RESET - MINUTE);
    expect(event.rules["static-80"].detection?.at).toBe(D15_RESET - MINUTE);
    expect(receipt.threshold80At).toBe(D15_RESET - MINUTE);
    expect(receipt.rules["static-80"].detection).toBeNull();
  });
});

describe("replayCapacity — trigger eligibility", () => {
  const START = et(16, 9, 0, 0);
  const WEEKLY_RESET = START + 4 * DAY;

  test("no rise crosses an explicit reset that leaves resetAt unchanged", () => {
    const frames = [
      frame({
        usedPercent: 75,
        observedAt: START,
        resetAt: WEEKLY_RESET,
        durationMinutes: WEEK_MINUTES,
      }),
      resetFrame(START + 30 * SECOND, WEEK_MINUTES),
      frame({
        usedPercent: 82,
        observedAt: START + 40 * SECOND,
        resetAt: WEEKLY_RESET,
        durationMinutes: WEEK_MINUTES,
      }),
    ];

    const report = replayCapacity(frames, options(EVENT));
    const before = seriesFor(report, "acct-A", 0, WEEK_MINUTES);
    const after = seriesFor(report, "acct-A", 1, WEEK_MINUTES);

    expect(before.exhaustion).toEqual({ kind: "censored", by: "reset", at: START + 30 * SECOND });
    expect(before.rules["rise-5pp-60s"].detection).toBeNull();
    expect(after.rules["rise-5pp-60s"].detection).toBeNull();
    expect(after.rules["static-80"].detection?.at).toBe(START + 40 * SECOND);
  });

  test("a late reading superseded on receipt cannot trigger, though event time sees it", () => {
    const frames = [
      frame({ usedPercent: 50, observedAt: START, resetAt: WEEKLY_RESET }),
      frame({ usedPercent: 52, observedAt: START + 90 * SECOND, resetAt: WEEKLY_RESET }),
      frame({
        usedPercent: 58,
        observedAt: START + 30 * SECOND,
        resetAt: WEEKLY_RESET,
        receivedAt: START + 100 * SECOND,
      }),
    ];

    const event = itemAt(replayCapacity(frames, options(EVENT)).series, 0);
    const receipt = itemAt(replayCapacity(frames, options(RECEIPT)).series, 0);

    expect(event.rules["rise-5pp-60s"].detection?.at).toBe(START + 30 * SECOND);
    expect(receipt.rules["rise-5pp-60s"].detection).toBeNull();
  });

  test("a rise slower than its window does not trigger", () => {
    const frames = [
      frame({ usedPercent: 10, observedAt: START, resetAt: WEEKLY_RESET }),
      frame({ usedPercent: 19, observedAt: START + 61 * SECOND, resetAt: WEEKLY_RESET }),
      frame({ usedPercent: 25, observedAt: START + 182 * SECOND, resetAt: WEEKLY_RESET }),
    ];

    const series = itemAt(replayCapacity(frames, options(EVENT)).series, 0);

    expect(series.rules["rise-5pp-60s"].detection).toBeNull();
    expect(series.rules["rise-10pp-120s"].detection).toBeNull();
  });

  test("a reading with no utilization is not a point", () => {
    const frames = [frame({ usedPercent: null, observedAt: START, resetAt: WEEKLY_RESET })];

    expect(replayCapacity(frames, options(EVENT)).series).toEqual([]);
  });

  test("a frame with an unusable receipt time is rejected without disturbing order", () => {
    const frames = [
      { ...frame({ usedPercent: 99, observedAt: START, resetAt: WEEKLY_RESET }), receivedAt: NaN },
      frame({ usedPercent: 81, observedAt: START + SECOND, resetAt: WEEKLY_RESET }),
    ];

    const series = itemAt(replayCapacity(frames, options(RECEIPT)).series, 0);

    expect(series.threshold80At).toBe(START + SECOND);
    expect(series.rules["static-80"].detection?.usedPercent).toBe(81);
  });
});

describe("replayCapacity — lateness across sources", () => {
  const START = et(17, 9, 0, 0);
  const RESET = START + DAY;
  const OTHER = "claude-usage-cli";
  const BOTH_HORIZONS = { [SOURCE]: 15 * MINUTE, [OTHER]: 15 * MINUTE };
  const at = (seconds: number) => START + seconds * SECOND;

  function fromOther(input: FrameInput): ProviderFrame {
    const base = frame(input);
    return { ...base, readings: base.readings.map((r) => ({ ...r, source: OTHER })) };
  }

  const both = (basis: TimingBasis, overrides: Partial<ReplayOptions> = {}) =>
    options(basis, { horizons: BOTH_HORIZONS, ...overrides });

  test("an older reading from another source cannot trigger static-80 on receipt", () => {
    const frames = [
      frame({ usedPercent: 50, observedAt: at(60), resetAt: RESET }),
      fromOther({ usedPercent: 82, observedAt: at(30), resetAt: RESET, receivedAt: at(70) }),
    ];

    const event = itemAt(replayCapacity(frames, both(EVENT)).series, 0);
    const receipt = itemAt(replayCapacity(frames, both(RECEIPT)).series, 0);

    expect(event.rules["static-80"].detection?.at).toBe(at(30));
    expect(receipt.threshold80At).toBe(at(30));
    expect(receipt.rules["static-80"].detection).toBeNull();
  });

  test("an older reading from another source cannot become a rise baseline on receipt", () => {
    const frames = [
      frame({ usedPercent: 50, observedAt: at(60), resetAt: RESET }),
      fromOther({ usedPercent: 40, observedAt: at(10), resetAt: RESET, receivedAt: at(62) }),
      frame({ usedPercent: 46, observedAt: at(65), resetAt: RESET }),
    ];

    const receipt = itemAt(replayCapacity(frames, both(RECEIPT)).series, 0);

    expect(receipt.rules["rise-5pp-60s"].detection).toBeNull();
  });

  test("a corroborating copy of the first observation is not a second baseline", () => {
    const frames = [
      frame({ usedPercent: 20, observedAt: at(0), resetAt: RESET }),
      fromOther({ usedPercent: 20, observedAt: at(0), resetAt: RESET, receivedAt: at(3) }),
      frame({ usedPercent: 26, observedAt: at(30), resetAt: RESET }),
    ];

    for (const basis of [EVENT, RECEIPT]) {
      const report = replayCapacity(frames, both(basis, { firstObservationBaseline: false }));

      expect(itemAt(report.series, 0).rules["rise-5pp-60s"].detection).toBeNull();
    }
  });

  test("a receipt stamped before its observation yields no lead before the observation", () => {
    const frames = [
      frame({ usedPercent: 81, observedAt: at(0), resetAt: RESET, receivedAt: at(-30) }),
    ];

    const rule = itemAt(replayCapacity(frames, both(RECEIPT)).series, 0).rules["static-80"];

    expect(rule.detection?.at).toBe(at(0));
    expect(rule.leadToThreshold80).toEqual(available(0));
  });

  test("a duplicate or corroborating copy cannot renew a stale reading's freshness", () => {
    const stale = { usedPercent: 81, observedAt: at(0), resetAt: RESET };
    const frames = [
      frame({ ...stale, receivedAt: at(100) }),
      frame({ ...stale, receivedAt: at(110) }),
      fromOther({ ...stale, receivedAt: at(120) }),
    ];
    const horizons = { [SOURCE]: 90 * SECOND, [OTHER]: 15 * MINUTE };

    const rule = itemAt(replayCapacity(frames, options(RECEIPT, { horizons })).series, 0).rules[
      "static-80"
    ];

    expect(rule.detection).toBeNull();
  });

  test("two sources in one frame are ordered by observation, so the older is not late", () => {
    const newer = reading({ usedPercent: 30, observedAt: at(50), resetAt: RESET });
    const older = {
      ...reading({ usedPercent: 24, observedAt: at(0), resetAt: RESET }),
      source: OTHER,
    };
    const frames = [
      {
        ...frame({ usedPercent: 0, observedAt: at(50), resetAt: RESET }),
        readings: [newer, older],
      },
    ];

    const rule = itemAt(replayCapacity(frames, both(EVENT)).series, 0).rules["rise-5pp-60s"];

    expect(rule.detection).toEqual({
      observedAt: at(50),
      at: at(50),
      usedPercent: 30,
      baselinePercent: 24,
    });
  });

  test("a frame replacing the newest source keeps the prior watermark", () => {
    const newerA = reading({ usedPercent: 52, observedAt: at(90), resetAt: RESET });
    const olderB = {
      ...reading({ usedPercent: 82, observedAt: at(30), resetAt: RESET }),
      source: OTHER,
    };
    const frames = [
      frame({ usedPercent: 50, observedAt: at(60), resetAt: RESET }),
      {
        ...frame({ usedPercent: 0, observedAt: at(93), resetAt: RESET }),
        readings: [newerA, olderB],
      },
    ];

    const receipt = itemAt(replayCapacity(frames, both(RECEIPT)).series, 0);

    expect(receipt.threshold80At).toBe(at(30));
    expect(receipt.rules["static-80"].detection).toBeNull();
  });

  test("a dated reading with unknown utilization still marks an older reading late", () => {
    const frames = [
      frame({ usedPercent: null, observedAt: at(60), resetAt: RESET, receivedAt: at(61) }),
      fromOther({ usedPercent: 82, observedAt: at(30), resetAt: RESET, receivedAt: at(62) }),
    ];

    const series = itemAt(replayCapacity(frames, both(RECEIPT)).series, 0);

    expect(series.threshold80At).toBe(at(30));
    expect(series.rules["static-80"].detection).toBeNull();
  });

  test("an undated reading with unknown utilization creates no watermark", () => {
    const frames = [
      frame({ usedPercent: null, observedAt: null, resetAt: RESET, receivedAt: at(61) }),
      fromOther({ usedPercent: 82, observedAt: at(30), resetAt: RESET, receivedAt: at(62) }),
    ];

    const series = itemAt(replayCapacity(frames, both(RECEIPT)).series, 0);

    expect(series.rules["static-80"].detection?.at).toBe(at(62));
  });

  test("lateness is judged at receipt, before a delayed reset splits the epochs", () => {
    const frames = [
      frame({ usedPercent: 50, observedAt: at(110), resetAt: RESET, receivedAt: at(111) }),
      fromOther({ usedPercent: 82, observedAt: at(90), resetAt: RESET, receivedAt: at(112) }),
      { ...resetFrame(at(100)), receivedAt: at(120) },
    ];

    const report = replayCapacity(frames, both(RECEIPT));
    const before = seriesFor(report, "acct-A", 0);
    const after = seriesFor(report, "acct-A", 1);

    expect(before.threshold80At).toBe(at(90));
    expect(before.exhaustion).toEqual({ kind: "censored", by: "reset", at: at(100) });
    expect(before.rules["static-80"].detection).toBeNull();
    expect(after.rules["static-80"].detection).toBeNull();
  });
});

describe("replayCapacity — canonical event time and epochs", () => {
  const START = et(18, 9, 0, 0);
  const FAR_RESET = START + DAY;
  const at = (seconds: number) => START + seconds * SECOND;
  const weekly = (usedPercent: number, observedSeconds: number): ProviderFrame =>
    frame({
      usedPercent,
      observedAt: at(observedSeconds),
      resetAt: FAR_RESET,
      durationMinutes: WEEK_MINUTES,
    });

  test("each dated reading keeps its own event time inside a mixed-time frame", () => {
    const session = reading({ usedPercent: 81, observedAt: at(10), resetAt: FAR_RESET });
    const week = reading({
      usedPercent: 20,
      observedAt: at(70),
      resetAt: FAR_RESET,
      durationMinutes: WEEK_MINUTES,
    });
    const frames = [{ ...weekly(0, 70), readings: [session, week] }];
    const horizons = { [SOURCE]: 30 * SECOND };

    for (const basis of [EVENT, { kind: "synthetic-lag", lagSeconds: 0 } as const]) {
      const report = replayCapacity(frames, options(basis, { horizons }));
      const rule = seriesFor(report, "acct-A", 0).rules["static-80"];

      expect(rule.detection).toEqual({
        observedAt: at(10),
        at: at(10),
        usedPercent: 81,
        baselinePercent: null,
      });
    }
  });

  test("an invalid frame is not decomposed into valid readings", () => {
    const good = reading({ usedPercent: 90, observedAt: at(10), resetAt: FAR_RESET });
    const bad = {
      ...reading({ usedPercent: 20, observedAt: at(20), resetAt: FAR_RESET }),
      usedPercent: 140,
    };
    const frames = [{ ...weekly(0, 20), readings: [good, bad] }];

    expect(replayCapacity(frames, options(EVENT)).series).toEqual([]);
  });

  test("receipt detections join event outcomes by canonical boundaries", () => {
    const frames = [
      weekly(60, 150),
      { ...resetFrame(at(200), WEEK_MINUTES), receivedAt: at(201) },
      { ...resetFrame(at(100), WEEK_MINUTES), receivedAt: at(202) },
      weekly(85, 250),
    ];

    const report = replayCapacity(frames, options(RECEIPT));
    const middle = seriesFor(report, "acct-A", 1, WEEK_MINUTES);
    const last = seriesFor(report, "acct-A", 2, WEEK_MINUTES);

    expect(middle.exhaustion).toEqual({ kind: "censored", by: "reset", at: at(200) });
    expect(middle.rules["static-80"].detection).toBeNull();
    expect(last.threshold80At).toBe(at(250));
    expect(last.rules["static-80"].detection?.at).toBe(at(250) + RECEIPT_DELAY);
    expect(last.rules["static-80"].leadToThreshold80).toEqual({
      kind: "available",
      ms: -RECEIPT_DELAY,
    });
  });

  test("exhaustion recorded beside its own reset confirmation is observed", () => {
    const exhausted = reading({ usedPercent: 100, observedAt: at(50), resetAt: FAR_RESET });
    const frames = [
      frame({ usedPercent: 70, observedAt: at(0), resetAt: FAR_RESET }),
      { ...resetFrame(at(60)), readings: [exhausted] },
    ];

    for (const basis of [EVENT, RECEIPT]) {
      const series = seriesFor(replayCapacity(frames, options(basis)), "acct-A", 0);

      expect(series.exhaustion).toEqual({ kind: "observed", at: at(50) });
    }
  });
});
