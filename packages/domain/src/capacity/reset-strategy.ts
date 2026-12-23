/**
 * The Fable reset strategy (mt#5589): while a Fable reset is recorded and unused, hard work goes to
 * Fable, because using the reset gives back the shared weekly points that Fable used.
 *
 * `resetStrategy` turns the recorded grants and the two weekly readings into what to do now:
 * prefer Fable, use a reset, or keep it because the week renews first. Pure and advisory: it reads
 * no clock, store or provider, uses no reset, and changes no balance or fit. A refund is never
 * counted as room.
 *
 * - **A reset is only ever recorded, never inferred** from a renewal, a notice or a falling meter.
 * - **Only a Fable reset backs Fable.** A whole-week reset gives back the work of every model alike,
 *   so it is named for use but does not move hard work.
 * - **A confirmation outlives the weekly renewal here**, unlike `usable` in `promotions.ts`: unused
 *   resets are kept across it, so the operator is not asked again each week. The text always says
 *   when the reset was last confirmed.
 * - **What comes back is an expectation.** The share is read from the Fable reading, but that the
 *   provider refunds it is the offer's stated term, not something Conductor has measured.
 */
import { localTime, type GrantView } from "./promotions";
import { ASSESSMENT_HORIZON_MS } from "./provider-assessment";
import { span, type Recommendation, type RecommendationResult } from "./recommendation";

/** The operator's rule: at this use of either week a reset is worth naming. */
export const RESET_AT_PERCENT = 95;
const FULL_PERCENT = 100;
const WEEK_MINUTES = 10_080;
const HOUR_MS = 3_600_000;
/** Both weekly renewals come from one answer; anything further apart is not the same week. */
const SAME_RENEWAL_MS = 60_000;
/** Below this many shared points a reset is not worth calling a refund. */
const LEAST_REFUND = 1;

const FABLE = "fable";
const FABLE_SCOPE = "model:fable";
const SHARED_SCOPE = "all";
const weekKey = (scope: string) => `${scope}/${WEEK_MINUTES}`;

/** Short on purpose: a delegation offer cuts the summary it ends at 240 characters. */
export const RESET_BACKED_SENTENCE =
  "Fable leads: a recorded Fable reset gives back the shared points it uses.";
const OWNER_ONLY =
  "Only the account owner can use it, in Claude under Settings, Usage; it cannot be undone.";
const RECORD_DOC = "docs/conductor-promotions.md";

export type ResetStrategyState =
  | "prefer-fable"
  | "whole-week-reset-only"
  | "use-reset-now"
  | "shared-week-nearly-full"
  | "renewal-comes-first"
  | "no-reset-recorded";

export interface ResetStrategy {
  readonly state: ResetStrategyState;
  readonly text: string;
  /** Models to rank first for hard work: Fable while a Fable reset counts, else none. */
  readonly backs: readonly string[];
  /** The reset to use first: the one that expires first. */
  readonly reset: {
    readonly id: string;
    readonly clears: "fable" | "whole-week";
    readonly count: number | null;
    readonly expiresAt: number;
    readonly confirmedAt: number;
  } | null;
  /** Shared points that reset would give back now; null = unknown. */
  readonly sharedPointsBack: number | null;
  /** What the shared week would then read; null = unknown. */
  readonly sharedPercentAfter: number | null;
  /**
   * Set when the shared week fills before Fable reaches the point where a reset is due. The points
   * back are those of a Fable reset.
   */
  readonly ceiling: {
    readonly fablePointsLeft: number;
    readonly fableStopsAtPercent: number;
    readonly sharedPointsBackThen: number;
  } | null;
}

export interface StrategyReading {
  readonly scope: string;
  readonly durationMinutes: number;
  readonly usedPercent: number | null;
  readonly share: number | null;
  readonly resetAt: number | null;
  readonly observedAt: number | null;
}

export interface ResetStrategyInput {
  readonly now: number;
  /** The Claude account's evaluated grants. An unreadable history is not an empty one: skip it. */
  readonly grants: readonly GrantView[];
  readonly readings: readonly StrategyReading[];
  /** Recent points per hour, keyed `<scope>/<durationMinutes>`; absent = unknown. */
  readonly pacePerHour?: Readonly<Record<string, number>>;
  /** The caller marked the work as hard. */
  readonly hard: boolean;
}

type CountingGrant = GrantView & { readonly confirmedShownAt: number };

const clearsWholeWeek = (g: GrantView): boolean => g.resetScope?.includes(SHARED_SCOPE) === true;

function counts(g: GrantView): g is CountingGrant {
  return (
    g.status === "active" &&
    g.confirmedShownAt !== null &&
    (clearsWholeWeek(g) || g.resetScope?.includes(FABLE_SCOPE) === true) &&
    (g.models === null || g.models.includes(FABLE))
  );
}

/** The grants this strategy may name, the one to use first in front. */
function countingGrants(grants: readonly GrantView[]): CountingGrant[] {
  return grants
    .filter(counts)
    .sort(
      (a, b) =>
        a.expiresAt - b.expiresAt ||
        Number(clearsWholeWeek(a)) - Number(clearsWholeWeek(b)) ||
        (a.id < b.id ? -1 : 1)
    );
}

interface Week {
  readonly used: number;
  readonly perHour: number | null;
}

interface Weeks {
  readonly shared: Week;
  readonly fable: Week & { readonly share: number | null };
  readonly renewsAt: number;
  readonly readAt: number;
}

/** Both weekly readings of one current week, or null when they cannot be compared. */
function weeksOf({ now, readings, pacePerHour }: ResetStrategyInput): Weeks | null {
  const newest = (scope: string) => {
    const [reading] = readings
      .filter((r) => r.scope === scope && r.durationMinutes === WEEK_MINUTES)
      .sort((a, b) => (b.observedAt ?? 0) - (a.observedAt ?? 0));
    if (reading === undefined) return null;
    const { usedPercent, resetAt, observedAt, share } = reading;
    if (usedPercent === null || resetAt === null || observedAt === null) return null;
    // A week that has renewed, or a reading from the future, says nothing about now.
    if (resetAt <= now || observedAt > now) return null;
    return {
      used: usedPercent,
      perHour: pacePerHour?.[weekKey(scope)] ?? null,
      resetAt,
      observedAt,
      share,
    };
  };
  const shared = newest(SHARED_SCOPE);
  const fable = newest(FABLE_SCOPE);
  if (shared === null || fable === null) return null;
  if (Math.abs(shared.resetAt - fable.resetAt) > SAME_RENEWAL_MS) return null;
  return {
    shared,
    fable,
    renewsAt: Math.min(shared.resetAt, fable.resetAt),
    readAt: Math.min(shared.observedAt, fable.observedAt),
  };
}

const show = (n: number): number => Math.round(n * 10) / 10;

function pointsBack(grant: GrantView, { shared, fable }: Weeks): number | null {
  if (clearsWholeWeek(grant)) return shared.used;
  return fable.share === null ? null : Math.min(fable.used * fable.share, shared.used);
}

/** How far Fable can still climb when the shared week, which it also draws on, fills first. */
function ceilingOf({ shared, fable }: Weeks): ResetStrategy["ceiling"] {
  if (fable.share === null) return null;
  const left = (FULL_PERCENT - shared.used) / fable.share;
  const stopsAt = fable.used + left;
  if (stopsAt >= RESET_AT_PERCENT) return null;
  return {
    fablePointsLeft: show(left),
    fableStopsAtPercent: show(stopsAt),
    sharedPointsBackThen: show(stopsAt * fable.share),
  };
}

/**
 * Whether to keep the reset because the week renews before this allowance runs out. Unknown pace
 * never says so, and neither does a reset that is lost before the renewal.
 */
function renewalComesFirst(week: Week, weeks: Weeks, grant: GrantView, now: number): boolean {
  if (week.perHour === null || grant.expiresAt <= weeks.renewsAt) return false;
  return week.perHour * ((weeks.renewsAt - now) / HOUR_MS) < FULL_PERCENT - week.used;
}

type DueState = "use-reset-now" | "shared-week-nearly-full" | "renewal-comes-first";

/** What the two weeks ask for, or null while neither is nearly used up or they are unknown. */
function dueStateOf(weeks: Weeks | null, grant: GrantView, now: number): DueState | null {
  if (weeks === null) return null;
  const due = (week: Week) => week.used >= RESET_AT_PERCENT;
  const { shared, fable } = weeks;
  if (due(fable) && !renewalComesFirst(fable, weeks, grant, now)) return "use-reset-now";
  if (due(shared) && !renewalComesFirst(shared, weeks, grant, now)) {
    return "shared-week-nearly-full";
  }
  return due(fable) || due(shared) ? "renewal-comes-first" : null;
}

const nameOf = (g: GrantView): string => (clearsWholeWeek(g) ? "whole-week reset" : "Fable reset");

function factsOf(g: CountingGrant): string {
  const [confirmedOn] = localTime(g.confirmedShownAt, g.timezone).split(" ");
  return [
    ...(g.count === null ? [] : [String(g.count)]),
    `use by ${g.expiresAtLocal}`,
    `last confirmed ${confirmedOn}`,
  ].join(", ");
}

/** Says how old the readings are once they are past the horizon a recommendation accepts. */
function ageNote(weeks: Weeks, now: number): string | null {
  const age = now - weeks.readAt;
  return age < ASSESSMENT_HORIZON_MS ? null : `This reading is ${span(age)} old`;
}

const soFar = (back: number | null): string =>
  back === null ? "amount unknown" : `${show(back)} so far`;

/** The whole-week reset beside or instead of a Fable reset, and why it comes first. */
function wholeWeekText(grant: CountingGrant, weeks: Weeks | null, order: string): string {
  const back = weeks === null ? null : pointsBack(grant, weeks);
  return (
    `A whole-week reset is recorded (${factsOf(grant)}). It gives back all shared points used, ` +
    `${soFar(back)}. ${order} Unused after ${grant.expiresAtLocal} it is lost.`
  );
}

function preferFableText(
  fable: CountingGrant,
  weeks: Weeks | null,
  ceiling: ResetStrategy["ceiling"]
): string {
  const back = weeks === null ? null : pointsBack(fable, weeks);
  return [
    `A Fable reset is recorded (${factsOf(fable)}).`,
    "Give hard work to Fable instead of Opus: a reset gives back the shared points Fable uses, " +
      `${soFar(back)}.`,
    "Routine work stays on Sonnet.",
    ...(ceiling === null
      ? []
      : [
          `The shared week allows about ${ceiling.fablePointsLeft} more Fable points, so Fable ` +
            `stops near ${ceiling.fableStopsAtPercent}%.`,
          `A Fable reset then gives back about ${ceiling.sharedPointsBackThen} shared points.`,
        ]),
  ].join(" ");
}

function refundText(name: string, back: number | null): string {
  if (back === null) return `A ${name} gives back the shared points Fable used, amount unknown.`;
  if (back < LEAST_REFUND) {
    return `A ${name} gives back almost nothing now (${show(back)} shared points).`;
  }
  return `A ${name} gives back about ${show(back)} shared points now.`;
}

/** The two states that name a reset for use now. */
function dueText(
  state: "use-reset-now" | "shared-week-nearly-full",
  grant: CountingGrant,
  weeks: Weeks,
  back: number | null,
  order: string,
  now: number
): string {
  const name = nameOf(grant);
  const whole = clearsWholeWeek(grant);
  const amount =
    back === null ? "gives back an unknown number of" : `gives back about ${show(back)}`;
  const age = ageNote(weeks, now);
  return [
    ...(state === "use-reset-now"
      ? [
          `Fable is at ${show(weeks.fable.used)}%.`,
          `Time to use the ${name}: it sets Fable${whole ? " and the shared week" : ""} to 0 and ` +
            `${amount} shared points.`,
        ]
      : [`The shared week is at ${show(weeks.shared.used)}%.`, refundText(name, back)]),
    OWNER_ONLY,
    `The week renews ${localTime(weeks.renewsAt, grant.timezone)}; the reset is lost if unused ` +
      `after ${grant.expiresAtLocal}.`,
    ...(whole ? [order] : []),
    ...(age === null ? [] : [`${age}: take a new one before the reset is used.`]),
    `Afterwards record the use (${RECORD_DOC}) and take a new reading.`,
  ].join(" ");
}

/** While neither week is nearly used up: what the recorded resets mean for hard work. */
function undueText(
  first: CountingGrant,
  fable: CountingGrant | undefined,
  weeks: Weeks | null,
  ceiling: ResetStrategy["ceiling"],
  order: string,
  now: number
): string {
  const age = weeks === null ? null : ageNote(weeks, now);
  return [
    ...(fable === undefined ? [] : [preferFableText(fable, weeks, ceiling)]),
    ...(clearsWholeWeek(first) ? [wholeWeekText(first, weeks, order)] : []),
    ...(fable === undefined
      ? ["It gives back the work of every model alike, so hard work is ranked as usual."]
      : []),
    ...(age === null ? [] : [`${age}.`]),
  ].join(" ");
}

function renewalText(grant: CountingGrant, weeks: Weeks, now: number): string {
  const { shared, fable, renewsAt } = weeks;
  const age = ageNote(weeks, now);
  const due =
    fable.used >= RESET_AT_PERCENT
      ? `Fable is at ${show(fable.used)}%`
      : `The shared week is at ${show(shared.used)}%`;
  return (
    `${due}, but the week renews in ${span(renewsAt - now)}, before the rest is used at the ` +
    `recent pace. Keep the ${nameOf(grant)} (${factsOf(grant)}).${age === null ? "" : ` ${age}.`}`
  );
}

/** Null when there is nothing to say: no reset counts and the work was not marked hard. */
export function resetStrategy(input: ResetStrategyInput): ResetStrategy | null {
  const { now } = input;
  const grants = countingGrants(input.grants);
  const [grant] = grants;
  if (grant === undefined) {
    if (!input.hard) return null;
    return {
      state: "no-reset-recorded",
      text:
        "No confirmed Fable reset is recorded, so hard work is ranked as usual. If one exists, " +
        `record and confirm it: ${RECORD_DOC}.`,
      backs: [],
      reset: null,
      sharedPointsBack: null,
      sharedPercentAfter: null,
      ceiling: null,
    };
  }
  const fable = grants.find((g) => !clearsWholeWeek(g));
  const weeks = weeksOf(input);
  const back = weeks === null ? null : pointsBack(grant, weeks);
  const due = dueStateOf(weeks, grant, now);
  const ceiling = weeks === null || due !== null || fable === undefined ? null : ceilingOf(weeks);
  const order =
    fable === undefined
      ? "It clears Fable as well."
      : "It expires before any Fable reset and clears Fable as well, so use it first.";
  return {
    state: due ?? (fable === undefined ? "whole-week-reset-only" : "prefer-fable"),
    text:
      weeks === null || due === null
        ? undueText(grant, fable, weeks, ceiling, order, now)
        : due === "renewal-comes-first"
          ? renewalText(grant, weeks, now)
          : dueText(due, grant, weeks, back, order, now),
    backs: fable === undefined ? [] : [FABLE],
    reset: {
      id: grant.id,
      clears: clearsWholeWeek(grant) ? "whole-week" : "fable",
      count: grant.count,
      expiresAt: grant.expiresAt,
      confirmedAt: grant.confirmedShownAt,
    },
    sharedPointsBack: back === null ? null : show(back),
    sharedPercentAfter: weeks === null || back === null ? null : show(weeks.shared.used - back),
    ceiling,
  };
}

/**
 * Says in the summary why Fable leads, when a recorded reset is what put it there: `usual` is the
 * same request ranked without the reset.
 */
export function explainResetBacked(r: Recommendation, usual: RecommendationResult): Recommendation {
  const [top] = r.options;
  const before = usual.kind === "recommendation" ? usual.options[0] : undefined;
  if (r.decision.kind !== "assign" || top?.resetBacked !== true || before === undefined) return r;
  if (before.account === top.account && before.model === top.model) return r;
  return { ...r, summary: `${r.summary} ${RESET_BACKED_SENTENCE}` };
}
