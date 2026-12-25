/**
 * The Fable reset strategy (mt#5589): while a Fable reset is recorded and unused, hard work goes to
 * Fable, because using the reset gives back the shared weekly points that Fable used.
 * Routine work also needs readable reset-use history and room for hard work in both weeks.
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
 * - **A use seen in stored readings is reported, not recorded** (`reset-use.ts`). A grant whose
 *   whole count looks used stops counting until it is recorded or confirmed again.
 */
import { localTime, type GrantView } from "./promotions";
import { ASSESSMENT_HORIZON_MS } from "./provider-assessment";
import { NEARLY_FULL_ROOM_POINTS } from "./planning-balance";
import {
  buildRecommendation,
  span,
  type Recommendation,
  type RecommendationRequest,
  type RecommendationResult,
} from "./recommendation";
import {
  FABLE_SCOPE,
  SAME_RENEWAL_MS,
  SHARED_SCOPE,
  WEEK_MINUTES,
  expectedBack,
  kindOf,
  resetUsesSeen,
  show,
  unusedGrants,
  type CountingGrant,
  type ResetKind,
  type ResetUse,
  type WeekReading,
} from "./reset-use";

/** The operator's rule: at this use of either week a reset is worth naming. */
export const RESET_AT_PERCENT = 95;
const FULL_PERCENT = 100;
const HOUR_MS = 3_600_000;
/** Below this many shared points a reset is not worth calling a refund. */
const LEAST_REFUND = 1;

// One ordinary half hour of use, plus another held for hard work.
const ROUTINE_FABLE_POINTS = 2 * NEARLY_FULL_ROOM_POINTS;
const FABLE = "fable";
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
  | "reset-looks-used"
  | "no-reset-recorded";

export interface ResetStrategy {
  readonly state: ResetStrategyState;
  readonly text: string;
  /** A Fable reset backs hard work and, with room in both weeks, routine work. */
  readonly backs: readonly string[];
  /** The reset to use first: the one that expires first. */
  readonly reset: {
    readonly id: string;
    readonly clears: ResetKind;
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
  /** Probable uses since the last confirmation, oldest first; null = the readings are unknown. */
  readonly uses: readonly ResetUse[] | null;
}

export interface StrategyReading extends WeekReading {
  readonly share: number | null;
}

export interface ResetStrategyInput {
  readonly now: number;
  /** The Claude account's evaluated grants. An unreadable history is not an empty one: skip it. */
  readonly grants: readonly GrantView[];
  readonly readings: readonly StrategyReading[];
  /** Stored weekly readings from `countingSince` until now; null or absent = unknown. */
  readonly history?: readonly WeekReading[] | null;
  /** Recent points per hour, keyed `<scope>/<durationMinutes>`; absent = unknown. */
  readonly pacePerHour?: Readonly<Record<string, number>>;
  /** The caller marked the work as hard. */
  readonly hard: boolean;
}

const clearsWholeWeek = (g: GrantView): boolean => kindOf(g) === "whole-week";

function counts(g: GrantView): g is CountingGrant {
  return (
    g.status === "active" &&
    g.confirmedShownAt !== null &&
    kindOf(g) !== null &&
    (g.models === null || g.models.includes(FABLE))
  );
}

/** The grants this strategy may name, the one to use first in front. */
export function countingGrants(grants: readonly GrantView[]): CountingGrant[] {
  return grants
    .filter(counts)
    .sort(
      (a, b) =>
        a.expiresAt - b.expiresAt ||
        Number(clearsWholeWeek(a)) - Number(clearsWholeWeek(b)) ||
        (a.id < b.id ? -1 : 1)
    );
}

/** The earliest confirmation of a grant that counts: where to look for uses from. Null = none. */
export function countingSince(grants: readonly GrantView[]): number | null {
  const confirmed = grants.filter(counts).map((g) => g.confirmedShownAt);
  return confirmed.length === 0 ? null : Math.min(...confirmed);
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
function weeksOf({ now, readings, pacePerHour }: Omit<ResetStrategyInput, "hard">): Weeks | null {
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
      share: share !== null && share > 0 && share <= 1 ? share : null,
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

const pointsBack = (grant: GrantView, { shared, fable }: Weeks): number | null =>
  expectedBack(kindOf(grant) ?? "fable", { shared: shared.used, fable: fable.used }, fable.share);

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
    "For routine work without an estimate, consider Fable only if weekly history is available " +
      `and both weeks cover ${ROUTINE_FABLE_POINTS} Fable points, ` +
      `including ${NEARLY_FULL_ROOM_POINTS} for hard work.`,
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

/** What the newest of these falls showed, and what to do about the record. */
function usedText(
  uses: readonly ResetUse[],
  head: { readonly one: string; readonly many: string },
  timezone: string,
  todo: string
): string[] {
  const last = uses.at(-1);
  if (last === undefined) return [];
  const { fablePercent, sharedPercent, expectedPointsBack: expected } = last;
  return [
    `${uses.length === 1 ? head.one : `${uses.length} ${head.many}, the last one`}: Fable went ` +
      `from ${show(fablePercent.before)}% to ${show(fablePercent.after)}% and the shared week ` +
      `from ${show(sharedPercent.before)}% to ${show(sharedPercent.after)}% before the weekly ` +
      `renewal, seen ${localTime(last.seenAt, timezone)}.`,
    `Expected ${expected === null ? "an unknown number of" : `about ${expected}`} shared ` +
      `points back, observed ${last.observedPointsBack}.`,
    todo,
  ];
}

/** The falls charged to a recorded grant, one text per grant, then those that match none. */
function usedTexts(counting: readonly CountingGrant[], uses: readonly ResetUse[]): string[] {
  const charged = counting.flatMap((g) => {
    const name = nameOf(g);
    return usedText(
      uses.filter((u) => u.id === g.id),
      { one: `A ${name} looks used`, many: `${name}s look used` },
      g.timezone,
      `${g.count === null ? "The record is unchanged" : `The record still says ${g.count}`}: ` +
        `record the use (${RECORD_DOC}), or confirm it again if no reset was used.`
    );
  });
  const unmatched = usedText(
    uses.filter((u) => u.id === null),
    {
      one: "A reset looks used that does not match a recorded one",
      many: "resets look used that do not match a recorded one",
    },
    counting[0]?.timezone ?? "UTC",
    `Record it if it was one of the recorded resets (${RECORD_DOC}), or confirm them again if not.`
  );
  return [...charged, ...unmatched];
}

const NO_ADVICE = {
  backs: [],
  reset: null,
  sharedPointsBack: null,
  sharedPercentAfter: null,
  ceiling: null,
} as const;

/** Null when there is nothing to say: no reset counts and the work was not marked hard. */
export function resetStrategy(input: ResetStrategyInput): ResetStrategy | null {
  const { now, history = null } = input;
  const counting = countingGrants(input.grants);
  if (counting.length === 0) {
    if (!input.hard) return null;
    return {
      ...NO_ADVICE,
      state: "no-reset-recorded",
      text:
        "No confirmed Fable reset is recorded, so hard work is ranked as usual. If one exists, " +
        `record and confirm it: ${RECORD_DOC}.`,
      uses: [],
    };
  }
  const uses =
    history === null
      ? null
      : resetUsesSeen({
          now,
          counting,
          recorded: input.grants,
          readings: [...history, ...input.readings],
          share: input.readings.find((r) => r.scope === FABLE_SCOPE)?.share ?? null,
        });
  // Hard work still follows the confirmed record when use is unknown. Routine work needs
  // a successful history read as well, checked in recommendWithReset.
  const used = uses === null ? [] : usedTexts(counting, uses);
  const grants = uses === null ? counting : unusedGrants(counting, uses);
  const [grant] = grants;
  if (grant === undefined) {
    return {
      ...NO_ADVICE,
      state: "reset-looks-used",
      text: [...used, "Until then hard work is ranked as usual."].join(" "),
      uses,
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
  const advice =
    weeks === null || due === null
      ? undueText(grant, fable, weeks, ceiling, order, now)
      : due === "renewal-comes-first"
        ? renewalText(grant, weeks, now)
        : dueText(due, grant, weeks, back, order, now);
  return {
    state: due ?? (fable === undefined ? "whole-week-reset-only" : "prefer-fable"),
    text: [...used, advice].join(" "),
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
    uses,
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

/** Why a reset cannot promote routine work, or null if both planned weeks have room. */
function routineLimit(usual: Recommendation, account: string, weeks: Weeks | null): string | null {
  const top = usual.options[0];
  if (top?.pinned) return "This model was pinned.";
  const option = usual.options.find((o) => o.account === account && o.model === FABLE);
  if (option === undefined) return "Fable is outside the eligible choices.";
  if (weeks === null) return "The two current weeks could not be compared.";
  const share = weeks.fable.share;
  if (share === null) return "Fable's share of the shared week is unknown.";

  const room = (scope: string) => {
    const window = option.windows.find(
      ({ allowance }) => allowance.scope === scope && allowance.durationMinutes === WEEK_MINUTES
    );
    return window === undefined || window.plannedUsedPercent === null
      ? null
      : FULL_PERCENT - window.plannedUsedPercent;
  };
  const fable = room(FABLE_SCOPE);
  const shared = room(SHARED_SCOPE);
  if (fable === null || shared === null) return "A weekly balance is unavailable.";
  if (fable < ROUTINE_FABLE_POINTS)
    return `Fewer than ${ROUTINE_FABLE_POINTS} Fable points remain.`;
  const needed = Math.max(NEARLY_FULL_ROOM_POINTS, ROUTINE_FABLE_POINTS * share);
  if (shared < needed) return `Routine work on Fable needs at least ${needed} shared points.`;
  if (option.fit !== "fits" && option.fit !== "tight") return "Fable has no confirmed fit.";
  return null;
}

/**
 * Rank with the recorded grant only after computing the actual balances. Routine advice never
 * moves work between accounts. Hard work keeps the existing ranking, including estimated jobs.
 */
export function recommendWithReset(
  request: Omit<RecommendationRequest, "resetBacked">,
  account: string,
  input: Omit<ResetStrategyInput, "hard"> | null
): { result: RecommendationResult; strategy: ResetStrategy | null } {
  const usual = buildRecommendation(request);
  const hard = request.difficulty === "hard";
  const strategy = input === null ? null : resetStrategy({ ...input, hard });
  const unchanged = { result: usual, strategy };
  if (input === null || usual.kind !== "recommendation" || !strategy?.backs.includes(FABLE)) {
    return unchanged;
  }
  if (
    !hard &&
    (usual.decision.kind !== "assign" ||
      usual.decision.account !== account ||
      request.roomOnly === undefined ||
      Object.keys(request.demand ?? {}).length > 0 ||
      request.demandByAccount !== undefined)
  ) {
    return unchanged;
  }

  const limit = hard
    ? null
    : strategy.uses === null
      ? "Cannot tell whether the reset was used because weekly history is unavailable."
      : routineLimit(usual, account, weeksOf(input));
  const resetBacked = strategy.backs.map((model) => ({ account, model }));
  const ranked = limit === null ? buildRecommendation({ ...request, resetBacked }) : usual;
  if (ranked.kind !== "recommendation") return { result: ranked, strategy };
  const result = explainResetBacked(ranked, usual);
  if (hard || result.decision.kind !== "assign") return { result, strategy };
  const model = result.decision.model;
  const name = model.charAt(0).toUpperCase() + model.slice(1);
  const why = limit ?? (model === FABLE ? "" : "The usual ranking takes precedence.");
  const text = [strategy.text, `Use ${name} for routine work.`, why].filter(Boolean).join(" ");
  return { result, strategy: { ...strategy, text } };
}
