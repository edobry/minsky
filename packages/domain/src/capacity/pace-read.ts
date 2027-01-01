/**
 * The one pace read (mt#6285): the plan in force, the levels, the measured pace and the forecast,
 * put together from what is already stored. The page lays this out and decides nothing itself.
 *
 * Pure: it is handed the recorded plans, the stored readings and the promotion history, and reads
 * no clock, store or provider. Nothing in the result names an account. A value that cannot be
 * known is a value with its reason: a reading that is missing leaves the plan readable and marks
 * the level unknown, it never becomes a zero.
 *
 * @see ./pace-read-types.ts for the shape, docs/conductor-pace.md for what each part means
 */
import {
  FULL_PERCENT,
  OFFER_EFFECT_UNPROVEN,
  agreed,
  allowanceForecast,
  measuredScenario,
  measuredWithReset,
  paceCases,
  overlappingOffers,
  promotionTimingUnknown,
  unmodelledPeaks,
  paceRange,
  planForecast,
  reach,
  unusedAtRenewal,
  type LevelNow,
  type Lines,
  type PaceRange,
  type Read,
} from "./pace-forecast";
import {
  HOUR_MS,
  PACE_MAX_READING_AGE_MS,
  changePoints,
  measurePace,
  pointsUsed,
  renewalsSeen,
  samplesOf,
  type PaceWindow,
  type Sample,
} from "./pace-measure";
import {
  DAY_MS,
  DEFAULT_TOLERANCE_POINTS,
  expectedPercentAt,
  planDayAt,
  planInForce,
  planLine,
  type PacePlan,
  type PlanDay,
  type PlanInForce,
  type PlanLine,
  type StoredPacePlan,
} from "./pace-plan";
import {
  planBlock,
  recentPlans,
  resetFacts,
  resetUseEvent,
  rosterBlock,
  type LinkFor,
} from "./pace-read-blocks";
import {
  DOES_NOT_APPLY,
  LEVEL_IDS,
  known,
  unknown,
  type AllowanceForecast,
  type CourseBlock,
  type ForecastOffer,
  type Known,
  type LevelBlock,
  type LevelId,
  type NeedsPrincipal,
  type PaceEvent,
  type PaceMeasure,
  type PaceRead,
  type ResetBlock,
  type Scenario,
  type TodayBlock,
  type Verdict,
} from "./pace-read-types";
import { askLinkOf, lostIfUsedNow, noLoss, planPaceNow } from "./pace-read-values";
import {
  claudeMeterOffers,
  foldPromotions,
  type MeterOffer,
  type PromotionEvent,
} from "./promotions";
import type { RecentReading } from "./recent-history";
import { FABLE_SCOPE, SHARED_SCOPE, WEEK_MINUTES, type WeekFall } from "./reset-use";

const FIVE_HOUR_MINUTES = 300;
const NO_PLAN = "no-plan";
const NO_ASK = "no-ask";
const NOT_IN_PLAN = DOES_NOT_APPLY.notInPlan;

const ALLOWANCES: Readonly<Record<LevelId, { scope: string; durationMinutes: number }>> = {
  "shared-week": { scope: SHARED_SCOPE, durationMinutes: WEEK_MINUTES },
  "fable-week": { scope: FABLE_SCOPE, durationMinutes: WEEK_MINUTES },
  "five-hour": { scope: SHARED_SCOPE, durationMinutes: FIVE_HOUR_MINUTES },
};

export interface PaceReadInput {
  readonly now: number;
  /** Every plan recorded for the account, oldest first. */
  readonly plans: readonly StoredPacePlan[];
  /** Stored weekly readings since before the week began; null = the history cannot be read. */
  readonly weekly: readonly RecentReading[] | null;
  /**
   * Stored readings of the last hours, of every allowance: the five-hour window is read from them,
   * and the pace the reset is judged with is measured over their weekly rows, as
   * `capacity recommend` measures it. Null = they cannot be read.
   */
  readonly recent: readonly RecentReading[] | null;
  /** Shared points one Fable point uses, from a stored Fable reading; null = unknown. */
  readonly fableShare: number | null;
  /** The account's promotion history; null = it cannot be read. */
  readonly promotionEvents: readonly PromotionEvent[] | null;
  /**
   * Stored weekly readings back to the earliest confirmation of a reset that counts, which may
   * lie before this week: what `capacity recommend` judges a used reset by. With none that
   * counts, back to the confirmation of one that ran out within the last week. Absent = `weekly`;
   * null = they cannot be read.
   */
  readonly resetHistory?: readonly RecentReading[] | null;
  readonly linkFor?: LinkFor;
}

interface LevelRead {
  /** The readings since the level last renewed. */
  readonly samples: readonly Sample[];
  /** Every reading handed in, across renewals. */
  readonly all: readonly Sample[];
  /** When each renewal inside those readings was first seen. */
  readonly renewals: readonly number[];
  readonly level: Read<LevelNow>;
  readonly lastHour: PaceMeasure;
  readonly today: PaceMeasure;
  readonly pace: Read<PaceRange>;
  readonly offers: readonly MeterOffer[];
}

const valueOf = <T>(read: Read<T>): T | null => ("reason" in read ? null : read.value);

function readLevel(
  readings: readonly RecentReading[] | null,
  id: LevelId,
  now: number,
  today: PaceWindow,
  promotions: ReturnType<typeof foldPromotions> | null
): LevelRead {
  const none = (reason: string, read: Partial<LevelRead> = {}): LevelRead => {
    const pace: PaceMeasure = { known: false, reason: "no-readings", windowMs: HOUR_MS };
    return {
      samples: [],
      all: [],
      renewals: [],
      ...read,
      level: { reason },
      lastHour: pace,
      today: { ...pace, windowMs: today.ms },
      pace: { reason },
      offers: [],
    };
  };
  if (readings === null) return none("history-unavailable");
  const all = samplesOf(readings, ALLOWANCES[id], now);
  const newest = all.at(-1);
  if (newest === undefined) return none("no-readings");
  // Taken before the cut below: the readings after the last renewal hold no renewal themselves.
  const renewals = renewalsSeen(all);
  const renewed = renewals.at(-1);
  const samples = renewed === undefined ? all : all.filter((s) => s.at >= renewed);
  // A level whose renewal time has passed has renewed since: its last reading says nothing of now.
  if (newest.renewsAt <= now) {
    return none("renewed-since-last-reading", { samples, all, renewals });
  }
  const lastHour = measurePace(samples, now, { ms: HOUR_MS });
  const overToday = measurePace(samples, now, today);
  const measures = [lastHour, overToday];
  const from = Math.min(newest.at, ...measures.flatMap((m) => (m.known ? [m.from] : [])));
  const allowance = ALLOWANCES[id];
  // The allowance key alone does not distinguish subscription usage from another meter.
  const otherMeter = readings.some(
    (r) =>
      r.observedAt >= from &&
      r.observedAt <= newest.at &&
      r.scope === allowance.scope &&
      r.durationMinutes === allowance.durationMinutes &&
      r.limitId !== "claude"
  );
  const offers =
    otherMeter || promotions === null
      ? []
      : claudeMeterOffers(promotions, allowance.scope, { now, from, renewsAt: newest.renewsAt });
  return {
    samples,
    all,
    renewals,
    level: {
      value: { usedPercent: newest.usedPercent, renewsAt: newest.renewsAt, readAt: newest.at },
    },
    lastHour,
    today: overToday,
    pace: promotions === null ? { reason: "promotions-unreadable" } : paceRange(measures, offers),
    offers,
  };
}

export function forecastOffers(level: LevelId, offers: readonly MeterOffer[]): ForecastOffer[] {
  const changes = offers.some((o) => o.changesForecast);
  const unresolved = overlappingOffers(offers) || unmodelledPeaks(offers);
  const basisOf = (offer: MeterOffer): ForecastOffer["basis"] => {
    if (unresolved) return "unknown";
    if (!changes) return "measured-pace";
    return offer.proven === null ? "conditional-range" : "proven-discount";
  };
  return offers.map((offer) => ({
    level,
    endsAt: offer.endsAt,
    basis: basisOf(offer),
    factor: offer.proven === null ? unknown(OFFER_EFFECT_UNPROVEN) : known(offer.proven.factor),
    factorBounds: { least: offer.proven?.factor ?? 1, most: offer.mostFactor },
    uncertain: offer.uncertain,
    changesForecast: offer.changesForecast,
  }));
}

function levelBlock(id: LevelId, read: LevelRead, now: number): LevelBlock {
  if ("reason" in read.level) return { level: id, state: "unknown", reason: read.level.reason };
  const { usedPercent, renewsAt, readAt } = read.level.value;
  return {
    level: id,
    state: "read",
    usedPercent,
    renewsAt,
    readAt,
    ageMs: now - readAt,
    pace: { lastHour: read.lastHour, today: read.today },
    emptyAt: reach(now, read.level.value, FULL_PERCENT, read.pace),
    // The level's own pace and no reset: what `measuredScenario` forecasts the shared week with.
    emptyAtForecast: "without-reset",
  };
}

function linesOf(plan: PacePlan | null, day: PlanDay | null): Lines {
  if (plan === null) return { todayLimit: unknown(NO_PLAN), stopLine: unknown(NO_PLAN) };
  return {
    todayLimit: day === null ? unknown("plan-names-no-day-for-now") : known(day.limitPercent),
    stopLine: plan.stopLinePercent === null ? unknown(NOT_IN_PLAN) : known(plan.stopLinePercent),
  };
}

function verdictOf(
  inForce: PlanInForce | null,
  line: PlanLine | null,
  lines: Lines,
  shared: Read<LevelNow>,
  fiveHour: Read<LevelNow>,
  now: number
): Verdict {
  if (inForce === null || inForce.state === "ended") {
    return { value: "no-plan", planState: inForce === null ? "none" : "ended" };
  }
  if ("reason" in shared) return { value: "unknown", code: "no-reading", reason: shared.reason };
  // Asked before the age of the weekly reading is: a window that is read has not renewed since,
  // and a full one stays full until it does, so the pause holds whatever that age.
  const window = valueOf(fiveHour);
  if (window !== null && window.usedPercent >= FULL_PERCENT) {
    return {
      value: "paused-by-five-hour-window",
      usedPercent: window.usedPercent,
      until: window.renewsAt,
    };
  }
  // A level read longer ago than a pace is measured from says nothing of now: a verdict from it
  // would set an old level against what the plan expects at this moment.
  if (now - shared.value.readAt > PACE_MAX_READING_AGE_MS) {
    return { value: "unknown", code: "reading-old", reason: "readings-too-old" };
  }
  const usedPercent = shared.value.usedPercent;
  const stopped = (
    [
      ["stop-line", lines.stopLine],
      ["today-limit", lines.todayLimit],
    ] as const
  ).find(([, limit]) => limit.known && usedPercent >= limit.value);
  if (stopped !== undefined && stopped[1].known) {
    return {
      value: "stopped-for-today",
      usedPercent,
      linePercent: stopped[1].value,
      line: stopped[0],
    };
  }
  // A roster or a reserve can constrain work without setting an hourly target.
  // Only recognize a reserve when the effective stop protects it in full.
  const { plan } = inForce.stored;
  const protectedReserve =
    plan.reservePoints !== null &&
    plan.stopLinePercent !== null &&
    plan.stopLinePercent <= FULL_PERCENT - plan.reservePoints;
  if (
    line === null &&
    (plan.working.length > 0 || plan.resting.length > 0 || protectedReserve) &&
    (plan.startsAt ?? plan.chosenAt) <= now &&
    plan.dailySharePoints === null &&
    plan.course.length === 0 &&
    !plan.targets.some((target) => target.level === "shared-week")
  ) {
    return { value: "no-pace-target", usedPercent };
  }
  const expectedPercent = line === null ? null : expectedPercentAt(line, now);
  if (expectedPercent === null) {
    return {
      value: "unknown",
      code: "no-expected-level",
      reason: line === null ? "plan-states-no-course" : "plan-not-begun",
    };
  }
  const tolerancePoints = inForce.stored.plan.tolerancePoints ?? DEFAULT_TOLERANCE_POINTS;
  const differencePoints = usedPercent - expectedPercent;
  const within = Math.abs(differencePoints) <= tolerancePoints;
  return {
    value: within ? "on-plan" : differencePoints > 0 ? "ahead" : "behind",
    usedPercent,
    expectedPercent,
    differencePoints,
    tolerancePoints,
  };
}

function todayBlock(
  plan: PacePlan | null,
  day: PlanDay | null,
  shared: LevelRead,
  measured: Scenario,
  now: number
): TodayBlock {
  if (plan === null) return { state: "unknown", reason: NO_PLAN };
  if (day === null) return { state: "unknown", reason: "plan-names-no-day-for-now" };
  const used = pointsUsed(shared.samples, day.startsAt, now);
  const level = valueOf(shared.level);
  return {
    state: "known",
    date: day.date,
    startsAt: day.startsAt,
    endsAt: day.endsAt,
    limitPercent: day.limitPercent,
    sharePoints: day.sharePoints === null ? unknown(NOT_IN_PLAN) : known(day.sharePoints),
    usedPoints: used === null ? unknown("no-readings") : known(used),
    leftPoints:
      level === null
        ? unknown("no-readings")
        : known(Math.max(0, day.limitPercent - level.usedPercent)),
    shareEnds: measured.todayLimit,
  };
}

function courseBlock(
  plan: PacePlan | null,
  line: PlanLine | null,
  byPlan: Scenario,
  now: number
): CourseBlock {
  if (plan === null) return { state: "none", reason: NO_PLAN };
  if (line === null) return { state: "none", reason: "plan-states-no-course" };
  const expected = expectedPercentAt(line, now);
  const stated = <T>(value: T | null): Known<T> =>
    value === null ? unknown(NOT_IN_PLAN) : known(value);
  return {
    state: "stated",
    startsAt: plan.startsAt ?? plan.chosenAt,
    startPercent: stated(plan.startPercent),
    days: plan.course,
    resetPlannedAt: stated(plan.resetPlannedAt),
    stopLinePercent: stated(plan.stopLinePercent),
    expectedPercentNow: expected === null ? unknown("plan-not-begun") : known(expected),
    newWorkStopsAt: byPlan.newWorkStops,
  };
}

function needsPrincipalOf(
  inForce: PlanInForce | null,
  reset: ResetBlock,
  linkFor: LinkFor | undefined
): NeedsPrincipal {
  const ask = inForce?.stored.plan.ask ?? null;
  const item = (name: Extract<NeedsPrincipal, { state: "item" }>["item"]): NeedsPrincipal => ({
    state: "item",
    item: name,
    ask: ask === null ? unknown(NO_ASK) : known(ask),
    askLink: ask === null ? unknown(NO_ASK) : askLinkOf(ask, linkFor),
  });
  // Only the account owner can use a reset or say that one was used.
  if (reset.state === "now") return item("press-reset");
  // A use is worth recording only while a reset still counts: one that has run out since has no
  // record left to correct.
  if (reset.state === "used" && reset.recorded.length > 0) return item("reset-looks-used");
  if (inForce === null) return item("choose-plan");
  return inForce.state === "ended" ? item("plan-ended") : { state: "nothing" };
}

function endsFirstOf(allowances: PaceRead["forecast"]["allowances"]): Known<LevelId> {
  const reached = allowances.find((a) => a.fillsAt.state === "reached");
  if (reached !== undefined) return known(reached.level);
  for (const allowance of allowances) {
    const timing = allowance.fillsAt;
    if (timing.state === "unknown" && promotionTimingUnknown(timing.reason))
      return unknown(timing.reason);
  }
  const timed = allowances
    .flatMap((a) => (a.fillsAt.state === "at" ? [{ level: a.level, at: a.fillsAt.earliest }] : []))
    .sort((a, b) => a.at - b.at);
  const [first] = timed;
  if (first !== undefined) return known(first.level);
  const failed = allowances.find((a) => a.fillsAt.state === "unknown");
  return unknown(
    failed?.fillsAt.state === "unknown"
      ? failed.fillsAt.reason
      : DOES_NOT_APPLY.everyLevelRenewsFirst
  );
}

/** The level that ends first in every case; an offer may act on one level and not on another. */
function endsFirstInEveryCase(
  reads: Readonly<Record<LevelId, LevelRead>>,
  now: number
): Known<LevelId> {
  const choices = LEVEL_IDS.reduce<AllowanceForecast[][]>(
    (chosen, id) => {
      const { level, pace } = reads[id];
      const paces: Read<PaceRange>[] =
        "reason" in pace ? [pace] : paceCases(pace.value).map((value) => ({ value }));
      const forecasts = paces.map((p) => allowanceForecast(id, now, level, p));
      return chosen.flatMap((before) => forecasts.map((f) => [...before, f]));
    },
    [[]]
  );
  return agreed(choices.map(endsFirstOf));
}

/** A weekly level since its week began; the five-hour window over all it was handed. */
const seriesSamples = (id: LevelId, read: LevelRead): readonly Sample[] =>
  id === "five-hour" ? read.all : read.samples;

/** The falls and the renewals that lie inside the series, oldest first. */
function eventsOf(
  reads: Readonly<Record<LevelId, LevelRead>>,
  uses: readonly WeekFall[]
): PaceEvent[] {
  const begins = (id: LevelId): number => seriesSamples(id, reads[id])[0]?.at ?? Infinity;
  const weekBegan = begins("shared-week");
  return [
    ...uses.filter((use) => use.seenAt >= weekBegan).map(resetUseEvent),
    ...LEVEL_IDS.flatMap((level) =>
      reads[level].renewals
        .filter((at) => at >= begins(level))
        .map((at) => ({ type: "renewal" as const, at, level }))
    ),
  ].sort((a, b) => a.at - b.at);
}

export function buildPaceRead(input: PaceReadInput): PaceRead {
  const { now } = input;
  const inForce = planInForce(input.plans, now);
  // A plan that has ended is still shown, but it no longer sets a limit or a line.
  const plan = inForce?.state === "active" ? inForce.stored.plan : null;
  const day = plan === null ? null : planDayAt(plan, now);
  const today: PaceWindow =
    day === null ? { ms: DAY_MS } : { ms: now - day.startsAt, from: day.startsAt };
  const promotions =
    input.promotionEvents === null
      ? null
      : foldPromotions(input.promotionEvents.filter((e) => e.appliedAt <= now));
  const reads: Readonly<Record<LevelId, LevelRead>> = {
    "shared-week": readLevel(input.weekly, "shared-week", now, today, promotions),
    "fable-week": readLevel(input.weekly, "fable-week", now, today, promotions),
    "five-hour": readLevel(input.recent, "five-hour", now, today, promotions),
  };
  const shared = reads["shared-week"];
  const fable = reads["fable-week"];
  const lines = linesOf(plan, day);
  const line = plan === null ? null : planLine(plan);
  const sharedNow = valueOf(shared.level);
  const fableNow = valueOf(fable.level);
  const facts = resetFacts({
    now,
    events: input.promotionEvents,
    shared: sharedNow,
    fable: fableNow,
    share: input.fableShare,
    stopLinePercent: lines.stopLine.known ? lines.stopLine.value : null,
    weekly: input.weekly,
    history: input.resetHistory === undefined ? input.weekly : input.resetHistory,
    // Not the paces measured above: the reset is judged with the pace `capacity recommend` uses.
    recent: input.recent,
  });
  const withoutReset = measuredScenario(now, shared.level, shared.pace, lines);
  const withReset = measuredWithReset({
    now,
    shared: shared.level,
    fable: fable.level,
    sharedPace: shared.pace,
    fablePace: fable.pace,
    lines,
    reset: facts.reset,
    due: facts.due,
  });
  const byPlan = planForecast(plan, line, sharedNow?.renewsAt ?? null, lines, input.fableShare);
  const allowances = LEVEL_IDS.map((id) =>
    allowanceForecast(id, now, reads[id].level, reads[id].pace)
  );
  const levelValue = <T>(read: LevelRead, pick: (level: LevelNow) => T): Known<T> =>
    "reason" in read.level ? unknown(read.level.reason) : known(pick(read.level.value));
  const reset: ResetBlock =
    facts.block.state === "none"
      ? facts.block
      : {
          ...facts.block,
          state:
            facts.block.state === "not-yet" || facts.block.state === "now"
              ? withReset.moment.when.state === "reached"
                ? "now"
                : "not-yet"
              : facts.block.state,
          moment: withReset.moment,
          // Of the reset the forecast is made with; with none to use, the reason there is none.
          lostIfUsedNow:
            "reason" in facts.reset
              ? noLoss(facts.reset.reason)
              : lostIfUsedNow(facts.reset.value.clears, sharedNow, fableNow, input.fableShare),
        };
  const offers = LEVEL_IDS.flatMap((id) => forecastOffers(id, reads[id].offers));
  return {
    kind: "pace",
    forecastOfferBasis:
      promotions === null ? unknown("promotions-unreadable") : known("recorded-history" as const),
    ...(offers.length === 0 ? {} : { forecastOffers: offers }),
    assembledAt: now,
    plan: planBlock(inForce, planPaceNow(inForce, line, now, input.fableShare), input.linkFor),
    recentPlans: recentPlans(input.plans, inForce),
    verdict: verdictOf(inForce, line, lines, shared.level, reads["five-hour"].level, now),
    levels: LEVEL_IDS.map((id) => levelBlock(id, reads[id], now)),
    endsFirst: endsFirstInEveryCase(reads, now),
    today: todayBlock(plan, day, shared, withoutReset, now),
    course: courseBlock(
      plan,
      line,
      plan?.resetPlannedAt == null ? byPlan.withoutReset : byPlan.withReset,
      now
    ),
    forecast: {
      level: "shared-week",
      allowances,
      inputs: {
        usedPercent: levelValue(shared, (l) => l.usedPercent),
        readAt: levelValue(shared, (l) => l.readAt),
        renewsAt: levelValue(shared, (l) => l.renewsAt),
        todayLimitPercent: lines.todayLimit,
        stopLinePercent: lines.stopLine,
        paces: [shared.lastHour, shared.today],
        fablePaces: [fable.lastHour, fable.today],
        fableUsedPercent: levelValue(fable, (l) => l.usedPercent),
        sharedPointsPerFablePoint:
          input.fableShare === null ? unknown("no-fable-reading") : known(input.fableShare),
      },
      measured: { withoutReset, withReset: withReset.scenario, resetMoment: withReset.moment },
      plan: byPlan,
    },
    behindPlan: unusedAtRenewal(shared.level, shared.pace),
    reset,
    roster: rosterBlock(inForce),
    needsPrincipal: needsPrincipalOf(inForce, reset, input.linkFor),
    series: LEVEL_IDS.map((level) => ({
      level,
      points: changePoints(seriesSamples(level, reads[level])).map(
        (s) => [s.at, s.usedPercent] as const
      ),
    })),
    events: eventsOf(reads, facts.uses),
  };
}
