/**
 * Notices a used reset in stored weekly readings (mt#6106).
 *
 * Within one week a used percent only grows. When it falls and the renewal time is unchanged, a
 * reset was probably used. This compares each reading with the next one and reports such falls,
 * with the shared points that should have come back beside those that did. Pure, and only a report:
 * it changes no recorded count and no balance.
 *
 * - **A fall with a new renewal time is the weekly renewal** and is reported as nothing.
 * - **Only readings since a grant's confirmation count against it**, both sides of the fall
 *   included: a confirmation states what was left at that time. Confirming again starts over.
 * - **The two weeks are read together.** A reading without both, or without their renewal time, is
 *   skipped, so the fall shows up at the next complete one.
 */
import type { GrantView } from "./promotions";

export const WEEK_MINUTES = 10_080;
export const FABLE_SCOPE = "model:fable";
export const SHARED_SCOPE = "all";
/** Renewal times reported for one week differ by less than this. */
export const SAME_RENEWAL_MS = 60_000;
/** A smaller fall is taken for a correction of the meter. Chosen, not measured. */
const LEAST_FALL = 5;

export type ResetKind = "fable" | "whole-week";

/** A grant that counts for the reset strategy: its current version was confirmed as shown. */
export type CountingGrant = GrantView & { readonly confirmedShownAt: number };

export interface WeekReading {
  readonly scope: string;
  readonly durationMinutes: number;
  readonly usedPercent: number | null;
  readonly resetAt: number | null;
  readonly observedAt: number | null;
}

export interface ResetUse {
  /** The recorded grant it is counted against. */
  readonly id: string;
  /** When the lower reading was taken; the use itself lies between it and the reading before. */
  readonly seenAt: number;
  readonly fablePercent: { readonly before: number; readonly after: number };
  readonly sharedPercent: { readonly before: number; readonly after: number };
  /** By the offer's stated terms; null when Fable's share of the shared week is unknown. */
  readonly expectedPointsBack: number | null;
  /** What the shared week really fell by. New work in between makes it smaller. */
  readonly observedPointsBack: number;
}

/** Points and percentages are reported to one decimal. */
export const show = (n: number): number => Math.round(n * 10) / 10;

/** Which of the two weeks a grant clears; null when it clears neither or does not say. */
export function kindOf(g: GrantView): ResetKind | null {
  if (g.resetScope?.includes(SHARED_SCOPE)) return "whole-week";
  return g.resetScope?.includes(FABLE_SCOPE) ? "fable" : null;
}

/** Shared points a reset gives back by its terms; null when Fable's share is unknown. */
export function expectedBack(
  kind: ResetKind,
  used: { readonly shared: number; readonly fable: number },
  share: number | null
): number | null {
  if (kind === "whole-week") return used.shared;
  return share === null ? null : Math.min(used.fable * share, used.shared);
}

/** How many of its resets the strategy may count on. No count recorded means at least one. */
const countOf = (g: GrantView): number => g.count ?? 1;

/** The grants with a reset left after the uses seen. */
export function unusedGrants(
  grants: readonly CountingGrant[],
  uses: readonly ResetUse[]
): CountingGrant[] {
  return grants.filter((g) => uses.filter((u) => u.id === g.id).length < countOf(g));
}

interface Weeks {
  readonly at: number;
  readonly renewsAt: number;
  readonly shared: number;
  readonly fable: number;
}

/** The readings that hold both weeks of one renewal, oldest first. */
function completeReadings(readings: readonly WeekReading[], now: number): Weeks[] {
  type Side = { readonly used: number; readonly resetAt: number };
  const byInstant = new Map<number, { shared?: Side; fable?: Side }>();
  for (const { scope, durationMinutes, usedPercent, resetAt, observedAt } of readings) {
    if (durationMinutes !== WEEK_MINUTES || usedPercent === null || resetAt === null) continue;
    if (observedAt === null || observedAt > now) continue;
    const side = { used: usedPercent, resetAt };
    const both = byInstant.get(observedAt) ?? {};
    if (scope === SHARED_SCOPE) byInstant.set(observedAt, { ...both, shared: side });
    if (scope === FABLE_SCOPE) byInstant.set(observedAt, { ...both, fable: side });
  }
  const out: Weeks[] = [];
  for (const [at, { shared, fable }] of byInstant) {
    if (shared === undefined || fable === undefined) continue;
    if (Math.abs(shared.resetAt - fable.resetAt) > SAME_RENEWAL_MS) continue;
    out.push({ at, renewsAt: shared.resetAt, shared: shared.used, fable: fable.used });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Whether a reset of either kind explains the step from one reading to the next. */
function fell(a: Weeks, b: Weeks): boolean {
  if (Math.abs(a.renewsAt - b.renewsAt) > SAME_RENEWAL_MS) return false;
  if (a.fable - b.fable >= LEAST_FALL) return true;
  // Either reset clears Fable. When it had hardly been used, only the shared week shows a fall.
  return b.fable < LEAST_FALL && a.shared - b.shared >= LEAST_FALL;
}

/** Which reset a fall looks like, by where the shared week ended; null when it fits both. */
function lookOf(a: Weeks, b: Weeks, share: number | null): ResetKind | null {
  if (a.fable < LEAST_FALL) return "whole-week";
  const back = expectedBack("fable", a, share);
  if (back === null) return null;
  const leftByFableReset = a.shared - back;
  if (leftByFableReset < LEAST_FALL) return null;
  return b.shared < leftByFableReset / 2 ? "whole-week" : "fable";
}

export interface ResetUsesInput {
  readonly now: number;
  /** The grants that count, the one to use first in front. */
  readonly counting: readonly CountingGrant[];
  /** Every recorded grant, whatever its status. */
  readonly recorded: readonly GrantView[];
  /** Weekly readings since the earliest confirmation, in any order. */
  readonly readings: readonly WeekReading[];
  /** Shared points one Fable point uses, from a Fable reading. */
  readonly share: number | null;
}

/** The probable uses since each grant's confirmation, oldest first. */
export function resetUsesSeen(input: ResetUsesInput): ResetUse[] {
  const { counting, recorded, share } = input;
  const uses: ResetUse[] = [];
  const steps = completeReadings(input.readings, input.now);
  steps.forEach((b, i) => {
    const a = steps[i - 1];
    if (a === undefined || !fell(a, b)) return;
    const open = counting.filter((g) => g.confirmedShownAt <= a.at);
    const look = lookOf(a, b, share);
    // A fall that fits both kinds is taken as recorded once any grant was confirmed after it.
    if (look === null && open.length < counting.length) return;
    // It counts against another kind only when no reset of its own kind was ever recorded.
    const fits = (g: GrantView) =>
      look === null || kindOf(g) === look || !recorded.some((r) => kindOf(r) === look);
    const candidates = open.filter(fits);
    const grant = unusedGrants(candidates, uses)[0] ?? candidates[0];
    const kind = grant === undefined ? null : kindOf(grant);
    if (grant === undefined || kind === null) return;
    const expected = expectedBack(kind, a, share);
    uses.push({
      id: grant.id,
      seenAt: b.at,
      fablePercent: { before: a.fable, after: b.fable },
      sharedPercent: { before: a.shared, after: b.shared },
      expectedPointsBack: expected === null ? null : show(expected),
      observedPointsBack: show(a.shared - b.shared),
    });
  });
  return uses;
}
