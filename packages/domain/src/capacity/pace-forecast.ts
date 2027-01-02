/**
 * Forecasts when a level reaches a line (mt#6285): today's limit, the stop line, the full allowance.
 *
 * Every time comes from stored readings or from the recorded plan, never from a typed estimate, and
 * every time is a range: the fastest measured pace gives the earliest time and the slowest the
 * latest, because the pace changes with the number of chats at work. A line that is not reached
 * before the level renews says so instead of naming a time after the renewal. Pure.
 *
 * With the reset, the moment to use it is when Fable reaches the rule level or the shared week
 * reaches the plan's stop line (the rule level when the plan states none or a higher one),
 * whichever comes first, and not later than the reset's expiry. A reset that is valid after the
 * renewal is kept while the level that calls for it does not fill before the renewal, as
 * `capacity recommend` keeps it. A stop line of the plan's own, under the rule level, is not kept
 * for: it stops new work whether or not the week would fill, so reaching it calls for the reset.
 * An explicit reset trigger still applies. A prediction that the week will renew first
 * must also hold at the measured pace after any promotion ends. At the moment the shared week falls
 * by what the reset gives back by its terms (`expectedBack`) and goes on at the same pace; until
 * then it runs as it does without a reset. That the provider gives it back is the offer's term,
 * not a measurement.
 */
import { HOUR_MS } from "./pace-measure";
import {
  expectedPercentAt,
  lineReaches,
  raisedAfter,
  targetBy,
  type PacePlan,
  type PlanLine,
} from "./pace-plan";
import {
  known,
  unknown,
  whenUnknown,
  type AllowanceForecast,
  type Known,
  type LevelId,
  type PaceMeasure,
  type ResetClears,
  type ResetMoment,
  type ResetRule,
  type Scenario,
  type When,
} from "./pace-read-types";
import type { MeterDiscount, MeterOffer } from "./promotions";
import { RESET_AT_PERCENT } from "./reset-strategy";
import { SAME_RENEWAL_MS, expectedBack } from "./reset-use";

export const FULL_PERCENT = 100;

export interface LevelNow {
  readonly usedPercent: number;
  readonly renewsAt: number;
  readonly readAt: number;
}

/** The slowest and the fastest measured pace, on an ordinary-hour basis under a discount. */
export interface PaceCase {
  readonly slow: number;
  readonly fast: number;
  readonly discounts?: readonly MeterDiscount[];
}

/**
 * The pace to forecast with. `alternatives` is set when an offer's effect is not proven: the pace
 * itself is then the case in which the offer changes nothing, and each alternative the case in
 * which it holds at its greatest factor. The level at any instant lies between the cases for every
 * factor between them, so a forecast is the range over all cases and picks none.
 */
export interface PaceRange extends PaceCase {
  readonly alternatives?: readonly PaceCase[];
}

/** An answer that differs with what a confirmed offer turns out to do. */
export const OFFER_EFFECT_UNPROVEN = "offer-effect-unproven";
const OFFERS_OVERLAP = "offers-overlap";
const PEAK_RATE_UNAVAILABLE = "peak-rate-unavailable";

/** A missing promotion bound invalidates both reset timing and allowance ordering. */
export const promotionTimingUnknown = (reason: string) =>
  [OFFERS_OVERLAP, PEAK_RATE_UNAVAILABLE, "promotions-unreadable"].includes(reason);

export const unmodelledPeaks = (offers: readonly MeterOffer[]) =>
  offers.some((offer) => offer.uncertain.some((term) => term.startsWith("peak-exceptions-")));

/** A due reset that does not depend on discount pace: exhausted level or grant lapses before renewal. */
function dueIndependentOfDiscountPace(
  due: ResetDue,
  reset: ResetInput,
  shared: Read<LevelNow>,
  fable: Read<LevelNow>
): boolean {
  if (due.state !== "now") return false;
  if (!failed(shared) && reset.expiresAt <= shared.value.renewsAt) return true;
  if (!failed(fable) && fable.value.usedPercent >= FULL_PERCENT) return true;
  if (!failed(shared) && shared.value.usedPercent >= FULL_PERCENT) return true;
  return false;
}

/** Each case on its own: the measured one no longer carries the alternatives. */
export function paceCases({ alternatives = [], ...measured }: PaceRange): readonly PaceCase[] {
  return [measured, ...alternatives];
}

/** A level that could not be read, or a pace that could not be measured, with its reason. */
export type Read<T> = { readonly value: T } | { readonly reason: string };
const failed = <T>(r: Read<T>): r is { readonly reason: string } => "reason" in r;

export interface Lines {
  readonly todayLimit: Known<number>;
  readonly stopLine: Known<number>;
}

/** Count each part of the measurement once, even across a change of terms. */
function meterHours(from: number, to: number, discounts: readonly MeterDiscount[]) {
  let duration = Math.max(0, to - from);
  for (const d of discounts) {
    const covered = Math.max(0, Math.min(to, d.endsAt) - Math.max(from, d.startsAt));
    duration -= covered - covered / d.factor;
  }
  return duration / HOUR_MS;
}

function earliestDiscount(offer: MeterOffer) {
  if (offer.proven) return offer.proven;
  return [...offer.hypothetical].sort((a, b) => a.startsAt - b.startsAt)[0];
}

/** A handover exactly at expiry has no shared interval. */
export function overlappingOffers(offers: readonly MeterOffer[]) {
  const ordered = [...offers].sort((a, b) => a.endsAt - b.endsAt);
  return ordered.some((offer, i) => {
    const previous = ordered[i - 1];
    return (
      previous !== undefined && previous.endsAt > (earliestDiscount(offer)?.startsAt ?? -Infinity)
    );
  });
}

export function paceRange(
  measures: readonly PaceMeasure[],
  offers: readonly MeterOffer[] = []
): Read<PaceRange> {
  // Even one current reading can be closer to the limit than another meter.
  // Preserve this ambiguity for ordering before looking for a measured rate.
  if (unmodelledPeaks(offers)) return { reason: PEAK_RATE_UNAVAILABLE };
  if (overlappingOffers(offers)) return { reason: OFFERS_OVERLAP };
  const measured = measures.flatMap((m) => (m.known ? [m] : []));
  if (measured.length === 0) {
    const [first] = measures;
    return { reason: first === undefined || first.known ? "no-readings" : first.reason };
  }
  const under = (discounts: readonly MeterDiscount[]): PaceCase => {
    const paces = measured.map((m) => {
      if (!discounts.length) return m.perHour;
      const elapsed = (m.to - m.from) / HOUR_MS;
      return m.perHour * (elapsed / meterHours(m.from, m.to, discounts));
    });
    const range = { slow: Math.min(...paces), fast: Math.max(...paces) };
    return discounts.length ? { ...range, discounts } : range;
  };
  if (!offers.some((o) => o.changesForecast)) return { value: under([]) };
  const past = [...offers].sort((a, b) => a.endsAt - b.endsAt);
  const last = past.pop();
  if (!last) return { value: under([]) };
  // Earlier terms affect the measured cost in one direction. Their lowest
  // and highest coverage bound the ordinary rates without enumerating every subset.
  const histories = [past.flatMap((o) => (o.proven ? [o.proven] : []))];
  if (past.some((o) => !o.proven)) {
    histories.push(past.flatMap((o) => earliestDiscount(o) ?? []));
  }
  const options = last.proven ? [last.proven] : [undefined, ...last.hypothetical];
  const [first, ...alternatives] = histories.flatMap((history) =>
    options.map((d) => under(d ? [...history, d] : history))
  );
  if (!first) return { reason: OFFER_EFFECT_UNPROVEN };
  return { value: alternatives.length ? { ...first, alternatives } : first };
}

/** Spend ordinary-equivalent time in expiry order, including gaps at ordinary cost. */
function projection(range: PaceCase, bound: "slow" | "fast") {
  const perHour = range[bound];
  const { discounts = [] } = range;
  return {
    used: (from: number, to: number) => perHour * meterHours(from, to, discounts),
    reaches(from: number, used: number, line: number) {
      if (used >= line) return from;
      if (perHour === 0) return Infinity;
      let remaining = ((line - used) / perHour) * HOUR_MS;
      let at = from;
      for (const term of discounts) {
        if (term.endsAt <= at) continue;
        const start = Math.max(at, term.startsAt);
        const gap = start - at;
        if (remaining <= gap) return at + remaining;
        remaining -= gap;
        const cost = (term.endsAt - start) / term.factor;
        if (remaining <= cost) return start + remaining * term.factor;
        remaining -= cost;
        at = term.endsAt;
      }
      return at + remaining;
    },
  };
}

type Projection = ReturnType<typeof projection>;

const BOUNDS = ["fast", "slow"] as const;

/** One time for each pace used, as a range; a time at or after the renewal is never reached. */
function between(now: number, renewsAt: number, times: readonly number[]): When {
  const inTime = times.filter((t) => t < renewsAt);
  if (inTime.length === 0) return { state: "renews-first", renewsAt };
  const open = inTime.length < times.length;
  return {
    state: "at",
    earliest: Math.max(now, Math.min(...inTime)),
    latest: open ? renewsAt : Math.max(now, ...inTime),
    open,
  };
}

/** When a level reaches a line at the measured pace. */
export function reach(now: number, level: LevelNow, line: number, pace: Read<PaceRange>): When {
  if (level.usedPercent >= line) return { state: "reached" };
  if (failed(pace)) return whenUnknown(pace.reason);
  const times = paceCases(pace.value).flatMap((c) =>
    BOUNDS.map((bound) => projection(c, bound).reaches(level.readAt, level.usedPercent, line))
  );
  return between(now, level.renewsAt, times);
}

const forLines = (lines: Lines, when: (line: number) => When): Scenario => ({
  todayLimit: lines.todayLimit.known
    ? when(lines.todayLimit.value)
    : whenUnknown(lines.todayLimit.reason),
  newWorkStops: lines.stopLine.known
    ? when(lines.stopLine.value)
    : whenUnknown(lines.stopLine.reason),
  empty: when(FULL_PERCENT),
});

const unknownScenario = (reason: string): Scenario => ({
  todayLimit: whenUnknown(reason),
  newWorkStops: whenUnknown(reason),
  empty: whenUnknown(reason),
});

const noMoment = (reason: string): ResetMoment => ({
  when: whenUnknown(reason),
  rule: unknown(reason),
  ruleLevelPercent: RESET_AT_PERCENT,
});

/** The shared week at the measured pace, with no reset used. */
export function measuredScenario(
  now: number,
  shared: Read<LevelNow>,
  pace: Read<PaceRange>,
  lines: Lines
): Scenario {
  if (failed(shared)) return unknownScenario(shared.reason);
  return forLines(lines, (line) => reach(now, shared.value, line, pace));
}

export interface ResetInput {
  readonly clears: ResetClears;
  readonly expiresAt: number;
  /** Shared points one Fable point uses; null = unknown. */
  readonly share: number | null;
}

/**
 * What the reset rule says of this moment. `resetFacts` decides it once, from what
 * `capacity recommend` says and the plan's stop line, and both the reset's state and this forecast
 * follow it, so the two cannot disagree about whether the moment has come.
 */
export type ResetDue =
  | { readonly state: "now"; readonly rule: ResetRule; readonly levelPercent: number }
  /** The week renews before the allowance runs out, and the reset is valid after the renewal. */
  | { readonly state: "kept-for-renewal" }
  | { readonly state: "later" };

interface Pace {
  readonly shared: Projection;
  readonly fable: Projection;
}

interface Pressed {
  readonly at: number;
  readonly rule: ResetRule;
  readonly sharedAfter: number;
}

const RENEWS_FIRST = "renews-first";
const WEEK_RENEWS_FIRST = "the-week-renews-first";
export const STOP_LINE_RULE = "shared-reaches-stop-line" satisfies ResetRule;

/** Where the shared week stands after the reset is used at `at`, at one pace. */
function pressAfter(
  at: number,
  rule: ResetRule,
  shared: LevelNow,
  fable: LevelNow,
  perHour: Pace,
  reset: ResetInput
): Pressed | "share-unknown" {
  const levelThen = (level: LevelNow, pace: Projection) =>
    Math.min(FULL_PERCENT, level.usedPercent + pace.used(level.readAt, at));
  const sharedThen = levelThen(shared, perHour.shared);
  const back = expectedBack(
    reset.clears,
    { shared: sharedThen, fable: levelThen(fable, perHour.fable) },
    reset.share
  );
  return back === null ? "share-unknown" : { at, rule, sharedAfter: sharedThen - back };
}

/**
 * The moment a reset that is not yet due is used at one pace. `keptNow`: the rule already keeps
 * the reset for the renewal, so only a stop line of the plan's own can still call for it.
 */
function pressedAt(
  shared: LevelNow,
  fable: LevelNow,
  perHour: Pace,
  sharedLine: number,
  reset: ResetInput,
  keptNow: boolean
): Pressed | typeof RENEWS_FIRST | "share-unknown" {
  const dueAt = (level: LevelNow, line: number, pace: Projection, keepable: boolean): number => {
    // As `capacity recommend` keeps it: a reset valid after the renewal is not used on a level
    // that does not fill before the renewal.
    const fills = pace.reaches(level.readAt, level.usedPercent, FULL_PERCENT);
    const outlives = reset.expiresAt > level.renewsAt && fills >= level.renewsAt;
    if (keepable && (keptNow || outlives)) return Infinity;
    return pace.reaches(level.readAt, level.usedPercent, line);
  };
  // The plan's own stop line stops new work whether or not the week would fill.
  const sharedDue = dueAt(shared, sharedLine, perHour.shared, sharedLine === RESET_AT_PERCENT);
  // Either kind of reset clears Fable, so Fable at the rule level calls for either.
  const fableDue = dueAt(fable, RESET_AT_PERCENT, perHour.fable, true);
  const due = Math.min(sharedDue, fableDue);
  let at = due;
  let rule: ResetRule = fableDue <= sharedDue ? "fable-reaches-rule-level" : STOP_LINE_RULE;
  if (due > Math.min(reset.expiresAt, shared.renewsAt)) {
    // Unused at its expiry the reset is lost; when the week renews first there is nothing to use.
    if (reset.expiresAt >= shared.renewsAt) return RENEWS_FIRST;
    at = reset.expiresAt;
    rule = "before-it-expires";
  }
  return pressAfter(at, rule, shared, fable, perHour, reset);
}

export interface MeasuredWithResetInput {
  readonly now: number;
  readonly shared: Read<LevelNow>;
  readonly fable: Read<LevelNow>;
  readonly sharedPace: Read<PaceRange>;
  readonly fablePace: Read<PaceRange>;
  readonly lines: Lines;
  /** The reset to use first; a reason when none is left or none can be read. */
  readonly reset: Read<ResetInput>;
  /** What the reset rule says of now. */
  readonly due: ResetDue;
}

/** The shared week at the measured pace with the reset used at its moment, and that moment. */
export function measuredWithReset(input: MeasuredWithResetInput): {
  readonly scenario: Scenario;
  readonly moment: ResetMoment;
} {
  const { now, shared, fable, sharedPace, fablePace, lines, reset, due } = input;
  if (failed(reset)) {
    return { scenario: unknownScenario(reset.reason), moment: noMoment(reset.reason) };
  }
  // The ordinary rule looks back further than this projection. When terms
  // change, use the measured cases for both keeping and spending the grant.
  const affected = (read: Read<PaceRange>) =>
    failed(read)
      ? promotionTimingUnknown(read.reason)
      : paceCases(read.value).some((c) => c.discounts?.length);
  const revised = affected(sharedPace) || affected(fablePace);
  const paceIndependent = dueIndependentOfDiscountPace(due, reset.value, shared, fable);
  const sharedLine = Math.min(
    lines.stopLine.known ? lines.stopLine.value : RESET_AT_PERCENT,
    RESET_AT_PERCENT
  );
  const lowerStopReached =
    sharedLine < RESET_AT_PERCENT && !failed(shared) && shared.value.usedPercent >= sharedLine;
  const immediate: { rule: ResetRule; levelPercent: number } | null =
    due.state === "now" && (!revised || paceIndependent)
      ? due
      : lowerStopReached
        ? { rule: STOP_LINE_RULE, levelPercent: sharedLine }
        : null;
  const reached: ResetMoment | null = immediate
    ? {
        when: { state: "reached" },
        rule: known(immediate.rule),
        ruleLevelPercent: immediate.levelPercent,
      }
    : null;
  const without = (reason: string) => ({
    scenario: unknownScenario(reason),
    moment: reached ?? noMoment(reason),
  });
  if (failed(shared)) return without(shared.reason);
  const { renewsAt, readAt, usedPercent } = shared.value;
  const kept = due.state === "kept-for-renewal";
  if (kept && !revised && sharedLine === RESET_AT_PERCENT) {
    return {
      scenario: measuredScenario(now, shared, sharedPace, lines),
      moment: {
        when: { state: RENEWS_FIRST, renewsAt },
        rule: unknown(WEEK_RENEWS_FIRST),
        ruleLevelPercent: RESET_AT_PERCENT,
      },
    };
  }
  if (failed(fable)) return without(fable.reason);
  if (failed(sharedPace)) return without(sharedPace.reason);
  if (failed(fablePace)) return without(fablePace.reason);
  // `capacity recommend` compares the two weeks only when they renew together; so does this.
  if (Math.abs(renewsAt - fable.value.renewsAt) > SAME_RENEWAL_MS) {
    return without("weeks-renew-at-different-times");
  }
  // An offer may act on one week and not on the other, so every pair of cases is possible.
  const paces = paceCases(sharedPace.value).flatMap((sharedCase) =>
    paceCases(fablePace.value).flatMap((fableCase) =>
      BOUNDS.map((bound) => ({
        shared: projection(sharedCase, bound),
        fable: projection(fableCase, bound),
      }))
    )
  );
  const projected = paces.map((pace) => {
    const press = immediate
      ? pressAfter(readAt, immediate.rule, shared.value, fable.value, pace, reset.value)
      : pressedAt(shared.value, fable.value, pace, sharedLine, reset.value, kept && !revised);
    return { pace: pace.shared, press };
  });
  const presses = projected.map(({ press }) => press);
  if (presses.includes("share-unknown")) return without("fable-share-unknown");
  const used = presses.flatMap((p) => (typeof p === "string" ? [] : [p]));
  const when = (line: number): When => {
    // An intermediate factor can move a crossing from just before the reset
    // to just after it. The endpoint cases then fail to bound the second crossing.
    if (paces.length > BOUNDS.length && used.length > 0 && !immediate) {
      const latestUnpressed = Math.max(
        ...projected.map(({ pace }) => pace.reaches(readAt, usedPercent, line))
      );
      if (latestUnpressed >= Math.min(...used.map((p) => p.at)))
        return whenUnknown(OFFER_EFFECT_UNPROVEN);
    }
    const cases = projected.map(({ press, pace }) => {
      const unpressed = pace.reaches(readAt, usedPercent, line);
      // Until the reset is used the level runs as it does without one: a line it crosses before
      // that moment is reached then, and one it is past now, with the reset still to come, is
      // reached.
      if (typeof press === "string" || unpressed < press.at) {
        return { at: unpressed, past: usedPercent >= line };
      }
      return {
        at: pace.reaches(press.at, press.sharedAfter, line),
        // Past for good only when the reset, once used, leaves the level at or over the line.
        past: press.at <= now && press.sharedAfter >= line,
      };
    });
    return cases.every((c) => c.past)
      ? { state: "reached" }
      : between(
          now,
          renewsAt,
          cases.map((c) => c.at)
        );
  };
  const [first] = used;
  // Do not pick a trigger just because one end of the conditional range ran first.
  // Preserve the ordinary fastest-pace rule when there is only one offer case.
  const rule: Known<ResetRule> =
    paces.length > BOUNDS.length
      ? agreed(
          presses.map((p) => (typeof p === "string" ? unknown(WEEK_RENEWS_FIRST) : known(p.rule)))
        )
      : first === undefined
        ? unknown(WEEK_RENEWS_FIRST)
        : known(first.rule);
  // An observed threshold may already be binding when expiry overturns
  // the keep decision. Every case must support the same trigger.
  const observed =
    revised &&
    rule.known &&
    used.length === presses.length &&
    (rule.value === STOP_LINE_RULE
      ? usedPercent >= sharedLine
      : rule.value === "fable-reaches-rule-level" && fable.value.usedPercent >= RESET_AT_PERCENT);
  return {
    scenario: forLines(lines, when),
    moment: reached ?? {
      when: observed
        ? { state: "reached" }
        : between(
            now,
            renewsAt,
            presses.map((p) => (typeof p === "string" ? Infinity : p.at))
          ),
      rule,
      ruleLevelPercent: rule.known && rule.value === STOP_LINE_RULE ? sharedLine : RESET_AT_PERCENT,
    },
  };
}

/** When the plan's own line reaches each line. */
function planScenario(line: PlanLine, renewsAt: number | null, lines: Lines): Scenario {
  const start = line[0]?.at ?? 0;
  return forLines(lines, (percent) => {
    const at = lineReaches(line, percent, start);
    if (at === null) return whenUnknown("plan-never-reaches-it");
    if (renewsAt !== null && at >= renewsAt) return { state: "renews-first", renewsAt };
    return { state: "at", earliest: at, latest: at, open: false };
  });
}

/**
 * What the reset a plan names a moment for gives the shared week back, by the Fable level the plan
 * names for that moment; with why when the plan or Fable's share does not say.
 */
export function plannedResetBack(
  plan: PacePlan,
  line: PlanLine,
  moment: number,
  share: number | null
): Read<number> {
  const fableThen = targetBy(plan, "fable-week", moment);
  const back =
    fableThen === null || expectedPercentAt(line, moment) === null
      ? null
      : expectedBack("fable", { shared: FULL_PERCENT, fable: fableThen }, share);
  if (back !== null) return { value: back };
  return {
    reason: fableThen === null ? "plan-names-no-fable-level-for-the-reset" : "fable-share-unknown",
  };
}

/**
 * The same three lines by the plan's own course. A plan that names a moment for the reset states
 * its limits with the reset used, so "without" raises the line after that moment by what the reset
 * was to give back.
 */
export function planForecast(
  plan: PacePlan | null,
  line: PlanLine | null,
  renewsAt: number | null,
  lines: Lines,
  share: number | null
): {
  readonly withoutReset: Scenario;
  readonly withReset: Scenario;
  readonly resetMoment: ResetMoment;
} {
  const none = (reason: string) => ({
    withoutReset: unknownScenario(reason),
    withReset: unknownScenario(reason),
    resetMoment: noMoment(reason),
  });
  if (plan === null) return none("no-plan");
  if (line === null) return none("plan-states-no-course");
  const asStated = planScenario(line, renewsAt, lines);
  const moment = plan.resetPlannedAt;
  if (moment === null) {
    const reason = "plan-names-no-reset-moment";
    return {
      withoutReset: asStated,
      withReset: unknownScenario(reason),
      resetMoment: noMoment(reason),
    };
  }
  const fableThen = targetBy(plan, "fable-week", moment);
  const back = plannedResetBack(plan, line, moment, share);
  return {
    withoutReset: failed(back)
      ? unknownScenario(back.reason)
      : planScenario(raisedAfter(line, moment, back.value), renewsAt, lines),
    withReset: asStated,
    resetMoment: {
      when: { state: "at", earliest: moment, latest: moment, open: false },
      rule: known("plan-moment"),
      ruleLevelPercent: fableThen ?? RESET_AT_PERCENT,
    },
  };
}

/** Whether one allowance fills before it renews at the measured pace, with both times. */
export function allowanceForecast(
  level: LevelId,
  now: number,
  read: Read<LevelNow>,
  pace: Read<PaceRange>
): AllowanceForecast {
  if (failed(read)) {
    return {
      level,
      fillsBeforeRenewal: unknown(read.reason),
      fillsAt: whenUnknown(read.reason),
      renewsAt: unknown(read.reason),
    };
  }
  const fillsAt = reach(now, read.value, FULL_PERCENT, pace);
  const fills = (at: When): AllowanceForecast["fillsBeforeRenewal"] => {
    if (at.state === "unknown") return unknown(at.reason);
    if (at.state === "renews-first") return known("no");
    return known(at.state === "at" && at.open ? "at-the-fast-pace-only" : "yes");
  };
  const answers = failed(pace)
    ? [fills(fillsAt)]
    : paceCases(pace.value).map((c) => fills(reach(now, read.value, FULL_PERCENT, { value: c })));
  return {
    level,
    fillsBeforeRenewal: agreed(answers),
    fillsAt,
    renewsAt: known(read.value.renewsAt),
  };
}

/** The answer every case gives; unknown when it depends on what an offer does. */
export function agreed<T>(answers: readonly Known<T>[]): Known<T> {
  const [first] = answers;
  if (first === undefined) return unknown("no-readings");
  const same = answers.every((a) =>
    a.known ? first.known && a.value === first.value : !first.known && a.reason === first.reason
  );
  return same ? first : unknown(OFFER_EFFECT_UNPROVEN);
}

/** Points of the shared week that would renew unused at the measured pace. */
export function unusedAtRenewal(
  shared: Read<LevelNow>,
  pace: Read<PaceRange>
): Known<{ readonly leastPoints: number; readonly mostPoints: number }> {
  if (failed(shared)) return unknown(shared.reason);
  if (failed(pace)) return unknown(pace.reason);
  const { usedPercent, renewsAt, readAt } = shared.value;
  const cases = paceCases(pace.value);
  const left = (c: PaceCase, bound: "slow" | "fast") =>
    Math.max(0, FULL_PERCENT - (usedPercent + projection(c, bound).used(readAt, renewsAt)));
  return known({
    leastPoints: Math.min(...cases.map((c) => left(c, "fast"))),
    mostPoints: Math.max(...cases.map((c) => left(c, "slow"))),
  });
}
