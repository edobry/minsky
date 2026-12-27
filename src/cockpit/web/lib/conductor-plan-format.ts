/**
 * How the plan view writes times, spans, numbers and the reasons for "unknown".
 *
 * A time on the same calendar day as now is written without a day; within a few days it carries
 * its weekday; further away it is a date. `timeZone` is the reader's zone (the browser's when
 * left out); tests pass one so that their sentences do not depend on the machine.
 */
import type { DoesNotApplyReason } from "@minsky/domain/capacity/pace-read-types";
import { UNREAD, type WhenAt } from "./conductor-plan-schema";

export type Clock = { now: number; timeZone?: string };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const FIVE_MINUTES = 5 * MINUTE;

const formatters = new Map<string, Intl.DateTimeFormat>();
function part(ms: number, clock: Clock, options: Intl.DateTimeFormatOptions): string {
  const key = `${clock.timeZone ?? ""}|${JSON.stringify(options)}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", { ...options, timeZone: clock.timeZone });
    formatters.set(key, formatter);
  }
  // Some engines put a narrow no-break space before AM and PM.
  return formatter.format(ms).replace(/\u202f/g, " ");
}

export const clockTime = (ms: number, clock: Clock) =>
  part(ms, clock, { hour: "numeric", minute: "2-digit" });
export const dateOnly = (ms: number, clock: Clock) =>
  part(ms, clock, { month: "short", day: "numeric" });
const weekday = (ms: number, clock: Clock, width: "short" | "long") =>
  part(ms, clock, { weekday: width });
export const weekdayShort = (ms: number, clock: Clock) => weekday(ms, clock, "short");

function dayIndex(ms: number, clock: Clock): number {
  const [month = 1, day = 1, year = 1970] = part(ms, clock, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .split("/")
    .map(Number);
  return Date.UTC(year, month - 1, day) / DAY;
}

/** Whether `ms` is at a calendar midnight where the reader is. */
export const isMidnight = (ms: number, clock: Clock) =>
  part(ms, clock, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) === "00:00";

type DayKind = "today" | "weekday" | "date";
function dayKind(ms: number, clock: Clock): DayKind {
  const days = dayIndex(ms, clock) - dayIndex(clock.now, clock);
  if (days === 0) return "today";
  // A weekday names one day only this near: six days ahead, three back.
  return days > 0 ? (days <= 6 ? "weekday" : "date") : days >= -3 ? "weekday" : "date";
}
const farDate = (ms: number, clock: Clock) =>
  ms < clock.now ? `${dateOnly(ms, clock)}, ${clockTime(ms, clock)}` : dateOnly(ms, clock);

/** "12:20 AM", "Thu 12:20 AM" or a date. */
export function moment(ms: number, clock: Clock): string {
  const kind = dayKind(ms, clock);
  if (kind === "today") return clockTime(ms, clock);
  if (kind === "date") return farDate(ms, clock);
  return `${weekday(ms, clock, "short")} ${clockTime(ms, clock)}`;
}

/** "today at 12:20 AM", "Thursday at 12:20 AM" or a date. */
export function momentLong(ms: number, clock: Clock): string {
  const kind = dayKind(ms, clock);
  if (kind === "today") return `today at ${clockTime(ms, clock)}`;
  if (kind === "date") return farDate(ms, clock);
  return `${weekday(ms, clock, "long")} at ${clockTime(ms, clock)}`;
}

/** "about 12:20 AM" or "Thu about 12:20 AM": the short form, as written on the picture. */
export function about(ms: number, clock: Clock): string {
  const kind = dayKind(ms, clock);
  if (kind === "today") return `about ${clockTime(ms, clock)}`;
  if (kind === "date") return `about ${dateOnly(ms, clock)}`;
  return `${weekday(ms, clock, "short")} about ${clockTime(ms, clock)}`;
}

/** "today about 12:30 PM" or "Thursday about 12:20 AM": the form used in a sentence. */
export function aboutLong(ms: number, clock: Clock): string {
  const kind = dayKind(ms, clock);
  if (kind === "today") return `today about ${clockTime(ms, clock)}`;
  if (kind === "date") return `about ${dateOnly(ms, clock)}`;
  return `${weekday(ms, clock, "long")} about ${clockTime(ms, clock)}`;
}

/** The middle of a range, on a five-minute mark: where the picture puts a label, never a time said. */
export const midOf = (range: WhenAt) =>
  Math.round((range.earliest + range.latest) / 2 / FIVE_MINUTES) * FIVE_MINUTES;
/** Whether both ends of a range are shown as the same minute, so that it is one time. */
export const isOneTime = (range: WhenAt) =>
  Math.floor(range.earliest / MINUTE) === Math.floor(range.latest / MINUTE);

/** A forecast time as the range the read gave. */
export function span(range: WhenAt, clock: Clock): string {
  const { earliest, latest } = range;
  if (isOneTime(range)) return moment(earliest, clock);
  if (dayIndex(earliest, clock) !== dayIndex(latest, clock)) {
    return `between ${moment(earliest, clock)} and ${moment(latest, clock)}`;
  }
  const times = `between ${clockTime(earliest, clock)} and ${clockTime(latest, clock)}`;
  const kind = dayKind(earliest, clock);
  if (kind === "today") return times;
  return `${kind === "date" ? dateOnly(earliest, clock) : weekday(earliest, clock, "short")} ${times}`;
}

/**
 * A forecast range in words. A range with an open end has no real latest time (the slow pace
 * does not get there before the level renews), so only its earliest time is said: "not before".
 */
export function rangeWords(range: WhenAt, clock: Clock, long = false): string {
  if (range.open) return `not before ${(long ? momentLong : moment)(range.earliest, clock)}`;
  const { earliest, latest } = range;
  if (isOneTime(range)) return (long ? aboutLong : about)(earliest, clock);
  if (!long || dayIndex(earliest, clock) !== dayIndex(latest, clock)) return span(range, clock);
  const kind = dayKind(earliest, clock);
  let day = weekday(earliest, clock, "long");
  if (kind === "today") day = "today";
  if (kind === "date") day = dateOnly(earliest, clock);
  return `${day} between ${clockTime(earliest, clock)} and ${clockTime(latest, clock)}`;
}

/**
 * A forecast time on the picture, where room is short: "Sat 5 AM to Mon 9 PM", or the day once
 * when both ends are on it. Open ends and single times are worded as in the sentences.
 */
export function pictureTime(range: WhenAt, clock: Clock): string {
  if (range.open || isOneTime(range)) return rangeWords(range, clock);
  const time = (ms: number) =>
    ms % HOUR === 0 ? part(ms, clock, { hour: "numeric" }) : clockTime(ms, clock);
  const end = (ms: number) =>
    dayKind(ms, clock) === "today" ? time(ms) : `${weekday(ms, clock, "short")} ${time(ms)}`;
  const { earliest, latest } = range;
  const sameDay = dayIndex(earliest, clock) === dayIndex(latest, clock);
  return `${end(earliest)} to ${sameDay ? time(latest) : end(latest)}`;
}

/** "50 min", "3 h 20 min", "4 d 14 h". */
export function duration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / MINUTE));
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  const rest = minutes % 60;
  if (days > 0) return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  if (hours > 0) return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`;
  return `${rest} min`;
}

/** A number with at most one decimal. */
export const num = (value: number) => String(Math.round(value * 10) / 10);
export const pct = (value: number) => `${num(value)}%`;

export const IF_NO_RESET = " if no reset is used";

const REASONS: Record<string, string> = {
  "levels-or-share-unknown": "the levels or their share of the week are unknown",
  "plan-not-begun": "the plan has not begun",
  "plan-states-no-start-level": "the plan states no level to start from",
  "plan-states-no-course": "the plan states no course",
  "readings-too-old": "the last reading is too old",
  "history-unavailable": "the usage history can't be read",
  "renewed-since-last-reading": "it renewed since the last reading",
  "span-too-short": "the readings span too short a time",
  "too-few-readings": "too few readings yet",
  "readings-unknown": "the stored readings can't be read",
  "weeks-renew-at-different-times": "the shared week and Fable's week renew at different times",
  "no-plan": "no plan is set",
  "not-signed-in": "Claude Code isn't signed in on the computer running Minsky",
  "untrusted-caller": "this device isn't verified as the owner of this cockpit",
  "store-unavailable": "the plan store can't be read",
  network: "the cockpit didn't answer",
  denied: "this device isn't allowed to read it",
  "missing-route": "this cockpit doesn't offer the plan read yet",
  "http-error": "the cockpit answered with an error",
  "empty-answer": "the cockpit's answer was empty or not JSON",
  "unknown-shape": "the answer has a shape this page doesn't know",
  [UNREAD]: "this page does not know this part of the read",
};

/** A reason code in words. A code this page has never seen is shown as it came. */
export const why = (reason: string) => REASONS[reason] ?? reason.replaceAll("-", " ");
export const unknownWith = (reason: string) => `unknown: ${why(reason)}`;

// Codes that say a thing does not apply. That is an answer, not a gap in what is known, so the
// page does not write "unknown" for them. The keys are typed by the read's own list (the codes of
// `DOES_NOT_APPLY` in the domain's `capacity/pace-read-types.ts`, which the read emits them from):
// a code the read does not send, or one of its codes left out here, fails the type check. Only the
// type is imported, since the page's bundle cannot load the domain.
const DOES_NOT_APPLY: Record<DoesNotApplyReason, true> = {
  "not-in-plan": true,
  "every-level-renews-first": true,
  "no-reset-left": true,
  "no-use-seen": true,
  "record-withdrawn": true,
};
const NOT_A_GAP: ReadonlySet<string> = new Set(Object.keys(DOES_NOT_APPLY));
export const isGap = (reason: string) => !NOT_A_GAP.has(reason);
