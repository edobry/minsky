/**
 * Optional cross-provider projection on the private pace response. Keep its
 * intervals together: dropping a bad interval or pool could invent a period
 * of uninterrupted coverage. An unusable projection never invalidates the
 * independent limits or the Claude plan.
 */
import { z } from "zod";

const timestamp = z.number().int().positive().max(8_640_000_000_000_000);
const route = z.enum(["claude", "codex", "gemini", "other", "grok"]);
const limit = z.enum(["short", "week", "reserve", "eligibility"]);
const reason = z.enum([
  "missing",
  "stale",
  "conflict",
  "unconverted",
  "ineligible",
  "no-setting",
  "no-observation",
  "future",
  "partial",
  "unknown-commitment",
  "unknown-exempt",
  "plan-only",
  "outside-period",
]);
const quantity = z.number().finite().nonnegative();
const rate = z
  .object({
    value: quantity,
    lower: quantity,
    upper: quantity,
    basis: z.enum(["estimate", "setting", "measured", "projection"]),
    observedAt: timestamp,
    validUntil: timestamp,
  })
  .refine((r) => r.lower <= r.value && r.value <= r.upper && r.observedAt < r.validUntil);

const span = { startAt: timestamp, endAt: timestamp };
const period = z
  .object({
    ...span,
    limit: z.enum(["short", "week"]),
    scope: z.enum(["shared", "model"]),
    remainingPoints: quantity.max(100).nullable(),
    observedAt: timestamp.nullable(),
  })
  .refine(
    (p) =>
      p.startAt < p.endAt &&
      (p.observedAt === null
        ? p.remainingPoints === null
        : p.startAt <= p.observedAt && p.observedAt < p.endAt)
  );

const source = z.object({
  route,
  periods: z.array(period),
  bindingLimit: limit.nullable(),
  availableRate: rate.nullable(),
  exemptRate: rate.nullable(),
  residualRate: rate.nullable(),
  reason: reason.nullable(),
});
const slice = z.object({
  ...span,
  availableRate: rate.nullable(),
  feasibleCeiling: rate.nullable(),
  effectivePace: rate.nullable(),
  observedRate: rate.nullable(),
  // A price for every source does not establish that every job was observed.
  // An invalid optional census must leave the independently useful rates intact.
  observedCoverage: z
    .object({
      mixId: z.string().min(1),
      included: z.array(route).min(1),
      excluded: z.array(route),
      reportedAt: timestamp,
    })
    .refine(({ included, excluded }) => {
      const all = [...included, ...excluded];
      return all.length === route.options.length && new Set(all).size === all.length;
    })
    .optional()
    .catch(undefined),
  reasons: z.object({
    availableRate: reason.optional(),
    feasibleCeiling: reason.optional(),
    effectivePace: reason.optional(),
    observedRate: reason.optional(),
  }),
  sources: z.array(source).min(1),
  coverage: z.object({
    included: z.array(route),
    missing: z.array(z.object({ route, reason })),
    knownSubtotal: rate.nullable(),
  }),
});
const fleet = z.object({
  version: z.literal(1),
  asOf: timestamp,
  unit: z.literal("reference-jobs-per-hour"),
  mixId: z.string().trim().min(1),
  history: z.array(slice),
  outlook: z.array(slice),
  firstConstraint: z.object({ at: timestamp, route, limit }).nullable(),
  firstUncoveredAt: timestamp.nullable(),
});

export type FleetPace = z.infer<typeof fleet>;
export type FleetInterval = z.infer<typeof slice>;
export type FleetRate = z.infer<typeof rate>;

const metrics = ["availableRate", "feasibleCeiling", "effectivePace", "observedRate"] as const;

function validEvidence(interval: FleetInterval, asOf: number, past: boolean): boolean {
  const latest = past ? interval.endAt : asOf;
  const valid = (r: FleetRate | null) =>
    !r || (r.observedAt <= latest && (past || interval.endAt <= r.validUntil));
  const supply = (r: FleetRate | null) =>
    !r || (valid(r) && (r.basis === "estimate" || (!past && r.basis === "projection")));
  for (const metric of metrics) {
    if ((interval[metric] === null) !== (interval.reasons[metric] !== undefined)) return false;
  }
  const { availableRate, feasibleCeiling, effectivePace, observedRate } = interval;
  if (effectivePace && (effectivePace.basis !== "setting" || !valid(effectivePace))) return false;
  if (observedRate && (!past || observedRate.basis !== "measured" || !valid(observedRate)))
    return false;
  if (!past && interval.reasons.observedRate !== "future") return false;
  if (past && interval.reasons.observedRate === "future") return false;
  if (
    !supply(availableRate) ||
    !supply(feasibleCeiling) ||
    !supply(interval.coverage.knownSubtotal)
  )
    return false;
  if (feasibleCeiling && (!availableRate || feasibleCeiling.value > availableRate.value))
    return false;
  return interval.sources.every(
    (s) =>
      s.periods.every((p) => p.observedAt === null || p.observedAt <= latest) &&
      supply(s.availableRate) &&
      supply(s.residualRate) &&
      supply(s.exemptRate)
  );
}

function validCoverage({ coverage, sources, availableRate, feasibleCeiling }: FleetInterval) {
  const { included, missing, knownSubtotal } = coverage;
  const named = [...included, ...missing.map((m) => m.route)];
  if (new Set(named).size !== named.length || named.length !== sources.length) return false;
  if (
    (included.length === 0 && knownSubtotal) ||
    (missing.length && (availableRate || feasibleCeiling))
  )
    return false;
  for (const s of sources) {
    if (included.includes(s.route)) {
      if (!s.availableRate) return false;
    } else {
      const absent = missing.find((m) => m.route === s.route);
      if (!absent || s.availableRate || absent.reason !== s.reason) return false;
    }
    // A zero is evidence. Missing exempt work cannot establish a rate left for assignments.
    if (!s.exemptRate && s.residualRate) return false;
    if (s.reason === "unknown-exempt" && s.exemptRate) return false;
    if (feasibleCeiling && (!s.exemptRate || !s.residualRate)) return false;
  }
  return true;
}

function consistent(data: FleetPace) {
  const first = data.history[0] ?? data.outlook[0];
  if (!first) return false;
  const expected = new Set(first.sources.map((s) => s.route));
  for (const series of [data.history, data.outlook]) {
    const past = series === data.history;
    let lastEnd = past ? 0 : data.asOf;
    for (const interval of series) {
      const { startAt, endAt, sources } = interval;
      if (startAt < lastEnd || startAt >= endAt || (past && endAt > data.asOf)) return false;
      lastEnd = endAt;
      const routes = new Set(sources.map((s) => s.route));
      if (
        routes.size !== sources.length ||
        routes.size !== expected.size ||
        sources.some((s) => !expected.has(s.route))
      )
        return false;
      if (!validEvidence(interval, data.asOf, past) || !validCoverage(interval)) return false;
    }
  }
  const change = data.firstConstraint;
  if (
    change &&
    !data.outlook.some(
      (i) =>
        i.startAt === change.at &&
        i.sources.some((s) => s.route === change.route && s.bindingLimit === change.limit)
    )
  )
    return false;
  if (data.firstUncoveredAt !== null) {
    // The first uncovered interval cannot be partway through a deficit.
    // A supported recovery separates a brief dip from a later shortfall.
    let deficient = false;
    for (const interval of data.outlook) {
      if (interval.startAt >= data.firstUncoveredAt) break;
      if (interval.feasibleCeiling && interval.effectivePace) {
        deficient = interval.feasibleCeiling.value < interval.effectivePace.value;
      }
    }
    if (deficient) return false;
    const affected = data.outlook.find((i) => i.startAt === data.firstUncoveredAt);
    if (
      !affected?.effectivePace ||
      !affected.feasibleCeiling ||
      affected.feasibleCeiling.value >= affected.effectivePace.value
    )
      return false;
  }
  return true;
}

// The projection stays usable across adjacent intervals. Never advance the
// observation boundary or bridge a missing interval just because time passed.
export function projectedInterval(data: FleetPace, now: number) {
  if (now < data.asOf) return;
  let boundary = data.asOf;
  for (const interval of data.outlook) {
    if (interval.startAt !== boundary) return;
    if (now < interval.endAt) return interval;
    boundary = interval.endAt;
  }
}

export function readFleetPace(value: unknown, assembledAt: number | null): FleetPace | undefined {
  if (value == null || assembledAt === null || !timestamp.safeParse(assembledAt).success)
    return undefined;
  const parsed = fleet.safeParse(value);
  if (!parsed.success || parsed.data.asOf > assembledAt || !consistent(parsed.data))
    return undefined;
  return parsed.data;
}

const unavailable = z.object({
  kind: z.literal("unknown"),
  reason: z.enum(["not-signed-in", "store-unavailable"]),
  status: z.never().optional(),
  assembledAt: timestamp,
  fleetPace: z.unknown(),
});

/** A private 503 can describe an independent pool while the Claude store is
 * unavailable. Do not treat that as evidence about Claude, even in history. */
export function independentFleet(value: unknown, receivedAt: number): FleetPace | undefined {
  const result = unavailable.safeParse(value);
  if (!result.success || !timestamp.safeParse(receivedAt).success) return undefined;
  const { assembledAt, fleetPace } = result.data;
  if (assembledAt > receivedAt) return undefined;
  const data = readFleetPace(fleetPace, assembledAt);
  if (!data || data.asOf !== assembledAt || data.firstConstraint?.route === "claude")
    return undefined;
  for (const interval of [...data.history, ...data.outlook]) {
    // The private failure cannot certify an outcome for Claude. Remove just
    // this optional proof from the parsed copy and keep independent balances.
    if (interval.observedCoverage?.included.includes("claude"))
      interval.observedCoverage = undefined;
    const claude = interval.sources.find((s) => s.route === "claude");
    if (
      claude &&
      (interval.coverage.included.includes("claude") ||
        claude.periods.length ||
        claude.bindingLimit ||
        claude.availableRate ||
        claude.exemptRate ||
        claude.residualRate)
    ) {
      return undefined;
    }
  }
  return data;
}
