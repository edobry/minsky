/**
 * Observed subscription plan evidence (mt#5623). Pure: no I/O, no clock.
 *
 * - **Allowlisted only.** `rate_limits.plan_type` is free text from a vendor
 *   payload; only the closed set below survives, everything else is unknown.
 * - **Unknown stays unknown.** An unreadable or unrecognized plan never counts
 *   as a plan, never creates a change and never bounds a transition interval.
 * - **No inferred upgrade time.** A transition is reported as the interval
 *   between the last observation of the old plan and the first of the new one;
 *   nothing inside that interval is picked as "the" moment.
 * - **Observational only.** Plan evidence is not an entitlement and does not
 *   estimate demand or capacity (that is mt#5586).
 */

export const PLAN_TYPES = [
  "free",
  "go",
  "plus",
  "pro",
  "prolite",
  "team",
  "business",
  "enterprise",
  "edu",
] as const;

export type PlanType = (typeof PLAN_TYPES)[number];

/** The plan named by `value`, or null when it is absent, malformed or not allowlisted. */
export function parsePlanType(value: unknown): PlanType | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return (PLAN_TYPES as readonly string[]).includes(normalized) ? (normalized as PlanType) : null;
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

export interface PlanSegment<T> {
  /** The known plan of the segment, or null when no item in it carried one. */
  readonly plan: PlanType | null;
  readonly items: readonly T[];
}

/**
 * Splits chronologically ordered items wherever two known plans differ. Unknown
 * items never split a segment and join the one in progress, so flapping
 * evidence cannot fragment a series; leading unknown items join the first
 * known plan's segment, as nothing says they belong elsewhere.
 */
export function segmentByPlan<T>(
  items: readonly T[],
  planOf: (item: T) => PlanType | null
): readonly PlanSegment<T>[] {
  const segments: { plan: PlanType | null; items: T[] }[] = [];
  for (const item of items) {
    const plan = planOf(item);
    const current = segments[segments.length - 1];
    if (current === undefined || plansConflict(current.plan, plan)) {
      segments.push({ plan, items: [item] });
      continue;
    }
    current.items.push(item);
    current.plan ??= plan;
  }
  return segments;
}
