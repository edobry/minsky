/**
 * Observed subscription plan evidence (mt#5623). Pure: no I/O, no clock.
 *
 * - **Allowlisted only, per provider.** A plan name is free text from a vendor
 *   payload; only that provider's closed set below survives, everything else is unknown.
 * - **Unknown stays unknown.** An unreadable or unrecognized plan never counts
 *   as a plan, never creates a change and never bounds a transition interval.
 * - **No inferred upgrade time.** A transition is reported as the interval
 *   between the last observation of the old plan and the first of the new one;
 *   nothing inside that interval is picked as "the" moment.
 * - **Observational only.** Plan evidence is not an entitlement and does not
 *   estimate demand or capacity (that is mt#5586).
 */

export const PLAN_TYPES_BY_PROVIDER = {
  openai: ["free", "go", "plus", "pro", "prolite", "team", "business", "enterprise", "edu"],
  // `other`: the client reported a tier we do not map (mt#5630). It is a plan we cannot
  // name, so it ends the period before it and labels none. Successive `other` readings are
  // one period: splitting them would leave such an account with no series to forecast.
  anthropic: ["pro", "max", "ultra", "other"],
} as const;

/** Every name storage accepts; which provider may use which is checked above this. */
export const PLAN_TYPES = [...PLAN_TYPES_BY_PROVIDER.openai, "max", "ultra", "other"] as const;

export type PlanType = (typeof PLAN_TYPES)[number];

/** The plan named by `value`, or null when absent, malformed or not that provider's. */
export function parsePlanType(
  value: unknown,
  provider: keyof typeof PLAN_TYPES_BY_PROVIDER
): PlanType | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  const allowed: readonly string[] = PLAN_TYPES_BY_PROVIDER[provider];
  return allowed.includes(normalized) ? (normalized as PlanType) : null;
}

/** Two readings disagree about the plan only when both are known and differ. */
export function plansConflict(a: PlanType | null, b: PlanType | null): boolean {
  return a !== null && b !== null && a !== b;
}

export interface PlanSample {
  /** Stable subscription identity. Plan is a property of it, shared by all its windows. */
  readonly subscription: string;
  /** Allowance identity; carried for provenance only, never part of the transition key. */
  readonly allowance: string;
  readonly observedAt: number;
  readonly planType: PlanType | null;
}

export interface PlanTransition {
  readonly subscription: string;
  readonly from: PlanType;
  readonly to: PlanType;
  /** Last observation of `from` before the change; the change happened no earlier. */
  readonly notBefore: number;
  /** First observation of `to`; the change happened no later. */
  readonly notAfter: number;
}

/** The plan of the most recent known observation, or null when none is known. */
export function latestKnownPlan(samples: readonly PlanSample[]): PlanType | null {
  return latestPlanEvidence(samples)?.planType ?? null;
}

export interface PlanEvidence {
  readonly planType: PlanType;
  readonly observedAt: number;
}

/** The latest unambiguous known observation; an instant naming two plans is skipped. */
export function latestPlanEvidence(samples: readonly PlanSample[]): PlanEvidence | null {
  const latest = knownInstants(samples).at(-1);
  return latest === undefined ? null : { planType: latest.plan, observedAt: latest.at };
}

/** Known plan per instant; an instant with contradicting plans is ambiguous and dropped. */
function knownInstants(samples: readonly PlanSample[]): { at: number; plan: PlanType }[] {
  const byInstant = new Map<number, Set<PlanType>>();
  for (const s of samples) {
    if (s.planType === null) continue;
    const plans = byInstant.get(s.observedAt) ?? new Set<PlanType>();
    plans.add(s.planType);
    byInstant.set(s.observedAt, plans);
  }
  return [...byInstant.entries()]
    .filter(([, plans]) => plans.size === 1)
    .map(([instant, plans]) => ({ at: instant, plan: [...plans][0] as PlanType }))
    .sort((a, b) => a.at - b.at);
}

/**
 * Chronological plan transitions per subscription across all of its
 * allowances. Reset boundaries play no part: a change under an unchanged
 * reset is a change, and a reset without a plan change is not.
 */
export function planTransitions(samples: readonly PlanSample[]): readonly PlanTransition[] {
  const bySubscription = new Map<string, PlanSample[]>();
  for (const s of samples) {
    bySubscription.set(s.subscription, [...(bySubscription.get(s.subscription) ?? []), s]);
  }
  const transitions: PlanTransition[] = [];
  for (const [subscription, rows] of [...bySubscription.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  )) {
    const known = knownInstants(rows);
    for (let i = 1; i < known.length; i++) {
      const prev = known[i - 1];
      const next = known[i];
      if (prev && next && plansConflict(prev.plan, next.plan)) {
        transitions.push({
          subscription,
          from: prev.plan,
          to: next.plan,
          notBefore: prev.at,
          notAfter: next.at,
        });
      }
    }
  }
  return transitions;
}

/** A known plan at an instant, or `conflict` when readings at that instant name two plans. */
type TimelineEntry = { readonly at: number; readonly plan: PlanType | "conflict" };

/**
 * Subscription-wide evidence on one clock. Plan belongs to the subscription, so
 * readings from every allowance of it count, not only the allowance being forecast.
 */
export interface PlanTimeline {
  readonly entries: readonly TimelineEntry[];
  /** `runs[i]` is the run index of `entries[i]`: it advances whenever the plan changes. */
  readonly runs: readonly number[];
}

export const EMPTY_PLAN_TIMELINE: PlanTimeline = { entries: [], runs: [] };

export function planTimeline(
  evidence: Iterable<{ readonly at: number; readonly planType: PlanType | null }>
): PlanTimeline {
  const byInstant = new Map<number, Set<PlanType>>();
  for (const { at, planType } of evidence) {
    if (planType === null) continue;
    const plans = byInstant.get(at) ?? new Set<PlanType>();
    plans.add(planType);
    byInstant.set(at, plans);
  }
  const entries: TimelineEntry[] = [...byInstant.entries()]
    .map(([at, plans]) => ({
      at,
      plan: plans.size === 1 ? ([...plans][0] as PlanType) : ("conflict" as const),
    }))
    .sort((a, b) => a.at - b.at);
  const runs: number[] = [];
  entries.forEach((entry, i) => {
    const prev = entries[i - 1];
    runs.push(
      prev === undefined ? 0 : (runs[i - 1] as number) + (prev.plan === entry.plan ? 0 : 1)
    );
  });
  return { entries, runs };
}

export interface PlanPlacement {
  /** Stable within one timeline: rows with the same key may share a forecast, others never. */
  readonly key: string;
  /** The known plan of the run, or null when the placement is not covered by one. */
  readonly plan: PlanType | null;
}

const LEADING: PlanPlacement = { key: "lead", plan: null };

/**
 * Where an instant falls on the timeline.
 *
 * - **Before the first observation** the plan is unknown; it is never labelled with a
 *   plan observed later.
 * - **At or after an observation, up to the next observation of the same plan,** it
 *   belongs to that run. Unknown readings never start or end a run.
 * - **Strictly between observations of different plans** the change happened somewhere in
 *   the interval and nothing says where, so the instant is in a gap of its own: neither
 *   plan's forecast may use it. No change time is inferred.
 * - **A run of the same plan separated by another plan is a different run,** so history
 *   from before the other plan is never reused after it.
 */
export function placeInPlanTimeline(timeline: PlanTimeline, at: number): PlanPlacement {
  const { entries, runs } = timeline;
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((entries[mid] as TimelineEntry).at <= at) lo = mid + 1;
    else hi = mid;
  }
  const last = lo - 1;
  if (last < 0) return LEADING;
  const entry = entries[last] as TimelineEntry;
  const run = runs[last] as number;
  const next = entries[lo];
  if (entry.at !== at && next !== undefined && (runs[lo] as number) !== run) {
    return { key: `gap${run}`, plan: null };
  }
  const plan = entry.plan === "conflict" || entry.plan === "other" ? null : entry.plan;
  return { key: `run${run}`, plan };
}

/** One timeline per account, from every allowance's readings on the given clock. */
export function accountTimelines<T>(
  rows: Iterable<T>,
  accountOf: (row: T) => string,
  atOf: (row: T) => number,
  planOf: (row: T) => PlanType | null
): Map<string, PlanTimeline> {
  const evidence = new Map<string, { at: number; planType: PlanType | null }[]>();
  for (const row of rows) {
    const planType = planOf(row);
    if (planType === null) continue;
    const key = accountOf(row);
    const list = evidence.get(key);
    if (list) list.push({ at: atOf(row), planType });
    else evidence.set(key, [{ at: atOf(row), planType }]);
  }
  return new Map([...evidence].map(([key, list]) => [key, planTimeline(list)]));
}
