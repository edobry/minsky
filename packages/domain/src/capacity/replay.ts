/**
 * Offline replay of burst-detection candidates (mt#5504).
 *
 * Folds recorded `ProviderFrame`s through `applyFrame` and compares rise
 * candidates against a static 80% baseline. Nothing here emits a warning: the
 * report is evidence for choosing a rule, not a delivery path.
 *
 * Two clocks are kept apart on purpose:
 *
 * - **Outcomes** (first 80%, exhaustion) come from every dated reading in frames
 *   that validate whole, at its own `observedAt`, and are the same whichever
 *   timing basis is under evaluation.
 * - **Detections** come from a replay in the chosen basis: event time (each
 *   reading at its own `observedAt` — an early observation, not something a user
 *   could have received), recorded receipt order of whole frames, or event time
 *   plus a synthetic lag. A synthetic lag shifts when a
 *   detection becomes known; it says nothing about delivery or precision.
 *
 * A reading can trigger only if `applyFrame` made it current for its source in
 * the current epoch (so duplicate, undated, quarantined, rejected and pre-reset
 * readings never do), it is newer than every reading already processed for its
 * series from any source, it carries a utilization, and it is still fresh at its
 * processing time under the explicit per-source horizon. Series are keyed by
 * account, window and canonical epoch — the reset boundaries of every valid frame
 * — so outcomes and detections in every basis share one epoch numbering and no
 * rise is measured across accounts, windows or resets.
 */
import {
  accountKeyOf,
  allowanceKeyOf,
  applyFrame,
  emptyCapacityState,
  ownValue,
} from "./derive-state";
import { normalizeFrame } from "./normalize";
import type { AllowanceKey, CapacityHorizons, CapacityState, ProviderFrame } from "./types";

const SECOND_MS = 1_000;
const STATIC_THRESHOLD_PERCENT = 80;
const EXHAUSTED_PERCENT = 100;

export const SYNTHETIC_LAGS_SECONDS = [0, 15, 60, 600] as const;
export type SyntheticLagSeconds = (typeof SYNTHETIC_LAGS_SECONDS)[number];

export type TimingBasis =
  | { readonly kind: "event" }
  | { readonly kind: "receipt" }
  | { readonly kind: "synthetic-lag"; readonly lagSeconds: SyntheticLagSeconds };

type RiseRuleId = "rise-5pp-60s" | "rise-10pp-120s";
export type RuleId = "static-80" | RiseRuleId;

const RISE_RULES: Readonly<Record<RiseRuleId, { risePoints: number; windowMs: number }>> = {
  "rise-5pp-60s": { risePoints: 5, windowMs: 60 * SECOND_MS },
  "rise-10pp-120s": { risePoints: 10, windowMs: 120 * SECOND_MS },
};

export interface ReplayOptions {
  readonly basis: TimingBasis;
  readonly horizons: CapacityHorizons;
  /** Whether the first reading of an epoch may anchor a rise. */
  readonly firstObservationBaseline: boolean;
}

export interface Detection {
  /** When the triggering reading was measured. */
  readonly observedAt: number;
  /** When the detection is known in the replay's timing basis. */
  readonly at: number;
  readonly usedPercent: number;
  /** The reading the rise was measured from; null for the static threshold. */
  readonly baselinePercent: number | null;
}

export type Lead =
  | { readonly kind: "available"; readonly ms: number }
  | {
      readonly kind: "unavailable";
      readonly reason: "not-detected" | "censored" | "threshold-not-observed";
    };

export type ExhaustionOutcome =
  | { readonly kind: "observed"; readonly at: number }
  | {
      readonly kind: "censored";
      readonly by: "reset" | "end-of-trace";
      readonly at: number | null;
    };

export interface RuleReport {
  readonly detection: Detection | null;
  readonly leadToThreshold80: Lead;
  readonly leadToExhaustion: Lead;
}

export interface SeriesReport {
  readonly key: AllowanceKey;
  readonly epoch: number;
  readonly threshold80At: number | null;
  readonly exhaustion: ExhaustionOutcome;
  readonly rules: Readonly<Record<RuleId, RuleReport>>;
}

export interface ReplayReport {
  readonly timing: {
    readonly basis: TimingBasis;
    readonly detectionTime: "observed-at" | "recorded-receipt" | "synthetic-receipt";
    readonly deliveryInferred: false;
  };
  readonly firstObservationBaseline: boolean;
  /** Candidates are evaluated only; none is surfaced as a warning. */
  readonly silent: true;
  readonly series: readonly SeriesReport[];
}

interface Reading {
  readonly key: AllowanceKey;
  readonly usedPercent: number;
  readonly observedAt: number;
}

interface Point extends Reading {
  readonly at: number;
  readonly fresh: boolean;
  /** No newer than a reading already admitted in the epoch known when it was processed. */
  readonly late: boolean;
}

interface Series<T extends Reading> {
  readonly key: AllowanceKey;
  readonly epoch: number;
  readonly points: T[];
}

/** Reset boundaries per allowance, keyed without the epoch. */
type Boundaries = ReadonlyMap<string, readonly number[]>;

interface Step {
  readonly frame: ProviderFrame;
  readonly at: number;
  /** Tie-breakers after `at`: resets (0) before readings (1), then input position. */
  readonly kind: 0 | 1;
  readonly index: number;
  readonly item: number;
}

const allowanceIdOf = (key: AllowanceKey) =>
  JSON.stringify([accountKeyOf(key), allowanceKeyOf(key)]);

/**
 * Every dated reading and reset in frames that validate whole. Outcomes and
 * epochs come from here, independent of replay order and of where `applyFrame`
 * files a reading, so every basis is measured against the same record.
 */
function canonicalOf(frames: readonly ProviderFrame[]) {
  const readings: Reading[] = [];
  const boundaries = new Map<string, number[]>();
  for (const frame of frames) {
    const result = normalizeFrame(frame);
    if (result.kind !== "accepted") continue;
    for (const { key, usedPercent, observedAt } of result.frame.observations) {
      if (usedPercent !== null && observedAt !== null)
        readings.push({ key, usedPercent, observedAt });
    }
    for (const { key, confirmedAt } of result.frame.resets) {
      const id = allowanceIdOf(key);
      boundaries.set(id, [...(boundaries.get(id) ?? []), confirmedAt]);
    }
  }
  for (const [id, times] of boundaries)
    boundaries.set(
      id,
      [...new Set(times)].sort((a, b) => a - b)
    );
  return { readings, boundaries };
}

/**
 * Receipt replays whole frames at `receivedAt`. Event and synthetic replays
 * split each valid frame into one step per reading or reset at its own time, so
 * an unrelated reading in the same frame cannot move a detection. Only frames
 * that validate whole are split, so splitting never admits a partial frame.
 */
function stepsOf(frames: readonly ProviderFrame[], basis: TimingBasis): Step[] {
  const valid = frames.flatMap((frame, index) =>
    normalizeFrame(frame).kind === "accepted" ? [{ frame, index }] : []
  );
  if (basis.kind === "receipt") {
    return valid.map(
      ({ frame, index }): Step => ({
        frame,
        at: frame.receivedAt,
        kind: 0,
        index,
        item: 0,
      })
    );
  }
  const lagMs = basis.kind === "synthetic-lag" ? basis.lagSeconds * SECOND_MS : 0;
  return valid.flatMap(({ frame, index }): Step[] => [
    ...(frame.resets ?? []).map(
      (reset, item): Step => ({
        frame: { ...frame, readings: [], resets: [reset] },
        // A valid frame's resets all carry a finite `confirmedAt`.
        at: (reset.confirmedAt ?? frame.receivedAt) + lagMs,
        kind: 0,
        index,
        item,
      })
    ),
    ...frame.readings.map(
      (reading, item): Step => ({
        frame: { ...frame, readings: [reading], resets: [] },
        at: (reading.observedAt ?? frame.receivedAt) + lagMs,
        kind: 1,
        index,
        item,
      })
    ),
  ]);
}

const compareSteps = (a: Step, b: Step): number =>
  a.at - b.at || a.kind - b.kind || a.index - b.index || a.item - b.item;

function isFresh(
  source: string,
  observedAt: number,
  resetAt: number | null,
  at: number,
  horizons: CapacityHorizons
): boolean {
  const horizon = ownValue(horizons, source);
  if (horizon === undefined || !Number.isFinite(horizon) || horizon < 0) return false;
  return at < Math.min(observedAt + horizon, resetAt ?? Infinity);
}

/**
 * Readings a step made current for their source, oldest first. Lateness uses
 * only what the replay knows at this step (mt#5499): a reading is late if one
 * already admitted for the allowance, from any source, is at least as new and
 * sits at or after the latest reset boundary accepted so far. Reset evidence
 * that arrives later cannot retroactively make it timely. `seen` holds every
 * admitted observation time per allowance and is extended here.
 */
function admittedPoints(
  prior: CapacityState,
  next: CapacityState,
  stepAt: number,
  horizons: CapacityHorizons,
  seen: Map<string, number[]>
): Point[] {
  const points: Point[] = [];
  for (const [accountId, account] of Object.entries(next.accounts)) {
    const before = ownValue(prior.accounts, accountId)?.allowances ?? {};
    for (const [allowanceId, record] of Object.entries(account.allowances)) {
      const previous = ownValue(before, allowanceId)?.latestBySource ?? {};
      const epochStart = record.boundaries.at(-1) ?? -Infinity;
      const times = seen.get(allowanceIdOf(record.key)) ?? [];
      seen.set(allowanceIdOf(record.key), times);
      const added = Object.entries(record.latestBySource)
        .filter(([source, obs]) => ownValue(previous, source)?.observedAt !== obs.observedAt)
        .sort(([, a], [, b]) => (a.observedAt ?? 0) - (b.observedAt ?? 0));
      for (const [source, { usedPercent, observedAt, resetAt }] of added) {
        if (observedAt === null) continue;
        const late = times.some((t) => t >= epochStart && t >= observedAt);
        // A dated reading advances the watermark even when its utilization is unknown.
        times.push(observedAt);
        if (usedPercent === null) continue;
        // A receipt stamped before its observation cannot be known earlier than the observation.
        const at = Math.max(stepAt, observedAt);
        const fresh = isFresh(source, observedAt, resetAt, at, horizons);
        points.push({ key: record.key, usedPercent, observedAt, at, fresh, late });
      }
    }
  }
  return points.sort((a, b) => a.observedAt - b.observedAt);
}

function replay(frames: readonly ProviderFrame[], basis: TimingBasis, horizons: CapacityHorizons) {
  let state = emptyCapacityState();
  const points: Point[] = [];
  const seen = new Map<string, number[]>();
  for (const { frame, at } of stepsOf(frames, basis).sort(compareSteps)) {
    const next = applyFrame(state, frame).state;
    points.push(...admittedPoints(state, next, at, horizons, seen));
    state = next;
  }
  return points;
}

/** Groups readings by account, window and canonical epoch, keeping their order. */
function groupSeries<T extends Reading>(
  readings: readonly T[],
  boundaries: Boundaries
): Map<string, Series<T>> {
  const series = new Map<string, Series<T>>();
  for (const reading of readings) {
    const own = boundaries.get(allowanceIdOf(reading.key)) ?? [];
    const epoch = own.filter((b) => b <= reading.observedAt).length;
    const id = JSON.stringify([allowanceIdOf(reading.key), epoch]);
    const entry = series.get(id) ?? { key: reading.key, epoch, points: [] };
    entry.points.push(reading);
    series.set(id, entry);
  }
  return series;
}

function firstObservedAt(readings: readonly Reading[], minPercent: number): number | null {
  const hits = readings.filter((p) => p.usedPercent >= minPercent).map((p) => p.observedAt);
  return hits.length > 0 ? Math.min(...hits) : null;
}

/**
 * Points that may trigger or anchor a rise: fresh at processing time, not late
 * at receipt, and newer than every reading already processed for the canonical
 * series, from any source (mt#5499). A corroborating copy is therefore never a
 * second observation.
 */
function eligiblePoints(points: readonly Point[]): Point[] {
  let newest = -Infinity;
  return points.filter((point) => {
    const late = point.late || point.observedAt <= newest;
    newest = Math.max(newest, point.observedAt);
    return point.fresh && !late;
  });
}

function exhaustionOf(series: Series<Reading>, boundaries: readonly number[]): ExhaustionOutcome {
  const exhaustedAt = firstObservedAt(series.points, EXHAUSTED_PERCENT);
  if (exhaustedAt !== null) return { kind: "observed", at: exhaustedAt };
  const endingReset = boundaries[series.epoch];
  if (endingReset !== undefined) return { kind: "censored", by: "reset", at: endingReset };
  const last = series.points.map((p) => p.observedAt);
  return { kind: "censored", by: "end-of-trace", at: last.length > 0 ? Math.max(...last) : null };
}

function toDetection(point: Point, baselinePercent: number | null): Detection {
  return {
    observedAt: point.observedAt,
    at: point.at,
    usedPercent: point.usedPercent,
    baselinePercent,
  };
}

function detectStatic(eligible: readonly Point[]): Detection | null {
  const hit = eligible.find((p) => p.usedPercent >= STATIC_THRESHOLD_PERCENT);
  return hit === undefined ? null : toDetection(hit, null);
}

/** `first` is the epoch's first processed reading, which anchors only when the policy allows. */
function detectRise(
  eligible: readonly Point[],
  first: Point | undefined,
  rule: { risePoints: number; windowMs: number },
  firstObservationBaseline: boolean
): Detection | null {
  const baselines: Point[] = [];
  for (const point of eligible) {
    const baseline = baselines.find((b) => {
      const elapsed = point.observedAt - b.observedAt;
      return (
        elapsed > 0 &&
        elapsed <= rule.windowMs &&
        point.usedPercent - b.usedPercent >= rule.risePoints
      );
    });
    if (baseline !== undefined) return toDetection(point, baseline.usedPercent);
    if (point !== first || firstObservationBaseline) baselines.push(point);
  }
  return null;
}

function ruleReport(
  detection: Detection | null,
  threshold80At: number | null,
  exhaustion: ExhaustionOutcome
): RuleReport {
  const leadTo = (target: number | null, gap: "censored" | "threshold-not-observed"): Lead => {
    if (target === null) return { kind: "unavailable", reason: gap };
    if (detection === null) return { kind: "unavailable", reason: "not-detected" };
    return { kind: "available", ms: target - detection.at };
  };
  return {
    detection,
    leadToThreshold80: leadTo(threshold80At, "threshold-not-observed"),
    leadToExhaustion: leadTo(exhaustion.kind === "observed" ? exhaustion.at : null, "censored"),
  };
}

const DETECTION_TIME = {
  event: "observed-at",
  receipt: "recorded-receipt",
  "synthetic-lag": "synthetic-receipt",
} as const;

export function replayCapacity(
  frames: readonly ProviderFrame[],
  options: ReplayOptions
): ReplayReport {
  const { basis, horizons, firstObservationBaseline } = options;
  const canonical = canonicalOf(frames);
  const outcomes = groupSeries(canonical.readings, canonical.boundaries);
  const detections = groupSeries(replay(frames, basis, horizons), canonical.boundaries);

  // Every detection point is a canonical reading, so outcome series cover them all.
  // Map keys are unique, so two entries never compare equal.
  const ordered = [...outcomes].sort(([a], [b]) => (a < b ? -1 : 1));
  const series = ordered.map(([id, outcome]): SeriesReport => {
    const { key, epoch } = outcome;
    const points = detections.get(id)?.points ?? [];
    const eligible = eligiblePoints(points);
    const threshold80At = firstObservedAt(outcome.points, STATIC_THRESHOLD_PERCENT);
    const own = canonical.boundaries.get(allowanceIdOf(key)) ?? [];
    const exhaustion = exhaustionOf(outcome, own);
    const report = (detection: Detection | null) =>
      ruleReport(detection, threshold80At, exhaustion);
    const rise = (rule: RiseRuleId) =>
      report(detectRise(eligible, points[0], RISE_RULES[rule], firstObservationBaseline));
    const rules = {
      "static-80": report(detectStatic(eligible)),
      "rise-5pp-60s": rise("rise-5pp-60s"),
      "rise-10pp-120s": rise("rise-10pp-120s"),
    };
    return { key, epoch, threshold80At, exhaustion, rules };
  });

  return {
    timing: { basis, detectionTime: DETECTION_TIME[basis.kind], deliveryInferred: false },
    firstObservationBaseline,
    silent: true,
    series,
  };
}
