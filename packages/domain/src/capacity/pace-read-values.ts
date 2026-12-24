/**
 * Values of the pace read that the plan page asked for (mt#6361), each worked out from what the
 * read already holds: the plan's pace per hour, the web address of an ask, and what using a reset
 * now gives up. Pure: no clock and no store.
 *
 * @see docs/conductor-pace.md
 */
import { FULL_PERCENT, type LevelNow } from "./pace-forecast";
import { HOUR_MS } from "./pace-measure";
import { DAY_MS, type PlanInForce, type PlanLine } from "./pace-plan";
import { LEVELS_UNKNOWN, type LinkFor } from "./pace-read-blocks";
import {
  DOES_NOT_APPLY,
  known,
  unknown,
  type Known,
  type ResetClears,
  type ResetLoss,
} from "./pace-read-types";

/** The line's rise per hour at an instant: 0 from its last point on, null before its first. */
export function linePacePerHour(line: PlanLine, at: number): number | null {
  const [first] = line;
  if (first === undefined || at < first.at) return null;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1];
    const b = line[i];
    if (a === undefined || b === undefined || at >= b.at) continue;
    return ((b.percent - a.percent) * HOUR_MS) / (b.at - a.at);
  }
  return 0;
}

/**
 * The plan's pace now, in points of the shared week per hour: the rise of its line over the
 * stretch that holds `now`. A plan that states a daily share and no line: that share over a day.
 * `line` is the line of the plan in force, null when it states none or has ended.
 */
export function planPaceNow(
  inForce: PlanInForce | null,
  line: PlanLine | null,
  now: number
): Known<number> {
  if (inForce === null) return unknown("no-plan");
  // A plan that has ended is still shown, but it no longer sets a pace.
  if (inForce.state === "ended") return unknown("plan-ended");
  if (line !== null) {
    const pace = linePacePerHour(line, now);
    return pace === null ? unknown("plan-not-begun") : known(pace);
  }
  const share = inForce.stored.plan.dailySharePoints;
  return share === null ? unknown(DOES_NOT_APPLY.notInPlan) : known(share / (DAY_MS / HOUR_MS));
}

/**
 * The web address of an ask, from the configured link origin. A link targets the ask's uuid; its
 * short id is only a label.
 */
export function askLinkOf(ask: string, linkFor: LinkFor | undefined): Known<string> {
  if (ask.startsWith("ask#")) return unknown("needs-the-ask-uuid");
  const link = linkFor?.("ask", ask);
  return link === undefined ? unknown("no-link-configured") : known(link);
}

/** A reset that gives nothing up, with why: none is left, it ran out, its record was withdrawn. */
export const noLoss = (reason: string): ResetLoss => ({
  fablePoints: unknown(reason),
  sharedPoints: unknown(reason),
});

/**
 * What using a reset now gives up: the part of each allowance it clears that is not yet used. A
 * Fable reset clears Fable's week, whose unused part counts in shared points by Fable's share; a
 * whole-week reset clears the shared week as well.
 */
export function lostIfUsedNow(
  clears: ResetClears,
  shared: LevelNow | null,
  fable: LevelNow | null,
  share: number | null
): ResetLoss {
  const unused = (level: LevelNow | null): number | null =>
    level === null ? null : Math.max(0, FULL_PERCENT - level.usedPercent);
  const stated = (points: number | null): Known<number> =>
    points === null ? unknown(LEVELS_UNKNOWN) : known(points);
  const fableLeft = unused(fable);
  const inShared = fableLeft === null || share === null ? null : fableLeft * share;
  return {
    fablePoints: stated(fableLeft),
    sharedPoints: stated(clears === "whole-week" ? unused(shared) : inShared),
  };
}
