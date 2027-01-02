import { HOUR_MS } from "./pace-measure";
import { parsePlanType } from "./plan-evidence";
import type { ResetHistoryReading } from "./reset-history";
import type { RecentReading } from "./recent-history";
import { WEEK_MINUTES, SAME_RENEWAL_MS } from "./reset-use";

const MINUTE = HOUR_MS / 60;
export const CODEX_FRESH_MS = 2 * MINUTE;
// An ordinary sample can start an hour before a direct reading that is itself up to CODEX_FRESH_MS old.
export const ORDINARY_EVIDENCE_MS = HOUR_MS + CODEX_FRESH_MS;
const WEEKLY = "codex";

export interface ResetMeter {
  readonly direct: readonly RecentReading[];
  readonly passive: readonly ResetHistoryReading[];
  readonly matched: boolean;
  readonly plan: string | null;
  readonly localPlan: string | null;
  readonly availableResetCredits: number | null;
}

function valid(row: RecentReading, now: number) {
  return (
    row.limitId === WEEKLY &&
    row.scope === "none" &&
    Number.isSafeInteger(row.durationMinutes) &&
    row.durationMinutes > 0 &&
    row.durationMinutes <= WEEK_MINUTES &&
    Number.isSafeInteger(row.observedAt) &&
    Number.isSafeInteger(row.receivedAt) &&
    row.observedAt > 0 &&
    row.observedAt <= row.receivedAt &&
    row.receivedAt <= now &&
    now - row.observedAt < CODEX_FRESH_MS &&
    row.resetAt !== null &&
    Number.isSafeInteger(row.resetAt) &&
    row.resetAt > now &&
    row.resetAt - row.observedAt <= row.durationMinutes * MINUTE &&
    row.usedPercent !== null &&
    Number.isFinite(row.usedPercent) &&
    row.usedPercent >= 0 &&
    row.usedPercent <= 100
  );
}

export function codexWindows(rows: readonly RecentReading[], now: number) {
  const windows = new Map<number, RecentReading>();
  if (!rows.length || rows.length > 16) return null;
  for (const row of rows) {
    if (
      !valid(row, now) ||
      windows.has(row.durationMinutes) ||
      row.observedAt !== rows[0]?.observedAt
    )
      return null;
    windows.set(row.durationMinutes, row);
  }
  return windows.has(WEEK_MINUTES) ? windows : null;
}

/** The account proof and a second read of the active local identity belong to the caller.
 * Do not union the sources. A missing short limit or a balance change must first converge. */
export function matchResetMeters(meter: ResetMeter, now: number) {
  const { plan, availableResetCredits: credits } = meter;
  if (
    !meter.matched ||
    !Number.isSafeInteger(now) ||
    !plan ||
    plan !== meter.localPlan ||
    meter.passive.some((row) => row.planType !== plan) ||
    (plan !== "promax" && parsePlanType(plan, "openai") !== plan) ||
    credits === null ||
    !Number.isSafeInteger(credits) ||
    credits < 0
  )
    return null;
  const direct = codexWindows(meter.direct, now);
  const passive = codexWindows(meter.passive, now);
  if (!direct || !passive || direct.size !== passive.size) return null;
  for (const [duration, row] of direct) {
    const mirror = passive.get(duration);
    if (!mirror || mirror.resetAt !== row.resetAt || mirror.usedPercent !== row.usedPercent)
      return null;
  }
  const rows = [...meter.direct, ...meter.passive];
  // Each window bounds advice. The interval matcher takes the weekly reading separately.
  const renewal = Math.min(...rows.map((r) => r.resetAt ?? 0));
  if (!renewal) return null;
  return {
    ...(rows.some((r) => r.usedPercent === 100) ? { exhausted: true as const } : {}),
    observedAt: Math.min(...rows.map((r) => r.observedAt)),
    receivedAt: Math.max(...rows.map((r) => r.receivedAt)),
    renewal,
    matched: true as const,
  };
}

/** Compare a trailing active hour with the total rate that would exhaust this week.
 * The reference is the observed 56m40s burst. Accept a half hour at minimum to cover
 * the 35m45s ordinary control. One displayed point bounds rounding in a difference.
 * This describes all current work. It cannot authorize extra work. */
export function measuredResetPace(
  current: RecentReading,
  history: readonly RecentReading[],
  finishBy: number
) {
  return current.durationMinutes === WEEK_MINUTES
    ? measuredWindow(current, history, finishBy, current.observedAt)
    : null;
}

export function measuredWindow(
  current: RecentReading,
  history: readonly ResetHistoryReading[],
  finishBy: number,
  assessedAt: number,
  requiredPlan?: string
) {
  const { observedAt: now, resetAt, usedPercent: used } = current;
  if (
    !valid(current, assessedAt) ||
    used === null ||
    !Number.isSafeInteger(finishBy) ||
    finishBy <= now ||
    resetAt === null ||
    finishBy > resetAt
  )
    return null;
  const rows = history
    .filter(
      (r) =>
        r.limitId === current.limitId &&
        r.durationMinutes === current.durationMinutes &&
        r.scope === current.scope &&
        r.resetAt === resetAt &&
        r.observedAt >= now - HOUR_MS &&
        r.observedAt <= now &&
        r.receivedAt <= assessedAt
    )
    .sort((a, b) => a.observedAt - b.observedAt);
  // Admission must protect the ordinary rate on this plan. Descriptive timing
  // can still use incomplete history. Never skip a gap to find a cheaper span.
  if (requiredPlan !== undefined && rows.some((r) => r.planType !== requiredPlan)) return null;
  const first = rows[0];
  if (!first || first.usedPercent === null || now - first.observedAt < HOUR_MS / 2) return null;
  let peak = first.usedPercent;
  let lagging = false;
  let recoveredLags = 0;
  // Concurrent clients can record different rounded values in the same millisecond.
  // Group ties before judging a recovery so row order cannot select a winner.
  for (let i = 0; i < rows.length; ) {
    const time = rows[i]?.observedAt;
    if (time === undefined) return null;
    let minimum = Infinity;
    let maximum = -Infinity;
    do {
      const row = rows[i++];
      if (!row || !valid(row, row.receivedAt) || row.usedPercent === null) return null;
      minimum = Math.min(minimum, row.usedPercent);
      maximum = Math.max(maximum, row.usedPercent);
    } while (rows[i]?.observedAt === time);
    if (time === first.observedAt && minimum !== maximum) return null;
    if (time === now && (minimum !== used || maximum !== used)) return null;
    if (minimum !== maximum || maximum < peak) {
      lagging = true;
    } else if (time < now) {
      if (lagging) recoveredLags++;
      lagging = false;
    }
    peak = Math.max(peak, maximum);
  }
  // Neither the direct read nor a co-timed passive copy confirms a recovery.
  if (lagging || used < peak) return null;
  const elapsed = (now - first.observedAt) / HOUR_MS;
  const consumed = used - first.usedPercent;
  const low = Math.max(0, consumed - 1) / elapsed;
  const targetPointsPerHour = ((100 - used) * HOUR_MS) / (finishBy - now);
  return {
    from: first.observedAt,
    to: now,
    recoveredLags,
    recentPointsPerHour: consumed / elapsed,
    targetPointsPerHour,
    low,
    high: (consumed + 1) / elapsed,
    alreadyEnough: low >= targetPointsPerHour,
  };
}

/** A signed-in client's rounded renewal can drift a few seconds. A lower counter
 * in the same period never cancels an earlier full one. */
export function wasExhausted(
  current: RecentReading,
  history: readonly RecentReading[],
  now: number
) {
  const renewal = current.resetAt;
  return (
    renewal !== null &&
    history.some(
      (r) =>
        r.limitId === current.limitId &&
        r.scope === current.scope &&
        r.durationMinutes === current.durationMinutes &&
        r.usedPercent === 100 &&
        r.observedAt <= now &&
        r.receivedAt <= now &&
        r.resetAt !== null &&
        r.resetAt > now &&
        Math.abs(r.resetAt - renewal) <= SAME_RENEWAL_MS
    )
  );
}

interface DisplayedLimit {
  readonly durationMinutes: number;
  readonly observedAt: number;
  readonly receivedAt?: number | null;
  readonly resetAt: number | null;
  readonly usedPercent: number;
}

/** Same rate as the supervisor, independent of the existence of a public announcement.
 * The complete displayed frame must match the private history. A missing estimate
 * for any one window stays visible to the combiner as a constraint. */
export function codexRunout(
  displayed: readonly DisplayedLimit[],
  history: readonly RecentReading[] | null,
  assessedAt: number
) {
  if (!history?.length || !displayed.length || !Number.isSafeInteger(assessedAt)) return null;
  const last = history.reduce((stamp, r) => Math.max(stamp, r.observedAt), 0);
  const latest = history.filter((r) => r.observedAt === last);
  const current = codexWindows(latest, assessedAt);
  if (
    !current ||
    current.size !== displayed.length ||
    new Set(displayed.map((r) => r.durationMinutes)).size !== displayed.length
  )
    return null;
  const projected = displayed.map((limit) => {
    const row = current.get(limit.durationMinutes);
    if (
      !row ||
      row.observedAt !== limit.observedAt ||
      row.receivedAt !== limit.receivedAt ||
      row.resetAt !== limit.resetAt ||
      row.usedPercent !== limit.usedPercent ||
      row.resetAt === null ||
      row.resetAt <= assessedAt ||
      row.usedPercent === null
    )
      return null;
    const { durationMinutes, observedAt, resetAt } = row;
    const base = { durationMinutes, observedAt, resetAt, runsOutAt: null };
    if (wasExhausted(row, history, assessedAt)) {
      return { ...base, kind: "used-up" as const };
    }
    const estimate = measuredWindow(row, history, resetAt, assessedAt);
    if (!estimate) {
      return { ...base, kind: "unknown" as const };
    }
    const rate = estimate.recentPointsPerHour;
    const runsOutAt =
      rate > 0 ? observedAt + Math.ceil(((100 - row.usedPercent) * HOUR_MS) / rate) : Infinity;
    return runsOutAt < resetAt
      ? { ...base, kind: "runs-out" as const, runsOutAt }
      : { ...base, kind: "on-pace" as const };
  });
  const windows = projected.filter((entry) => entry !== null);
  if (windows.length !== displayed.length) return null;
  return { route: "codex" as const, assessedAt, windows };
}
