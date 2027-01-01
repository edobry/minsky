import { parseRouteTiming, workOutlook, type RouteTiming } from "@minsky/shared/work-outlook";
import { FIVE_HOURS, WEEK, localDateTime, timeLeft } from "../lib/conductor-allowance";
import { measuredWeekStop, type PaceRead } from "../lib/conductor-plan";
import { reserveFor, windowOf } from "../lib/conductor-week";
import type { ComparisonLane } from "./WorkTimeline";

export type DisplayLane = ComparisonLane & { workerLimit?: boolean; earliest?: boolean };

// A date for exhausting 100% would overstate worker time. Use the service's
// measured stop for this very same balance, then check every other shared
// window against it. This comparison never changes the route recommendation.
export function atWorkerLimit(
  item: ComparisonLane,
  read: PaceRead | null,
  now: number,
  timing?: RouteTiming
): DisplayLane {
  const { lane, entry } = item;
  if (
    entry.route !== "claude" ||
    (lane.state !== "available" && lane.state !== "low") ||
    read?.plan.state !== "active" ||
    !(
      (read.plan.reservePoints.known && read.plan.reservePoints.value > 0) ||
      (read.plan.stopLinePercent.known && read.plan.stopLinePercent.value < 100)
    )
  )
    return item;

  const untimed = { ...item, lane: { ...lane, until: null } };
  const week = windowOf(item, WEEK);
  const reserve = reserveFor(week, read, now);
  const stop = measuredWeekStop(read, now);
  if (
    !week?.observedAt ||
    !week.resetAt ||
    !reserve?.left ||
    !read.assembledAt ||
    !stop ||
    (stop.state !== "at" && stop.state !== "renews-first") ||
    !read.forecast.inputs.paces.some(
      (p) =>
        p.known && p.perHour > 0 && p.readings >= 2 && p.from < p.to && p.to === week.observedAt
    )
  )
    return untimed;

  const raw = parseRouteTiming(timing);
  const windows = raw?.windows.filter((w) => w.scope !== "model") ?? [];
  if (
    timing &&
    (!raw ||
      raw.route !== "claude" ||
      raw.assessedAt > now ||
      !windows.every((w) =>
        entry.rows.some(
          (r) =>
            r.durationMinutes === w.durationMinutes &&
            r.resetAt === w.resetAt &&
            r.observedAt === w.observedAt
        )
      ))
  )
    return untimed;
  const others = windows.filter((w) => w.durationMinutes !== WEEK);
  if (others.length + 1 !== entry.rows.length) return untimed;
  const end = stop.state === "at" ? stop.earliest : stop.renewsAt;
  const original = windows.find((w) => w.durationMinutes === WEEK);
  if (original?.kind === "used-up" || (original?.runsOutAt && original.runsOutAt < end))
    return untimed;

  const capped: RouteTiming = {
    route: "claude",
    assessedAt: read.assembledAt,
    windows: [
      ...others,
      {
        durationMinutes: WEEK,
        observedAt: week.observedAt,
        resetAt: week.resetAt,
        kind: stop.state === "at" ? "runs-out" : "on-pace",
        runsOutAt: stop.state === "at" ? end : null,
      },
    ],
  };
  const first = workOutlook(
    [{ route: "claude", state: lane.state, timing: capped }],
    now
  ).lanes.find((l) => l.route === "claude");
  if (!first?.until) return untimed;
  const workerLimit = first.durationMinutes === WEEK && stop.state === "at";
  return {
    ...item,
    lane: first,
    workerLimit,
    earliest: workerLimit && stop.state === "at" && (stop.open || stop.latest > end),
  };
}

function reason(item: DisplayLane) {
  if (item.workerLimit) return "worker limit";
  const period = item.lane.durationMinutes === FIVE_HOURS ? "5h" : "weekly";
  return period + (item.lane.kind === "on-pace" ? " renewal" : " limit");
}

const titleClass = "text-balance text-2xl font-semibold leading-tight tracking-tight sm:text-3xl";

export function nativeDuration(items: DisplayLane[], now: number) {
  const timed = items.flatMap((item) => {
    const { state, kind, until } = item.lane;
    if (
      (state !== "available" && state !== "low") ||
      (kind !== "on-pace" && kind !== "runs-out") ||
      !until ||
      until <= now
    )
      return [];
    return [{ item, until }];
  });
  const [one] = timed;
  if (!one) return null;
  const first = Math.min(...timed.map((t) => t.until));
  const changes = timed.filter((t) => t.until === first);
  const recheck = changes.every(({ item }) => item.lane.kind === "on-pace");
  const earliest = changes.every(({ item }) => item.earliest);
  const duration = timeLeft(first - now);
  const scope = timed.length === 1 ? " on " + one.item.name : " together";
  const title = (earliest ? "At least " : "") + duration + scope;
  const ongoing = timed.filter((t) => t.until > first && !t.item.earliest);
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h1 className={titleClass}>{title}</h1>
        <span className="text-sm text-muted-foreground">At current rates</span>
        <span className="ml-auto text-xs tabular-nums text-muted-foreground">
          {timed.length}/{items.length} timed
        </span>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
        {changes.map(({ item }) => (
          <span key={item.entry.route}>{item.name + " · " + reason(item)}</span>
        ))}
        {recheck && <span className="font-medium">Recheck</span>}
        <time
          className="tabular-nums text-muted-foreground"
          dateTime={new Date(first).toISOString()}
        >
          {localDateTime.format(first)}
        </time>
        {!earliest && ongoing.length > 0 && (
          <span className="flex flex-wrap gap-x-2">
            {ongoing.map(({ item, until }) => (
              <span className="font-medium tabular-nums" key={item.entry.route}>
                {item.name +
                  " +" +
                  timeLeft(until - first) +
                  (item.lane.kind === "on-pace" ? " until renewal" : "")}
              </span>
            ))}
            <span className="text-muted-foreground">
              {ongoing.length === 1 ? "at its own pace" : "at their own rates"}
            </span>
          </span>
        )}
      </div>
      <span className="sr-only">
        Each timed provider keeps its own recent use. The first endpoint needs a fresh check.
        Remaining time assumes no transfer of work. Untimed balances are shown separately.
      </span>
    </div>
  );
}
