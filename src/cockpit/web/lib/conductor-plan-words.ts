/**
 * Turns a reading of the pace read into the sentences of the plan view: the verdict, the one
 * thing to do, the four rows, the levels and the plans so far.
 *
 * The sentences say where the pace leads and never whether that is good. They count "used"
 * only, and every percent says of what. Nothing here claims to have observed a chat.
 */
import {
  NEEDS_WORDS,
  RESET_WORDS,
  UNREAD,
  isUnread,
  resetUnread,
  type LevelId,
  type PaceRead,
  type PlanReading,
} from "./conductor-plan";
import {
  isOld,
  lastReadAt,
  levelOf,
  planIsSet,
  readLevel,
  scenarioOf,
  verdictPoint,
  type VerdictPoint,
} from "./conductor-plan-facts";
import {
  duration,
  isGap,
  moment,
  momentLong,
  num,
  pct,
  rangeWords,
  unknownWith,
  why,
  type Clock,
} from "./conductor-plan-format";
import { FULL, LEVEL_NAMES, LEVEL_ORDER, levelText } from "./conductor-plan-levels";
import { line, paceLine, resetLine, type Line } from "./conductor-plan-rows";
import { NEED_UNKNOWN, UNKNOWN_PART, withUnread } from "./conductor-plan-unread";

export { LEVEL_NAMES };
export type { Line };
export type PlanView = {
  stamp: { text: string; old: boolean };
  /** The warning colour is for "can't tell" and for the You line when something needs them. */
  tone: "calm" | "cant-tell";
  verdict: string;
  sub: string;
  you: Line & { need: boolean };
  rows: { label: "Plan" | "Pace" | "Reset" | "Working"; line: Line }[];
  levels: { name: string; text: string }[];
  plans: { name: string; text: string }[];
  /** What stands in the place of the plans so far when there are none to list. */
  plansNote: string;
  /** False only when the read says no plan is set. */
  planIsSet: boolean;
  point: VerdictPoint | null;
};

const NO_CHECK = "The page does not check who is running.";

const pointWhen = (point: Extract<VerdictPoint, { kind: "runs-out" }>, clock: Clock) =>
  rangeWords(point.range, clock, true);

/**
 * Why the page cannot say which level runs out first, or when. Null when it can say, and when
 * the read's answer is that none runs out before it renews.
 */
function runOutGap(read: PaceRead): string | null {
  const { endsFirst } = read;
  if (!endsFirst.known) {
    return isGap(endsFirst.reason)
      ? `Which level runs out first is ${unknownWith(endsFirst.reason)}.`
      : null;
  }
  const own = levelOf(read, endsFirst.value);
  const name = LEVEL_NAMES[endsFirst.value];
  if (own?.state === "unknown") return `${name} ends first; when is ${unknownWith(own.reason)}.`;
  return own?.state === "read" && own.emptyAt.state === "unknown"
    ? `${name} ends first; when is ${unknownWith(own.emptyAt.reason)}.`
    : null;
}

/** The level that ends first and when; when it is already empty, that it is. */
function firstEndClause(read: PaceRead, point: VerdictPoint | null, clock: Clock): string | null {
  const first = read.endsFirst.known ? read.endsFirst.value : null;
  if (first && readLevel(read, first)?.emptyAt.state === "reached") return `${FULL[first].now}.`;
  if (point?.kind === "runs-out") return `${FULL[point.level].then} ${pointWhen(point, clock)}.`;
  // The verdict line itself says that the run-out is not known; the next sentence says why.
  return runOutGap(read) ? "Run-out unknown." : null;
}

function verdictText(read: PaceRead, point: VerdictPoint | null, clock: Clock): string {
  const { verdict } = read;
  const withEnd = (head: string) =>
    [head, firstEndClause(read, point, clock)].filter(Boolean).join(" ");
  switch (verdict.value) {
    case "on-plan":
      return withEnd("On plan.");
    case "ahead":
      return withEnd("Ahead of plan.");
    case "behind":
      return point?.kind === "renews-with"
        ? `Behind plan. At this pace about ${point.percent}% of the week is used when it renews; the plan is ${pct(point.planPercent)}.`
        : withEnd("Behind plan.");
    case "stopped-for-today":
      return verdict.line === "today-limit"
        ? "Stopped for today."
        : "Stopped: the plan's stop line is reached.";
    case "paused-by-five-hour-window":
      return `Paused until ${moment(verdict.until, clock)}.`;
    case "no-plan":
      return "No plan set.";
    case "unknown": {
      const last = lastReadAt(read);
      return last === null || !isOld(read)
        ? "Can't tell."
        : `Can't tell since ${moment(last, clock)}.`;
    }
  }
}

/** Whether the run-out is the plan's intent, and what happens after it. */
function afterRunOut(read: PaceRead, point: VerdictPoint | null, clock: Clock): string[] {
  const first = read.endsFirst.known ? read.endsFirst.value : null;
  const runsOut = point?.kind === "runs-out" ? point : null;
  const gap = runsOut ? null : runOutGap(read);
  if (gap) return [gap];
  // The level the verdict names. It is another one than the level that ends first when that
  // level's own time is not known; only a level already at its end is still spoken of then.
  const named = runsOut?.level ?? null;
  const atItsEnd = first !== null && readLevel(read, first)?.emptyAt.state === "reached";
  const level = (named === null || atItsEnd ? first : named) ?? named;
  if (level === null) return [];
  const { plan } = read;
  const planned =
    "targets" in plan &&
    plan.targets.some((target) => target.level === level && target.percent >= 100);
  let intent = planned ? "That is planned." : "The plan does not set that.";
  if (plan.state === "unread") intent = `Whether the plan sets that is ${unknownWith(UNREAD)}.`;
  const parts = [intent];
  const shared = readLevel(read, "shared-week");
  const renews = shared ? momentLong(shared.renewsAt, clock) : null;
  if (level === "shared-week") {
    if (!renews) return parts;
    parts.push(
      runsOut?.open
        ? `At the slow pace the week renews first; if it is used up, nothing can work until it renews ${renews}.`
        : `After that nothing can work until the week renews ${renews}.`
    );
    if (resetUnread(read)) parts.push(`Whether a reset is left is ${unknownWith(UNREAD)}.`);
    return parts;
  }
  if (level === "five-hour") {
    const window = readLevel(read, level);
    if (window) parts.push(`Work pauses until it renews ${moment(window.renewsAt, clock)}.`);
    return parts;
  }
  const next = read.reset.state === "none" ? null : RESET_WORDS[read.reset.state].next;
  parts.push(next ?? "After that only other models can work.");
  if (resetUnread(read)) {
    // With the reset unknown, so is which forecast of the week's end holds.
    parts.push(
      `Whether a reset comes next and when the week is used up are unknown: ${why(UNREAD)}.`
    );
    return parts;
  }
  const weekEnds = scenarioOf(read).empty;
  if (weekEnds.state === "at" && renews) {
    const when = rangeWords(weekEnds, clock, true);
    parts.push(
      weekEnds.open
        ? `The week is used up ${when}; at the slow pace it renews first, ${renews}.`
        : `The week is used up ${when}; after that nothing can work until it renews ${renews}.`
    );
  } else if (weekEnds.state === "unknown") {
    parts.push(`When the week is used up is ${unknownWith(weekEnds.reason)}.`);
  }
  return parts;
}

function subText(read: PaceRead, point: VerdictPoint | null, clock: Clock): string {
  const { verdict, today } = read;
  const shared = readLevel(read, "shared-week");
  const renews = shared ? momentLong(shared.renewsAt, clock) : null;
  switch (verdict.value) {
    case "unknown": {
      const last = lastReadAt(read);
      const reason = why(verdict.reason);
      if (verdict.reason === UNREAD) {
        const lastRead = last === null ? "" : ` Usage was last read ${moment(last, clock)}.`;
        return `The verdict can't be read: ${reason}.${lastRead}`;
      }
      if (last === null) return `Usage could not be read: ${reason}.`;
      return isOld(read)
        ? `No reading for ${duration(clock.now - last)}: ${reason}. Everything below is from ${moment(last, clock)}.`
        : `Usage can't be judged: ${reason}. It was last read ${moment(last, clock)}.`;
    }
    case "paused-by-five-hour-window": {
      const used =
        today.state === "known" && today.sharePoints.known && today.usedPoints.known
          ? `: ${num(today.usedPoints.value)} of today's ${pct(today.sharePoints.value)} are used`
          : "";
      return `The 5-hour window is full; work goes on when it renews. The week's plan stays as it is${used}.`;
    }
    case "no-plan": {
      let last = "No plan has been recorded.";
      if (read.plan.state === "ended") last = `The last plan, ${read.plan.name}, has ended.`;
      if (read.plan.state === "unread") last = `The plan is ${unknownWith(UNREAD)}.`;
      const used = shared ? `: ${pct(shared.usedPercent)} of the week is used` : "";
      const end =
        point?.kind === "runs-out" && point.level === "shared-week"
          ? `, and at this pace it is used up ${pointWhen(point, clock)}`
          : "";
      return `${last} Work goes on without a limit${used}${end}.`;
    }
    case "stopped-for-today": {
      const used = `That is planned: ${pct(verdict.usedPercent)} of the week is used and`;
      if (verdict.line === "today-limit") {
        const on =
          today.state === "known" ? ` Work goes on ${momentLong(today.endsAt, clock)}.` : "";
        return `${used} the limit for today is ${pct(verdict.linePercent)}.${on}`;
      }
      const until = renews ? ` Nothing new starts until the week renews ${renews}.` : "";
      return `${used} the plan stops new work at ${pct(verdict.linePercent)}.${until}`;
    }
    default: {
      const numbers = `${pct(verdict.usedPercent)} of the week is used; the plan expects ${pct(verdict.expectedPercent)} by now.`;
      if (point?.kind === "renews-with" && read.behindPlan.known) {
        const { leastPoints, mostPoints } = read.behindPlan.value;
        const when = renews ? ` when the week renews ${renews}` : "";
        return `${num(leastPoints)} to ${num(mostPoints)} of the planned ${pct(point.planPercent)} would go unused${when}. ${numbers}`;
      }
      const parts = afterRunOut(read, point, clock);
      if (verdict.value !== "on-plan") parts.push(numbers);
      return parts.join(" ");
    }
  }
}

/** An address of a page, in this cockpit or on the web; nothing else is made into a link. */
const isAddress = (text: string) => /^(https?:\/\/|\/)/.test(text);
/**
 * An ask as an address in this cockpit, unless the read already gave an address. The cockpit's
 * ask page finds an ask by its uuid and by its short id alike.
 */
const askHref = (ask: string) => (isAddress(ask) ? ask : `/ask/${encodeURIComponent(ask)}`);

function youLine(read: PaceRead): PlanView["you"] {
  const needs = read.needsPrincipal;
  // Not in the colour of a need: the page does not know that there is one.
  if (needs.state === "unread") return { ...line(NEED_UNKNOWN), need: false };
  if (needs.state === "nothing") {
    const more =
      read.verdict.value === "behind"
        ? "To use more of the week, tell Conductor who else should work."
        : null;
    return { ...line("Nothing needs you.", more), need: false };
  }
  const words = NEEDS_WORDS[needs.item];
  return {
    ...line(words.text),
    link: needs.ask.known ? { href: askHref(needs.ask.value), label: words.link } : null,
    need: true,
  };
}

/** The Plan row; the plan's course has no row of its own, so its gap is said here. */
function planLine(read: PaceRead, clock: Clock): Line {
  const own = planOnly(read, clock);
  return { ...own, detail: withUnread(own.detail, read, ["course"]) };
}

function planOnly(read: PaceRead, clock: Clock): Line {
  const { plan } = read;
  if (plan.state === "unread") return line(UNKNOWN_PART);
  if (plan.state === "none") {
    const [last] = read.recentPlans;
    return line(
      last
        ? `None. The last one, ${last.name}, was set by ${last.setBy} ${momentLong(last.chosenAt, clock)}.`
        : "None."
    );
  }
  const facts = [
    plan.dailySharePoints.known ? `${pct(plan.dailySharePoints.value)} of the week a day` : null,
    plan.stopLinePercent.known ? `new work stops at ${pct(plan.stopLinePercent.value)} used` : null,
    // A share kept for the principal appears only when the plan has one.
    plan.reservePoints.known && plan.reservePoints.value > 0
      ? `${pct(plan.reservePoints.value)} kept for your own use`
      : null,
  ].filter(Boolean);
  const set = `Set by ${plan.setBy} ${momentLong(plan.chosenAt, clock)}.`;
  const source = plan.source.known ? plan.source.value : null;
  const setAt = source?.link.known ? source.link.value : null;
  return {
    text:
      plan.state === "ended"
        ? `None. The last one, ${plan.name}, has ended.`
        : `${plan.name}: ${plan.why}`,
    detail: facts.length ? `${facts.join("; ")}. ${set}` : set,
    link: setAt && isAddress(setAt) ? { href: setAt, label: "Where it was set" } : null,
    dim: false,
  };
}

function workingLine(read: PaceRead, clock: Clock): Line {
  const { roster } = read;
  if (roster.state === "none") {
    return line(roster.reason === UNREAD ? UNKNOWN_PART : "No plan says who works.", NO_CHECK);
  }
  const resting = roster.resting.length ? ` Resting: ${roster.resting.join(", ")}.` : "";
  const { decidedBy, decidedAt } = roster;
  let by = "";
  if (!decidedBy.known) {
    by = isGap(decidedBy.reason) ? `; who set that is ${unknownWith(decidedBy.reason)}` : "";
  } else {
    let at = "";
    if (decidedAt.known) at = ` ${momentLong(decidedAt.value, clock)}`;
    else if (isGap(decidedAt.reason)) at = `, when is ${unknownWith(decidedAt.reason)}`;
    by = `, set by ${decidedBy.value}${at}`;
  }
  return line(
    `${roster.working.join(", ") || "Nobody"}.${resting}`,
    `Who the plan lets work${by}. ${NO_CHECK}`
  );
}

const PLAN_STATES = { active: "", replaced: ", replaced", ended: ", ended" } as const;

function viewOfRead(read: PaceRead, clock: Clock): PlanView {
  const point = verdictPoint(read);
  const last = lastReadAt(read);
  const old = isOld(read);
  const stampWords = old ? "Usage last read" : "Usage read";
  return {
    stamp:
      last === null
        ? { text: "Usage not read", old: true }
        : { text: `${stampWords} ${moment(last, clock)}`, old },
    tone: read.verdict.value === "unknown" ? "cant-tell" : "calm",
    verdict: verdictText(read, point, clock),
    sub: subText(read, point, clock),
    you: youLine(read),
    rows: [
      { label: "Plan", line: planLine(read, clock) },
      { label: "Pace", line: paceLine(read, clock) },
      { label: "Reset", line: resetLine(read, clock) },
      { label: "Working", line: workingLine(read, clock) },
    ],
    levels: LEVEL_ORDER.map((id: LevelId) => ({
      name: LEVEL_NAMES[id],
      text: levelText(read, id, clock),
    })),
    plans: read.recentPlans.map((plan) => ({
      name: plan.name,
      text: `${plan.setBy}, ${momentLong(plan.chosenAt, clock)}${PLAN_STATES[plan.state]}`,
    })),
    plansNote: isUnread(read, "recentPlans") ? UNKNOWN_PART : "None recorded.",
    planIsSet: planIsSet(read),
    point,
  };
}

export function planView(reading: PlanReading, clock: Clock): PlanView {
  if (reading.state === "read") return viewOfRead(reading.read, clock);
  const detail = reading.detail ? ` (${reading.detail})` : "";
  const unread = line("Unknown: the plan can't be read.");
  const signIn = reading.reason === "not-signed-in";
  return {
    stamp: { text: "Usage not read", old: true },
    tone: "cant-tell",
    verdict: "Can't tell.",
    sub: `The plan can't be read: ${why(reading.reason)}${detail}. The page asks again by itself.`,
    you: {
      ...line(
        signIn
          ? "Sign in to Claude Code on the computer running Minsky, so the plan can be read."
          : "Can't tell whether anything needs you."
      ),
      need: signIn,
    },
    rows: (["Plan", "Pace", "Reset", "Working"] as const).map((label) => ({ label, line: unread })),
    levels: LEVEL_ORDER.map((id) => ({ name: LEVEL_NAMES[id], text: "unknown" })),
    plans: [],
    plansNote: unread.text,
    planIsSet: true,
    point: null,
  };
}
