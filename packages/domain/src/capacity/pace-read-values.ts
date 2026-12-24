/**
 * Values of the pace read that the plan page asked for (mt#6361), each worked out from what the
 * read already holds: the plan's pace per hour, the web address of an ask, and what using a reset
 * now gives up. Pure: no clock and no store.
 *
 * @see docs/conductor-pace.md
 */
import { FULL_PERCENT, plannedResetBack, type LevelNow } from "./pace-forecast";
import { HOUR_MS } from "./pace-measure";
import { DAY_MS, type PlanInForce, type PlanLine, type Vertex } from "./pace-plan";
import { LEVELS_UNKNOWN, type LinkFor } from "./pace-read-blocks";
import {
  DOES_NOT_APPLY,
  known,
  unknown,
  type Known,
  type ResetClears,
  type ResetLoss,
} from "./pace-read-types";

const HOURS_A_DAY = DAY_MS / HOUR_MS;

/** The two points of the line an instant lies between, or that it lies before or after them all. */
function stretchAt(line: PlanLine, at: number): { from: Vertex; to: Vertex } | "before" | "after" {
  const [first] = line;
  if (first === undefined || at < first.at) return "before";
  for (let i = 1; i < line.length; i++) {
    const from = line[i - 1];
    const to = line[i];
    if (from === undefined || to === undefined || at >= to.at) continue;
    return { from, to };
  }
  return "after";
}

/**
 * The plan's pace now, in points of the shared week per hour: what the plan means to use over the
 * stretch of its line that holds `now`. That is the line's rise there, and 0 from its last point
 * on. Two stretches are not read off the line alone:
 *
 * - The one that holds the planned reset. The limits after it include what the reset gives back,
 *   so the line rises by less than the plan uses, or falls. The pace is the plan's daily share
 *   over a day when it states one, else the rise with what the reset gives back added. Unknown
 *   with the forecast's own reason when the plan or the share does not say what that is.
 * - One that falls where no reset is planned: the daily share over a day, else unknown. A pace is
 *   never negative.
 *
 * A plan that states a daily share and no line: that share over a day. `line` is the line of the
 * plan in force, null when it states none or has ended. `fableShare` is shared points per Fable
 * point.
 */
export function planPaceNow(
  inForce: PlanInForce | null,
  line: PlanLine | null,
  now: number,
  fableShare: number | null
): Known<number> {
  if (inForce === null) return unknown("no-plan");
  // A plan that has ended is still shown, but it no longer sets a pace.
  if (inForce.state === "ended") return unknown("plan-ended");
  const { plan } = inForce.stored;
  // Asked before the line is: a plan with a daily share and no line has a start as well.
  if (now < (plan.startsAt ?? plan.chosenAt)) return unknown("plan-not-begun");
  const share = plan.dailySharePoints;
  const byShare = share === null ? null : known(share / HOURS_A_DAY);
  if (line === null) return byShare ?? unknown(DOES_NOT_APPLY.notInPlan);
  const stretch = stretchAt(line, now);
  // The plan has begun, yet its line starts only at its first stated point.
  if (stretch === "before") return unknown("plan-states-no-start-level");
  if (stretch === "after") return known(0);
  const { from, to } = stretch;
  const perHour = (points: number): Known<number> =>
    points < 0 ? unknown("plan-line-falls") : known(points / ((to.at - from.at) / HOUR_MS));
  const moment = plan.resetPlannedAt;
  // As `raisedAfter` reads it: a point at the moment itself still stands before the reset.
  if (moment === null || moment < from.at || moment >= to.at) {
    const rise = to.percent - from.percent;
    return rise < 0 && byShare !== null ? byShare : perHour(rise);
  }
  if (byShare !== null) return byShare;
  const back = plannedResetBack(plan, line, moment, fableShare);
  return "reason" in back ? unknown(back.reason) : perHour(to.percent + back.value - from.percent);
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
