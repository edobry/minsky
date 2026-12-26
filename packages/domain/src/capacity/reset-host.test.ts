import { describe, expect, test } from "bun:test";
import { assessResetHost, type ResetHostSample } from "./reset-host";

const NOW = Date.parse("2026-12-25T23:45:00Z");
const TICK = 60_000;
const WARNING = 2;
const HEAVY_IDLE = 28.6;
const SWAPOUTS = 16_681_521;
const HOLD = { light: false, heavy: false };
const LIGHT = { light: true, heavy: false };
const BOTH = { light: true, heavy: true };

function sample(at: number, changes: Partial<ResetHostSample> = {}): ResetHostSample {
  return {
    at,
    cores: 16,
    idle: HEAVY_IDLE,
    loadOne: 6.26,
    pressure: 1,
    swapouts: SWAPOUTS,
    ...changes,
  };
}

const previous = sample(NOW - TICK);
const current = sample(NOW);

describe("assessResetHost", () => {
  test("holds for an overloaded queue through the first idle-looking sample", () => {
    const stalled = sample(NOW, { idle: 46, loadOne: 250.6 });
    const first = sample(NOW + TICK, { idle: 70, loadOne: 12.26 });
    const second = sample(NOW + 2 * TICK, { idle: 72, loadOne: 6.26 });
    expect(assessResetHost(previous, stalled, NOW)).toMatchObject(HOLD);
    expect(assessResetHost(stalled, first, first.at)).toMatchObject(HOLD);
    expect(assessResetHost(first, second, second.at)).toMatchObject(BOTH);
  });

  test("requires a valid load and scales the ceiling to the core count", () => {
    for (const loadOne of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(assessResetHost(previous, sample(NOW, { loadOne }), NOW)).toMatchObject(HOLD);
    }
    const smaller = { cores: 8, idle: 85, loadOne: 13 };
    expect(assessResetHost(sample(NOW - TICK, smaller), sample(NOW, smaller), NOW)).toMatchObject(
      HOLD
    );
  });

  test("holds at 95% busy and waits for sustained recovery after swap grows", () => {
    const busy = sample(NOW, { idle: 5, pressure: WARNING, swapouts: SWAPOUTS + 157_668 });
    const worse = sample(NOW + TICK, {
      idle: 10,
      pressure: WARNING,
      swapouts: busy.swapouts + 14_516,
    });
    const recovered = sample(worse.at + TICK, { swapouts: worse.swapouts });
    const stable = sample(recovered.at + TICK, { swapouts: worse.swapouts });

    expect(assessResetHost(previous, busy, NOW)).toMatchObject(HOLD);
    expect(assessResetHost(busy, worse, worse.at)).toMatchObject(HOLD);
    expect(assessResetHost(worse, recovered, recovered.at)).toMatchObject(HOLD);
    expect(assessResetHost(recovered, stable, stable.at)).toMatchObject(BOTH);
  });

  test("limits warning pressure to light work and holds on worsening or critical", () => {
    const warning = { ...current, pressure: WARNING };
    const priorWarning = { ...previous, pressure: WARNING };

    expect(assessResetHost(priorWarning, warning, NOW)).toMatchObject(LIGHT);
    expect(assessResetHost(previous, warning, NOW)).toMatchObject(HOLD);
    expect(assessResetHost({ ...previous, pressure: 4 }, current, NOW)).toMatchObject(HOLD);
    expect(assessResetHost(previous, { ...current, pressure: 4 }, NOW)).toMatchObject(HOLD);
  });

  test("requires stable swapouts even when the CPU is idle, including after a reboot", () => {
    for (const swapouts of [SWAPOUTS + 1, 0]) {
      const decision = assessResetHost(previous, { ...current, swapouts }, NOW);

      expect(decision).toMatchObject(HOLD);
      expect(decision.reason).toMatch(/swap/i);
    }
  });

  test("uses two CPU readings and backs off before a falling trend exhausts spare CPU", () => {
    const low = { ...previous, idle: 18 };
    const limited = { ...current, idle: 21 };

    expect(assessResetHost(low, limited, NOW)).toMatchObject(LIGHT);
    expect(assessResetHost(previous, limited, NOW)).toMatchObject(HOLD);
    expect(assessResetHost({ ...previous, idle: 10 }, current, NOW)).toMatchObject(HOLD);
    expect(assessResetHost(previous, current, NOW)).toMatchObject(BOTH);
  });

  test("does not treat percentages on a small CPU as the same number of spare cores", () => {
    const small = { ...previous, cores: 4 };

    expect(assessResetHost(small, { ...current, cores: small.cores }, NOW)).toMatchObject(HOLD);
    expect(assessResetHost(small, current, NOW)).toMatchObject(HOLD);
  });

  test("requires two recent consecutive Ops ticks, tolerating a delayed tick", () => {
    const delayed = { ...previous, at: NOW - 73_000 };
    expect(assessResetHost(delayed, current, NOW)).toMatchObject(BOTH);
    expect(assessResetHost(null, current, NOW)).toMatchObject(HOLD);
    expect(assessResetHost(previous, null, NOW)).toMatchObject(HOLD);
    expect(assessResetHost(previous, current, NOW + TICK + 1)).toMatchObject(HOLD);
    expect(assessResetHost(previous, current, NOW - 1)).toMatchObject(HOLD);
    expect(assessResetHost(previous, current, NaN)).toMatchObject(HOLD);
    for (const gap of [-1, 0, 1, 2 * TICK]) {
      expect(assessResetHost(sample(NOW - gap), current, NOW)).toMatchObject(HOLD);
    }
  });

  test("rejects an invalid field in either sample", () => {
    for (const change of [
      { at: NaN },
      { idle: Infinity },
      { idle: -1 },
      { idle: 101 },
      { pressure: 0 },
      { pressure: 3 },
      { cores: 0 },
      { cores: 2.5 },
      { swapouts: -1 },
      { swapouts: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(assessResetHost({ ...previous, ...change }, current, NOW)).toMatchObject(HOLD);
      expect(assessResetHost(previous, { ...current, ...change }, NOW)).toMatchObject(HOLD);
    }
  });
});
