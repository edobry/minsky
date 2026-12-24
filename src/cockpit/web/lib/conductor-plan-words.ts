/**
 * Turns a reading of the pace read into the sentences of the plan view: the verdict, the one
 * thing to do, the four rows, the levels and the plans so far.
 *
 * The sentences say where the pace leads and never whether that is good. They count "used"
 * only, and every percent says of what. Nothing here claims to have observed a chat.
 */
import type { LevelId, PaceRead, PlanReading } from "./conductor-plan";
import {
  isOld,
  lastReadAt,
  levelOf,
  readLevel,
  scenarioOf,
  verdictPoint,
  type VerdictPoint,
} from "./conductor-plan-facts";
import {
  about,
  aboutLong,
  duration,
  isWide,
  midOf,
  moment,
  momentLong,
  num,
  pct,
  span,
  why,
  type Clock,
} from "./conductor-plan-format";
import { line, paceLine, resetLine, type Line } from "./conductor-plan-rows";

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
  /** False only when the read says no plan is set. */
  planIsSet: boolean;
  point: VerdictPoint | null;
};

export const LEVEL_NAMES: Record<LevelId, string> = {
  "shared-week": "Shared week",
  "fable-week": "Fable's week",
  "five-hour": "5-hour window",
};
const LEVEL_ORDER: LevelId[] = ["shared-week", "fable-week", "five-hour"];
const NO_CHECK = "The page does not check who is running.";
const FULL: Record<LevelId, { now: string; then: string; word: string }> = {
  "shared-week": { now: "The week is used up", then: "The week is used up", word: "used up" },
  "fable-week": { now: "Fable is empty", then: "Fable runs out", word: "empty" },
  "five-hour": {
    now: "The 5-hour window is full",
    then: "The 5-hour window is full",
    word: "full",
  },
};

const pointWhen = (point: Extract<VerdictPoint, { kind: "runs-out" }>, clock: Clock) =>
  point.wide ? span(point.range, clock) : aboutLong(point.at, clock);

/** The level that ends first and when; when it is already empty, that it is. */
function firstEndClause(read: PaceRead, point: VerdictPoint | null, clock: Clock): string | null {
  const first = read.endsFirst.known ? read.endsFirst.value : null;
  if (first && readLevel(read, first)?.emptyAt.state === "reached") return `${FULL[first].now}.`;
  if (point?.kind !== "runs-out") return null;
  return `${FULL[point.level].then} ${pointWhen(point, clock)}.`;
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
      return last === null ? "Can't tell." : `Can't tell since ${moment(last, clock)}.`;
    }
  }
}

/** Whether the run-out is the plan's intent, and what happens after it. */
function afterRunOut(read: PaceRead, point: VerdictPoint | null, clock: Clock): string[] {
  const first = read.endsFirst.known ? read.endsFirst.value : null;
  const level = first ?? (point?.kind === "runs-out" ? point.level : null);
  if (level === null) return [];
  const { plan } = read;
  const planned =
    plan.state !== "none" &&
    plan.targets.some((target) => target.level === level && target.percent >= 100);
  const parts = [planned ? "That is planned." : "The plan does not set that."];
  const shared = readLevel(read, "shared-week");
  const renews = shared ? momentLong(shared.renewsAt, clock) : null;
  if (level === "shared-week") {
    if (renews) parts.push(`After that nothing can work until the week renews ${renews}.`);
    return parts;
  }
  if (level === "five-hour") {
    const window = readLevel(read, level);
    if (window) parts.push(`Work pauses until it renews ${moment(window.renewsAt, clock)}.`);
    return parts;
  }
  if (read.reset.state === "now") parts.push("The reset is due now.");
  else if (read.reset.state === "not-yet") parts.push("The reset comes next.");
  else parts.push("After that only other models can work.");
  const weekEnds = scenarioOf(read).empty;
  if (weekEnds.state === "at" && renews) {
    const when = isWide(weekEnds) ? span(weekEnds, clock) : aboutLong(midOf(weekEnds), clock);
    parts.push(
      `The week is used up ${when}; after that nothing can work until it renews ${renews}.`
    );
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
      return last === null
        ? `Usage could not be read: ${why(verdict.reason)}.`
        : `No reading for ${duration(clock.now - last)}: ${why(verdict.reason)}. Everything below is from ${moment(last, clock)}.`;
    }
    case "paused-by-five-hour-window": {
      const used =
        today.state === "known" && today.sharePoints.known && today.usedPoints.known
          ? `: ${num(today.usedPoints.value)} of today's ${pct(today.sharePoints.value)} are used`
          : "";
      return `The 5-hour window is full; work goes on when it renews. The week's plan stays as it is${used}.`;
    }
    case "no-plan": {
      const last =
        read.plan.state === "ended"
          ? `The last plan, ${read.plan.name}, has ended.`
          : "No plan has been recorded.";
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
/** An ask as an address in this cockpit, unless the read already gave an address. */
const askHref = (ask: string) => (isAddress(ask) ? ask : `/ask/${encodeURIComponent(ask)}`);

const YOU: Record<string, string> = {
  "press-reset": "Use the reset now.",
  "reset-looks-used": "The reset looks used: say whether you used it.",
  "plan-ended": "The plan has ended: choose the next one.",
  "choose-plan": "Choose a plan: tell Conductor what you want this week.",
};

function youLine(read: PaceRead): PlanView["you"] {
  const needs = read.needsPrincipal;
  if (needs.state === "nothing") {
    const more =
      read.verdict.value === "behind"
        ? "To use more of the week, tell Conductor who else should work."
        : null;
    return { ...line("Nothing needs you.", more), need: false };
  }
  const label = needs.item === "press-reset" ? "Where to do it" : "Open the question";
  return {
    ...line(YOU[needs.item] ?? "Something needs you."),
    link: needs.ask.known ? { href: askHref(needs.ask.value), label } : null,
    need: true,
  };
}

function planLine(read: PaceRead, clock: Clock): Line {
  const { plan } = read;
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
  if (roster.state === "none") return line("No plan says who works.", NO_CHECK);
  const resting = roster.resting.length ? ` Resting: ${roster.resting.join(", ")}.` : "";
  const at = roster.decidedAt.known ? ` ${momentLong(roster.decidedAt.value, clock)}` : "";
  const by = roster.decidedBy.known ? `, set by ${roster.decidedBy.value}${at}` : "";
  return line(
    `${roster.working.join(", ") || "Nobody"}.${resting}`,
    `Who the plan lets work${by}. ${NO_CHECK}`
  );
}

function levelText(read: PaceRead, id: LevelId, clock: Clock): string {
  const level = levelOf(read, id);
  if (!level) return "unknown: not in the read";
  if (level.state === "unknown") return `unknown: ${why(level.reason)}`;
  const renews = `renews ${moment(level.renewsAt, clock)}`;
  const used = `${pct(level.usedPercent)} used`;
  if (isOld(read)) return `${used} at ${moment(level.readAt, clock)} · now unknown · ${renews}`;
  const { word } = FULL[id];
  const empty = level.emptyAt;
  let end: string | null = null;
  if (empty.state === "reached") end = `${word} now`;
  if (empty.state === "at" && empty.open)
    end = `${word} not before ${moment(empty.earliest, clock)}`;
  if (empty.state === "at" && !empty.open) {
    const at = midOf(empty);
    const when = isWide(empty) ? span(empty, clock) : about(at, clock);
    const before = duration(level.renewsAt - at);
    // Only Fable's week leaves other work possible; the other two pause everything.
    end =
      id === "fable-week"
        ? `${word} ${when}, about ${before} before it renews`
        : `${word} ${when}: work pauses about ${before} until it renews`;
  }
  const first = read.endsFirst.known && read.endsFirst.value === id;
  const last = end ? `${first ? "runs out first: " : ""}${end}` : first ? "runs out first" : null;
  return [used, renews, last].filter(Boolean).join(" · ");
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
    tone: old ? "cant-tell" : "calm",
    verdict: verdictText(read, point, clock),
    sub: subText(read, point, clock),
    you: youLine(read),
    rows: [
      { label: "Plan", line: planLine(read, clock) },
      { label: "Pace", line: paceLine(read, clock) },
      { label: "Reset", line: resetLine(read, clock) },
      { label: "Working", line: workingLine(read, clock) },
    ],
    levels: LEVEL_ORDER.map((id) => ({ name: LEVEL_NAMES[id], text: levelText(read, id, clock) })),
    plans: read.recentPlans.map((plan) => ({
      name: plan.name,
      text: `${plan.setBy}, ${momentLong(plan.chosenAt, clock)}${PLAN_STATES[plan.state]}`,
    })),
    planIsSet: read.verdict.value !== "no-plan" && read.plan.state !== "none",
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
    planIsSet: true,
    point: null,
  };
}
