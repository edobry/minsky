/**
 * The balance a recommendation plans with when its newest reading is past the 90-second
 * freshness horizon.
 *
 * Readings arrive about every ten minutes, so a recommendation that needs one younger than 90
 * seconds can answer only a small part of the time. `planningBalance` takes the last reading
 * and adds the use that has probably happened since, at the recent pace. It is pure: the
 * assessment time and the limits are parameters. It never uses a reading from before a renewal,
 * one whose renewal time is unknown, or one older than the limit.
 *
 * The three numbers below were measured on 2026-12-22 over 48 hours of stored readings of one
 * account. Check them against current readings before changing any of them.
 */

const HOUR_MS = 3_600_000;
const FULL_PERCENT = 100;

/** Oldest reading the recommendation plans with. 95% of pauses are under 24 min (2026-12-22). */
export const LAST_READING_MAX_AGE_MS = 30 * 60_000;
/** Used when no pace is known. The largest rise seen in 30 min was 5.7 points. */
export const UNKNOWN_PACE_POINTS_PER_HOUR = 12;
/** Below this room an allowance counts as nearly full: one 30-minute pause can use 5.7 points. */
export const NEARLY_FULL_ROOM_POINTS = 6;

/**
 * Which Claude model is named first when options are ranked by room alone, that is when the
 * caller stated no cost estimate. The principal's choice (2026-12-22): Sonnet for routine work,
 * Opus for hard work. Fable follows Opus for hard work because it leads only while a recorded
 * reset backs it, which is ranked before this order. Haiku is last in both: the project rules
 * allow it only for simple search and formatting. A model not listed (another provider's) comes
 * after every listed one; such models keep their input order among themselves.
 */
export const ROOM_MODEL_ORDER = {
  routine: ["sonnet", "opus", "fable", "haiku"],
  hard: ["opus", "fable", "sonnet", "haiku"],
} as const satisfies Readonly<Record<string, readonly string[]>>;

export type Difficulty = keyof typeof ROOM_MODEL_ORDER;

/** Position of a model in the room order for this difficulty; a model it does not list is last. */
export function roomModelRank(model: string, difficulty: Difficulty | undefined): number {
  const order: readonly string[] = ROOM_MODEL_ORDER[difficulty ?? "routine"];
  const index = order.indexOf(model);
  return index === -1 ? order.length : index;
}

export interface LastReadingLimits {
  /** A reading older than this is not planned with. */
  readonly maxAgeMs: number;
  /** Points per hour assumed when no recent pace is known. */
  readonly unknownPacePerHour: number;
}

export interface PlanningReading {
  readonly observedAt: number | null;
  readonly usedPercent: number | null;
  readonly resetAt: number | null;
}

export type PlanningRefusal =
  | "undated"
  | "from-future"
  | "usage-unknown"
  | "too-old"
  | "renewal-unknown"
  | "before-renewal";

export type PlanningBalance =
  | {
      readonly kind: "planned";
      /** The reading plus the use added since, capped at 100. */
      readonly plannedUsedPercent: number;
      readonly ageMs: number;
      /** Points added to the reading; less than rate x age only when the cap applied. */
      readonly addedPercent: number;
      readonly ratePerHour: number;
      /** False when `unknownPacePerHour` stood in for a pace that is not known. */
      readonly paceKnown: boolean;
    }
  | { readonly kind: "refused"; readonly why: PlanningRefusal; readonly ageMs: number | null };

/**
 * The balance to plan with at `assessedAt`, from a reading taken earlier. `pacePerHour` is the
 * recent pace of the same allowance, or null when it is not known.
 */
export function planningBalance(
  reading: PlanningReading,
  pacePerHour: number | null,
  assessedAt: number,
  limits: LastReadingLimits
): PlanningBalance {
  const { observedAt, usedPercent, resetAt } = reading;
  if (observedAt === null) return { kind: "refused", why: "undated", ageMs: null };
  const ageMs = assessedAt - observedAt;
  const refused = (why: PlanningRefusal): PlanningBalance => ({ kind: "refused", why, ageMs });
  if (ageMs < 0) return refused("from-future");
  if (usedPercent === null) return refused("usage-unknown");
  if (ageMs > limits.maxAgeMs) return refused("too-old");
  // An unknown renewal time cannot show that the reading is from the current period.
  if (resetAt === null) return refused("renewal-unknown");
  if (resetAt <= assessedAt) return refused("before-renewal");
  const paceKnown = pacePerHour !== null && Number.isFinite(pacePerHour) && pacePerHour >= 0;
  const ratePerHour = paceKnown ? pacePerHour : limits.unknownPacePerHour;
  const plannedUsedPercent = Math.min(FULL_PERCENT, usedPercent + ratePerHour * (ageMs / HOUR_MS));
  return {
    kind: "planned",
    plannedUsedPercent,
    ageMs,
    addedPercent: Math.max(0, plannedUsedPercent - usedPercent),
    ratePerHour,
    paceKnown,
  };
}

/** A length of time such as `2d3h`, `1h5m` or `12m`. */
export function span(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  if (days > 0) return `${days}d${hours}h`;
  return hours > 0 ? `${hours}h${minutes % 60}m` : `${minutes}m`;
}
