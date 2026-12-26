/**
 * Turns a reading of the pace read into the sentences of the plan view: the verdict, the one
 * thing to do, the four rows, the levels and the plans so far.
 *
 * The sentences say where the pace leads and never whether that is good. They count "used"
 * only, and every percent says of what. Nothing here claims to have observed a chat.
 */
import type { DoesNotApplyReason } from "@minsky/domain/capacity/pace-read-types";
import {
  NEEDS_WORDS,
  UNREAD,
  isUnread,
  type LevelId,
  type PaceRead,
  type PlanReading,
} from "./conductor-plan";
import {
  isOld,
  lastReadAt,
  planIsSet,
  readLevel,
  verdictPoint,
  type VerdictPoint,
} from "./conductor-plan-facts";
import {
  duration,
  IF_NO_RESET,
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
import { afterRunOut, runOutGap } from "./conductor-plan-after";
import { shareWords } from "./conductor-plan-day";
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
// Typed by the read's list of codes, so a code the read renames fails the type check.
const NOT_IN_PLAN: DoesNotApplyReason = "not-in-plan";
const TARGET_NAMES: Record<LevelId, string> = {
  "shared-week": "the shared week",
  "fable-week": "Fable's week",
  "five-hour": "the 5-hour window",
};

const pointWhen = (point: Extract<VerdictPoint, { kind: "runs-out" }>, clock: Clock) =>
  `${rangeWords(point.range, clock, true)}${point.assumesNoReset ? IF_NO_RESET : ""}`;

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
    case "no-pace-target":
      return read.plan.state === "active" ? read.plan.name : "Can't tell.";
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
      if (verdict.code === "no-reading") {
        return `The shared week's usage could not be read: ${reason}.`;
      }
      if (last === null) return `Usage could not be read: ${reason}.`;
      return isOld(read)
        ? `No reading for ${duration(clock.now - last)}: ${reason}. Everything below is from ${moment(last, clock)}.`
        : `Usage can't be judged: ${reason}. It was last read ${moment(last, clock)}.`;
    }
    case "paused-by-five-hour-window": {
      const share = today.state === "known" ? shareWords(today, clock) : null;
      const used = share?.known ? ` ${share.text}.` : "";
      return `Claude’s 5-hour allowance is used up. The weekly budget is unchanged.${used}`;
    }
    case "no-pace-target":
      return `Claude's shared week is ${pct(verdict.usedPercent)} used. The plan sets no pace target for it.`;
    case "no-plan": {
      let last = "No plan has been recorded.";
      if (read.plan.state === "ended") last = `The last plan, ${read.plan.name}, has ended.`;
      if (read.plan.state === "unread") last = `The plan is ${unknownWith(UNREAD)}.`;
      const used = shared
        ? ` At the last reading, ${pct(shared.usedPercent)} of its shared week was used.`
        : "";
      const end =
        point?.kind === "runs-out" && point.level === "shared-week"
          ? ` At that pace it would run out ${pointWhen(point, clock)}.`
          : "";
      return `${last} Claude has no confirmed budget.${used}${end}`;
    }
    case "stopped-for-today": {
      const used = `Claude has used ${pct(verdict.usedPercent)} of the week.`;
      if (verdict.line === "today-limit") {
        const on =
          today.state === "known" ? ` The next day starts ${momentLong(today.endsAt, clock)}.` : "";
        return `${used} Today’s budget is ${pct(verdict.linePercent)}.${on}`;
      }
      const until = renews ? ` The week renews ${renews}.` : "";
      return `${used} The budget calls for a pause at ${pct(verdict.linePercent)}.${until}`;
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
/** An ask by its uuid, as a plan may name it. */
const ASK_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ASK_SHORT_ID = /^ask#\d+$/;
const OPEN_QUESTIONS = { href: "/asks", label: "Open questions" };

const isAskAddress = (address: string) =>
  /^\/[^/\\\s]/.test(address) || (/^https?:\/\//.test(address) && URL.canParse(address));

function youLine(read: PaceRead): PlanView["you"] {
  const needs = read.needsPrincipal;
  // Not in the colour of a need: the page does not know that there is one.
  if (needs.state === "unread") return { ...line(NEED_UNKNOWN), need: false };
  if (needs.state === "nothing") {
    const more =
      read.verdict.value === "behind"
        ? "Claude is below its planned usage. No change is required."
        : null;
    return { ...line("Nothing needs you.", more), need: false };
  }
  const words = NEEDS_WORDS[needs.item];
  const ask = needs.ask.known ? needs.ask.value : "";
  const ownAddress = ASK_UUID.test(ask) ? `/ask/${ask}` : null;
  const address =
    needs.askLink?.known && isAskAddress(needs.askLink.value) ? needs.askLink.value : ownAddress;
  if (address) {
    return { ...line(words.text), link: { href: address, label: words.link }, need: true };
  }
  const detail = ASK_SHORT_ID.test(ask) ? ask : "No direct link to this question was provided.";
  return { ...line(words.text, detail), link: OPEN_QUESTIONS, need: true };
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
  const targets =
    plan.state === "active"
      ? plan.targets.map(
          ({ level, percent, at }) =>
            `${TARGET_NAMES[level]} ${pct(percent)} used by ${moment(at, clock)}`
        )
      : [];
  const aims = targets.length ? `Aims at: ${targets.join("; ")}.` : null;
  const terms = facts.length ? `${facts.join("; ")}.` : null;
  const source = plan.source.known ? plan.source.value : null;
  const setAt = source?.link.known ? source.link.value : null;
  return {
    text:
      plan.state === "ended"
        ? `None. The last one, ${plan.name}, has ended.`
        : `${plan.name}: ${plan.why}`,
    detail: [aims, terms, set].filter(Boolean).join(" "),
    link: setAt && isAddress(setAt) ? { href: setAt, label: "Where it was set" } : null,
    dim: false,
  };
}

function workingLine(read: PaceRead, clock: Clock): Line {
  const { roster } = read;
  if (read.plan.state === "unread") return line(UNKNOWN_PART, NO_CHECK);
  if (roster.state === "none") {
    if (roster.reason === UNREAD) return line(UNKNOWN_PART, NO_CHECK);
    const text =
      roster.reason === NOT_IN_PLAN && read.plan.state === "active"
        ? "The plan does not say who works."
        : "No plan says who works.";
    return line(text, NO_CHECK);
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

/** The plans so far; entries that would read alike but for their state also say when recorded. */
function plansSoFar(read: PaceRead, clock: Clock): PlanView["plans"] {
  const entries = read.recentPlans.map(({ name, setBy, chosenAt, recordedAt, state }) => {
    const chosen = `${setBy}, ${momentLong(chosenAt, clock)}`;
    return { name, chosen, recordedAt, state, key: JSON.stringify([name, chosen]) };
  });
  return entries.map(({ name, chosen, recordedAt, state, key }) => {
    const alike = entries.filter((entry) => entry.key === key).length > 1;
    const recorded = alike ? `, recorded ${momentLong(recordedAt, clock)}` : "";
    return { name, text: `${chosen}${recorded}${PLAN_STATES[state]}` };
  });
}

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
    plans: plansSoFar(read, clock),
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
