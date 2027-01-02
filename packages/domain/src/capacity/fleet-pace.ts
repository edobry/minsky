import type { WorkRoute } from "@minsky/shared/work-outlook";
import { priceRoute, type PricedRouteInput, type Bounds, type JobCredit } from "./fleet-evidence";
import {
  jointSupply,
  placeSnapshot,
  type PlacementSnapshot,
  type JointLimits,
} from "./fleet-placement";

export const UNCONVERTED = "unconverted";
type Limit = "short" | "week" | "reserve" | "eligibility";
type Reason =
  | "missing"
  | "stale"
  | "conflict"
  | typeof UNCONVERTED
  | "ineligible"
  | "no-setting"
  | "no-observation"
  | "future"
  | "partial"
  | "unknown-commitment"
  | "unknown-exempt"
  | "plan-only"
  | "outside-period";
type Span = { startAt: number; endAt: number };
type Clock = { observedAt: number; validUntil: number };
type Rate = Bounds & Clock & { basis: "estimate" | "setting" | "measured" | "projection" };
type Fact = Bounds & Clock & { mixId: string };
type Period = Span & {
  limit: "short" | "week";
  scope: "model" | "shared";
  remainingPoints: number | null;
  observedAt: number | null;
};

export interface RouteBudget extends Clock {
  route: WorkRoute;
  resource: string;
  mixId: string;
  periods: readonly Period[];
  bindingLimit: Limit | null;
  available: Bounds | null;
  residual: Bounds | null;
  /** Private per-job unpaid rates, verified across every applicable limit. */
  funded?: ReadonlyMap<string, JobCredit | null>;
  exempt: Bounds | null;
  reason: Reason | null;
}

export type EvidenceSource = {
  source: string;
  /** An explicit empty list attests independent evidence. */
  dependsOn: readonly WorkRoute[];
};
export type SettingEvidence = EvidenceSource & { exceptions: readonly (Clock & EvidenceSource)[] };
export interface FleetIntervalInput extends Span {
  sources: readonly RouteBudget[];
  /** Gross joint limits, even when there are no ready offers. */
  shared: (Clock & { limits: JointLimits }) | null;
  /** Observation is the latest contributor, validity ends at the earliest expiry. */
  demand: (Clock & PlacementSnapshot) | null;
  setting: (Fact & { kind: "applied" | "plan"; evidence?: SettingEvidence | undefined }) | null;
  measured: Fact | null;
  /** Outcome completeness for the last measured interval. Supply coverage stays separate. */
  observedCoverage?: {
    readonly mixId: string;
    readonly included: readonly WorkRoute[];
    readonly excluded: readonly WorkRoute[];
    readonly reportedAt: number;
  } | null;
}

export interface FleetInput {
  asOf: number;
  mixId: string;
  history: readonly FleetIntervalInput[];
  outlook: readonly FleetIntervalInput[];
}

type EvidenceInterval = Omit<FleetIntervalInput, "sources"> & {
  readonly sources: readonly Omit<PricedRouteInput, "project" | "asOf" | "mix">[];
};

export interface FleetEvidence extends Pick<PricedRouteInput, "project" | "asOf" | "mix"> {
  readonly history: readonly EvidenceInterval[];
  readonly outlook: readonly EvidenceInterval[];
}

/** Use a single workload definition for all periods. The history stops
 * at the end of each interval. No future row may know more than we do now.
 * Consumers share the same inputs and retain audit detail off the wire. */
export function priceFleet({ project, asOf, mix, history, outlook }: FleetEvidence) {
  const price = (row: EvidenceInterval, at: number) =>
    row.sources.map((source) => priceRoute({ ...source, project, mix, asOf: at }));
  const past = history.map((row) => price(row, Math.min(asOf, row.endAt)));
  const future = outlook.map((row) => price(row, asOf));
  function rows(intervals: readonly EvidenceInterval[], results: typeof past) {
    return intervals.map((row, index) => ({
      ...row,
      ...(instant(mix.fixedAt) && mix.fixedAt <= Math.min(row.endAt, asOf)
        ? {}
        : { setting: null, measured: null }),
      sources: (results[index] ?? []).map((r) => r.source),
    }));
  }
  const input: FleetInput = {
    asOf,
    mixId: mix.id,
    history: rows(history, past),
    outlook: rows(outlook, future),
  };
  return { input, history: past, outlook: future };
}

type Key = keyof Bounds;

function rate(clock: Clock, basis: Rate["basis"], amount: Bounds | null): Rate | null {
  if (!amount) return null;
  const { value, lower, upper } = amount;
  if (!(0 <= lower && lower <= value && value <= upper && Number.isFinite(upper))) return null;
  return { value, lower, upper, basis, observedAt: clock.observedAt, validUntil: clock.validUntil };
}

function period({ startAt, endAt, scope, limit, observedAt, remainingPoints }: Period) {
  return { startAt, endAt, scope, limit, observedAt, remainingPoints };
}

interface Context extends Span {
  past: boolean;
  asOf: number;
  mixId: string;
}

function unsupported(fact: Clock & { mixId: string }, at: Context): Reason | null {
  if (at.mixId === UNCONVERTED || fact.mixId !== at.mixId) return UNCONVERTED;
  const latest = at.past ? at.endAt : at.asOf;
  if (
    !Number.isSafeInteger(fact.observedAt) ||
    !Number.isSafeInteger(fact.validUntil) ||
    fact.observedAt <= 0 ||
    fact.observedAt > latest ||
    fact.observedAt >= fact.validUntil ||
    fact.validUntil < at.endAt
  )
    return "stale";
  return null;
}

function source(row: RouteBudget, at: Context, duplicate: boolean) {
  const basis = at.past ? "estimate" : "projection";
  const blocked =
    row.reason === "unknown-exempt" || row.reason === "unknown-commitment" ? null : row.reason;
  const latest = at.past ? at.endAt : at.asOf;
  const visible = row.periods.filter(
    (p) =>
      instant(p.startAt) &&
      instant(p.endAt) &&
      p.startAt < p.endAt &&
      (p.remainingPoints === null ||
        (Number.isFinite(p.remainingPoints) &&
          p.remainingPoints >= 0 &&
          p.remainingPoints <= 100)) &&
      (p.observedAt === null
        ? p.remainingPoints === null
        : instant(p.observedAt) &&
          p.observedAt <= latest &&
          p.startAt <= p.observedAt &&
          p.observedAt < p.endAt)
  );
  const incomplete =
    !visible.length ||
    visible.length !== row.periods.length ||
    visible.some((p) => p.remainingPoints === null);
  // A later conditional forecast cannot carry stock across an observed
  // allowance boundary. The prior reading remains useful on its own.
  const outside = visible.some((p) => p.startAt > at.startAt || p.endAt < at.endAt);
  const unique = new Set(visible.map((p) => `${p.scope}/${p.limit}`));
  const issue =
    duplicate || unique.size !== visible.length
      ? "conflict"
      : (blocked ?? (incomplete ? "missing" : outside ? "outside-period" : unsupported(row, at)));
  const availableRate = issue ? null : rate(row, basis, row.available);
  const exemptRate =
    availableRate && row.reason !== "unknown-exempt" ? rate(row, basis, row.exempt) : null;
  const free =
    exemptRate && row.reason !== "unknown-commitment" ? rate(row, basis, row.residual) : null;
  // At each endpoint, a positive residual must fit alongside at least
  // the supported exempt use. Allow only rounding in the final addition.
  function fits(total: number, ongoing: number, additional: number) {
    return (
      additional === 0 ||
      (ongoing < total &&
        additional <= total &&
        additional + ongoing - total <= 4 * Number.EPSILON * total)
    );
  }
  const conflict =
    availableRate &&
    exemptRate &&
    free &&
    (!fits(availableRate.value, exemptRate.value, free.value) ||
      !fits(availableRate.lower, exemptRate.lower, free.lower) ||
      !fits(availableRate.upper, exemptRate.lower, free.upper));
  const residualRate = conflict ? null : free;
  const reason: Reason | null = !availableRate
    ? (issue ?? "missing")
    : !exemptRate
      ? "unknown-exempt"
      : conflict
        ? "conflict"
        : !residualRate
          ? "unknown-commitment"
          : null;
  return {
    route: row.route,
    periods: visible.map(period),
    bindingLimit: availableRate ? row.bindingLimit : null,
    availableRate,
    exemptRate,
    residualRate,
    reason,
  };
}

type Source = ReturnType<typeof source>;

function intersect(a: Clock, b: Clock): Clock {
  return {
    observedAt: Math.max(a.observedAt, b.observedAt),
    validUntil: Math.min(a.validUntil, b.validUntil),
  };
}

function combine(sources: Source[], past: boolean, shared: FleetIntervalInput["shared"]) {
  if (!shared) return null;
  const supported = sources.flatMap((s) =>
    s.availableRate ? [{ route: s.route, amount: s.availableRate }] : []
  );
  if (!supported.length) return null;
  const capacity = (key: Key) =>
    jointSupply(
      sources.map((s) => ({ route: s.route, rate: s.availableRate?.[key] ?? null })),
      shared.limits
    ) ?? NaN;
  const clock = supported.reduce<Clock>((current, s) => intersect(current, s.amount), shared);
  return rate(clock, past ? "estimate" : "projection", {
    lower: capacity("lower"),
    value: capacity("value"),
    upper: capacity("upper"),
  });
}

function place(
  demand: FleetIntervalInput["demand"],
  shared: FleetIntervalInput["shared"],
  sources: Source[],
  original: readonly RouteBudget[],
  key: Key
) {
  if (!demand || !shared) return null;
  const opposite = key === "lower" ? "upper" : key === "upper" ? "lower" : "value";
  const budgets = sources.flatMap(
    ({ route, availableRate: a, residualRate: r, exemptRate: e }, index) =>
      a && r && e
        ? [
            {
              route,
              available: a[key],
              funded: original[index]?.funded,
              free: r[key],
              // A low residual pairs low stock with high exempt use.
              // A named exempt job retains its own independent range.
              held: Math.max(0, a[key] - r[key]),
              exempt: e[opposite],
              exemptLimit: e[key],
            },
          ]
        : []
  );
  return budgets.length === sources.length
    ? placeSnapshot(demand, shared.limits, budgets, key)
    : null;
}

function applied(setting: FleetIntervalInput["setting"], context: Context) {
  if (!setting || setting.kind !== "applied" || !setting.evidence) return null;
  const { evidence } = setting;
  const verified = (e: EvidenceSource) => Boolean(e.source.trim() && Array.isArray(e.dependsOn));
  if (!verified(evidence) || !Array.isArray(evidence.exceptions)) return null;
  let clock: Clock = setting;
  for (const exception of evidence.exceptions) {
    if (!verified(exception) || unsupported({ ...exception, mixId: setting.mixId }, context))
      return null;
    clock = intersect(clock, exception);
  }
  return rate(clock, "setting", setting);
}

function slice(input: FleetIntervalInput, past: boolean, fleet: FleetInput) {
  const { startAt, endAt, demand } = input;
  const identified = fleet.mixId !== UNCONVERTED;
  const setting = identified ? input.setting : null;
  const measured = identified ? input.measured : null;
  const context = { startAt, endAt, past, mixId: fleet.mixId, asOf: fleet.asOf };
  const sources = input.sources.map((s) =>
    source(
      s,
      context,
      s.resource
        ? input.sources.some((other) => other !== s && other.resource === s.resource)
        : s.reason !== "missing"
    )
  );
  const included = sources.flatMap((s) => (s.availableRate ? [s.route] : []));
  const missing = sources.flatMap((s) =>
    s.availableRate ? [] : [{ route: s.route, reason: s.reason ?? "missing" }]
  );
  const issue = (clock: Clock | null): Reason | null =>
    clock ? unsupported({ ...clock, mixId: fleet.mixId }, context) : "missing";
  const supplyIssue = issue(input.shared);
  const demandIssue = issue(demand);
  const shared = supplyIssue ? null : input.shared;
  const knownSubtotal = combine(sources, past, shared);
  const availableRate = missing.length ? null : knownSubtotal;
  const snapshot = demandIssue ? null : demand;
  const assignments = availableRate
    ? place(snapshot, shared, sources, input.sources, "value")
    : null;
  function ceiling(key: Key) {
    const result =
      key === "value" ? assignments : place(snapshot, shared, sources, input.sources, key);
    return result && availableRate
      ? Math.min(availableRate[key], result.ceiling + result.ongoing.ceiling)
      : NaN;
  }
  const feasibleCeiling =
    availableRate && assignments && snapshot
      ? rate(intersect(availableRate, snapshot), availableRate.basis, {
          value: ceiling("value"),
          lower: ceiling("lower"),
          upper: ceiling("upper"),
        })
      : null;
  const settingIssue = setting ? unsupported(setting, context) : null;
  const measuredIssue = measured ? unsupported(measured, context) : null;
  const effectivePace = settingIssue ? null : applied(setting, context);
  const observedRate =
    past && measured && !measuredIssue ? rate(measured, "measured", measured) : null;
  const census = past && observedRate ? input.observedCoverage : null;
  const observedCoverage =
    census &&
    census.mixId === fleet.mixId &&
    census.reportedAt === input.endAt &&
    census.included.length > 0
      ? census
      : undefined;
  const reasons: Partial<
    Record<"availableRate" | "feasibleCeiling" | "effectivePace" | "observedRate", Reason>
  > = {};
  const incomplete: Reason = !identified
    ? UNCONVERTED
    : (supplyIssue ?? (missing.length ? "partial" : "conflict"));
  if (!availableRate) reasons.availableRate = incomplete;
  if (!feasibleCeiling)
    reasons.feasibleCeiling = availableRate
      ? (sources.find((s) => !s.residualRate)?.reason ?? demandIssue ?? "conflict")
      : incomplete;
  if (!effectivePace)
    reasons.effectivePace = setting?.kind === "plan" ? "plan-only" : (settingIssue ?? "no-setting");
  if (!observedRate) reasons.observedRate = past ? (measuredIssue ?? "no-observation") : "future";
  return {
    point: {
      startAt,
      endAt,
      availableRate,
      feasibleCeiling,
      effectivePace,
      observedRate,
      ...(observedCoverage ? { observedCoverage } : {}),
      reasons,
      coverage: { included, missing, knownSubtotal },
      sources,
    },
    assignments,
  };
}

type Slice = ReturnType<typeof slice>["point"];

function events(outlook: Slice[], asOf: number) {
  let firstConstraint: { at: number; route: WorkRoute; limit: Limit } | null = null;
  let firstUncoveredAt: number | null = null;
  let previous: Slice | undefined;
  let supported = true;
  let allSuppliesKnown = true;
  for (const point of outlook) {
    if (point.startAt !== (previous?.endAt ?? asOf)) {
      supported = false;
      break;
    }
    if (!point.availableRate) allSuppliesKnown = false;
    let uncertain = false;
    for (const s of point.sources) {
      const prior = previous?.sources.find((p) => p.route === s.route);
      const before = prior?.availableRate,
        current = s.availableRate;
      if (
        before &&
        current &&
        current.lower < before.upper &&
        current.upper >= before.lower &&
        (before.lower !== current.lower ||
          before.value !== current.value ||
          before.upper !== current.upper)
      )
        uncertain = true;
      if (
        allSuppliesKnown &&
        !firstConstraint &&
        s.bindingLimit &&
        s.availableRate &&
        prior?.availableRate &&
        s.availableRate.upper < prior.availableRate.lower
      )
        firstConstraint = { at: point.startAt, route: s.route, limit: s.bindingLimit };
    }
    if (uncertain) allSuppliesKnown = false;
    // A sustained shortfall needs a contiguous run of supported intervals.
    // Overlapping ranges establish neither shortfall nor recovery.
    const { feasibleCeiling, effectivePace } = point;
    if (!feasibleCeiling || !effectivePace) supported = false;
    else if (feasibleCeiling.upper < effectivePace.lower) firstUncoveredAt ??= point.startAt;
    else if (feasibleCeiling.lower >= effectivePace.upper) firstUncoveredAt = null;
    else supported = false;
    previous = point;
  }
  return { firstConstraint, firstUncoveredAt: supported ? firstUncoveredAt : null };
}

const instant = (at: number) => Number.isSafeInteger(at) && at > 0 && at <= 8.64e15;
function ordered(rows: readonly Span[], from: number, until: number) {
  let previous = from;
  for (const { startAt, endAt } of rows) {
    if (
      !instant(startAt) ||
      !instant(endAt) ||
      startAt < previous ||
      endAt <= startAt ||
      endAt > until
    )
      return false;
    previous = endAt;
  }
  return true;
}

/** Only fleetPace may cross the private HTTP boundary. The placements are
 * a witness for the service, never a reservation or a start instruction. */
export function projectFleet(input: FleetInput) {
  const { asOf, mixId } = input;
  if (
    !mixId.trim() ||
    !instant(asOf) ||
    !ordered(input.history, 0, asOf) ||
    !ordered(input.outlook, asOf, Infinity)
  )
    return null;
  const rows = [...input.history, ...input.outlook];
  const roster = new Set(rows[0]?.sources.map((s) => s.route));
  if (
    !roster.size ||
    rows.some(
      (s) =>
        s.sources.length !== roster.size ||
        new Set(s.sources.map((r) => r.route)).size !== roster.size ||
        s.sources.some((r) => !roster.has(r.route))
    )
  )
    return null;
  const history = input.history.map((s) => slice(s, true, input).point);
  const projections = input.outlook.map((s) => slice(s, false, input));
  const outlook = projections.map((s) => s.point);
  return {
    fleetPace: {
      version: 1 as const,
      asOf,
      mixId,
      unit: "reference-jobs-per-hour" as const,
      history,
      outlook,
      ...events(outlook, asOf),
    },
    placements: projections.map((s) => s.assignments),
  };
}

export type FleetPace = NonNullable<ReturnType<typeof projectFleet>>["fleetPace"];
