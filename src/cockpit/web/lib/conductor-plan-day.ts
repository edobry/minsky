/**
 * The plan's day and its share in words. A day that does not run between local midnights is
 * named by its end and never called "today". Used and share are set side by side only while
 * used is within the share: above it the read's two counts may start at different times, so
 * the page says what is left instead.
 */
import type { PaceRead } from "./conductor-plan";
import { isMidnight, moment, num, pct, why, type Clock } from "./conductor-plan-format";

type Day = Extract<PaceRead["today"], { state: "known" }>;

export const isCalendarDay = (day: Day, clock: Clock) =>
  isMidnight(day.startsAt, clock) && isMidnight(day.endsAt, clock);

/** "the day that ends Thu 12:00 PM" */
function byItsEnd(day: Day, clock: Clock): string {
  const end = moment(day.endsAt, clock);
  // A time on today's date comes without a day, and reads with "at".
  return `the day that ends ${/^\d/.test(end) ? "at " : ""}${end}`;
}

export function dayNames(day: Day, clock: Clock) {
  const calendar = isCalendarDay(day, clock);
  return {
    calendar,
    forPeriod: calendar ? "for today" : `for ${byItsEnd(day, clock)}`,
    limit: calendar ? "limit for today" : "limit for that day",
    theLimit: calendar ? "today's limit" : "the limit for that day",
    theShare: calendar ? "today's share" : "that share",
  };
}

/**
 * The day's share against what was used; null when the plan has no daily share. `known` is false
 * when a number it needs could not be read, and the words then say why. `above` is true when more
 * was used than the share, and the words then do not speak of the share.
 */
export function shareWords(
  day: Day,
  clock: Clock
): { text: string; known: boolean; above: boolean } | null {
  const { sharePoints, usedPoints, leftPoints } = day;
  if (!sharePoints.known) return null;
  const names = dayNames(day, clock);
  const share = `${pct(sharePoints.value)} of the week`;
  const ofShare = names.calendar
    ? `today's share of ${share}`
    : `a share of ${share} ${names.forPeriod}`;
  const unknown = (what: string, reason: string) => ({
    text: `${what}: unknown: ${why(reason)}`,
    known: false,
    above: false,
  });
  if (!usedPoints.known) return unknown(`Used of ${ofShare}`, usedPoints.reason);
  if (Number(num(usedPoints.value)) <= Number(num(sharePoints.value))) {
    const text = `${pct(usedPoints.value)} of the week used, of ${ofShare}`;
    return { text, known: true, above: false };
  }
  if (!leftPoints.known) return unknown(`Left ${names.forPeriod}`, leftPoints.reason);
  const text = `${pct(leftPoints.value)} of the week left ${names.forPeriod}`;
  return { text, known: true, above: true };
}
