/**
 * Compare one allowance during a reset push with two ordinary intervals. The caller matches the
 * account, selects active controls and supplies local receipts. Never combine different allowances
 * or mistake a posted reset deadline for the first local observation of a refill.
 */
import { FULL_PERCENT } from "./pace-forecast";
import { HOUR_MS } from "./pace-measure";

export const LIMITATIONS = [
  "outage",
  "workload-mix",
  "censored",
  "host-contention",
  "settings-change",
] as const;

type Limitation = (typeof LIMITATIONS)[number];

export type ResetGainFlag =
  | Limitation
  | "mixed-period"
  | "invalid-interval"
  | "missing-meter"
  | "unknown-resolution"
  | "missing-baseline"
  | "missing-push"
  | "missing-refill"
  | "missing-stop"
  | "unknown-room"
  | "outside-push"
  | "overlapping-controls";

export interface ResetGainReading {
  readonly at: number;
  readonly usedPercent: number | null;
  /** Local, opaque identity of this allowance period. Never copied into a report. */
  readonly period: string;
}

export interface ResetGainWindow {
  readonly start: ResetGainReading;
  readonly end: ResetGainReading;
  readonly resolutionPoints?: number | null;
  readonly flags?: readonly Limitation[];
  /** Attributed totals for exactly this interval. Absent totals are unknown. */
  readonly usefulCompletions?: number | null;
  readonly tokens?: number | null;
}

export interface ResetGainInput {
  readonly kind: "weekly" | "daily" | "shorter";
  /** All times are epoch milliseconds. */
  readonly pushStartedAt: number | null;
  readonly stoppedAt: number | null;
  readonly firstRefillAt: number | null;
  readonly accelerated: ResetGainWindow | null;
  readonly adjacent: ResetGainWindow | null;
  readonly comparable: ResetGainWindow | null;
  /** Omit for the full starting room. Pass null for an unknown constraint. */
  readonly usableRoomPoints?: number | null;
  readonly monthlyFeeUsd?: number | null;
  /** Signed, verified change in the subscription bill. */
  readonly billChangeUsd?: number | null;
  /** An independently verified avoided payment, never hypothetical API spend. */
  readonly displacedCostUsd?: number | null;
}

export interface ResetWindowSummary {
  readonly startAt: number;
  readonly endAt: number;
  readonly durationMs: number;
  readonly consumedPoints: number | null;
  readonly pointsPerHour: number | null;
  readonly startingRoomPoints: number | null;
  readonly unusedPoints: number | null;
  /** In [0, 1]. Undefined as a ratio when starting room is zero. */
  readonly fractionOfStartingRoom: number | null;
  readonly resolutionPoints: number | null;
  readonly usefulCompletions: number | null;
  readonly tokens: number | null;
}

export interface ResetGainRange {
  readonly low: number;
  readonly high: number;
}

export interface ResetGain {
  readonly kind: ResetGainInput["kind"];
  readonly pushStartedAt: number | null;
  readonly stoppedAt: number | null;
  readonly firstRefillAt: number | null;
  /** Unobserved time from the last old-period reading to the first new one. */
  readonly refillGapMs: number | null;
  /** Signed difference. A negative lag means the push stopped before refill was observed. */
  readonly stopLagMs: number | null;
  readonly acceleratedAfterRefillMs: number | null;
  readonly accelerated: ResetWindowSummary | null;
  readonly adjacent: ResetWindowSummary | null;
  readonly comparable: ResetWindowSummary | null;
  readonly usableRoomPoints: number | null;
  readonly incrementalPoints: ResetGainRange | null;
  /** Signed differences versus the controls, normalized to the observed push duration. */
  readonly tokenDelta: ResetGainRange | null;
  readonly usefulCompletionDelta: ResetGainRange | null;
  readonly allocation: "monthly-fee-times-12-over-52" | null;
  readonly planValueUsd: ResetGainRange | null;
  readonly billChangeUsd: number | null;
  readonly displacedCostUsd: number | null;
  readonly cashChangeUsd: number | null;
  readonly confidence: "observational" | "limited" | "unknown";
  readonly flags: readonly ResetGainFlag[];
}

type Amount = number | undefined | null;

function nonnegative(value: Amount): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function count(value: Amount): number | null {
  return Number.isSafeInteger(value) ? nonnegative(value) : null;
}

function points(value: Amount): number | null {
  return typeof value === "number" && value <= FULL_PERCENT ? nonnegative(value) : null;
}

function summarize(
  window: ResetGainWindow | null,
  flags: Set<ResetGainFlag>
): ResetWindowSummary | null {
  if (!window) return null;
  const { start, end } = window;
  for (const flag of LIMITATIONS) {
    if (window.flags?.includes(flag)) flags.add(flag);
  }
  if (count(start.at) === null || count(end.at) === null || end.at <= start.at) {
    flags.add("invalid-interval");
    return null;
  }
  if (!start.period?.trim() || start.period !== end.period) {
    flags.add("mixed-period");
    return null;
  }

  const durationMs = end.at - start.at;
  const before = points(start.usedPercent);
  const after = points(end.usedPercent);
  const consumedPoints =
    before !== null && after !== null && after >= before ? after - before : null;
  if (consumedPoints === null) flags.add("missing-meter");
  const startingRoomPoints = before === null ? null : FULL_PERCENT - before;
  const resolution = points(window.resolutionPoints);
  const resolutionPoints = resolution === 0 ? null : resolution;
  if (resolutionPoints === null) flags.add("unknown-resolution");
  return {
    startAt: start.at,
    endAt: end.at,
    durationMs,
    consumedPoints,
    pointsPerHour: consumedPoints === null ? null : (consumedPoints * HOUR_MS) / durationMs,
    startingRoomPoints,
    unusedPoints: after === null ? null : FULL_PERCENT - after,
    fractionOfStartingRoom:
      startingRoomPoints && consumedPoints !== null ? consumedPoints / startingRoomPoints : null,
    resolutionPoints,
    usefulCompletions: count(window.usefulCompletions),
    tokens: count(window.tokens),
  };
}

interface Comparison {
  readonly push: ResetWindowSummary;
  readonly adjacent: ResetWindowSummary;
  readonly comparable: ResetWindowSummary;
}

/** Durations are taken from observations, with no extrapolation into the refill gap. */
function difference(
  comparison: Comparison | null,
  metric: "consumedPoints" | "tokens" | "usefulCompletions"
): ResetGainRange | null {
  if (comparison === null) return null;
  const { push, adjacent, comparable } = comparison;
  const actual = push[metric];
  const before = adjacent[metric];
  const ordinary = comparable[metric];
  if (actual === null || before === null || ordinary === null) return null;
  const a = actual - (before * push.durationMs) / adjacent.durationMs;
  const b = actual - (ordinary * push.durationMs) / comparable.durationMs;
  return { low: Math.min(a, b), high: Math.max(a, b) };
}

function weeklyValue(gain: ResetGainRange | null, monthly: number | null): ResetGainRange | null {
  if (gain === null || monthly === null) return null;
  // Allocate the known annual fee equally to 52 weeks. Daily and shorter caps overlap it.
  const perPoint = (monthly * (12 / 52)) / FULL_PERCENT;
  return { low: gain.low * perPoint, high: gain.high * perPoint };
}

export function measureResetGain(input: ResetGainInput): ResetGain {
  const flags = new Set<ResetGainFlag>();
  const pushStartedAt = count(input.pushStartedAt);
  const firstRefillAt = count(input.firstRefillAt);
  const stoppedAt = count(input.stoppedAt);
  const accelerated = summarize(input.accelerated, flags);
  const adjacent = summarize(input.adjacent, flags);
  const comparable = summarize(input.comparable, flags);

  if (pushStartedAt === null || !accelerated) flags.add("missing-push");
  if (!adjacent || !comparable) flags.add("missing-baseline");
  if (firstRefillAt === null) flags.add("missing-refill");
  if (stoppedAt === null) flags.add("missing-stop");

  let comparison: Comparison | null = null;
  if (accelerated && pushStartedAt !== null && adjacent && comparable) {
    if (
      accelerated.startAt < pushStartedAt ||
      (stoppedAt !== null && accelerated.endAt > stoppedAt) ||
      (firstRefillAt !== null && accelerated.endAt >= firstRefillAt)
    ) {
      flags.add("outside-push");
    } else if (
      adjacent.endAt > pushStartedAt ||
      (comparable.startAt < adjacent.endAt && comparable.endAt > adjacent.startAt) ||
      (comparable.endAt > pushStartedAt && (stoppedAt === null || comparable.startAt < stoppedAt))
    ) {
      flags.add("overlapping-controls");
    } else {
      if (accelerated.startAt > pushStartedAt) flags.add("censored");
      comparison = { push: accelerated, adjacent, comparable };
    }
  }

  const room = accelerated?.startingRoomPoints ?? null;
  const available =
    input.usableRoomPoints === undefined ? room : nonnegative(input.usableRoomPoints);
  const usableRoomPoints = room === null || available === null ? null : Math.min(room, available);
  if (usableRoomPoints === null) flags.add("unknown-room");
  const delta = difference(comparison, "consumedPoints");
  const incrementalPoints =
    delta === null || usableRoomPoints === null
      ? null
      : {
          low: Math.min(usableRoomPoints, Math.max(0, delta.low)),
          high: Math.min(usableRoomPoints, Math.max(0, delta.high)),
        };
  const monthly = input.kind === "weekly" ? nonnegative(input.monthlyFeeUsd) : null;
  const planValueUsd = weeklyValue(incrementalPoints, monthly);
  const billChangeUsd =
    typeof input.billChangeUsd === "number" && Number.isFinite(input.billChangeUsd)
      ? input.billChangeUsd
      : null;
  const displacedCostUsd = nonnegative(input.displacedCostUsd);
  const hasStop = pushStartedAt !== null && stoppedAt !== null && stoppedAt >= pushStartedAt;
  return {
    kind: input.kind,
    pushStartedAt,
    firstRefillAt,
    stoppedAt,
    refillGapMs:
      accelerated && firstRefillAt !== null && accelerated.endAt < firstRefillAt
        ? firstRefillAt - accelerated.endAt
        : null,
    stopLagMs: hasStop && firstRefillAt !== null ? stoppedAt - firstRefillAt : null,
    acceleratedAfterRefillMs:
      hasStop && firstRefillAt !== null
        ? Math.max(0, stoppedAt - Math.max(pushStartedAt, firstRefillAt))
        : null,
    accelerated,
    adjacent,
    comparable,
    usableRoomPoints,
    incrementalPoints,
    tokenDelta: difference(comparison, "tokens"),
    usefulCompletionDelta: difference(comparison, "usefulCompletions"),
    allocation: planValueUsd === null ? null : "monthly-fee-times-12-over-52",
    planValueUsd,
    billChangeUsd,
    displacedCostUsd,
    cashChangeUsd:
      billChangeUsd === null || displacedCostUsd === null ? null : billChangeUsd - displacedCostUsd,
    confidence: incrementalPoints === null ? "unknown" : flags.size ? "limited" : "observational",
    flags: [...flags],
  };
}

/** Only used when the supervisor's saved stop precedes the first refill.
 * An incomplete snapshot that straddles the refill must be rebuilt from receipts. */
export function confirmEndedWindow(window: ResetGain, firstRefillAt: number): ResetGain {
  const { accelerated, stoppedAt, incrementalPoints } = window;
  if (stoppedAt === null || stoppedAt >= firstRefillAt) throw new Error("Invalid ended interval");
  const flags = window.flags.filter((flag) => flag !== "missing-refill");
  return {
    ...window,
    firstRefillAt,
    stopLagMs: stoppedAt - firstRefillAt,
    acceleratedAfterRefillMs: 0,
    refillGapMs:
      accelerated && accelerated.endAt < firstRefillAt ? firstRefillAt - accelerated.endAt : null,
    flags,
    confidence: incrementalPoints === null ? "unknown" : flags.length ? "limited" : "observational",
  };
}

/** An account sample contradicted a previously verified endpoint. Keep the
 * actual stop, bill change and control windows, without an inferred gain. */
export function withoutMeasuredPush(window: ResetGain): ResetGain {
  return {
    ...window,
    accelerated: null,
    refillGapMs: null,
    usableRoomPoints: null,
    incrementalPoints: null,
    tokenDelta: null,
    usefulCompletionDelta: null,
    allocation: null,
    planValueUsd: null,
    confidence: "unknown",
    flags: [...new Set<ResetGainFlag>([...window.flags, "missing-push", "unknown-room"])],
  };
}
