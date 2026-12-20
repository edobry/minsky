/**
 * Offline replay of burst-detection candidates (mt#5504).
 *
 * Folds recorded `ProviderFrame`s through `applyFrame` and compares rise
 * candidates against a static 80% baseline. Nothing here emits a warning: the
 * report is evidence for choosing a rule, not a delivery path.
 *
 * Two clocks are kept apart on purpose:
 *
 * - **Outcomes** (first 80%, exhaustion) come from an event-time replay and are
 *   the same whichever timing basis is under evaluation.
 * - **Detections** come from a replay in the chosen basis: event time (an early
 *   observation, not something a user could have received), recorded receipt
 *   order, or event time plus a synthetic lag. A synthetic lag shifts when a
 *   detection becomes known; it says nothing about delivery or precision.
 *
 * A reading can trigger only if `applyFrame` made it current for its source in
 * the current epoch (so late, duplicate, undated, quarantined, rejected and
 * pre-reset readings never do), it carries a utilization, and it is still fresh
 * at its processing time under the explicit per-source horizon. Series are keyed
 * by account, window and epoch, so no rise is measured across them. Epochs are
 * assigned from the reset boundaries known at the end of the trace, which can
 * only split a rise, never join one.
 */
import {
  accountKeyOf,
  allowanceKeyOf,
  applyFrame,
  emptyCapacityState,
  ownValue,
} from "./derive-state";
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

interface Point {
  readonly key: AllowanceKey;
  readonly usedPercent: number;
  readonly observedAt: number;
  readonly at: number;
  /** Fresh at `at` and newer than every reading already current for the allowance. */
  readonly eligible: boolean;
}

interface Series {
  readonly key: AllowanceKey;
  readonly epoch: number;
  readonly points: Point[];
}

/** The latest moment a frame reports on; frames with no dated content fall back to receipt. */
function eventTimeOf(frame: ProviderFrame): number {
  const times = [
    ...frame.readings.map((r) => r.observedAt),
    ...(frame.resets ?? []).map((r) => r.confirmedAt),
  ].filter((t): t is number => typeof t === "number" && Number.isFinite(t));
  return times.length > 0 ? Math.max(...times) : frame.receivedAt;
}

function processingTimeOf(frame: ProviderFrame, basis: TimingBasis): number {
  if (basis.kind === "receipt") return frame.receivedAt;
  const lagMs = basis.kind === "synthetic-lag" ? basis.lagSeconds * SECOND_MS : 0;
  return eventTimeOf(frame) + lagMs;
}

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
 * Readings this frame made current for their source; `latestBySource` holds only
 * the current epoch. Lateness is judged per allowance across sources (mt#5499):
 * a reading no newer than one already current — including a corroborating copy —
 * still counts toward outcomes but can neither trigger nor anchor a rise.
 */
function admittedPoints(
  prior: CapacityState,
  next: CapacityState,
  receivedAt: number,
  horizons: CapacityHorizons
): Point[] {
  const points: Point[] = [];
  for (const [accountId, account] of Object.entries(next.accounts)) {
    const before = ownValue(prior.accounts, accountId)?.allowances ?? {};
    for (const [allowanceId, record] of Object.entries(account.allowances)) {
      const previous = ownValue(before, allowanceId)?.latestBySource ?? {};
      const current = Object.entries(record.latestBySource).flatMap(([source, obs]) => {
        const { observedAt } = obs;
        const held = ownValue(previous, source)?.observedAt === observedAt;
        return observedAt === null ? [] : [{ ...obs, observedAt, held }];
      });
      let newest = Math.max(...current.filter((c) => c.held).map((c) => c.observedAt));
      const added = current.filter((c) => !c.held).sort((a, b) => a.observedAt - b.observedAt);
      for (const { source, usedPercent, observedAt, resetAt } of added) {
        if (usedPercent === null) continue;
        // A receipt stamped before its observation cannot be known earlier than the observation.
        const at = Math.max(receivedAt, observedAt);
        const late = observedAt <= newest;
        newest = Math.max(newest, observedAt);
        const eligible = !late && isFresh(source, observedAt, resetAt, at, horizons);
        points.push({ key: record.key, usedPercent, observedAt, at, eligible });
      }
    }
  }
  return points;
}

function replay(frames: readonly ProviderFrame[], basis: TimingBasis, horizons: CapacityHorizons) {
  const ordered = frames
    .map((frame, index) => {
      const at = processingTimeOf(frame, basis);
      return { frame, index, at: Number.isFinite(at) ? at : Number.MAX_VALUE };
    })
    .sort((a, b) => a.at - b.at || a.index - b.index);

  let state = emptyCapacityState();
  const points: Point[] = [];
  for (const { frame, at } of ordered) {
    const { state: next, outcome } = applyFrame(state, frame);
    if (outcome.kind === "applied") points.push(...admittedPoints(state, next, at, horizons));
    state = next;
  }
  return { points, state };
}

function boundariesOf(state: CapacityState, key: AllowanceKey): readonly number[] {
  const account = ownValue(state.accounts, accountKeyOf(key));
  return ownValue(account?.allowances ?? {}, allowanceKeyOf(key))?.boundaries ?? [];
}

function seriesIdOf(key: AllowanceKey, epoch: number): string {
  return JSON.stringify([accountKeyOf(key), allowanceKeyOf(key), epoch]);
}

function groupSeries(points: readonly Point[], state: CapacityState): Map<string, Series> {
  const series = new Map<string, Series>();
  for (const point of points) {
    const epoch = boundariesOf(state, point.key).filter((b) => b <= point.observedAt).length;
    const id = seriesIdOf(point.key, epoch);
    const entry = series.get(id) ?? { key: point.key, epoch, points: [] };
    entry.points.push(point);
    series.set(id, entry);
  }
  return series;
}

function firstObservedAt(points: readonly Point[], minPercent: number): number | null {
  const hits = points.filter((p) => p.usedPercent >= minPercent).map((p) => p.observedAt);
  return hits.length > 0 ? Math.min(...hits) : null;
}

function exhaustionOf(series: Series, boundaries: readonly number[]): ExhaustionOutcome {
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

function detectStatic(points: readonly Point[]): Detection | null {
  const hit = points.find((p) => p.eligible && p.usedPercent >= STATIC_THRESHOLD_PERCENT);
  return hit === undefined ? null : toDetection(hit, null);
}

function detectRise(
  points: readonly Point[],
  rule: { risePoints: number; windowMs: number },
  firstObservationBaseline: boolean
): Detection | null {
  const baselines: Point[] = [];
  for (const [index, point] of points.entries()) {
    if (!point.eligible) continue;
    const baseline = baselines.find((b) => {
      const elapsed = point.observedAt - b.observedAt;
      return (
        elapsed > 0 &&
        elapsed <= rule.windowMs &&
        point.usedPercent - b.usedPercent >= rule.risePoints
      );
    });
    if (baseline !== undefined) return toDetection(point, baseline.usedPercent);
    if (index > 0 || firstObservationBaseline) baselines.push(point);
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
  const eventRun = replay(frames, { kind: "event" }, horizons);
  const basisRun = basis.kind === "event" ? eventRun : replay(frames, basis, horizons);
  const outcomes = groupSeries(eventRun.points, eventRun.state);
  const detections = groupSeries(basisRun.points, basisRun.state);

  // Map keys are unique, so two entries never compare equal.
  const identities = [...new Map([...detections, ...outcomes])].sort(([a], [b]) =>
    a < b ? -1 : 1
  );
  const series = identities.map(([id, { key, epoch }]): SeriesReport => {
    const eventSeries = outcomes.get(id) ?? { key, epoch, points: [] };
    const points = detections.get(id)?.points ?? [];
    const threshold80At = firstObservedAt(eventSeries.points, STATIC_THRESHOLD_PERCENT);
    const exhaustion = exhaustionOf(eventSeries, boundariesOf(eventRun.state, key));
    const report = (detection: Detection | null) =>
      ruleReport(detection, threshold80At, exhaustion);
    const rise = (rule: RiseRuleId) =>
      report(detectRise(points, RISE_RULES[rule], firstObservationBaseline));
    const rules = {
      "static-80": report(detectStatic(points)),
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
