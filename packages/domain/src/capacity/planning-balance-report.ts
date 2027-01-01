/**
 * Replay the weekly Claude part of advice over one account's history. An observation keeps
 * ages, not a forecast. The decision view reconstructs the current rule at the recorded time.
 * The paired view pretends each earlier point was the last reading still available at the later
 * one. Neither view is evidence that a worker actually started or used the allowance.
 */
import type { Observation, TelemetryEvent } from "./decision-telemetry";
import {
  LAST_READING_MAX_AGE_MS,
  planningBalance,
  UNKNOWN_PACE_POINTS_PER_HOUR,
} from "./planning-balance";
import { RECENT_WINDOW_MS, type RecentReading } from "./recent-history";
import { recentPaceFrom } from "./recommendation";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const FIVE_DAYS_MS = 5 * 24 * HOUR_MS;
const WEEK_MINUTES = 10_080;
export const FOLLOW_UP_MS = WEEK_MINUTES * MINUTE_MS;
const MIN_PAIR_MS = 5 * MINUTE_MS;
const MAX_PAIR_MS = 30 * MINUTE_MS;
const NEAR_LIMIT = 98;
const SHARED = "all";
const FABLE = "model:fable";
const LIMITS = {
  maxAgeMs: LAST_READING_MAX_AGE_MS,
  unknownPacePerHour: UNKNOWN_PACE_POINTS_PER_HOUR,
};

export interface BalanceRange {
  readonly sinceMs: number;
  readonly untilMs: number;
}

type Sample = RecentReading & { readonly conflictAt?: number };
type Point = Sample & { readonly usedPercent: number; readonly resetAt: number };
type Series = readonly Sample[];

/** A later source cannot retroactively make a reading ambiguous. */
const available = (sample: Sample, at: number) =>
  sample.receivedAt <= at && (sample.conflictAt === undefined || sample.conflictAt > at);

function usable(point: RecentReading | undefined): point is Point {
  return (
    point !== undefined &&
    point.usedPercent !== null &&
    point.usedPercent >= 0 &&
    point.usedPercent <= 100 &&
    point.resetAt !== null &&
    point.resetAt > point.observedAt
  );
}

function seriesFor(rows: Series, scope: string, untilMs: number) {
  const points: Sample[] = [];
  const byTime = new Map<number, number>();
  const ordered = rows
    .filter(
      (r) =>
        r.observedAt < untilMs &&
        r.limitId === "claude" &&
        r.scope === scope &&
        r.durationMinutes === WEEK_MINUTES
    )
    .sort((a, b) => a.observedAt - b.observedAt || a.receivedAt - b.receivedAt);
  for (const r of ordered) {
    const last = points.at(-1);
    if (last?.observedAt !== r.observedAt) {
      byTime.set(r.observedAt, points.length);
      points.push(r);
    } else if (last.usedPercent !== r.usedPercent || last.resetAt !== r.resetAt) {
      // Rows at one instant are ordered by receipt. Remember when the first conflict arrived.
      points[points.length - 1] = { ...last, conflictAt: last.conflictAt ?? r.receivedAt };
    }
  }
  return { points, byTime };
}

type Timeline = ReturnType<typeof seriesFor>;

/** History available at the origin only. Never let the answer or intermediate readings set the pace. */
function rates(points: Series, index: number, at: number) {
  const history: RecentReading[] = [];
  for (let i = index; i >= 0; i--) {
    const point = points[i];
    if (!point || point.observedAt < at - RECENT_WINDOW_MS) break;
    if (i === index || available(point, at)) history.push(point);
  }
  return {
    recent: recentPaceFrom(history, at, LAST_READING_MAX_AGE_MS),
    hour: recentPaceFrom(
      history.filter((p) => p.observedAt >= at - HOUR_MS),
      at,
      LAST_READING_MAX_AGE_MS
    ),
  };
}

function project(base: Point, rate: number | null, at: number) {
  const result = planningBalance(base, rate, at, LIMITS);
  return result.kind === "planned" ? result.plannedUsedPercent : null;
}

function summarize(gaps: number[]) {
  gaps.sort((a, b) => a - b);
  const quantile = (fraction: number) => gaps[Math.ceil(gaps.length * fraction) - 1] ?? null;
  return {
    count: gaps.length,
    median: quantile(0.5),
    p95: quantile(0.95),
    maximum: gaps.at(-1) ?? null,
    overTwo: gaps.filter((gap) => gap > 2).length,
  };
}

function backtest(timelines: readonly Timeline[], { sinceMs, untilMs }: BalanceRange) {
  const planned: number[] = [];
  const unprojected: number[] = [];
  const lastHour: number[] = [];
  for (const { points } of timelines) {
    for (const [i, base] of points.entries()) {
      if (base.observedAt >= untilMs) break;
      if (!usable(base) || base.observedAt < sinceMs || base.conflictAt !== undefined) continue;
      const pace = rates(points, i, base.observedAt);
      for (let j = i + 1; j < points.length; j++) {
        const next = points[j];
        if (!next) break;
        const age = next.observedAt - base.observedAt;
        if (age > MAX_PAIR_MS || next.observedAt >= untilMs || next.observedAt >= base.resetAt)
          break;
        if (next.resetAt === null || next.conflictAt !== undefined) continue;
        if (base.resetAt !== next.resetAt) break;
        if (age < MIN_PAIR_MS || !usable(next)) continue;
        const estimate = project(base, pace.recent, next.observedAt);
        const hourly = project(base, pace.hour, next.observedAt);
        if (estimate === null || hourly === null) continue;
        planned.push(Math.max(0, next.usedPercent - estimate));
        unprojected.push(Math.max(0, next.usedPercent - base.usedPercent));
        lastHour.push(Math.max(0, next.usedPercent - hourly));
      }
    }
  }
  return {
    planned: summarize(planned),
    unprojected: summarize(unprojected),
    lastHour: summarize(lastHour),
  };
}

function follow({ points, byTime }: Timeline, at: number, observedAt: number) {
  const i = byTime.get(observedAt);
  if (i === undefined) return null;
  const base = points[i];
  if (!usable(base) || !available(base, at)) return null;
  const plan = project(base, rates(points, i, at).recent, at);
  if (plan === null) return null;

  let gap: number | null = null;
  let sawNext = false;
  let withinHour = false;
  let nearLimit = false;
  for (let j = i + 1; j < points.length; j++) {
    const later = points[j];
    if (!later || later.observedAt >= base.resetAt) break;
    if (later.observedAt <= at && !available(later, at)) continue;
    if (later.resetAt === null || later.conflictAt !== undefined) continue;
    if (later.resetAt !== base.resetAt) break;
    if (later.observedAt <= at) continue;
    if (!sawNext) {
      sawNext = true;
      if (usable(later)) gap = Math.max(0, later.usedPercent - plan);
    }
    if (later.observedAt > at + HOUR_MS) break;
    if (!usable(later)) continue;
    withinHour = true;
    if (later.usedPercent >= NEAR_LIMIT) nearLimit = true;
  }
  return { gap, withinHour, nearLimit };
}

/** Use the same final-attempt convention as decisionJoinRows, retaining the evidence ages. */
function agedDecisions(events: readonly TelemetryEvent[], range: BalanceRange) {
  const last = new Map<string, Observation>();
  for (const event of events) {
    if (event.kind !== "observation" || event.at >= range.untilMs) continue;
    if ((last.get(event.decisionId)?.attempt ?? 0) < event.attempt)
      last.set(event.decisionId, event);
  }
  return [...last.values()].filter(
    (o) => o.at >= range.sinceMs && o.reasons.includes("evidence-aged")
  );
}

function peakFiveDays(times: number[]) {
  times.sort((a, b) => a - b);
  let start = 0;
  let peak = 0;
  for (const [i, time] of times.entries()) {
    while (time - (times[start] ?? time) >= FIVE_DAYS_MS) start++;
    peak = Math.max(peak, i - start + 1);
  }
  return peak;
}

function compareDecisions(events: readonly Observation[], shared: Timeline, fable: Timeline) {
  const gaps: number[] = [];
  const hits: number[] = [];
  const times = new Set<number>();
  let assigned = 0;
  let withinHour = 0;
  for (const event of events) {
    const isAssignment = event.decision === "assign";
    if (isAssignment) assigned++;
    // Alternatives exclude the chosen model. A wait without a pin does not identify that model.
    const choice = isAssignment ? event.assigned : event.pin;
    const age = event.latestAgeMs;
    if (
      choice?.account !== "claude" ||
      age === null ||
      age !== event.oldestAgeMs ||
      age <= event.horizonMs
    )
      continue;
    const observedAt = event.at - age;
    const common = follow(shared, event.at, observedAt);
    const scoped = choice.model === "fable" ? follow(fable, event.at, observedAt) : common;
    // A known hit is evidence even when the other window is missing. A full comparison needs both.
    if (isAssignment && (common?.withinHour || scoped?.withinHour)) withinHour++;
    if (isAssignment && (common?.nearLimit || scoped?.nearLimit)) hits.push(event.at);
    if (!common || !scoped || common.gap === null || scoped.gap === null) continue;
    times.add(observedAt);
    gaps.push(Math.max(common.gap, scoped.gap));
  }
  return {
    count: events.length,
    unknown: events.length - gaps.length,
    distinctReadingTimes: times.size,
    assigned,
    withinHour,
    nearLimit: hits.length,
    maxNearLimitInFiveDays: peakFiveDays(hits),
    shortfall: summarize(gaps),
  };
}

export function buildBalanceReport(
  events: readonly TelemetryEvent[],
  rows: Series,
  range: BalanceRange
) {
  const through = range.untilMs + FOLLOW_UP_MS;
  const shared = seriesFor(rows, SHARED, through);
  const fable = seriesFor(rows, FABLE, through);
  return {
    decisions: compareDecisions(agedDecisions(events, range), shared, fable),
    pairs: backtest([shared, fable], range),
  };
}
