/**
 * A local projection for one allowance. The caller has already selected a single, verified
 * subscription. Nothing from the inputs except window length and times may leave this module.
 */
import { HOUR_MS, RECENT_WINDOW_MS } from "./pace-measure";
import { placeInPlanTimeline, planTimeline } from "./plan-evidence";
import type { PaceReading } from "./recent-history";
import { recentPaceFrom } from "./recommendation";

export type { PaceReading };
export type PaceAllowance = Pick<PaceReading, "limitId" | "scope" | "durationMinutes">;

type UnknownReason =
  | "account-not-named"
  | "unreadable-history"
  | "no-readings"
  | "conflicting-readings"
  | "invalid-reading"
  | "renewal-unknown"
  | "renewal-passed"
  | "readings-too-old"
  | "too-few-readings";

interface Timing {
  readonly durationMinutes: number;
  readonly resetAt: number;
  readonly ageMs: number;
}

export type AllowancePace =
  | (Timing & { readonly kind: "on-pace" })
  | (Timing & { readonly kind: "used-up" })
  | (Timing & { readonly kind: "runs-out"; readonly runsOutAt: number })
  | {
      readonly kind: "unknown";
      readonly reason: UnknownReason;
      readonly durationMinutes: number | null;
      readonly resetAt: number | null;
      readonly ageMs: number | null;
    };

// The checker's 95th percentile spacing is 25 minutes. Require half an hour of evidence
// and allow that much silence, independently of the shorter worker recommendation horizon.
const MIN_SPAN_MS = HOUR_MS / 2;
const MAX_AGE_MS = HOUR_MS / 2;
const FULL = 100;
const MAX_DATE_MS = 8_640_000_000_000_000;
const validTime = (time: number) => Number.isSafeInteger(time) && time >= 0 && time <= MAX_DATE_MS;

export function unknownAllowancePace(
  reason: UnknownReason,
  durationMinutes: number | null,
  ageMs: number | null = null,
  resetAt: number | null = null
): AllowancePace {
  return {
    kind: "unknown",
    reason,
    durationMinutes:
      durationMinutes !== null && Number.isSafeInteger(durationMinutes) && durationMinutes > 0
        ? durationMinutes
        : null,
    ageMs: ageMs !== null && validTime(ageMs) ? ageMs : null,
    resetAt: resetAt !== null && validTime(resetAt) ? resetAt : null,
  };
}

function sameAllowance(a: PaceAllowance, b: PaceAllowance): boolean {
  return a.scope === b.scope && a.limitId === b.limitId && a.durationMinutes === b.durationMinutes;
}

function validReading(row: PaceReading): boolean {
  return (
    (row.resetAt === null || validTime(row.resetAt)) &&
    row.usedPercent !== null &&
    Number.isFinite(row.usedPercent) &&
    row.usedPercent >= 0 &&
    row.usedPercent <= FULL
  );
}

/**
 * Supply all readings for a subscription and the requested allowance, or one series alone.
 * A known plan change on any allowance ends the old plan. Include older, still exhausted
 * readings and intervening plan evidence even when they predate the six-hour fit.
 */
export function classifyAllowancePace(
  readings: readonly PaceReading[],
  assessedAt: number,
  allowance?: PaceAllowance
): AllowancePace {
  // Reject malformed dates before filtering. NaN would otherwise hide contradictory evidence.
  if (readings.some((row) => !validTime(row.observedAt) || !validTime(row.receivedAt))) {
    return unknownAllowancePace(
      "invalid-reading",
      allowance?.durationMinutes ??
        readings.find((row) => !row.planContextOnly)?.durationMinutes ??
        null
    );
  }
  const visible = readings.filter(
    (row) => row.observedAt <= assessedAt && row.receivedAt <= assessedAt
  );
  // The older plan marker can connect an unlabelled full window to the current plan.
  // It supplies no usage, time of last use or extra allowance.
  const usage = visible.filter((row) => !row.planContextOnly);
  const key = allowance ?? usage[0];
  if (!key) return unknownAllowancePace("no-readings", null);
  const { durationMinutes } = key;
  if (!validTime(assessedAt) || !Number.isSafeInteger(durationMinutes) || durationMinutes <= 0) {
    return unknownAllowancePace("invalid-reading", null);
  }
  if (!allowance && usage.some((row) => !sameAllowance(row, key))) {
    return unknownAllowancePace("conflicting-readings", null);
  }

  const timeline = planTimeline(
    visible.map((row) => ({ at: row.observedAt, planType: row.planType ?? null }))
  );
  const runAt = (at: number) => placeInPlanTimeline(timeline, at).key;
  const current = runAt(assessedAt);
  const series = usage
    .filter((row) => sameAllowance(row, key) && runAt(row.observedAt) === current)
    .sort((a, b) => a.observedAt - b.observedAt);
  const newest = series.at(-1);
  if (!newest) return unknownAllowancePace("no-readings", durationMinutes);
  const ageMs = assessedAt - newest.observedAt;
  const { resetAt, usedPercent } = newest;

  const conflict = series.some((row, index) => {
    const prior = series[index - 1];
    return (
      prior?.observedAt === row.observedAt &&
      (prior.usedPercent !== row.usedPercent || prior.resetAt !== row.resetAt)
    );
  });
  if (conflict || timeline.entries.at(-1)?.plan === "conflict") {
    const agrees = series.every(
      (row) => row.observedAt !== newest.observedAt || row.resetAt === resetAt
    );
    return unknownAllowancePace(
      "conflicting-readings",
      durationMinutes,
      ageMs,
      agrees ? resetAt : null
    );
  }
  if (!series.every(validReading) || usedPercent === null) {
    return unknownAllowancePace("invalid-reading", durationMinutes, ageMs, resetAt);
  }

  // The latest observation supplies the age. A full allowance remains full until the time
  // that evidence named, even if a later counter falls or the collector stops reporting.
  let heldUntil: number | null = null;
  for (const row of series) {
    // Every observation after an outstanding exhaustion must agree on the renewal.
    // Comparing only the last two dates misses both a second exhaustion and a return to
    // the original date after an intervening reset.
    if (heldUntil !== null && row.resetAt !== heldUntil) {
      return unknownAllowancePace("conflicting-readings", durationMinutes, ageMs);
    }
    if (row.usedPercent === FULL && row.resetAt !== null && row.resetAt > assessedAt) {
      heldUntil = row.resetAt;
    }
  }
  if (heldUntil !== null) {
    return { kind: "used-up", durationMinutes, ageMs, resetAt: heldUntil };
  }
  if (resetAt === null) return unknownAllowancePace("renewal-unknown", durationMinutes, ageMs);
  if (resetAt <= assessedAt) {
    return unknownAllowancePace("renewal-passed", durationMinutes, ageMs, resetAt);
  }
  if (ageMs > MAX_AGE_MS) {
    return unknownAllowancePace("readings-too-old", durationMinutes, ageMs, resetAt);
  }

  const recent = series.filter((row) => row.observedAt >= assessedAt - RECENT_WINDOW_MS);
  const rate = recentPaceFrom(recent, assessedAt, MAX_AGE_MS, MIN_SPAN_MS);
  if (rate === null) {
    return unknownAllowancePace("too-few-readings", durationMinutes, ageMs, resetAt);
  }
  const runsOutAt =
    rate === 0 ? Infinity : newest.observedAt + Math.ceil(((FULL - usedPercent) / rate) * HOUR_MS);
  return runsOutAt < resetAt
    ? { kind: "runs-out", runsOutAt, durationMinutes, ageMs, resetAt }
    : { kind: "on-pace", durationMinutes, ageMs, resetAt };
}
