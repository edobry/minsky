/** What the plan and the recent rate say about the Claude week that is on screen. */
import type { ComparisonLane } from "../pages/WorkTimeline";
import type { WorkLane, WorkRoute } from "@minsky/shared/work-outlook";
import { isAged, isOverdue, type PlanRow } from "./conductor";
import { WEEK, NEAR_EMPTY, issueOf, percent } from "./conductor-allowance";
import type { PaceRead } from "./conductor-plan";

const hour = 3_600_000;
const fmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format;

export function windowOf(item: ComparisonLane, period: number) {
  return item.entry.rows.find((r) => r.durationMinutes === period);
}

function matchesWeek(read: PaceRead | null, row: PlanRow | undefined, now: number) {
  if (
    !row ||
    !read ||
    row.left == null ||
    !row.observedAt ||
    !row.resetAt ||
    issueOf(row, now) ||
    !row.expiresAt ||
    !read.assembledAt ||
    read.assembledAt > now ||
    read.assembledAt < row.observedAt ||
    read.plan.state !== "active" ||
    read.plan.chosenAt > read.assembledAt ||
    (read.plan.validUntil.known && read.plan.validUntil.value <= now)
  )
    return;
  const levels = read.levels.filter((l) => l.level === "shared-week");
  const sample = levels[0];
  if (
    levels.length !== 1 ||
    sample?.state !== "read" ||
    row.observedAt !== sample.readAt ||
    row.resetAt !== sample.renewsAt ||
    Math.abs(row.left + sample.usedPercent - 100) > 1e-8
  )
    return;
  return { sample, plan: read.plan, verdict: read.verdict };
}

// These are two conditional continuations of measured rates. They neither update
// the meter nor imply a probability or permission to assign more work.
export function recentEstimate(
  row: PlanRow,
  item: { entry: { route: WorkRoute; rows: PlanRow[] }; lane: Pick<WorkLane, "state"> },
  read: PaceRead | null,
  now: number
) {
  if (
    item.entry.route !== "claude" ||
    row.durationMinutes !== WEEK ||
    !isAged(row, now) ||
    row.left === null ||
    !row.observedAt ||
    isOverdue(row.observedAt, now) ||
    item.lane.state === "held" ||
    item.lane.state === "empty"
  )
    return;
  const week = matchesWeek(read, row, now);
  if (!week) return;
  const { sample, plan, verdict } = week;
  if (
    verdict.value === "stopped-for-today" ||
    verdict.value === "paused-by-five-hour-window" ||
    verdict.value === "no-plan" ||
    (verdict.value === "unknown" && verdict.code !== "reading-old") ||
    plan.recordedAt > sample.readAt ||
    plan.chosenAt > sample.readAt ||
    read?.events.some((e) => e.at > sample.readAt) ||
    item.entry.rows.some(
      (r) =>
        issueOf(r, now) ||
        !r.expiresAt ||
        r.observedAt !== sample.readAt ||
        r.left == null ||
        r.left <= NEAR_EMPTY
    )
  )
    return;
  const elapsed = now - sample.readAt;
  if (elapsed <= 0) return;
  const amounts = new Set<number>();
  for (const pace of [sample.pace.lastHour, sample.pace.today]) {
    if (!pace.known) continue;
    const span = pace.to - pace.from;
    if (
      pace.to !== sample.readAt ||
      pace.from < plan.chosenAt ||
      span < elapsed ||
      span > pace.windowMs ||
      !Number.isInteger(pace.readings) ||
      pace.readings < 2 ||
      pace.from < sample.renewsAt - WEEK * 60_000 ||
      !Number.isFinite(pace.perHour) ||
      pace.perHour < 0 ||
      (pace.perHour * span) / hour > sample.usedPercent + 1e-8
    )
      continue;
    amounts.add(Math.max(0, row.left - (pace.perHour * elapsed) / hour));
  }
  if (!amounts.size) return;
  const low = Math.min(...amounts);
  const high = Math.max(...amounts);
  if (plan.stopLinePercent.known && low <= 100 - plan.stopLinePercent.value) return;
  const amount = fmt(low) === fmt(high) ? percent(low) : `${fmt(low)}–${percent(high)}`;
  return { amount, description: `${amount} now if recent rates held` };
}

export function recentRange(...args: Parameters<typeof recentEstimate>) {
  return recentEstimate(...args)?.description;
}

export function reserveFor(week: PlanRow | undefined, read: PaceRead | null, now: number) {
  const match = matchesWeek(read, week, now);
  if (!match || !week || isAged(week, now)) return;
  const { plan, sample, verdict } = match;
  const reserve = plan.reservePoints;
  const line = plan.stopLinePercent;
  if (
    !reserve.known ||
    !line.known ||
    !Number.isFinite(reserve.value) ||
    reserve.value <= 0 ||
    reserve.value > 100 ||
    line.value > 100 - reserve.value ||
    verdict.value === "unknown" ||
    verdict.value === "no-plan" ||
    verdict.usedPercent !== sample.usedPercent
  )
    return;
  return { points: reserve.value, left: Math.max(0, line.value - sample.usedPercent) };
}
