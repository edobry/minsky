/**
 * Tests for the pace measurement (mt#6285). Every reading here is made up.
 */
import { describe, expect, test } from "bun:test";
import {
  HOUR_MS,
  changePoints,
  measurePace,
  pointsUsed,
  renewalsSeen,
  samplesOf,
  stretches,
  type Sample,
} from "./pace-measure";

const MINUTE = 60_000;
const NOW = Date.parse("2026-03-10T12:00:00Z");
const RENEWS = NOW + 4 * 24 * HOUR_MS;

/** Readings ending now, `stepMinutes` apart, with the given levels. */
const series = (levels: readonly number[], stepMinutes = 30, renewsAt = RENEWS): Sample[] =>
  levels.map((usedPercent, i) => ({
    at: NOW - (levels.length - 1 - i) * stepMinutes * MINUTE,
    usedPercent,
    renewsAt,
  }));

describe("measurePace", () => {
  test("a rise of 6 points in 2 hours is 3 points an hour", () => {
    const pace = measurePace(series([40, 41.5, 43, 44.5, 46]), NOW, { ms: 2 * HOUR_MS });
    expect(pace).toEqual({
      known: true,
      perHour: 3,
      windowMs: 2 * HOUR_MS,
      from: NOW - 2 * HOUR_MS,
      to: NOW,
      readings: 5,
    });
  });

  test("with a fall of 49 in the middle the pace comes from the stretch after it only", () => {
    // 60 → 66 before the fall, then 17 → 19 in the hour after it.
    const samples = series([60, 62, 64, 66, 17, 18, 19]);
    const pace = measurePace(samples, NOW, { ms: 6 * HOUR_MS });
    expect(pace.known).toBe(true);
    if (!pace.known) return;
    expect(pace.perHour).toBe(2);
    expect(pace.from).toBe(NOW - HOUR_MS);
    expect(pace.readings).toBe(3);
  });

  test("never negative: a correction of under a point inside a stretch reads as no rise", () => {
    const pace = measurePace(series([50, 50, 49.5]), NOW, { ms: 2 * HOUR_MS });
    expect(pace.known && pace.perHour).toBe(0);
  });

  test("fewer readings than the window needs is unknown, with the reason", () => {
    expect(measurePace(series([40, 43]), NOW, { ms: HOUR_MS })).toEqual({
      known: false,
      reason: "too-few-readings",
      windowMs: HOUR_MS,
    });
    expect(measurePace([], NOW, { ms: HOUR_MS })).toMatchObject({ reason: "no-readings" });
  });

  test("readings that lie too close together are unknown", () => {
    const pace = measurePace(series([40, 41, 42], 2), NOW, { ms: HOUR_MS });
    expect(pace).toMatchObject({ known: false, reason: "span-too-short" });
  });

  test("a newest reading that is too old does not speak for now", () => {
    const old = series([40, 41, 42]).map((s) => ({ ...s, at: s.at - 2 * HOUR_MS }));
    expect(measurePace(old, NOW, { ms: 6 * HOUR_MS })).toMatchObject({
      known: false,
      reason: "readings-too-old",
    });
  });

  test("a window that begins at a given instant counts only readings from then on", () => {
    const samples = series([10, 20, 30, 31, 32]);
    const pace = measurePace(samples, NOW, { ms: HOUR_MS, from: NOW - HOUR_MS });
    expect(pace.known && pace.perHour).toBe(2);
  });
});

describe("stretches", () => {
  test("a renewal starts a new stretch even when the level does not fall", () => {
    const before = { at: NOW - 2 * HOUR_MS, usedPercent: 0, renewsAt: NOW - HOUR_MS };
    const after = { at: NOW, usedPercent: 0, renewsAt: RENEWS };
    expect(stretches([before, after])).toHaveLength(2);
    expect(renewalsSeen([before, after])).toEqual([NOW]);
  });

  test("a fall before the renewal starts a new stretch and is not a renewal", () => {
    const samples = series([60, 66, 17]);
    expect(stretches(samples).map((s) => s.length)).toEqual([2, 1]);
    expect(renewalsSeen(samples)).toEqual([]);
  });
});

describe("pointsUsed", () => {
  test("adds the rises on both sides of a fall and leaves the fall out", () => {
    const samples = series([60, 62, 64, 66, 17, 18, 19]);
    expect(pointsUsed(samples, NOW - 4 * HOUR_MS, NOW)).toBe(8);
  });

  test("counts a rise at the reading that first shows it", () => {
    const samples = series([40, 43, 46]);
    expect(pointsUsed(samples, NOW - 45 * MINUTE, NOW)).toBe(6);
    expect(pointsUsed(samples, NOW - 15 * MINUTE, NOW)).toBe(3);
  });

  test("is null when no reading lies in the range", () => {
    expect(pointsUsed(series([40, 43]), NOW + MINUTE, NOW + HOUR_MS)).toBeNull();
  });
});

describe("samplesOf", () => {
  const row = (observedAt: number, usedPercent: number | null, scope = "all") => ({
    scope,
    durationMinutes: 10_080,
    observedAt,
    usedPercent,
    resetAt: RENEWS,
  });

  test("keeps one allowance, one reading for each instant, oldest first", () => {
    const samples = samplesOf(
      [row(NOW, 42), row(NOW - MINUTE, 41), row(NOW, 41.5), row(NOW, 9, "model:fable")],
      { scope: "all", durationMinutes: 10_080 },
      NOW
    );
    expect(samples.map((s) => [s.at, s.usedPercent])).toEqual([
      [NOW - MINUTE, 41],
      [NOW, 42],
    ]);
  });

  test("leaves out readings without a level and readings from the future", () => {
    const samples = samplesOf(
      [row(NOW, null), row(NOW + MINUTE, 50)],
      { scope: "all", durationMinutes: 10_080 },
      NOW
    );
    expect(samples).toEqual([]);
  });
});

describe("changePoints", () => {
  test("keeps the first, the last and both sides of every change", () => {
    const kept = changePoints(series([5, 5, 5, 6, 6, 6, 6]));
    expect(kept.map((s) => s.usedPercent)).toEqual([5, 5, 6, 6]);
  });
});
