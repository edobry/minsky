/**
 * Which messages about the Claude plan the account owner should get now (mt#6091).
 *
 * Pure: no clock, store, network or time zone of its own. It looks at the stored weekly readings,
 * the sampler's tick outcomes and the recorded resets, and returns every notice that is true at
 * `now`. It does not know what was sent before. Each notice carries a key made of times from the
 * stored data, and `notice-outbox.ts` sends one key once, so asking again, a restart or a late
 * check never makes a second message.
 *
 * Every text with levels says when they were read, by the reading's own time: a message may be
 * read an hour after it was sent, and by then the levels may be different.
 *
 * What cannot be judged is left out of `judged`: unknown is not the same as "not true", and the
 * outbox keeps an unsent notice of an unjudged kind instead of dropping it.
 *
 * The rules for using a reset (95%, the renewal comes first) stay in `reset-strategy.ts`. Its text
 * is written for an agent, so the texts here are built from its fields.
 *
 * "Capacity is back" needs no recorded reset: it is read from two answers in a row with the fall
 * rule of `reset-use.ts`. A wait started by a chat ends on it (`capacity-wait.ts`).
 */
import { recentPaceFrom } from "./recommendation";
import { RECENT_WINDOW_MS, type RecentReading } from "./recent-history";
import {
  countingSince,
  RESET_AT_PERCENT,
  resetStrategy,
  type ResetStrategy,
} from "./reset-strategy";
import {
  FABLE_SCOPE,
  SAME_RENEWAL_MS,
  SHARED_SCOPE,
  unusedGrants,
  WEEK_MINUTES,
  weekFell,
  type CountingGrant,
  type WeekLevels,
  type WeekReading,
} from "./reset-use";
import type { GrantView } from "./promotions";
import type { SampleOutcome } from "./sampler";

export type NoticeKind = "stopped" | "renewed" | "capacity-back" | "reset-due" | "shared-due";

export interface PlanNotice {
  /** Made of times from the stored data only; the same event always has the same key. */
  readonly key: string;
  readonly kind: NoticeKind;
  readonly text: string;
  /** False = delivered without a sound. */
  readonly ring: boolean;
  /** When the reading or tick that made this true was taken. */
  readonly triggeredAt: number;
  /** The key of another notice that this text already says; it is not sent as well. */
  readonly covers: string | null;
  /** From this moment on the text is no longer true, whatever can be read then; null = no end. */
  readonly trueUntil: number | null;
}

export interface NoticeDecision {
  readonly notices: readonly PlanNotice[];
  /** The kinds that could be decided either way. */
  readonly judged: readonly NoticeKind[];
  /** True when a source could not be read or made no sense, so the check must count as failed. */
  readonly incomplete: boolean;
}

export interface ClaudeTick {
  readonly at: number;
  readonly outcome: SampleOutcome;
}

export interface NoticeInput {
  readonly now: number;
  /** IANA zone the texts are written in. */
  readonly timeZone: string;
  /** The sampler's latest Claude outcomes in the order they were recorded; null = unreadable. */
  readonly ticks: readonly ClaudeTick[] | null;
  /** The account's weekly readings from the week before this one on, oldest first; null = unreadable. */
  readonly readings: readonly RecentReading[] | null;
  /**
   * The steps in which a week fell since `fallsNeededSince` (see `reset-falls.ts`); null =
   * unreadable. Without them a reset that was already used would be named again.
   */
  readonly falls: readonly WeekReading[] | null;
  /** How many shared points one Fable point takes; null = unknown. */
  readonly fableShare: number | null;
  /** The account's evaluated reset grants; null = unreadable, which is not the same as none. */
  readonly grants: readonly GrantView[] | null;
}

/**
 * Failed Claude ticks in a row, one a minute, before a message: three missed 60-minute checks.
 * Ticks are counted and not hours, so a sleeping Mac is not a stoppage.
 */
export const STOPPED_TICKS = 180;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
/** Past this age a reading no longer says how full a week is now: readings count as stopped. */
const READING_MAX_AGE_MS = STOPPED_TICKS * MINUTE_MS;
/** A weekday names a day without doubt only within a week. */
const WEEKDAY_ALONE_MS = 6 * DAY_MS;
const FULL_PERCENT = 100;
/** Below one shared point a reset gives back nothing worth naming. */
const LEAST_POINTS_BACK = 1;

const FABLE = "Fable";
const SHARED_WEEK = "shared Claude week";
const WHERE = "Claude > Settings > Usage.";

/** One answer of the provider with both weekly allowances. */
interface Answer {
  readonly observedAt: number;
  readonly renewsAt: number;
  readonly shared: number;
  readonly fable: number;
}

const whole = (n: number): string => String(Math.round(n));
const hours = (ms: number): string => `${Math.round(ms / HOUR_MS)} h`;
/** Renewal times are whole minutes; rounding keeps a stray millisecond out of keys and texts. */
const toMinute = (at: number): number => Math.round(at / MINUTE_MS) * MINUTE_MS;
const keyTime = (at: number): string => `${new Date(toMinute(at)).toISOString().slice(0, 16)}Z`;
const sameWeek = (a: Answer, b: Answer): boolean =>
  Math.abs(a.renewsAt - b.renewsAt) <= SAME_RENEWAL_MS;
const figures = ({ fable, shared }: Answer): string =>
  `${FABLE} ${whole(fable)}%, ${SHARED_WEEK} ${whole(shared)}%`;

/** Times as a person reads them, in one zone. */
function timesIn(timeZone: string) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  // Assembled from parts so the text does not vary with the ICU version.
  const partsOf = (at: number) => {
    const parts = format.formatToParts(at);
    const p = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((x) => x.type === type)?.value ?? "";
    return {
      weekday: p("weekday"),
      date: `${p("month")} ${p("day")}`,
      clock: `${p("hour")}:${p("minute")} ${p("dayPeriod")}`,
    };
  };
  const dated = (at: number): string => {
    const { date, clock } = partsOf(at);
    return `${date}, ${clock}`;
  };
  const full = (at: number): string => `${partsOf(at).weekday} ${dated(at)}`;
  return {
    /** `Mar 8, 2:59 AM` */
    dated,
    /** `Tue Dec 29, 2:00 AM` */
    full,
    /** `Tue 2:00 AM`, or with the date when the weekday alone could mean another week. */
    past(at: number, now: number): string {
      const { weekday, clock } = partsOf(at);
      return now - at < WEEKDAY_ALONE_MS ? `${weekday} ${clock}` : full(at);
    },
    /** When a reading was taken: `8:29 PM`, or `Tue 8:29 PM` when that was not today. */
    read(at: number, now: number): string {
      const then = partsOf(at);
      return then.date === partsOf(now).date && now - at < DAY_MS ? then.clock : this.past(at, now);
    },
    /** `3:18 PM`, or with the day when that was more than a day ago. */
    clock(at: number, now: number): string {
      return now - at < DAY_MS ? partsOf(at).clock : this.past(at, now);
    },
  };
}
type Times = ReturnType<typeof timesIn>;

/**
 * The complete answers up to `now`, oldest first. An answer without both allowances, or with two
 * different weeks, cannot be compared. `latest` says what the newest one was: a week that has not
 * started yet (nothing used, no renewal time) is normal, anything else unusable is not.
 */
function answersOf(readings: readonly RecentReading[], now: number) {
  const groups = new Map<number, RecentReading[]>();
  for (const r of readings) {
    if (r.durationMinutes !== WEEK_MINUTES || r.observedAt > now) continue;
    groups.set(r.observedAt, [...(groups.get(r.observedAt) ?? []), r]);
  }
  const answers: Answer[] = [];
  let latest: "none" | "usable" | "not-started" | "unusable" = "none";
  for (const [observedAt, rows] of [...groups].sort(([a], [b]) => a - b)) {
    const shared = rows.find((r) => r.scope === SHARED_SCOPE);
    const fable = rows.find((r) => r.scope === FABLE_SCOPE);
    latest = "unusable";
    if (shared?.usedPercent === 0 && shared.resetAt === null) latest = "not-started";
    if (shared === undefined || shared.usedPercent === null || shared.resetAt === null) continue;
    if (fable === undefined || fable.usedPercent === null) continue;
    // An unused allowance may come without a renewal time.
    const fableRenewsAt =
      fable.resetAt ?? (fable.usedPercent === 0 ? shared.resetAt : Number.NEGATIVE_INFINITY);
    if (Math.abs(shared.resetAt - fableRenewsAt) > SAME_RENEWAL_MS) continue;
    latest = "usable";
    answers.push({
      observedAt,
      renewsAt: toMinute(shared.resetAt),
      shared: shared.usedPercent,
      fable: fable.usedPercent,
    });
  }
  return { answers, latest };
}

function stoppedNotice(
  ticks: readonly ClaudeTick[],
  last: Answer | null,
  now: number,
  times: Times
): PlanNotice | null {
  const success = ticks.findLastIndex(
    ({ outcome }) => outcome === "accepted" || outcome === "unchanged"
  );
  const lastSuccess = ticks[success];
  const trigger = ticks[success + STOPPED_TICKS];
  // Without a success in sight there is no event to name, only a sampler that never worked.
  if (lastSuccess === undefined || trigger === undefined) return null;
  const text =
    last === null
      ? `Conductor could not read or store a Claude reading for ${hours(now - lastSuccess.at)}.`
      : [
          `Conductor has had no Claude reading for ${hours(now - last.observedAt)}.`,
          `Last: ${times.clock(last.observedAt, now)}, ${figures(last)}.`,
          last.renewsAt > now
            ? `The week renews ${times.full(last.renewsAt)} and I will not see it until readings return.`
            : `The week renewed ${times.past(last.renewsAt, now)} and I have not seen it.`,
        ].join(" ");
  return {
    key: `stopped/${keyTime(lastSuccess.at)}`,
    kind: "stopped",
    text: `${text} Tell the Conductor chat.`,
    ring: false,
    triggeredAt: trigger.at,
    covers: null,
    trueUntil: null,
  };
}

/** The start of the current week, when the stored readings show the week before it as well. */
function renewedNotice(answers: readonly Answer[], now: number, times: Times): PlanNotice | null {
  const newest = answers.at(-1);
  if (newest === undefined) return null;
  const start = answers.findIndex((a) => sameWeek(a, newest));
  const first = answers[start];
  const before = answers[start - 1];
  if (first === undefined || before === undefined || before.renewsAt >= first.renewsAt) return null;
  // The clock tells a renewal. While the old week still ran, only its renewal time moved, as a used
  // reset may do.
  if (first.observedAt < before.renewsAt - SAME_RENEWAL_MS) return null;
  // After more than a week without readings, the week now running began later than the last one seen
  // ended. Otherwise the two are the same, give or take a change to or from summer time.
  const weekStart = newest.renewsAt - WEEK_MS;
  const skipped = weekStart - before.renewsAt > DAY_MS && weekStart <= first.observedAt;
  const renewedAt = skipped ? weekStart : before.renewsAt;
  const late = first.observedAt - renewedAt;
  const asOf = `At ${times.read(newest.observedAt, now)}`;
  return {
    key: `renewed/${keyTime(newest.renewsAt)}`,
    kind: "renewed",
    text: [
      `Claude week renewed ${times.past(renewedAt, now)}.`,
      `${asOf}: ${figures(newest)}.`,
      `Next renewal ${times.full(newest.renewsAt)}.`,
      ...(late > HOUR_MS
        ? [`Seen ${hours(late)} late: no reading until ${times.clock(first.observedAt, now)}.`]
        : []),
    ].join(" "),
    ring: false,
    triggeredAt: first.observedAt,
    covers: null,
    trueUntil: null,
  };
}

/** The steps in which a week fell before it renewed, oldest first. */
function fallsIn(answers: readonly Answer[]): { before: Answer; after: Answer }[] {
  const levels = (a: Answer) => ({ ...a, at: a.observedAt });
  const out: { before: Answer; after: Answer }[] = [];
  answers.forEach((after, i) => {
    const before = answers[i - 1];
    if (before !== undefined && weekFell(levels(before), levels(after)))
      out.push({ before, after });
  });
  return out;
}

/**
 * One notice for every fall of this week that left both allowances under 95%. A Fable reset that
 * leaves the shared week nearly full frees nothing, so it is not one. One answer is enough: waiting
 * for a second would delay every waiting chat by another check.
 */
function backNotices(answers: readonly Answer[], now: number, times: Times): PlanNotice[] {
  const free = ({ shared, fable }: Answer) => shared < RESET_AT_PERCENT && fable < RESET_AT_PERCENT;
  return fallsIn(answers)
    .filter(({ after }) => free(after) && after.renewsAt > now)
    .map(({ before, after }) => {
      const back = before.shared - after.shared;
      const points = back >= LEAST_POINTS_BACK ? `: ${whole(back)} shared points back` : "";
      return {
        key: `back/${keyTime(after.observedAt)}`,
        kind: "capacity-back" as const,
        text:
          `Claude capacity is back at ${times.clock(after.observedAt, now)}. ` +
          `${FABLE} ${whole(before.fable)}% to ${whole(after.fable)}%, ` +
          `${SHARED_WEEK} ${whole(before.shared)}% to ${whole(after.shared)}%${points}. ` +
          `Good until the week renews ${times.full(after.renewsAt)}. ` +
          "Waiting chats are woken; you need not tell anyone.",
        // The owner used the reset himself: this only confirms that it was seen.
        ring: false,
        triggeredAt: after.observedAt,
        covers: null,
        trueUntil: after.renewsAt,
      };
    });
}

/** How many of this grant's resets look used since it was confirmed. */
const usesOf = ({ uses }: ResetStrategy, id: string): number =>
  (uses ?? []).filter((u) => u.id === id).length;

/** `(2 left, use by Mar 8, 2:59 AM)`; an unknown count is left out. */
function resetFacts(strategy: ResetStrategy, times: Times): string {
  const { reset } = strategy;
  if (reset === null) return "";
  const useBy = `use by ${times.dated(reset.expiresAt)}`;
  if (reset.count === null || (reset.clears === "whole-week" && reset.count === 1)) {
    return `(${useBy})`;
  }
  return `(${reset.count - usesOf(strategy, reset.id)} left, ${useBy})`;
}

type Ask = (grants: readonly GrantView[], history: readonly WeekReading[]) => ResetStrategy | null;

/**
 * The strategy for the first unused reset that gives back at least one shared point, or an unknown
 * number. A Fable reset can be worth nothing while a whole-week one behind it is worth a lot.
 */
function helpfulReset(
  first: ResetStrategy | null,
  grants: readonly GrantView[],
  ask: Ask
): ResetStrategy | null {
  const uses = first?.uses ?? [];
  let left = unusedGrants(
    grants.filter((g): g is CountingGrant => g.confirmedShownAt !== null),
    uses
  );
  for (let strategy = first; strategy !== null && strategy.reset !== null; ) {
    const { id } = strategy.reset;
    const back = strategy.sharedPointsBack;
    if (back === null || back >= LEAST_POINTS_BACK) return { ...strategy, uses };
    left = left.filter((g) => g.id !== id);
    // The used ones are already out, so the history has nothing more to say.
    strategy = ask(left, []);
  }
  return null;
}

function resetDueText(strategy: ResetStrategy, answer: Answer, now: number, times: Times): string {
  const { reset, sharedPointsBack: back } = strategy;
  if (reset === null) throw new Error("a reset is due but none is named");
  const facts = resetFacts(strategy, times);
  const gain =
    back === null || back < LEAST_POINTS_BACK
      ? ""
      : ` and about ${whole(back)} shared points come back`;
  const use =
    reset.clears === "whole-week"
      ? `Time to use the whole-week reset ${facts}: ${FABLE} and the ${SHARED_WEEK} go to 0.`
      : `Time to use a ${FABLE} reset ${facts}: ${FABLE} goes to 0${gain}.`;
  return (
    `At ${times.read(answer.observedAt, now)} ${FABLE} was at ${whole(answer.fable)}%, ` +
    `the ${SHARED_WEEK} at ${whole(answer.shared)}%. ` +
    `${use} ${WHERE} Week renews ${times.full(answer.renewsAt)}.`
  );
}

function sharedDueText(
  answer: Answer,
  helpful: ResetStrategy | null,
  why: string,
  now: number,
  times: Times
): string {
  const head =
    `At ${times.read(answer.observedAt, now)} the ${SHARED_WEEK} was at ` +
    `${whole(answer.shared)}%, ${FABLE} at ${whole(answer.fable)}%.`;
  const renews = times.full(answer.renewsAt);
  if (helpful === null || helpful.reset === null) {
    return `${head} At ${FULL_PERCENT}% all Claude work stops until it renews ${renews}. ${why}`;
  }
  const { reset, sharedPointsBack: back } = helpful;
  const name = reset.clears === "whole-week" ? "whole-week" : FABLE;
  const amount =
    back === null
      ? `the shared points ${FABLE} used, amount unknown`
      : `about ${whole(back)} shared points`;
  return (
    `${head} A ${name} reset would give back ${amount} ${resetFacts(helpful, times)}. ` +
    `${WHERE} Week renews ${renews}.`
  );
}

/** Both notices about a week that is nearly full, from an answer recent enough to act on. */
function dueNotices(
  answers: readonly Answer[],
  answer: Answer,
  grants: readonly GrantView[],
  falls: readonly WeekReading[],
  input: NoticeInput,
  times: Times
): PlanNotice[] {
  const { now, fableShare } = input;
  const recent = answers.filter((a) => a.observedAt >= now - RECENT_WINDOW_MS);
  const paceOf = (used: (a: Answer) => number): number | null =>
    recentPaceFrom(
      recent.map((a) => ({
        observedAt: a.observedAt,
        usedPercent: used(a),
        resetAt: a.renewsAt,
      })),
      now
    );
  const sharedPace = paceOf((a) => a.shared);
  const fablePace = paceOf((a) => a.fable);
  const week = {
    durationMinutes: WEEK_MINUTES,
    resetAt: answer.renewsAt,
    observedAt: answer.observedAt,
  };
  const ask: Ask = (from, history) =>
    resetStrategy({
      now,
      grants: from,
      history,
      readings: [
        { ...week, scope: SHARED_SCOPE, usedPercent: answer.shared, share: null },
        { ...week, scope: FABLE_SCOPE, usedPercent: answer.fable, share: fableShare },
      ],
      pacePerHour: {
        ...(sharedPace === null ? {} : { [`${SHARED_SCOPE}/${WEEK_MINUTES}`]: sharedPace }),
        ...(fablePace === null ? {} : { [`${FABLE_SCOPE}/${WEEK_MINUTES}`]: fablePace }),
      },
      hard: false,
    });
  const strategy = ask(grants, falls);
  // The last part counts the falls of this week that took the level of this notice from 95% or
  // more to under it, so that a crossing after a used reset has a key of its own and is told again.
  // A fall that left the level nearly full is no second crossing and must not ring a second time.
  const weekStart = answer.renewsAt - WEEK_MS;
  const weekFalls = fallsIn(answers).filter(({ after }) => after.observedAt > weekStart);
  const cleared = (level: (a: Answer) => number): number =>
    weekFalls.filter(
      ({ before, after }) => level(before) >= RESET_AT_PERCENT && level(after) < RESET_AT_PERCENT
    ).length;
  const count = { "reset-due": cleared((a) => a.fable), "shared-due": cleared((a) => a.shared) };
  const keyOf = (kind: "reset-due" | "shared-due") =>
    `${kind}/${keyTime(answer.renewsAt)}/${count[kind]}`;

  const state = strategy?.state;
  const helpful = helpfulReset(strategy, grants, ask);
  // The rule of `renewal-comes-first`, which itself only answers while a reset is recorded. A reset
  // that helps and is lost before the renewal is still worth using.
  const renewsFirst =
    sharedPace !== null &&
    sharedPace * ((answer.renewsAt - now) / HOUR_MS) < FULL_PERCENT - answer.shared;
  const sharedDue =
    answer.shared >= RESET_AT_PERCENT &&
    (!renewsFirst || (state === "shared-week-nearly-full" && helpful !== null));

  // Both speak of this week, and a named reset can be used only until its own end.
  const trueUntil = (named: ResetStrategy | null): number =>
    Math.min(answer.renewsAt, named?.reset?.expiresAt ?? answer.renewsAt);

  const out: PlanNotice[] = [];
  if (strategy !== null && state === "use-reset-now") {
    out.push({
      key: keyOf("reset-due"),
      kind: "reset-due",
      text: resetDueText(strategy, answer, now, times),
      ring: true,
      triggeredAt: answer.observedAt,
      covers: sharedDue ? keyOf("shared-due") : null,
      trueUntil: trueUntil(strategy),
    });
  }
  if (sharedDue) {
    const unconfirmed = grants.some(
      (g) =>
        (g.status === "active" || g.status === "start-unverified") &&
        g.confirmedShownAt === null &&
        g.availability !== "not-shown"
    );
    const why =
      strategy !== null
        ? "No reset would help now."
        : unconfirmed
          ? "The recorded reset is not confirmed."
          : "No reset is recorded.";
    out.push({
      key: keyOf("shared-due"),
      kind: "shared-due",
      text: sharedDueText(answer, helpful, why, now, times),
      ring: true,
      triggeredAt: answer.observedAt,
      covers: null,
      trueUntil: trueUntil(helpful),
    });
  }
  return out;
}

/**
 * From when the falls must be read, or null when no notice could name a reset now. Below 95%
 * nothing depends on them, so most checks need none.
 */
export function fallsNeededSince(
  readings: readonly RecentReading[],
  grants: readonly GrantView[],
  now: number
): number | null {
  const nearlyFull = readings.some(
    (r) =>
      r.observedAt <= now &&
      now - r.observedAt <= READING_MAX_AGE_MS &&
      (r.usedPercent ?? 0) >= RESET_AT_PERCENT
  );
  return nearlyFull ? countingSince(grants) : null;
}

/** How old the last database read may get before the next check reads again regardless. */
export const DATABASE_READ_EVERY_MS = 5 * MINUTE_MS;
/** A tick is stamped before its reading is stored, so one this much older still counts as new. */
const TICK_STORED_WITHIN_MS = MINUTE_MS;

/**
 * Whether a check that runs every minute should read the database now. A new reading shows first
 * as an `accepted` tick in the local tick file, so most checks need no connection: the load stays
 * what it was at one check in five minutes, and a fall is still filed within a minute.
 */
export function databaseReadDue(
  ticks: readonly ClaudeTick[] | null,
  lastReadAt: number | null,
  now: number
): boolean {
  if (lastReadAt === null || lastReadAt > now) return true;
  if (now - lastReadAt >= DATABASE_READ_EVERY_MS) return true;
  return (ticks ?? []).some(
    (t) => t.outcome === "accepted" && t.at <= now && t.at > lastReadAt - TICK_STORED_WITHIN_MS
  );
}

/** Both levels of the newest complete answer up to `now`; null when there is none. */
export function newestLevels(readings: readonly RecentReading[], now: number): WeekLevels | null {
  const newest = answersOf(readings, now).answers.at(-1);
  if (newest === undefined) return null;
  const { observedAt: at, renewsAt, shared, fable } = newest;
  return { at, renewsAt, shared, fable };
}

/** Every notice that is true at `now`, and which kinds could be judged at all. */
export function decideNotices(input: NoticeInput): NoticeDecision {
  const { now, ticks, readings, falls, grants } = input;
  const times = timesIn(input.timeZone);
  const notices: PlanNotice[] = [];
  const judged: NoticeKind[] = [];
  const { answers, latest } = answersOf(readings ?? [], now);
  const answer = answers.at(-1) ?? null;

  if (ticks !== null) {
    judged.push("stopped");
    const stopped = stoppedNotice(ticks, answer, now, times);
    if (stopped !== null) notices.push(stopped);
  }
  // A week that has already ended says nothing about the one now running.
  if (answer !== null && latest === "usable" && answer.renewsAt > now) {
    judged.push("renewed");
    const renewed = renewedNotice(answers, now, times);
    if (renewed !== null) notices.push(renewed);
    judged.push("capacity-back");
    notices.push(...backNotices(answers, now, times));
    if (grants !== null && falls !== null && now - answer.observedAt <= READING_MAX_AGE_MS) {
      judged.push("reset-due", "shared-due");
      notices.push(...dueNotices(answers, answer, grants, falls, input, times));
    }
  }
  return {
    notices,
    judged,
    incomplete:
      ticks === null ||
      readings === null ||
      falls === null ||
      grants === null ||
      latest === "unusable",
  };
}
