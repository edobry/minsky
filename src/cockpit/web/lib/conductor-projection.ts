import type { WorkLane, RouteTiming } from "@minsky/shared/work-outlook";
import { isAged, type PlanRow } from "./conductor";
import { issueOf, WEEK, FIVE_HOURS } from "./conductor-allowance";
import type { ResetView } from "./conductor-reset";

const minute = 60_000;
type Evidence = NonNullable<ResetView["conditionalCoverage"]>;
export type Projection = {
  before: Evidence["before"];
  after: NonNullable<Evidence["after"]>;
  basis: NonNullable<ResetView["paceBasis"]>;
  rate: number;
  deadline: number;
};

function matchesEvidence(evidence: Evidence, rows: PlanRow[], now: number) {
  const { windows } = evidence;
  if (
    rows.length !== windows.length ||
    new Set(windows.map((w) => w.durationMinutes)).size !== windows.length
  )
    return false;
  return windows.every((w) =>
    rows.some(
      (row) =>
        row.durationMinutes === w.durationMinutes &&
        row.resetAt === w.resetAt &&
        row.observedAt === w.observedAt &&
        w.observedAt <= now &&
        !issueOf(row, now) &&
        !isAged(row, now) &&
        row.left !== null &&
        Math.abs(100 - w.usedPercent - row.left) < 1e-8
    )
  );
}

// Validate the service's counterfactual against this render. Never use it for the
// ordinary recommendation or compute an extra week from the weekly balance here.
export function conditionalProjection(
  view: ResetView | undefined,
  lane: WorkLane,
  rows: PlanRow[],
  timing: RouteTiming | undefined,
  now: number
): Projection | undefined {
  const scenario = view?.conditionalCoverage;
  const basis = view?.paceBasis;
  const rate = view?.recentPointsPerHour;
  if (
    !view ||
    !scenario?.after ||
    !basis ||
    !rate ||
    view.status !== "scheduled" ||
    view.confirmation !== "pending" ||
    !view.sourceUrl ||
    !view.announcedAt ||
    view.announcedAt > view.asOf ||
    view.asOf > now ||
    !view.expiresAt ||
    view.expiresAt <= now ||
    scenario.deadline !== view.deadline ||
    scenario.bound !== view.bound ||
    scenario.deadline <= now ||
    scenario.expiresAt <= now ||
    basis.expiresAt <= now ||
    basis.observedAt > view.asOf ||
    basis.observedAt - basis.measuredFrom < 30 * minute ||
    basis.observedAt - basis.measuredFrom > 60 * minute ||
    rate < basis.lowPointsPerHour ||
    rate > basis.highPointsPerHour ||
    lane.route !== "codex" ||
    !matchesEvidence(scenario, rows, now)
  )
    return;

  const { before, after, deadline, windows } = scenario;
  const week = windows.find((w) => w.durationMinutes === WEEK);
  if (
    !week ||
    week.resetAt !== basis.resetAt ||
    week.usedPercent !== basis.usedPercent ||
    week.resetAt < deadline ||
    after.startAt !== deadline ||
    after.endCause === "assumed-reset" ||
    after.endAt > deadline + WEEK * minute
  )
    return;
  // An already empty week can have no current segment. A missing estimate cannot
  // establish either uninterrupted use or exhaustion.
  if (before) {
    if (
      lane.until === null ||
      before.startAt > now ||
      before.endAt <= now ||
      before.endAt !== Math.min(lane.until, deadline) ||
      (before.endAt === deadline
        ? before.endCause !== "assumed-reset"
        : before.endCause !== "runs-out" ||
          lane.kind !== "runs-out" ||
          before.durationMinutes !== WEEK)
    )
      return;
  } else if (lane.state !== "empty" || week.usedPercent !== 100) return;

  const short = windows.find((w) => w.durationMinutes === FIVE_HOURS);
  if (short) {
    const limit =
      timing?.route === "codex" &&
      timing.windows.find((w) => w.durationMinutes === FIVE_HOURS && w.scope !== "model");
    if (
      !limit ||
      limit.observedAt !== short.observedAt ||
      limit.resetAt !== short.resetAt ||
      (limit.kind !== "runs-out" && limit.kind !== "on-pace") ||
      short.usedPercent === 100 ||
      after.endAt > (limit.runsOutAt ?? short.resetAt)
    )
      return;
    if (
      after.durationMinutes === FIVE_HOURS &&
      (after.endAt !== (limit.runsOutAt ?? short.resetAt) ||
        after.endCause !== (limit.runsOutAt === null ? "reassess" : "runs-out"))
    )
      return;
  } else if (after.durationMinutes === FIVE_HOURS) return;
  return { before, after, basis, rate, deadline };
}
