/**
 * Whether the times the page gives allow it to say which level runs out first. The read names
 * the level that ends first; the page says so only when that level's range ends before every
 * range it gives for the other week level begins.
 */
import type { LevelId, PaceRead, When, WhenAt } from "./conductor-plan";
import { readLevel, scenarioOf } from "./conductor-plan-facts";

const WEEKS: LevelId[] = ["shared-week", "fable-week"];
const UNKNOWN: When = { state: "unknown", reason: "not-in-the-read" };
const minute = (ms: number) => Math.floor(ms / 60_000);

/**
 * The times given for a week level. The shared week has two: its own line's, and the forecast's
 * with or without a reset, which the sentences state. The forecast's comes first.
 */
function timesOf(read: PaceRead, id: LevelId): When[] {
  const own = readLevel(read, id)?.emptyAt ?? UNKNOWN;
  if (id !== "shared-week") return [own];
  const forecast = scenarioOf(read).empty;
  return forecast.state === "at" ? [forecast, own] : [own];
}

export function runsOutFirst(read: PaceRead): boolean {
  if (!read.endsFirst.known) return false;
  const first = read.endsFirst.value;
  const own = readLevel(read, first)?.emptyAt;
  const others = WEEKS.filter((id) => id !== first).flatMap((id) => timesOf(read, id));
  // Already full is first, unless another level is full too.
  if (own?.state === "reached") return others.every((time) => time.state !== "reached");
  if (own?.state !== "at") return false;
  return others.every(
    (time) =>
      time.state === "renews-first" ||
      (time.state === "at" && !own.open && minute(own.latest) < minute(time.earliest))
  );
}

export type Overlap = {
  other: LevelId;
  range: WhenAt;
  /** A range has no latest end: at the slow pace that level renews before it runs out. */
  open: boolean;
  /** The shared week's own range is the open one. */
  weekOpen: boolean;
};

/**
 * The other week level and its range, when the week level that ends first and that other one
 * may run out at the same time, so that which comes first cannot be told. Null otherwise.
 */
export function overlapOf(read: PaceRead): Overlap | null {
  const first = read.endsFirst.known ? read.endsFirst.value : null;
  if (!first || !WEEKS.includes(first)) return null;
  const other: LevelId = first === "shared-week" ? "fable-week" : "shared-week";
  const [own] = timesOf(read, first);
  const [range] = timesOf(read, other);
  if (own?.state !== "at" || range?.state !== "at") return null;
  const overlap =
    minute(own.earliest) <= minute(range.latest) && minute(range.earliest) <= minute(own.latest);
  if (!overlap) return null;
  const weekOpen = other === "shared-week" ? range.open : own.open;
  return { other, range, open: own.open || range.open, weekOpen };
}
