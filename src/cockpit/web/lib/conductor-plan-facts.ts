/**
 * The few facts that both the sentences and the picture of the plan view take from the read.
 * They live in one place so that text and picture cannot disagree: the time a verdict names is
 * the point the picture labels, and the limit for today is the plan's course value for today.
 */
import type { LevelBlock, LevelId, PaceRead, Scenario, WhenAt } from "./conductor-plan";
import { isWide, midOf } from "./conductor-plan-format";

type ReadLevel = Extract<LevelBlock, { state: "read" }>;

export const levelOf = (read: PaceRead, id: LevelId): LevelBlock | null =>
  read.levels.find((level) => level.level === id) ?? null;

export function readLevel(read: PaceRead, id: LevelId): ReadLevel | null {
  const level = levelOf(read, id);
  return level?.state === "read" ? level : null;
}

/** When usage was last read, over all levels. */
export function lastReadAt(read: PaceRead): number | null {
  const times = read.levels.flatMap((level) => (level.state === "read" ? [level.readAt] : []));
  return times.length ? Math.max(...times) : null;
}

/** The read decides when a reading is too old to judge by: its verdict is then "unknown". */
export const isOld = (read: PaceRead) => read.verdict.value === "unknown";

export const resetPending = (read: PaceRead) =>
  read.reset.state === "not-yet" || read.reset.state === "now";

/** The forecast at the measured pace: with the reset while one is still to be used. */
export const scenarioOf = (read: PaceRead): Scenario =>
  resetPending(read) ? read.forecast.measured.withReset : read.forecast.measured.withoutReset;

type ResetUse = Extract<PaceRead["events"][number], { type: "reset-use" }>;

/** The newest use of a reset among the events, which come oldest first. */
export function lastResetUse(read: PaceRead): ResetUse | null {
  let last: ResetUse | null = null;
  for (const event of read.events) if (event.type === "reset-use") last = event;
  return last;
}

/** Where the plan's course ends: the limit of its last day. */
export function planEndPercent(read: PaceRead): number | null {
  if (read.course.state !== "stated") return null;
  return read.course.days.at(-1)?.limitPercent ?? null;
}

/** The limit for today: the plan's course value for today, as the picture draws it. */
export function todayLimit(read: PaceRead): number | null {
  const { today, course } = read;
  if (today.state !== "known") return null;
  const day =
    course.state === "stated" ? course.days.find((item) => item.date === today.date) : undefined;
  return day?.limitPercent ?? today.limitPercent;
}

/** The one point a verdict names. The picture labels the same point. */
export type VerdictPoint =
  | { kind: "runs-out"; level: LevelId; at: number; range: WhenAt; wide: boolean }
  | { kind: "renews-with"; at: number; percent: number; planPercent: number; wide: false }
  | { kind: "paused-until"; at: number; wide: false }
  | { kind: "last-reading"; at: number; percent: number; wide: false };

const runsOut = (level: LevelId, range: WhenAt): VerdictPoint => ({
  kind: "runs-out",
  level,
  at: midOf(range),
  range,
  wide: isWide(range),
});

function firstRunOut(read: PaceRead): VerdictPoint | null {
  const first = read.endsFirst.known ? read.endsFirst.value : null;
  const own = first ? readLevel(read, first)?.emptyAt : undefined;
  if (first && first !== "shared-week" && own?.state === "at") return runsOut(first, own);
  // The shared week, also once the level that ends first is already empty.
  const forecast = scenarioOf(read).empty;
  const weekEnds = forecast.state === "at" ? forecast : readLevel(read, "shared-week")?.emptyAt;
  return weekEnds?.state === "at" ? runsOut("shared-week", weekEnds) : null;
}

export function verdictPoint(read: PaceRead): VerdictPoint | null {
  const { verdict } = read;
  const shared = readLevel(read, "shared-week");
  if (verdict.value === "unknown") {
    return shared
      ? { kind: "last-reading", at: shared.readAt, percent: shared.usedPercent, wide: false }
      : null;
  }
  if (verdict.value === "paused-by-five-hour-window") {
    return { kind: "paused-until", at: verdict.until, wide: false };
  }
  const planEnd = planEndPercent(read);
  if (verdict.value === "behind" && read.behindPlan.known && planEnd !== null && shared) {
    const { leastPoints, mostPoints } = read.behindPlan.value;
    return {
      kind: "renews-with",
      at: shared.renewsAt,
      percent: Math.round(planEnd - (leastPoints + mostPoints) / 2),
      planPercent: planEnd,
      wide: false,
    };
  }
  return firstRunOut(read);
}
