/**
 * The few facts that both the sentences and the picture of the plan view take from the read.
 * They live in one place so that text and picture cannot disagree: the time a verdict names is
 * the point the picture labels, and the limit for today is the plan's course value for today.
 */
import {
  resetPending,
  scenarioOf,
  type LevelBlock,
  type LevelId,
  type PaceRead,
  type WhenAt,
} from "./conductor-plan";
import { midOf, num, pct } from "./conductor-plan-format";

export { resetPending, scenarioOf } from "./conductor-plan";

type ReadLevel = Extract<LevelBlock, { state: "read" }>;

export const levelOf = (read: PaceRead, id: LevelId): LevelBlock | null =>
  read.levels.find((level) => level.level === id) ?? null;

export function readLevel(read: PaceRead, id: LevelId): ReadLevel | null {
  const level = levelOf(read, id);
  return level?.state === "read" ? level : null;
}

/** The reset is still due and the read says one is available. */
export function resetIsLeft(read: PaceRead): boolean {
  const { reset } = read;
  return reset.state !== "none" && reset.left.known && reset.left.value > 0 && resetPending(read);
}

export const assumesNoReset = (read: PaceRead, level: ReadLevel) =>
  level.level !== "five-hour" && level.emptyAtForecast === "without-reset" && resetIsLeft(read);

/** When usage was last read, over all levels. */
export function lastReadAt(read: PaceRead): number | null {
  const times = read.levels.flatMap((level) => (level.state === "read" ? [level.readAt] : []));
  return times.length ? Math.max(...times) : null;
}

/** The code of a verdict the read cannot give because the newest reading is too old. */
const READING_OLD = "reading-old";
/**
 * The read decides when a reading is too old to judge by: its verdict is then "unknown" with
 * that code. The reason is not looked at, and a verdict that is unknown for another cause leaves
 * fresh readings fresh.
 */
export const isOld = (read: PaceRead) =>
  read.verdict.value === "unknown" && read.verdict.code === READING_OLD;

/** False only when the read says no plan is set. */
export const planIsSet = (read: PaceRead) =>
  read.verdict.value !== "no-plan" && read.plan.state !== "none";

type ResetUse = Extract<PaceRead["events"][number], { type: "reset-use" }>;

/** The newest use of a reset among the events, which come oldest first. */
export function lastResetUse(read: PaceRead): ResetUse | null {
  let last: ResetUse | null = null;
  for (const event of read.events) if (event.type === "reset-use") last = event;
  return last;
}

const WEEK_MS = 7 * 24 * 3_600_000;
/** The week the picture draws: from seven days before the shared week renews to its renewal. */
export function drawnWeek(read: PaceRead): readonly [from: number, to: number] | null {
  const renewal = read.forecast.inputs.renewsAt;
  const to = readLevel(read, "shared-week")?.renewsAt ?? (renewal.known ? renewal.value : null);
  return to === null ? null : [to - WEEK_MS, to];
}

/** The newest reset used within the week drawn. One used in an earlier week is not on it. */
export function resetUseThisWeek(read: PaceRead): ResetUse | null {
  const used = lastResetUse(read);
  const week = drawnWeek(read);
  return used && week && used.at >= week[0] && used.at <= week[1] ? used : null;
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
  | {
      kind: "runs-out";
      level: LevelId;
      at: number;
      range: WhenAt;
      assumesNoReset?: true;
      /** The measured forecast includes the reset. */
      usesReset?: true;
      /** The range has no real latest time; `at` is then its earliest. */
      open: boolean;
    }
  | {
      kind: "renews-with";
      at: number;
      percent: number;
      planPercent: number;
      usedRange: string;
      leftRange: string;
    }
  | { kind: "paused-until"; at: number }
  | { kind: "last-reading"; at: number; percent: number };

export type RunOutPoint = Extract<VerdictPoint, { kind: "runs-out" }>;

const runsOut = (level: LevelId, range: WhenAt): RunOutPoint => ({
  kind: "runs-out",
  level,
  at: range.open ? range.earliest : midOf(range),
  range,
  open: range.open,
});

/** The preferred run-out for this level, carrying the condition of its own forecast. */
export function runOutForLevel(read: PaceRead, id: LevelId): RunOutPoint | null {
  if (id === "shared-week") {
    // The measured scenario takes precedence, even if its times equal the level's own range.
    const forecast = scenarioOf(read).empty;
    if (forecast.state === "at") {
      const point = runsOut(id, forecast);
      return resetPending(read) ? { ...point, usesReset: true } : point;
    }
  }
  const level = readLevel(read, id);
  if (level?.emptyAt.state !== "at") return null;
  const point = runsOut(id, level.emptyAt);
  return assumesNoReset(read, level) ? { ...point, assumesNoReset: true } : point;
}

function firstRunOut(read: PaceRead): VerdictPoint | null {
  const first = read.endsFirst.known ? read.endsFirst.value : "shared-week";
  const firstPoint = runOutForLevel(read, first);
  // The shared week is the fallback when the first level has no forecast of its own.
  return firstPoint ?? (first === "shared-week" ? null : runOutForLevel(read, "shared-week"));
}

function percentageRange(low: number, high: number) {
  return num(low) === num(high) ? pct(low) : `${num(low)}–${pct(high)}`;
}

export function verdictPoint(read: PaceRead): VerdictPoint | null {
  const { verdict } = read;
  const shared = readLevel(read, "shared-week");
  if (verdict.value === "unknown" || verdict.value === "no-pace-target") {
    return shared ? { kind: "last-reading", at: shared.readAt, percent: shared.usedPercent } : null;
  }
  if (verdict.value === "paused-by-five-hour-window") {
    return { kind: "paused-until", at: verdict.until };
  }
  const planEnd = planEndPercent(read);
  if (verdict.value === "behind" && read.behindPlan.known && planEnd !== null && shared) {
    const { leastPoints, mostPoints } = read.behindPlan.value;
    const low = planEnd - mostPoints;
    const high = planEnd - leastPoints;
    if (!(low >= 0 && low <= high && high <= 100 && leastPoints >= 0 && planEnd <= 100))
      return null;
    return {
      kind: "renews-with",
      at: shared.renewsAt,
      // Anchor the annotation between the two curves. Label the range, never this midpoint.
      percent: (low + high) / 2,
      usedRange: percentageRange(low, high),
      leftRange: percentageRange(100 - high, 100 - low),
      planPercent: planEnd,
    };
  }
  return firstRunOut(read);
}
