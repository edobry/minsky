/**
 * SYNTHETIC fixtures for demand estimation tests and demonstrations (mt#5586).
 * Nothing here is measured. Every row is invented; none may be mixed into real
 * outcome files, and scripts label any run that uses them as synthetic.
 */

const HOUR_MS = 3_600_000;
const TEN_MIN_MS = 600_000;
export const SYNTHETIC_BASE = Date.UTC(2026, 11, 1);
export const SYNTHETIC_NOW = Date.UTC(2026, 11, 20);
const RESET_AT = SYNTHETIC_NOW + 30 * 24 * HOUR_MS;

export interface SyntheticOverrides {
  readonly points?: number;
  readonly beforeUsed?: number | null;
  readonly afterPlanEpoch?: string;
  readonly afterResetAt?: number | null;
  readonly afterGapMs?: number;
  readonly beforeGapMs?: number;
  readonly concurrency?: string;
  readonly idPrefix?: string;
  readonly unit?: string;
  readonly offsetMs?: number;
  readonly subscription?: string;
  readonly kind?: string;
  readonly size?: string;
  readonly model?: string;
  readonly limitId?: string;
  readonly scope?: string;
  readonly durationMinutes?: number;
}

/** One raw (unparsed) measured outcome; index `i` places it one hour after the previous. */
export function syntheticMeasured(i: number, o: SyntheticOverrides = {}) {
  const startedAt = SYNTHETIC_BASE + (o.offsetMs ?? 0) + i * HOUR_MS;
  const endedAt = startedAt + TEN_MIN_MS;
  const beforeUsed = o.beforeUsed === undefined ? 60 : o.beforeUsed;
  return {
    outcomeId: `${o.idPrefix ?? "o"}-${i}`,
    workUnit: `${o.unit ?? "w"}-${i}`,
    subscription: o.subscription ?? "sub-a",
    provider: "anthropic",
    model: o.model ?? "claude-sonnet-5-5",
    limitId: o.limitId ?? "all",
    scope: o.scope ?? "all",
    durationMinutes: o.durationMinutes ?? 10_080,
    kind: o.kind ?? "implementation",
    size: o.size ?? "m",
    startedAt,
    endedAt,
    concurrency: o.concurrency ?? "isolated",
    before: {
      usedPercent: beforeUsed,
      observedAt: startedAt - (o.beforeGapMs ?? 60_000),
      resetAt: RESET_AT,
      planEpoch: "plan-1",
    },
    after: {
      usedPercent: beforeUsed === null ? 60 : beforeUsed + (o.points ?? 3),
      observedAt: endedAt + (o.afterGapMs ?? 60_000),
      resetAt: o.afterResetAt === undefined ? RESET_AT : o.afterResetAt,
      planEpoch: o.afterPlanEpoch ?? "plan-1",
    },
  };
}

/** One raw manual estimate for the same default stratum as `syntheticMeasured`. */
export function syntheticManual(o: { pointsLow: number; pointsHigh: number }) {
  return {
    estimateId: "manual-1",
    subscription: "sub-a",
    planEpoch: "plan-1",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    limitId: "all",
    scope: "all",
    durationMinutes: 10_080,
    kind: "implementation",
    size: "m",
    pointsLow: o.pointsLow,
    pointsHigh: o.pointsHigh,
    declaredAt: SYNTHETIC_NOW - HOUR_MS,
  };
}

/** A small synthetic corpus: two sizes with distinct costs, enough to hold out. */
export function syntheticCorpus(): unknown[] {
  const rows: unknown[] = [];
  for (let i = 0; i < 24; i++) rows.push(syntheticMeasured(i, { points: 2 + (i % 2), size: "s" }));
  for (let i = 0; i < 24; i++)
    rows.push(
      syntheticMeasured(i, {
        points: 10 + (i % 3),
        size: "xl",
        idPrefix: "x",
        unit: "x",
        offsetMs: 5 * 24 * HOUR_MS,
      })
    );
  return rows;
}
