import { ConductorExecutive } from "./ConductorExecutive";
import { groupProjection } from "../lib/conductor-group-timing";
import { addWindow, codexSeries, emptySeries } from "../lib/conductor-series";
import { claudeSeries } from "../lib/conductor-budget-series";
import type { PaceHistory } from "../lib/conductor-history";
import { conditionalProjection } from "../lib/conductor-projection";
import type { ReactNode } from "react";
import { ResetMark } from "./ResetMark";
import type { ResetDay, ResetView } from "../lib/conductor-reset";
import { CodexResetOutlook, resetImpact, upcomingReset } from "./CodexResetOutlook";
import {
  workOutlook,
  type RouteTiming,
  type WorkRoute,
  type WorkInput,
} from "@minsky/shared/work-outlook";
import { WorkTimeline, comparisonLanes, serviceNames } from "./WorkTimeline";
import { isAged, type Alert, type PlanRow } from "../lib/conductor";
import {
  localDateTime as date,
  allowance,
  FIVE_HOURS,
  WEEK,
  issueOf,
  NEAR_EMPTY,
  percent,
} from "../lib/conductor-allowance";
import { measuredWeekStop, type PaceRead, type PlanReading } from "../lib/conductor-plan";
import { momentLong, rangeWords } from "../lib/conductor-plan-format";
import type { Refresh } from "../lib/conductor-claude";
import { recentRange } from "../lib/conductor-week";

export type Pool = {
  name: string;
  rows: PlanRow[];
  pending?: boolean;
  eligible?: boolean;
  notice?: ReactNode;
  alerts?: Alert[];
  stamped?: boolean;
  groupTiming?: unknown;
};
const claude = "Claude";

function summarize(pool: Pool, now: number) {
  const shared = pool.rows.filter(
    (row) => !row.scope || row.scope === "all" || row.scope === "none"
  );
  const usable = shared.filter((row) => !issueOf(row, now) && !isAged(row, now));
  const known =
    pool.eligible !== false &&
    usable.some((r) => r.durationMinutes === WEEK) &&
    usable.length === shared.length;
  const empty = usable.some((row) => row.left === 0);
  const low = usable.some((row) => row.left !== null && row.left <= NEAR_EMPTY);
  return { ...pool, shared, empty, low, room: known && !low, known };
}

export type Timings = Partial<Record<RouteTiming["route"], RouteTiming>>;
const routeByName: Record<string, WorkRoute> = {
  Claude: "claude",
  Codex: "codex",
  "Grok Build": "grok",
  Gemini: "gemini",
  "Other models": "other",
};
// The estimate must describe every reported shared window from the very same reading.
function matches(shared: RouteTiming["windows"], rows: PlanRow[]) {
  return (
    shared.length === rows.length &&
    shared.every((w) =>
      rows.some(
        (r) =>
          r.durationMinutes === w.durationMinutes &&
          r.observedAt === w.observedAt &&
          r.resetAt === w.resetAt
      )
    )
  );
}
// The plan and the quota arrive independently. A week without a pace target
// can still supply work, but only when both reads refer to the displayed balance.
function assignmentBalance(read: PaceRead | null, rows: PlanRow[]) {
  if (read?.verdict.value !== "no-pace-target" || read.plan.state !== "active") return null;
  const week = read.levels.find((level) => level.level === "shared-week");
  const short = read.levels.find((level) => level.level === "five-hour");
  if (week?.state !== "read" || week.usedPercent !== read.verdict.usedPercent || !short)
    return null;
  const limits = short.state === "read" ? [week, short] : [week];
  if (
    limits.length !== rows.length ||
    !limits.every((limit) =>
      rows.some(
        (row) =>
          row.durationMinutes === (limit.level === "shared-week" ? WEEK : FIVE_HOURS) &&
          row.resetAt === limit.renewsAt &&
          row.observedAt === limit.readAt &&
          row.left !== null &&
          Math.abs(row.left + limit.usedPercent - 100) <= 100 * Number.EPSILON
      )
    )
  ) {
    return null;
  }
  const { reservePoints, stopLinePercent } = read.plan;
  const reserve = reservePoints.known ? reservePoints.value : null;
  return {
    left: 100 - week.usedPercent,
    reserve,
    limited:
      (reserve !== null && reserve > 0) || (stopLinePercent.known && stopLinePercent.value < 100),
  };
}

// A fresh provider balance stands on its own when the plan came from another sample.
function forecastGap(read: PaceRead | null, active: boolean, row?: PlanRow) {
  if (!read) return "The Claude plan is unavailable.";
  if (read.plan.state !== "active") return "There’s no current Claude spending plan.";
  if (!active) return "The Claude plan has expired.";
  const week = read.levels.find((level) => level.level === "shared-week");
  if (week?.state === "read" && row) {
    if (row.resetAt != null && row.resetAt !== week.renewsAt)
      return "The plan and balance show different weekly reset times.";
    if (row.left != null && Math.abs(row.left + week.usedPercent - 100) > 100 * Number.EPSILON)
      return "The plan and balance show different weekly usage.";
    if (row.observedAt !== week.readAt) return "The Claude plan uses a different reading.";
  }
  return "The Claude plan doesn’t confirm how much workers can use.";
}

function reserveTime(read: PaceRead, now: number) {
  if (read.plan.state !== "active" || !read.plan.stopLinePercent.known)
    return "No time estimate for Claude.";
  const limit = percent(read.plan.stopLinePercent.value);
  const stop = measuredWeekStop(read, now);
  if (stop?.state === "renews-first") {
    return `At this pace, the week renews before use reaches ${limit}.`;
  }
  if (stop?.state !== "at") return `No time estimate for reaching ${limit} used.`;
  if (stop.open) {
    return `The week could renew before use reaches ${limit}. The earliest stop is ${momentLong(stop.earliest, { now })}.`;
  }
  return `At this pace, weekly use reaches ${limit} ${rangeWords(stop, { now }, true)}.`;
}

const RECENT_RESET_MS = 24 * 3_600_000;

export function ConductorOutlook({
  executive,
  resetOutlook,
  resetDay,
  refilledAt,
  paceHistory,
  timings,
  pools,
  plan,
  now,
  refresh,
  children,
}: {
  executive?: boolean;
  pools: Pool[];
  resetOutlook?: ResetView;
  resetDay?: ResetDay;
  refilledAt?: number;
  paceHistory?: PaceHistory;
  timings?: Timings;
  plan?: PlanReading | null;
  now: number;
  refresh?: Refresh;
  children?: (rebounded: ReadonlySet<string>) => ReactNode;
}) {
  const services = pools.flatMap((pool) => {
    const route = Object.hasOwn(routeByName, pool.name) ? routeByName[pool.name] : undefined;
    return route ? [{ ...summarize(pool, now), route }] : [];
  });
  const a = services.find((s) => s.name === claude);

  const read = plan?.state === "read" ? plan.read : null;
  const active =
    read?.plan.state === "active" &&
    (!read.plan.validUntil.known || read.plan.validUntil.value > now);
  const balance = active && a?.known ? assignmentBalance(read, a.shared) : null;
  const confirmed =
    active &&
    read.assembledAt !== null &&
    read.assembledAt <= now &&
    (read.verdict.value !== "paused-by-five-hour-window" || read.verdict.until > now) &&
    read.verdict.value !== "unknown" &&
    read.verdict.value !== "no-plan" &&
    (read.verdict.value !== "no-pace-target" || balance !== null);
  const stop =
    confirmed &&
    (read.verdict.value === "stopped-for-today" ||
      read.verdict.value === "paused-by-five-hour-window");
  const priorLow = a?.shared
    .filter(
      (r) =>
        !issueOf(r, now) &&
        isAged(r, now) &&
        r.left !== null &&
        r.left <= NEAR_EMPTY &&
        r.observedAt != null
    )
    .sort((x, y) => (x.left ?? Infinity) - (y.left ?? Infinity))[0];
  const caution =
    priorLow?.observedAt != null
      ? `Claude was ${priorLow.left === 0 ? "out of quota" : "nearly out"} on ${date.format(priorLow.observedAt)}.`
      : "";
  const renewals: Partial<Record<WorkRoute, number>> = {};
  const inputs: WorkInput[] = services.flatMap((service) => {
    const { route } = service;
    const candidate = route === "codex" || route === "claude" ? timings?.[route] : undefined;
    const state: WorkInput["state"] = service.empty
      ? "empty"
      : route === "claude" && stop
        ? "held"
        : service.low
          ? "low"
          : !service.room || (route === "claude" && !confirmed)
            ? "unknown"
            : "available";
    const shared = candidate?.windows.filter((w) => w.scope !== "model");
    // The provider forecasts depletion. A protected stop can come earlier.
    const limited = route === "claude" && balance?.limited;
    const timing =
      // A confirmed stop can outlive a counter, but only fresh balances can add time.
      candidate &&
      candidate.route === route &&
      shared &&
      matches(shared, service.shared) &&
      ((!limited && service.known && (state === "low" || state === "available")) ||
        shared.some((w) => w.kind === "used-up"))
        ? { ...candidate, windows: shared }
        : null;
    // Show the limit keeping this route out of the recommendation. An earlier healthy
    // renewal cannot free a depleted or scarce week.
    // A separate budget pause must not let a healthy window obscure a scarce week.
    const restricted = state === "empty" || service.low;
    const windows = service.shared.filter((r) => {
      if (isAged(r, now) || issueOf(r, now)) return false;
      if (state === "empty") return r.left === 0;
      return !restricted || (r.left !== null && r.left <= NEAR_EMPTY);
    });
    const resets = windows.flatMap((r) => (r.resetAt && r.resetAt > now ? [r.resetAt] : []));
    if (
      (state !== "held" || restricted) &&
      resets.length &&
      (!restricted || resets.length === windows.length)
    ) {
      renewals[route] = restricted ? Math.max(...resets) : Math.min(...resets);
    }
    return [{ route, state, timing }];
  });
  const { primary, alternatives, lanes: ranked } = workOutlook(inputs, now);
  const groups = new Map(
    ranked.map((lane) => {
      const service = services.find((s) => s.route === lane.route);
      return [
        lane.route,
        service ? groupProjection(lane, service.shared, service.groupTiming, now) : undefined,
      ] as const;
    })
  );
  const lanes = ranked.map((l) => groups.get(l.route)?.lane ?? l);
  const claudeEmpty = lanes.some((lane) => lane.route === "claude" && lane.state === "empty");
  const roomOnClaude = !claudeEmpty && a?.room;
  const week = a?.shared.find((row) => row.durationMinutes === WEEK);
  const untimedClaude = lanes.some(
    (lane) => lane.route === "claude" && lane.state === "available" && lane.until === null
  );
  const constrained =
    (!claudeEmpty && caution) ||
    (stop && !claudeEmpty && (primary || !roomOnClaude)
      ? "The Claude budget calls for a pause."
      : "");
  const name = (route: WorkRoute) =>
    route === "gemini"
      ? "Gemini"
      : route === "other"
        ? "Other models on Antigravity"
        : serviceNames[route];
  // Stable order even if another provider becomes the best measured option.
  const available = services.filter((s) =>
    lanes.some((l) => l.route === s.route && l.state === "available")
  );
  const headline = primary
    ? available.length === 5
      ? "All five allowances have room"
      : available.length === 4
        ? services.length === 4
          ? "All four allowances have room"
          : "Four allowances have room"
        : available.length === 3
          ? "Three allowances have room"
          : available.length === 2
            ? available.map((s) => name(s.route)).join(" and ") + " have room"
            : name(primary) + (primary === "other" ? " have room" : " has room")
    : services.some((s) => s.pending)
      ? "Checking available capacity"
      : services.every((s) => s.shared.length === 0)
        ? "Capacity is unknown"
        : roomOnClaude && stop
          ? "Claude’s budget calls for a pause"
          : roomOnClaude && !confirmed && week?.left != null
            ? `Claude has ${percent(week.left)} of its week left`
            : "No confirmed spare capacity";
  const fable = a && allowance(a.rows, now).note;
  const pausedFable =
    stop &&
    a?.rows.some((r) => r.scope === "model:fable") &&
    a.shared.every((r) => !isAged(r, now) && !issueOf(r, now)) &&
    !claudeEmpty;
  // A later counter can rise in the same period without lifting confirmed exhaustion.
  const rebound = services.filter(
    (s) => !s.empty && lanes.some((lane) => lane.route === s.route && lane.state === "empty")
  );
  const advice =
    primary && alternatives.length
      ? "Conductor recommends " +
        (primary === "other" ? "other models on Antigravity" : name(primary)) +
        " for compatible work."
      : null;
  const codex = lanes.find((lane) => lane.route === "codex");
  const codexRows = services.find((s) => s.route === "codex")?.shared;
  const hasCodexBalance = !!codexRows?.length;
  const coverage =
    codex && codexRows
      ? conditionalProjection(resetOutlook, codex, codexRows, timings?.codex, now)
      : undefined;
  const reassessAt = coverage && "reassessAt" in coverage ? coverage.reassessAt : undefined;
  const comparison =
    codex && resetOutlook ? resetImpact(resetOutlook, codex, now, reassessAt) : null;
  const entries = services.map((service) => {
    const { route } = service;
    const lane = lanes.find((l) => l.route === route);
    const group = groups.get(route);
    const history = service.shared
      .filter(
        (row): row is PlanRow & { durationMinutes: number } =>
          row.durationMinutes === WEEK || row.durationMinutes === FIVE_HOURS
      )
      .map((row) => {
        const series =
          route === "codex"
            ? codexSeries(row, paceHistory, resetOutlook, now)
            : route === "claude" && read
              ? claudeSeries(row, read, now)
              : (group?.history.find((s) => s.duration === row.durationMinutes) ??
                emptySeries(row.durationMinutes));
        if (lane) addWindow(series, row, lane, now);
        return series;
      });
    const claudeRefresh = route === "claude" ? refresh : null;
    // A plan for Claude alone may have ended while a fleet setting remains in effect.
    const noPlan = read?.plan.state === "none" || read?.plan.state === "ended";
    const budgetUnknown =
      route === "claude" && roomOnClaude && !confirmed && !(executive && noPlan);
    const exhaustion = rebound.includes(service);
    const note = route === "claude" && !exhaustion ? fable : null;
    const impact = route === "codex" ? comparison : null;
    const announcedDay =
      route === "codex" &&
      resetDay &&
      now < resetDay.endsAt &&
      (refilledAt ?? 0) <= resetDay.announcedAt
        ? resetDay
        : null;
    // Claude's history already dates its renewals and used resets.
    const arrivedAt =
      route === "codex"
        ? refilledAt
        : history
            .find((series) => series.duration === WEEK)
            ?.events.filter((e) => e.kind === "refill" && e.at <= now)
            .at(-1)?.at;
    // The detail view states a timed announcement in full beside the chart.
    const upcoming = executive && route === "codex" ? upcomingReset(resetOutlook, now) : undefined;
    const timed =
      upcoming && resetOutlook?.sourceUrl
        ? { ...upcoming, sourceUrl: resetOutlook.sourceUrl }
        : null;
    const limitNote = exhaustion
      ? `${service.name} hit its limit. Conductor counts it as exhausted until renewal.`
      : undefined;
    const planGap = budgetUnknown ? forecastGap(read, active, week) : "";
    const alerts = [...(service.alerts ?? [])];
    // Until the plan has loaded, its absence says nothing.
    if (planGap && plan)
      alerts.push({ label: read && !active ? "Plan expired" : "Plan unclear", detail: planGap });
    const claudeWeek = service.shared.find((row) => row.durationMinutes === WEEK);
    const estimate =
      lane && claudeWeek
        ? recentRange(claudeWeek, { entry: { route, rows: service.shared }, lane }, read, now)
        : undefined;
    const recent =
      arrivedAt !== undefined && arrivedAt <= now && now - arrivedAt < RECENT_RESET_MS
        ? arrivedAt
        : undefined;
    const details =
      group?.note ||
      estimate ||
      note ||
      (claudeRefresh?.state === "waiting" &&
        claudeRefresh.earliestAt != null &&
        claudeRefresh.earliestAt > now) ? (
        <>
          {group?.note && <p>{group.note}</p>}
          {estimate && <p>About {estimate}.</p>}
          {note && <p>{pausedFable ? "The pause includes Fable" : note}.</p>}
          {claudeRefresh?.state === "waiting" &&
            claudeRefresh.earliestAt !== null &&
            claudeRefresh.earliestAt > now && (
              <p>Next check possible after {date.format(claudeRefresh.earliestAt)}.</p>
            )}
        </>
      ) : null;
    // Only a confirmed halt, access failure or other actionable issue warrants a warning.
    // The visit guard can decline a single attempt even when scheduled checks are healthy.
    const message =
      impact || service.notice || exhaustion || budgetUnknown ? (
        <>
          {impact}
          {service.notice}
          {exhaustion && <span className="block text-warn-red">{limitNote}</span>}
          {budgetUnknown && <span className="block">{planGap} No time estimate for Claude.</span>}
        </>
      ) : null;
    return {
      route,
      rows: service.shared,
      history,
      renewal: renewals[route],
      projection: route === "codex" && coverage && "after" in coverage ? coverage : undefined,
      announcement: route === "codex" ? upcomingReset(resetOutlook, now) : undefined,
      pending: service.pending,
      stamped: service.stamped,
      message,
      alerts,
      limitNote,
      recommended: primary === route && advice ? advice : undefined,
      dueUntil: announcedDay?.endsAt,
      refilledAt: recent,
      mark: <ResetMark day={announcedDay} timed={timed} refilledAt={recent} now={now} />,
      reset:
        route === "codex" && hasCodexBalance && resetOutlook
          ? { view: resetOutlook, compared: !!comparison }
          : undefined,
      details,
      checking: claudeRefresh?.state === "updating",
    };
  });
  const fleet = plan?.state === "read" ? plan.read.fleetPace : plan?.fleetPace;
  if (executive) {
    return (
      <section aria-label="Work outlook">
        <ConductorExecutive
          items={comparisonLanes(entries, lanes)}
          claudeTiming={timings?.claude}
          fleet={fleet}
          now={now}
          read={read}
        />
      </section>
    );
  }
  return (
    <>
      <section aria-label="Work outlook" className="mb-3">
        <WorkTimeline entries={entries} lanes={lanes} now={now} fallback={headline}>
          {untimedClaude && balance && (
            <p className="mt-1 text-sm leading-5">
              Claude has {percent(balance.left)} of its week left.{" "}
              {balance.reserve !== null &&
                balance.reserve > 0 &&
                `${balance.reserve} ${balance.reserve === 1 ? "point" : "points"} reserved. `}
              {balance.limited && read ? reserveTime(read, now) : "No time estimate for Claude."}
            </p>
          )}
          {(constrained || advice) && (
            <p className="mt-1.5 text-sm leading-5 text-muted-foreground">
              {constrained && <strong className="text-warn-amber">{constrained} </strong>}
              {advice && <span>{advice}</span>}
            </p>
          )}
        </WorkTimeline>
        {!hasCodexBalance && resetOutlook && (
          <CodexResetOutlook view={resetOutlook} now={now} compared={!!comparison} />
        )}
      </section>
      {children?.(new Set(rebound.map((s) => s.name)))}
    </>
  );
}
