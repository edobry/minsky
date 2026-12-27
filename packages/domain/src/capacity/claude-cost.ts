/**
 * What local Claude work costs in points of a weekly allowance (mt#5794). Pure: stored meter
 * readings and counted messages in, one figure per allowance and boost period out.
 *
 * The readings are cut into windows in which the meter rose by at least one point. The figure is
 * all points of the usable windows divided by all their weighted tokens. Work outside this
 * machine's transcripts moves the same meter, so it can only push a ratio up.
 *
 * Not fitted: separate prices per token class or model. Cached reads are nearly all tokens in
 * every window, so the classes rise and fall together and cannot be told apart.
 */
import type { ClaudeCostFigure, ClaudeCostScope } from "./claude-cost-figure";
import type { RecentReading } from "./recent-history";
import { weighMessage, type Range, type RawUsage } from "./transcript-usage";

const WEEK_MINUTES = 10_080;
const HOUR_MS = 3_600_000;
const MILLION = 1e6;

/** Smaller rises are mostly rounding. */
const MIN_WINDOW_POINTS = 1;
/** Stored readings keep one decimal, so each end of a window is off by at most 0.05 points. */
const ROUNDING_POINTS = 0.1;
/** Fewer usable windows give no figure. */
const MIN_WINDOWS = 5;
/** Fewer usable windows give a provisional figure. */
export const SETTLED_WINDOWS = 20;
const METER_TOP = 100;
/** The provider restates one renewal time with small differences. */
const RESET_DRIFT_MS = 60_000;
/**
 * Stored readings are 360 seconds apart at the median and 1,501 at the 95th percentile (195
 * readings, December 2026). Five times the median keeps that ordinary spacing and ends a window
 * where the checker or the machine had stopped, when use from elsewhere is hardest to notice.
 */
export const MAX_READING_GAP_MS = 5 * 360_000;

export type MeterReading = Pick<
  RecentReading,
  "scope" | "durationMinutes" | "observedAt" | "usedPercent" | "resetAt"
>;

/** A temporary change of the allowance: `from` is included, `to` is not. */
export interface Boost {
  readonly from: number;
  readonly to: number;
}

export type WindowExclusion =
  | "renewal"
  /** Without a renewal: a used reset. */
  | "meter-fell"
  | "boost-boundary"
  | "gap"
  | "meter-full"
  /** Local tokens of a model or speed without a list price. */
  | "unpriced-tokens"
  | "no-local-tokens"
  /** The readings ended before the meter had risen a point. */
  | "under-one-point";

export interface CostWindow {
  readonly from: number;
  readonly to: number;
  /** Null when a renewal or a used reset inside the window hides the true rise. */
  readonly points: number | null;
  readonly weighted: number;
  /** Null unless the window is used. */
  readonly pointsPerMillion: number | null;
  /** Cached reads as a share of all tokens. */
  readonly cachedShare: number | null;
  /** Share of the weighted tokens by model. */
  readonly models: Readonly<Record<string, number>>;
  readonly excluded: WindowExclusion | null;
}

export interface Rate {
  readonly overall: number;
  readonly low: number;
  readonly high: number;
}

/** Points per million weighted tokens in the windows with the lower and the higher shares. */
export interface ShareCheck {
  readonly min: number;
  readonly max: number;
  readonly whereLower: number;
  readonly whereHigher: number;
}

export interface CostPeriod {
  readonly boost: boolean;
  readonly figure: ClaudeCostFigure;
  readonly readings: number;
  /** How often the meter rose by a point, before any window is dropped. */
  readonly onePointRises: number;
  /** Usable windows still needed before the figure stops being provisional. */
  readonly missingWindows: number;
  /** Share of the rise that local tokens do not explain at the low end of the range. */
  readonly unexplainedShare: number | null;
  /** The same windows measured by the clock instead of by tokens. */
  readonly pointsPerHour: Rate | null;
  readonly listPriceCheck: {
    readonly cachedShare: ShareCheck | null;
    /** The model with the most weighted tokens. */
    readonly mainModel: string;
    readonly mainModelShare: ShareCheck | null;
  } | null;
  readonly excluded: Readonly<Partial<Record<WindowExclusion, number>>>;
  readonly windows: readonly CostWindow[];
}

export interface CostEstimate {
  readonly scope: ClaudeCostScope;
  readonly readings: number;
  /** Readings that carried no value. */
  readonly unknownReadings: number;
  readonly periods: readonly CostPeriod[];
}

export interface CostInput {
  readonly scope: ClaudeCostScope;
  readonly range: Range;
  readonly readings: readonly MeterReading[];
  /** Each message once, as `dedupeMessages` returns them. */
  readonly messages: readonly RawUsage[];
  readonly boosts: readonly Boost[];
}

type KnownReading = MeterReading & { readonly usedPercent: number };
type UsedWindow = CostWindow & { readonly points: number; readonly pointsPerMillion: number };

const isKnown = (r: MeterReading): r is KnownReading => r.usedPercent !== null;
const isUsed = (w: CostWindow): w is UsedWindow => w.excluded === null;
const sum = (values: readonly number[]) => values.reduce((total, v) => total + v, 0);

/** The rise between two readings, without the noise of binary fractions. */
const rise = (from: KnownReading, to: KnownReading) =>
  Math.round((to.usedPercent - from.usedPercent) * MILLION) / MILLION;

function drawsOn(scope: ClaudeCostScope): (m: RawUsage) => boolean {
  return scope === "all" ? () => true : (m) => m.model.startsWith("claude-fable-");
}

/** Index of the first message after `timeMs`, in messages sorted by time. */
function firstAfter(messages: readonly RawUsage[], timeMs: number): number {
  let low = 0;
  let high = messages.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((messages[middle]?.timeMs ?? Infinity) <= timeMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

function loadOf(messages: readonly RawUsage[]) {
  const byModel = new Map<string, number>();
  let weighted = 0;
  let unpriced = 0;
  let tokens = 0;
  let cached = 0;
  for (const m of messages) {
    tokens += m.input + m.output + m.cacheWrite + m.cacheRead;
    cached += m.cacheRead;
    const weight = weighMessage(m);
    if (weight === null) {
      unpriced += 1;
      continue;
    }
    weighted += weight;
    byModel.set(m.model, (byModel.get(m.model) ?? 0) + weight);
  }
  return {
    weighted,
    unpriced,
    cachedShare: tokens === 0 ? null : cached / tokens,
    models: Object.fromEntries([...byModel].map(([model, w]) => [model, w / weighted])),
  };
}

/** Why no window may span two neighbouring readings, or null. */
function breakBetween(
  a: KnownReading,
  b: KnownReading,
  resetAt: number | null,
  edges: readonly number[]
): WindowExclusion | null {
  const crossed = (instant: number) => a.observedAt < instant && instant <= b.observedAt;
  if (resetAt !== null && crossed(resetAt)) return "renewal";
  if (b.usedPercent < a.usedPercent) return "meter-fell";
  if (resetAt !== null && b.resetAt !== null && Math.abs(b.resetAt - resetAt) > RESET_DRIFT_MS) {
    return "renewal";
  }
  if (edges.some(crossed)) return "boost-boundary";
  return b.observedAt - a.observedAt > MAX_READING_GAP_MS ? "gap" : null;
}

function cutWindows(
  readings: readonly KnownReading[],
  messages: readonly RawUsage[],
  edges: readonly number[]
): CostWindow[] {
  const windows: CostWindow[] = [];
  const add = (from: KnownReading, to: KnownReading, reason: WindowExclusion | null) => {
    const { unpriced, ...load } = loadOf(
      messages.slice(firstAfter(messages, from.observedAt), firstAfter(messages, to.observedAt))
    );
    const points = reason === "renewal" || reason === "meter-fell" ? null : rise(from, to);
    let excluded = reason;
    if (excluded === null) {
      if (to.usedPercent >= METER_TOP) excluded = "meter-full";
      else if (unpriced > 0) excluded = "unpriced-tokens";
      else if (load.weighted === 0) excluded = "no-local-tokens";
    }
    windows.push({
      from: from.observedAt,
      to: to.observedAt,
      points,
      ...load,
      pointsPerMillion:
        excluded === null && points !== null ? points / (load.weighted / MILLION) : null,
      excluded,
    });
  };

  let [start] = readings;
  let previous = start;
  let resetAt = start?.resetAt ?? null;
  for (const reading of readings.slice(1)) {
    if (start === undefined || previous === undefined) break;
    const reason = breakBetween(previous, reading, resetAt, edges);
    if (reason !== null || rise(start, reading) >= MIN_WINDOW_POINTS) {
      add(start, reading, reason);
      start = reading;
    }
    previous = reading;
    resetAt = reading.resetAt ?? resetAt;
  }
  if (start !== undefined && previous !== undefined && start !== previous) {
    add(start, previous, "under-one-point");
  }
  return windows;
}

function countRises(readings: readonly KnownReading[]): number {
  let count = 0;
  let [start] = readings;
  let previous = start;
  for (const reading of readings) {
    if (start === undefined || previous === undefined) break;
    const rose = rise(start, reading) >= MIN_WINDOW_POINTS;
    if (rose) count += 1;
    if (rose || reading.usedPercent < previous.usedPercent) start = reading;
    previous = reading;
  }
  return count;
}

/** Linear interpolation between the two nearest values. */
function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const position = q * (sorted.length - 1);
  const below = sorted[Math.floor(position)] ?? NaN;
  const above = sorted[Math.ceil(position)] ?? NaN;
  return below + (above - below) * (position - Math.floor(position));
}

/** Points per unit of `sizeOf`: overall, and the quartiles of the windows widened by rounding. */
function rateOf(windows: readonly UsedWindow[], sizeOf: (w: UsedWindow) => number): Rate {
  return {
    overall: sum(windows.map((w) => w.points)) / sum(windows.map(sizeOf)),
    low: quantile(
      windows.map((w) => (w.points - ROUNDING_POINTS) / sizeOf(w)),
      0.25
    ),
    high: quantile(
      windows.map((w) => (w.points + ROUNDING_POINTS) / sizeOf(w)),
      0.75
    ),
  };
}

const millions = (w: CostWindow) => w.weighted / MILLION;

function checkShare(
  windows: readonly UsedWindow[],
  shareOf: (w: UsedWindow) => number
): ShareCheck | null {
  const sorted = [...windows].sort((a, b) => shareOf(a) - shareOf(b));
  const shares = sorted.map(shareOf);
  const min = shares[0] ?? 0;
  const max = shares.at(-1) ?? 0;
  if (min === max) return null;
  // With an odd count the middle window belongs to neither half.
  const half = Math.floor(sorted.length / 2);
  return {
    min,
    max,
    whereLower: rateOf(sorted.slice(0, half), millions).overall,
    whereHigher: rateOf(sorted.slice(-half), millions).overall,
  };
}

function checkListPrices(windows: readonly UsedWindow[]): CostPeriod["listPriceCheck"] {
  const byModel = new Map<string, number>();
  for (const w of windows) {
    for (const [model, share] of Object.entries(w.models)) {
      byModel.set(model, (byModel.get(model) ?? 0) + share * w.weighted);
    }
  }
  const mainModel = [...byModel].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  return {
    cachedShare: checkShare(windows, (w) => w.cachedShare ?? 0),
    mainModel,
    mainModelShare: checkShare(windows, (w) => w.models[mainModel] ?? 0),
  };
}

/** Points above what the local tokens cost at `low`, as a share of all points. */
function unexplained(windows: readonly CostWindow[], low: number): number {
  const rose = windows.filter((w) => isUsed(w) || w.excluded === "no-local-tokens");
  const extra = rose.map((w) => Math.max(0, (w.points ?? 0) - ROUNDING_POINTS - low * millions(w)));
  return sum(extra) / sum(rose.map((w) => w.points ?? 0));
}

function summarizePeriod(
  scope: ClaudeCostScope,
  range: Range,
  boost: boolean,
  readings: readonly KnownReading[],
  windows: readonly CostWindow[]
): CostPeriod {
  const used = windows.filter(isUsed);
  const excluded: Partial<Record<WindowExclusion, number>> = {};
  for (const w of windows) {
    if (w.excluded !== null) excluded[w.excluded] = (excluded[w.excluded] ?? 0) + 1;
  }
  const measured = {
    scope,
    windows: used.length,
    periodStart: range.sinceMs,
    periodEnd: range.untilMs,
  };
  const rest = {
    boost,
    readings: readings.length,
    onePointRises: countRises(readings),
    missingWindows: Math.max(0, SETTLED_WINDOWS - used.length),
    excluded,
    windows,
  };
  if (used.length < MIN_WINDOWS) {
    const reason = readings.length === 0 ? "no-readings" : "too-few-windows";
    return {
      ...rest,
      figure: { ...measured, kind: "abstained", reason },
      unexplainedShare: null,
      pointsPerHour: null,
      listPriceCheck: null,
    };
  }
  const { overall, low, high } = rateOf(used, millions);
  return {
    ...rest,
    figure: {
      ...measured,
      kind: "figure",
      pointsPerMillion: overall,
      low,
      high,
      provisional: used.length < SETTLED_WINDOWS,
    },
    unexplainedShare: unexplained(windows, low),
    pointsPerHour: rateOf(used, (w) => (w.to - w.from) / HOUR_MS),
    listPriceCheck: checkListPrices(used),
  };
}

export function estimateClaudeCost(input: CostInput): CostEstimate {
  const { scope, range, boosts } = input;
  const inRange = (ms: number) => ms >= range.sinceMs && ms < range.untilMs;
  const mine = input.readings.filter(
    (r) => r.scope === scope && r.durationMinutes === WEEK_MINUTES && inRange(r.observedAt)
  );
  const known = mine
    .filter(isKnown)
    .sort((a, b) => a.observedAt - b.observedAt || a.usedPercent - b.usedPercent);
  const messages = input.messages.filter(drawsOn(scope)).sort((a, b) => a.timeMs - b.timeMs);
  const edges = [...new Set(boosts.flatMap((b) => [b.from, b.to]))]
    .filter((edge) => edge > range.sinceMs && edge < range.untilMs)
    .sort((a, b) => a - b);
  const windows = cutWindows(known, messages, edges);

  const starts = [range.sinceMs, ...edges];
  const periods = starts.map((sinceMs, i) => {
    const untilMs = starts[i + 1] ?? range.untilMs;
    const within = (ms: number) => ms >= sinceMs && ms < untilMs;
    return summarizePeriod(
      scope,
      { sinceMs, untilMs },
      boosts.some((b) => b.from <= sinceMs && sinceMs < b.to),
      known.filter((r) => within(r.observedAt)),
      // A window that crosses an edge is dropped already; it is listed where it began.
      windows.filter((w) => within(w.from))
    );
  });
  return {
    scope,
    readings: mine.length,
    unknownReadings: mine.length - known.length,
    periods,
  };
}
