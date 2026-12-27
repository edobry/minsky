/**
 * Measures how fast one allowance is being used, from stored readings (mt#6285).
 *
 * Within one week a level only rises. A fall means a used reset or a renewal, and a pace taken
 * across it would be negative or far too high, so the readings are cut into stretches at every fall
 * and every renewal, and a pace is only ever measured inside the newest stretch. Pure: no clock and
 * no store.
 *
 * A pace is points per hour from the first to the last reading of that stretch inside a window. It
 * is unknown, with its reason, when the window holds too few readings, they lie too close together
 * or the newest is too old to speak for now.
 */
import type { PaceMeasure } from "./pace-read-types";
import { LAST_READING_MAX_AGE_MS } from "./planning-balance";
import { SAME_RENEWAL_MS } from "./reset-use";

export const HOUR_MS = 3_600_000;
/** Covers a full five-hour session window, shared by stored reads and recent projections. */
export const RECENT_WINDOW_MS = 6 * HOUR_MS;
/** The same least fall that `reset-falls.ts` reads: smaller ones are corrections of the meter. */
export const STRETCH_FALL_POINTS = 1;
/** Two readings only make a line; the third is the least that shows the pace held in between. */
export const MIN_PACE_READINGS = 3;
/** Two spacings of the signed-in check, which runs at most every five minutes. */
export const MIN_PACE_READINGS_SPAN_MS = 10 * 60_000;
/** A pace speaks for now only while a recommendation would still plan with its newest reading. */
export const PACE_MAX_READING_AGE_MS = LAST_READING_MAX_AGE_MS;

/** One reading of one level. */
export interface Sample {
  readonly at: number;
  readonly usedPercent: number;
  readonly renewsAt: number;
}

interface StoredReading {
  readonly scope: string;
  readonly durationMinutes: number;
  readonly observedAt: number;
  readonly usedPercent: number | null;
  readonly resetAt: number | null;
}

/** The complete readings of one allowance up to `now`, oldest first, one for each instant. */
export function samplesOf(
  readings: readonly StoredReading[],
  allowance: { readonly scope: string; readonly durationMinutes: number },
  now: number
): Sample[] {
  const byInstant = new Map<number, Sample>();
  for (const r of readings) {
    if (r.scope !== allowance.scope || r.durationMinutes !== allowance.durationMinutes) continue;
    if (r.usedPercent === null || r.resetAt === null || r.observedAt > now) continue;
    const seen = byInstant.get(r.observedAt);
    // Two sources may answer at one instant; the higher level is the later state of the meter.
    if (seen === undefined || r.usedPercent > seen.usedPercent) {
      byInstant.set(r.observedAt, {
        at: r.observedAt,
        usedPercent: r.usedPercent,
        renewsAt: r.resetAt,
      });
    }
  }
  return [...byInstant.values()].sort((a, b) => a.at - b.at);
}

const renewedBetween = (a: Sample, b: Sample): boolean => b.at >= a.renewsAt - SAME_RENEWAL_MS;

const fellBetween = (a: Sample, b: Sample): boolean =>
  a.usedPercent - b.usedPercent >= STRETCH_FALL_POINTS ||
  Math.abs(b.renewsAt - a.renewsAt) > SAME_RENEWAL_MS;

/** The readings cut at every fall and every renewal, oldest stretch first. */
export function stretches(samples: readonly Sample[]): Sample[][] {
  const out: Sample[][] = [];
  samples.forEach((sample, i) => {
    const before = samples[i - 1];
    const current = out.at(-1);
    if (
      before === undefined ||
      current === undefined ||
      renewedBetween(before, sample) ||
      fellBetween(before, sample)
    ) {
      out.push([sample]);
    } else {
      current.push(sample);
    }
  });
  return out;
}

/** When each renewal was first seen: the first reading after the earlier one's renewal time. */
export function renewalsSeen(samples: readonly Sample[]): number[] {
  return samples.flatMap((sample, i) => {
    const before = samples[i - 1];
    return before !== undefined && renewedBetween(before, sample) ? [sample.at] : [];
  });
}

export interface PaceWindow {
  /** The length the window is stated with. */
  readonly ms: number;
  /** Where it begins; absent = `ms` before now. */
  readonly from?: number;
}

/** Points per hour inside the newest stretch over the window, or unknown with its reason. */
export function measurePace(
  samples: readonly Sample[],
  now: number,
  window: PaceWindow
): PaceMeasure {
  const windowMs = window.ms;
  const unknown = (reason: Extract<PaceMeasure, { known: false }>["reason"]): PaceMeasure => ({
    known: false,
    reason,
    windowMs,
  });
  const stretch = stretches(samples.filter((s) => s.at <= now)).at(-1) ?? [];
  const newest = stretch.at(-1);
  if (newest === undefined) return unknown("no-readings");
  if (now - newest.at > PACE_MAX_READING_AGE_MS) return unknown("readings-too-old");
  const since = window.from ?? now - windowMs;
  const inWindow = stretch.filter((s) => s.at >= since);
  const [first] = inWindow;
  if (first === undefined || inWindow.length < MIN_PACE_READINGS) {
    return unknown("too-few-readings");
  }
  const spanMs = newest.at - first.at;
  if (spanMs < MIN_PACE_READINGS_SPAN_MS) return unknown("span-too-short");
  // A correction of under a point may lower the level inside a stretch; a pace is never negative.
  const rise = Math.max(0, newest.usedPercent - first.usedPercent);
  return {
    known: true,
    perHour: rise / (spanMs / HOUR_MS),
    windowMs,
    from: first.at,
    to: newest.at,
    readings: inWindow.length,
  };
}

/**
 * Points used between two instants: the rises inside every stretch, each counted at the reading
 * that first shows it. Falls are left out, so a used reset does not make the day look unused.
 * Null when no reading lies in the range.
 */
export function pointsUsed(samples: readonly Sample[], from: number, to: number): number | null {
  let used = 0;
  let seen = false;
  for (const stretch of stretches(samples)) {
    stretch.forEach((sample, i) => {
      if (sample.at <= from || sample.at > to) return;
      seen = true;
      const before = stretch[i - 1];
      if (before !== undefined) used += sample.usedPercent - before.usedPercent;
    });
  }
  return seen ? Math.max(0, used) : null;
}

/** The readings that draw the same line: the first, the last and both sides of every change. */
export function changePoints(samples: readonly Sample[]): Sample[] {
  return samples.filter((sample, i) => {
    const before = samples[i - 1];
    const after = samples[i + 1];
    return (
      before === undefined ||
      after === undefined ||
      before.usedPercent !== sample.usedPercent ||
      after.usedPercent !== sample.usedPercent
    );
  });
}
