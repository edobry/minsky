/**
 * The Pace and Reset rows of the plan view, as sentences. Every number comes from the read with
 * its unit ("of the week", "of its week", "of today's share"); a value the read could not give is
 * written "unknown" with its reason.
 */
import {
  RESET_WORDS,
  UNREAD,
  type Known,
  type PaceMeasure,
  type PaceRead,
  type ReadPart,
  type When,
} from "./conductor-plan";
import {
  isOld,
  lastReadAt,
  lastResetUse,
  levelOf,
  readLevel,
  resetIsLeft,
  resetUseThisWeek,
  scenarioOf,
  todayLimit,
} from "./conductor-plan-facts";
import {
  dateOnly,
  duration,
  isGap,
  moment,
  momentLong,
  num,
  pct,
  rangeWords,
  span,
  unknownWith,
  why,
  type Clock,
} from "./conductor-plan-format";
import { dayNames, isCalendarDay, shareWords } from "./conductor-plan-day";
import { UNKNOWN_PART, withUnread } from "./conductor-plan-unread";

export type Line = {
  text: string;
  detail: string | null;
  link: { href: string; label: string } | null;
  /** Shown subdued: the value is from an old reading. */
  dim: boolean;
};
export const line = (text: string, detail: string | null = null): Line => ({
  text,
  detail,
  link: null,
  dim: false,
});

const HOUR = 3_600_000;
/** A closed range as the read gave it; an open one by its earliest time only. */
const spanOf = (range: Extract<When, { state: "at" }>, clock: Clock) =>
  range.open ? rangeWords(range, clock) : span(range, clock);
const windowWords = (ms: number) => (ms === HOUR ? "hour" : duration(ms));

/** `calendar` is false when the plan's day is not the calendar's, and "today" would mislead. */
function paceWords(
  lastHour: PaceMeasure,
  today: PaceMeasure,
  ofWhat: string,
  calendar: boolean
): string | null {
  if (!lastHour.known && !today.known) return null;
  const since = calendar ? "today" : `over the last ${windowWords(today.windowMs)}`;
  const first = lastHour.known
    ? `${pct(lastHour.perHour)} ${ofWhat} an hour over the last ${windowWords(lastHour.windowMs)}`
    : `over the last ${windowWords(lastHour.windowMs)} ${unknownWith(lastHour.reason)}`;
  if (!today.known) return `${first}, ${since} ${unknownWith(today.reason)}`;
  return lastHour.known
    ? `${first}, ${pct(today.perHour)} an hour ${since}`
    : `${pct(today.perHour)} ${ofWhat} an hour ${since}, ${first}`;
}

function shareEndsWords(read: PaceRead, clock: Clock, above: boolean): string {
  if (read.today.state !== "known") return "";
  const { shareEnds: ends, leftPoints } = read.today;
  const names = dayNames(read.today, clock);
  const nothingLeft = leftPoints.known && leftPoints.value <= 0;
  const UNUSED =
    above || nothingLeft ? "" : ` At this pace part of ${names.theShare} stays unused.`;
  const limit = names.theLimit;
  const Limit = `${limit.charAt(0).toUpperCase()}${limit.slice(1)}`;
  if (ends.state === "reached") return ` ${Limit} is reached.`;
  if (ends.state === "renews-first") return UNUSED;
  if (ends.state === "unknown") {
    return ` When ${limit} is reached: ${unknownWith(ends.reason)}.`;
  }
  return ends.earliest > read.today.endsAt
    ? UNUSED
    : ` At this pace ${limit} is reached ${spanOf(ends, clock)}.`;
}

/** The day's share, the limit for the day and the level now; null when no daily share. */
function todayWords(read: PaceRead, clock: Clock): string | null {
  const { today } = read;
  const shared = readLevel(read, "shared-week");
  const limit = todayLimit(read);
  if (today.state !== "known" || limit === null) return null;
  const share = shareWords(today, clock);
  if (share === null) return null;
  const block = levelOf(read, "shared-week");
  const level = shared
    ? pct(shared.usedPercent)
    : unknownWith(block?.state === "unknown" ? block.reason : "not-in-the-read");
  const names = dayNames(today, clock);
  const Limit = `L${names.limit.slice(1)}`;
  if (!share.known) return `${share.text}. ${Limit} ${pct(limit)}, now ${level}.`;
  const last = lastReadAt(read);
  if (isOld(read) && last !== null) {
    return `At ${moment(last, clock)}: ${share.text}; ${names.limit} ${pct(limit)}, ${level} of the week used.`;
  }
  return `${share.text}: ${names.limit} ${pct(limit)}, now ${level}.${shareEndsWords(read, clock, share.above)}`;
}

function emptyWords(empty: When | undefined, word: string, clock: Clock): string {
  if (empty?.state === "at") return `: ${word} ${spanOf(empty, clock)}`;
  if (empty?.state === "reached") return `: ${word} now`;
  if (empty?.state === "unknown") return `; when it is ${word} is ${unknownWith(empty.reason)}`;
  return "";
}

/** The parts with no row of their own whose "unknown" is said in the Pace row. */
const PACE_PARTS: ReadPart[] = ["today", "forecast", "behindPlan", "endsFirst", "series"];

function plannedPaceWords(planned: Known<number> | undefined): string {
  if (!planned) return "";
  if (planned.known) return ` The plan's pace is ${pct(planned.value)} of the week an hour.`;
  return isGap(planned.reason) ? ` The plan's pace can't be given: ${why(planned.reason)}.` : "";
}

export function paceLine(read: PaceRead, clock: Clock): Line {
  const old = isOld(read);
  const shared = readLevel(read, "shared-week");
  const fable = readLevel(read, "fable-week");
  const fableFirst = read.endsFirst.known && read.endsFirst.value === "fable-week" && fable;
  const primary = fableFirst ? fable : shared;
  const planned = read.plan.state === "active" ? read.plan.pacePerHourNow : undefined;
  const planPace = plannedPaceWords(planned);
  if (!primary) {
    const level = levelOf(read, "shared-week");
    const reason = level?.state === "unknown" ? level.reason : "not-in-the-read";
    return line(
      `Unknown: ${why(reason)}.${planned?.known ? "" : planPace}`,
      withUnread(null, read, PACE_PARTS)
    );
  }
  const { lastHour, today } = primary.pace;
  const calendar = read.today.state !== "known" || isCalendarDay(read.today, clock);
  const words = paceWords(lastHour, today, fableFirst ? "of its week" : "of the week", calendar);
  const last = lastReadAt(read);
  // The plan's pace stands beside the measured one whenever the read gives it: the page works
  // none out. It is a pace of the shared week, so when the row leads with Fable the shared
  // week's pace is added.
  let beside = planPace;
  if (fableFirst && planned?.known && shared) {
    const { pace } = shared;
    const sharedWords = paceWords(pace.lastHour, pace.today, "of the week", calendar);
    const reason = shared.pace.lastHour.known ? "no-readings" : shared.pace.lastHour.reason;
    beside = ` The shared week: ${sharedWords ?? unknownWith(reason)}.${planPace}`;
  }
  let text: string;
  if (words === null) {
    const reason = why(lastHour.known ? "no-readings" : lastHour.reason);
    const since = old && last !== null ? ` since ${moment(last, clock)}` : "";
    text = `Unknown${since}: ${reason}.${old && planned?.known ? "" : beside}`;
  } else {
    text = `${fableFirst ? "Fable: " : ""}${words}.${beside}`;
  }
  const todayText = todayWords(read, clock);
  let detail = todayText;
  if (detail === null && !old && fableFirst && fable) {
    const sharedPace =
      shared?.pace.lastHour.known === true
        ? `, at ${pct(shared.pace.lastHour.perHour)} of the week an hour`
        : "";
    const sharedText = shared
      ? ` The shared week is ${pct(shared.usedPercent)} used${sharedPace}.`
      : "";
    detail = `Fable is ${pct(fable.usedPercent)} used${emptyWords(fable.emptyAt, "empty", clock)}.${sharedText}`;
  } else if (detail === null && !old && shared) {
    const forecast = scenarioOf(read).empty;
    const ends = forecast.state === "at" ? forecast : shared.emptyAt;
    detail = `The shared week is ${pct(shared.usedPercent)} used${emptyWords(ends, "used up", clock)}.`;
  }
  return { text, detail: withUnread(detail, read, PACE_PARTS), link: null, dim: old };
}

type StatedReset = Exclude<PaceRead["reset"], { state: "none" }>;

const RULES: Record<string, (percent: number) => string> = {
  "fable-reaches-rule-level": (percent) => `Fable is ${pct(percent)} used`,
  // The level is the plan's stop line or, where the plan sets none under it, the read's own.
  "shared-reaches-stop-line": (percent) => `the shared week is ${pct(percent)} used`,
  "before-it-expires": () => "shortly before it expires",
  "plan-moment": () => "the moment the plan sets",
};

function resetState(reset: StatedReset, clock: Clock): string {
  const { when, rule, ruleLevelPercent } = reset.moment;
  const lead = RESET_WORDS[reset.state].row;
  if (reset.state === "now") return `${lead}.`;
  if (reset.state === "used") {
    const used = reset.lastUsedAt;
    if (used.known) return `${lead} ${momentLong(used.value, clock)}.`;
    return isGap(used.reason) ? `${lead}; when is ${unknownWith(used.reason)}.` : `${lead}.`;
  }
  if (reset.state === "missed") {
    return `${lead}: the moment was ${when.state === "at" ? rangeWords(when, clock) : "earlier"}.`;
  }
  if (!rule.known) return `${lead}. When to use it is ${unknownWith(rule.reason)}.`;
  const condition = RULES[rule.value]?.(ruleLevelPercent) ?? why(rule.value);
  let moreWhen = "";
  if (when.state === "at") {
    moreWhen = `, ${rangeWords(when, clock)}`;
  } else if (when.state === "renews-first") {
    moreWhen = "; at this pace that does not come before the week renews";
  } else if (when.state === "unknown") {
    moreWhen = `; when that comes is ${unknownWith(when.reason)}`;
  }
  return `${lead}: wait until ${condition}${moreWhen}.`;
}

const lossAmount = (points: Known<number>) =>
  points.known && points.value > 0 ? pct(points.value) : null;
const lossGap = (points: Known<number>) =>
  !points.known && isGap(points.reason) ? points.reason : null;

function knownResetLoss(
  clears: StatedReset["clears"],
  shared: string | null,
  fable: string | null
): string | null {
  if (shared === null && fable === null) return null;
  const sharedWeek = shared === null ? null : `${shared} of the shared week`;
  const fableWeek = fable === null ? null : `${fable} of Fable's week`;
  if (!clears.known && fableWeek && shared) {
    return `Used now, the loss is ${fableWeek} and ${shared} in shared-week points.`;
  }
  if (clears.known && clears.value === "fable") {
    if (!fableWeek) return `Used now, the loss is equivalent to ${sharedWeek}.`;
    const equivalent = sharedWeek ? ` (equivalent to ${sharedWeek})` : "";
    return `Used now, the reset would lose ${fableWeek}${equivalent}.`;
  }
  const parts = [sharedWeek, fableWeek].filter(Boolean);
  return `Used now, ${parts.join(" and ")} not yet used ${parts.length === 1 ? "is" : "are"} lost.`;
}

function resetLossWords(read: PaceRead, reset: StatedReset): string | null {
  const loss = reset.lostIfUsedNow;
  if (!loss || !resetIsLeft(read)) return null;
  const sharedGap = lossGap(loss.sharedPoints);
  const fableGap = lossGap(loss.fablePoints);
  if (sharedGap && sharedGap === fableGap) {
    return `What a reset used now would lose is ${unknownWith(sharedGap)}.`;
  }
  const known = knownResetLoss(
    reset.clears,
    lossAmount(loss.sharedPoints),
    lossAmount(loss.fablePoints)
  );
  const sharedUnknown = sharedGap
    ? `The loss in shared-week points is ${unknownWith(sharedGap)}.`
    : null;
  const fableUnknown = fableGap ? `The loss in Fable points is ${unknownWith(fableGap)}.` : null;
  return [known, sharedUnknown, fableUnknown].filter(Boolean).join(" ") || null;
}

/** What the reset changes in both levels and, before its moment, what using it now loses. */
function resetChanges(read: PaceRead, reset: StatedReset): string | null {
  if (reset.state === "used") {
    const used = lastResetUse(read);
    if (!used) return null;
    const fableAfter = used.fableAfter === 0 ? "0" : pct(used.fableAfter);
    return `It set Fable back from ${pct(used.fableBefore)} to ${fableAfter} and the shared week from ${pct(used.sharedBefore)} to ${pct(used.sharedAfter)} used.`;
  }
  const shared = readLevel(read, "shared-week");
  let changes: string;
  if (reset.clears.known && reset.clears.value === "whole-week") {
    changes = "It sets Fable and the shared week back to 0.";
  } else if (!reset.sharedPercentAfter.known) {
    changes = `It sets Fable back to 0; what it gives the shared week back is ${unknownWith(reset.sharedPercentAfter.reason)}.`;
  } else {
    const from = shared ? `from ${pct(shared.usedPercent)} ` : "";
    changes = `It sets Fable back to 0 and the shared week ${from}to ${pct(reset.sharedPercentAfter.value)} used.`;
  }
  return [changes, resetLossWords(read, reset)].filter(Boolean).join(" ");
}

/**
 * A use of a reset within the week the picture draws, with what it changed in both levels, so
 * that the row agrees with the picture's label whatever the reset block says. Null when there is
 * none, and when the row already says when the reset was used.
 */
function useWords(read: PaceRead, clock: Clock): string | null {
  const used = resetUseThisWeek(read);
  const { reset } = read;
  if (!used || (reset.state === "used" && reset.lastUsedAt.known && !isOld(read))) return null;
  return `A reset was used ${momentLong(used.at, clock)}: shared week from ${pct(used.sharedBefore)} to ${pct(used.sharedAfter)} used, Fable's week from ${pct(used.fableBefore)} to ${pct(used.fableAfter)} used.`;
}

/** The Reset row; the uses of a reset are among the week's events, so their gap is said here. */
export function resetLine(read: PaceRead, clock: Clock): Line {
  const own = resetOnly(read, clock);
  const use = useWords(read, clock);
  // For a used reset the use says what its "It set ..." would say again.
  const rest = use && read.reset.state === "used" ? null : own.detail;
  const detail = [use, rest].filter(Boolean).join(" ") || null;
  return { ...own, detail: withUnread(detail, read, ["events"]) };
}

function resetOnly(read: PaceRead, clock: Clock): Line {
  const { reset } = read;
  if (reset.state === "none") {
    return line(reset.reason === UNREAD ? UNKNOWN_PART : `No reset: ${why(reset.reason)}.`);
  }
  let valid: string | null = null;
  if (reset.validUntil.known) {
    valid = `valid until ${dateOnly(reset.validUntil.value, clock)}`;
  } else if (isGap(reset.validUntil.reason)) {
    valid = `valid until ${unknownWith(reset.validUntil.reason)}`;
  }
  let head: string;
  if (!reset.left.known) {
    const validSentence = valid ? ` V${valid.slice(1)}.` : "";
    head = `Left: ${unknownWith(reset.left.reason)}.${validSentence}`;
  } else {
    const count =
      reset.left.value === 0
        ? "None left"
        : `${reset.leftIsMinimum ? "At least " : ""}${num(reset.left.value)} left`;
    head = `${[count, valid].filter(Boolean).join(", ")}.`;
  }
  const last = lastReadAt(read);
  if (isOld(read) && last !== null) {
    return {
      text: `${head.slice(0, -1)}, as of ${moment(last, clock)}.`,
      detail: null,
      link: null,
      dim: true,
    };
  }
  return line(`${head} ${resetState(reset, clock)}`, resetChanges(read, reset));
}
