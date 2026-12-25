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
 * Whether that moment has come is not decided here: `ResetDue` says
 * it, so the forecast and the reset's state follow one rule. At the moment the shared week falls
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
import { RESET_AT_PERCENT } from "./reset-strategy";
import { SAME_RENEWAL_MS, expectedBack } from "./reset-use";

export const FULL_PERCENT = 100;

export interface LevelNow {
  readonly usedPercent: number;
  readonly renewsAt: number;
  readonly readAt: number;
}

export interface PaceRange {
  readonly slow: number;
  readonly fast: number;
}

/** A level that could not be read, or a pace that could not be measured, with its reason. */
export type Read<T> = { readonly value: T } | { readonly reason: string };
const failed = <T>(r: Read<T>): r is { readonly reason: string } => "reason" in r;

export interface Lines {
  readonly todayLimit: Known<number>;
  readonly stopLine: Known<number>;
}

/** The slowest and the fastest pace measured; the first reason when none was. */
export function paceRange(measures: readonly PaceMeasure[]): Read<PaceRange> {
  const paces = measures.flatMap((m) => (m.known ? [m.perHour] : []));
  if (paces.length > 0) return { value: { slow: Math.min(...paces), fast: Math.max(...paces) } };
  const [first] = measures;
  return { reason: first === undefined || first.known ? "no-readings" : first.reason };
}

const hoursTo = (from: number, line: number, perHour: number): number =>
  from >= line ? 0 : perHour > 0 ? (line - from) / perHour : Infinity;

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
  const at = (perHour: number) =>
    level.readAt + hoursTo(level.usedPercent, line, perHour) * HOUR_MS;
  return between(now, level.renewsAt, [at(pace.value.fast), at(pace.value.slow)]);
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
  readonly shared: number;
  readonly fable: number;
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
  const levelThen = (level: LevelNow, pace: number) =>
    Math.min(FULL_PERCENT, level.usedPercent + (pace * Math.max(0, at - level.readAt)) / HOUR_MS);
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
  const dueAt = (level: LevelNow, line: number, pace: number, keepable: boolean): number => {
    // As `capacity recommend` keeps it: a reset valid after the renewal is not used on a level
    // that does not fill before the renewal.
    const fills = level.readAt + hoursTo(level.usedPercent, FULL_PERCENT, pace) * HOUR_MS;
    const outlives = reset.expiresAt > level.renewsAt && fills >= level.renewsAt;
    if (keepable && (keptNow || outlives)) return Infinity;
    return level.readAt + hoursTo(level.usedPercent, line, pace) * HOUR_MS;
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
  // That the moment has come is the rule's word and needs no pace; the times after it do.
  const reached: ResetMoment | null =
    due.state === "now"
      ? { when: { state: "reached" }, rule: known(due.rule), ruleLevelPercent: due.levelPercent }
      : null;
  const without = (reason: string) => ({
    scenario: unknownScenario(reason),
    moment: reached ?? noMoment(reason),
  });
  if (failed(shared)) return without(shared.reason);
  const { renewsAt, readAt, usedPercent } = shared.value;
  // The reset is due at the plan's stop line or at the rule level, whichever is lower.
  const sharedLine = Math.min(
    lines.stopLine.known ? lines.stopLine.value : RESET_AT_PERCENT,
    RESET_AT_PERCENT
  );
  const kept = due.state === "kept-for-renewal";
  // Kept by the rule, and no stop line of the plan's own under the rule level to call for it.
  if (kept && sharedLine === RESET_AT_PERCENT) {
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
  const paces: readonly Pace[] = [
    { shared: sharedPace.value.fast, fable: fablePace.value.fast },
    { shared: sharedPace.value.slow, fable: fablePace.value.slow },
  ];
  const presses = paces.map((p) =>
    due.state === "now"
      ? pressAfter(readAt, due.rule, shared.value, fable.value, p, reset.value)
      : pressedAt(shared.value, fable.value, p, sharedLine, reset.value, kept)
  );
  if (presses.includes("share-unknown")) return without("fable-share-unknown");
  const used = presses.flatMap((p) => (typeof p === "string" ? [] : [p]));
  const when = (line: number): When => {
    const cases = presses.map((press, i) => {
      const perHour = paces[i]?.shared ?? 0;
      const unpressed = readAt + hoursTo(usedPercent, line, perHour) * HOUR_MS;
      // Until the reset is used the level runs as it does without one: a line it crosses before
      // that moment is reached then, and one it is past now, with the reset still to come, is
      // reached.
      if (typeof press === "string" || unpressed < press.at) {
        return { at: unpressed, past: usedPercent >= line };
      }
      return {
        at: press.at + hoursTo(press.sharedAfter, line, perHour) * HOUR_MS,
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
  return {
    scenario: forLines(lines, when),
    moment: reached ?? {
      // "Reached" is only ever the rule's word; a moment the paces put before now reads as now.
      when: between(
        now,
        renewsAt,
        presses.map((p) => (typeof p === "string" ? Infinity : p.at))
      ),
      rule: first === undefined ? unknown(WEEK_RENEWS_FIRST) : known(first.rule),
      ruleLevelPercent: first?.rule === STOP_LINE_RULE ? sharedLine : RESET_AT_PERCENT,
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
  const fills = (): AllowanceForecast["fillsBeforeRenewal"] => {
    if (fillsAt.state === "unknown") return unknown(fillsAt.reason);
    if (fillsAt.state === "renews-first") return known("no");
    return known(fillsAt.state === "at" && fillsAt.open ? "at-the-fast-pace-only" : "yes");
  };
  return { level, fillsBeforeRenewal: fills(), fillsAt, renewsAt: known(read.value.renewsAt) };
}

/** Points of the shared week that would renew unused at the measured pace. */
export function unusedAtRenewal(
  shared: Read<LevelNow>,
  pace: Read<PaceRange>
): Known<{ readonly leastPoints: number; readonly mostPoints: number }> {
  if (failed(shared)) return unknown(shared.reason);
  if (failed(pace)) return unknown(pace.reason);
  const { usedPercent, renewsAt, readAt } = shared.value;
  const hours = Math.max(0, renewsAt - readAt) / HOUR_MS;
  const left = (perHour: number) => Math.max(0, FULL_PERCENT - (usedPercent + perHour * hours));
  return known({ leastPoints: left(pace.value.fast), mostPoints: left(pace.value.slow) });
}
