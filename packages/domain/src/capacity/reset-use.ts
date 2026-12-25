/**
 * Notices a used reset in stored weekly readings (mt#6106).
 *
 * Within one week a used percent only grows. When it falls before the week renews, a reset was
 * probably used. This compares each reading with the next one and reports such falls, with the
 * shared points that should have come back beside those that did. Pure, and only a report: it
 * changes no recorded count and no balance.
 *
 * - **The clock tells a renewal, not the renewal time shown.** A fall is the weekly renewal once the
 *   earlier reading's renewal time has passed, even if the later reading still shows the old one. A
 *   new renewal time before that proves nothing: a reset may move it.
 * - **A fall is charged only to a grant of its own kind.** With none recorded it is still reported,
 *   charged to nothing, so no unused reset stops counting.
 * - **Only readings since a grant's confirmation count against it**, both sides of the fall
 *   included: a confirmation states what was left at that time. Confirming again starts over.
 * - **Both weeks are needed.** A reading without one of them, or without its renewal time, is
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
  /** The recorded grant it is counted against; null when no reset of its kind was recorded. */
  readonly id: string | null;
  readonly kind: ResetKind;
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

interface Side {
  readonly used: number;
  readonly renewsAt: number;
}

interface Weeks {
  readonly at: number;
  readonly shared: Side;
  readonly fable: Side;
}

/** The readings that hold both weeks, oldest first. */
function completeReadings(readings: readonly WeekReading[], now: number): Weeks[] {
  const byInstant = new Map<number, { shared?: Side; fable?: Side }>();
  for (const { scope, durationMinutes, usedPercent, resetAt, observedAt } of readings) {
    if (durationMinutes !== WEEK_MINUTES || usedPercent === null || resetAt === null) continue;
    if (observedAt === null || observedAt > now) continue;
    const side = { used: usedPercent, renewsAt: resetAt };
    const both = byInstant.get(observedAt) ?? {};
    if (scope === SHARED_SCOPE) byInstant.set(observedAt, { ...both, shared: side });
    if (scope === FABLE_SCOPE) byInstant.set(observedAt, { ...both, fable: side });
  }
  const out: Weeks[] = [];
  for (const [at, { shared, fable }] of byInstant) {
    if (shared !== undefined && fable !== undefined) out.push({ at, shared, fable });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Both weekly levels of one answer, and when its week renews. */
export interface WeekLevels {
  readonly at: number;
  readonly renewsAt: number;
  readonly shared: number;
  readonly fable: number;
}

/**
 * Whether a reset of either kind explains the step from one answer to the next. The one rule for
 * "a week fell before it renewed": the use report here and the notices both ask it.
 *
 * The least fall of 5 points is ten times the largest correction of the meter ever stored (0.5) and
 * a twentieth of the only real fall stored (99.4). That rests on three days of readings and one
 * event.
 */
export function weekFell(a: WeekLevels, b: WeekLevels): boolean {
  if (b.at <= a.at || b.at >= a.renewsAt - SAME_RENEWAL_MS) return false;
  if (a.fable - b.fable >= LEAST_FALL) return true;
  // Either reset clears Fable. When it had hardly been used, only the shared week shows a fall.
  return b.fable < LEAST_FALL && a.shared - b.shared >= LEAST_FALL;
}

const levelsOf = ({ at, shared, fable }: Weeks): WeekLevels => ({
  at,
  renewsAt: Math.min(shared.renewsAt, fable.renewsAt),
  shared: shared.used,
  fable: fable.used,
});

const fell = (a: Weeks, b: Weeks): boolean => weekFell(levelsOf(a), levelsOf(b));

const backFrom = ({ shared, fable }: Weeks, kind: ResetKind, share: number | null) =>
  expectedBack(kind, { shared: shared.used, fable: fable.used }, share);

/** Which reset a fall looks like, by where the shared week ended; null when it fits both. */
function lookOf(a: Weeks, b: Weeks, share: number | null): ResetKind | null {
  if (a.fable.used < LEAST_FALL) return "whole-week";
  const back = backFrom(a, "fable", share);
  if (back === null) return null;
  const leftByFableReset = a.shared.used - back;
  if (leftByFableReset < LEAST_FALL) return null;
  return b.shared.used < leftByFableReset / 2 ? "whole-week" : "fable";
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
  /**
   * Only falls whose earlier reading was taken before this time are reported; absent = all. For a
   * grant that has run out since: a fall after its expiry cannot be its use.
   */
  readonly fallBefore?: number;
}

/** The probable uses since each grant's confirmation, oldest first. */
export function resetUsesSeen(input: ResetUsesInput): ResetUse[] {
  const { counting, recorded, share, fallBefore = Infinity } = input;
  const uses: ResetUse[] = [];
  const steps = completeReadings(input.readings, input.now);
  steps.forEach((b, i) => {
    const a = steps[i - 1];
    if (a === undefined || a.at >= fallBefore || !fell(a, b)) return;
    const look = lookOf(a, b, share);
    const confirmedSince = counting.filter((g) => g.confirmedShownAt > a.at);
    // Recording a use makes a new version. One confirmed after a fall that fits both kinds is
    // taken to be about that fall; a first version or a mere confirmation is not.
    if (look === null && confirmedSince.some((g) => g.version > 1)) return;
    const candidates = counting.filter(
      (g) => g.confirmedShownAt <= a.at && (look === null || kindOf(g) === look)
    );
    const grant = unusedGrants(candidates, uses)[0] ?? candidates[0];
    const kind = look ?? (grant === undefined ? null : kindOf(grant));
    if (kind === null) return;
    if (grant === undefined) {
      // A reset of this kind that was recorded, but is not open, was withdrawn or confirmed since.
      const known = recorded.some((r) => kindOf(r) === kind && a.at < r.expiresAt);
      if (known || confirmedSince.length > 0) return;
    }
    const expected = backFrom(a, kind, share);
    uses.push({
      id: grant?.id ?? null,
      kind,
      seenAt: b.at,
      fablePercent: { before: a.fable.used, after: b.fable.used },
      sharedPercent: { before: a.shared.used, after: b.shared.used },
      expectedPointsBack: expected === null ? null : show(expected),
      observedPointsBack: show(a.shared.used - b.shared.used),
    });
  });
  return uses;
}

/** A recorded reset by its own terms, whatever became of its record since. */
export interface ResetRecord {
  readonly id: string;
  readonly kind: ResetKind;
  /** The earliest instant any version of its record says the reset existed. */
  readonly since: number;
  readonly expiresAt: number;
  /** When its record was withdrawn; null while it stands. */
  readonly withdrawnAt: number | null;
}

/** A fall of the week before its renewal, as the readings show it, whatever is recorded. */
export interface WeekFall extends Omit<ResetUse, "kind"> {
  /** Where the shared week ended tells it, else the record does; null when neither does. */
  readonly kind: ResetKind | null;
}

export interface WeekFallsInput {
  readonly now: number;
  /** Every recorded reset, whatever its status, the one to charge first in front. */
  readonly recorded: readonly ResetRecord[];
  /** Weekly readings, in any order. */
  readonly readings: readonly WeekReading[];
  /** Shared points one Fable point uses, from a Fable reading. */
  readonly share: number | null;
}

/**
 * Every fall before a renewal in these readings, oldest first: the history the pace read shows.
 *
 * `resetUsesSeen` answers what `capacity recommend` asks, which uses are still to be recorded, so
 * it leaves out a fall once its reset was confirmed again, withdrawn or never counted. This one
 * leaves out nothing (mt#6392). A fall is charged to a recorded reset of its kind that existed by
 * then, had not run out and had not been withdrawn before it, whatever the record's status is
 * now; `id` is null when there is none.
 */
export function weekFallsSeen(input: WeekFallsInput): WeekFall[] {
  const { recorded, share } = input;
  const steps = completeReadings(input.readings, input.now);
  return steps.flatMap((b, i): WeekFall[] => {
    const a = steps[i - 1];
    if (a === undefined || !fell(a, b)) return [];
    const look = lookOf(a, b, share);
    const record = recorded.find(
      (r) =>
        (look === null || r.kind === look) &&
        r.since < b.at &&
        a.at < r.expiresAt &&
        (r.withdrawnAt === null || a.at < r.withdrawnAt)
    );
    const kind = look ?? record?.kind ?? null;
    const expected = kind === null ? null : backFrom(a, kind, share);
    return [
      {
        id: record?.id ?? null,
        kind,
        seenAt: b.at,
        fablePercent: { before: a.fable.used, after: b.fable.used },
        sharedPercent: { before: a.shared.used, after: b.shared.used },
        expectedPointsBack: expected === null ? null : show(expected),
        observedPointsBack: show(a.shared.used - b.shared.used),
      },
    ];
  });
}
