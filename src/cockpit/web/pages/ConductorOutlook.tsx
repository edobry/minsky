import type { ReactNode } from "react";
import type { ResetView } from "../lib/conductor-reset";
import { CodexResetOutlook, resetImpact, upcomingReset } from "./CodexResetOutlook";
import {
  workOutlook,
  type RouteTiming,
  type WorkRoute,
  type WorkInput,
} from "@minsky/shared/work-outlook";
import { WorkTimeline, serviceNames } from "./WorkTimeline";
import { isAged, type PlanRow } from "../lib/conductor";
import {
  localDateTime as date,
  allowance,
  FIVE_HOURS,
  WEEK,
  issueOf,
  NEAR_EMPTY,
} from "../lib/conductor-allowance";
import type { PlanReading } from "../lib/conductor-plan";
import type { Refresh } from "../lib/conductor-claude";

export type Pool = {
  name: string;
  rows: PlanRow[];
  pending?: boolean;
  eligible?: boolean;
  notice?: ReactNode;
  stamped?: boolean;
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
export function ConductorOutlook({
  resetOutlook,
  timings,
  pools,
  plan,
  now,
  refresh,
  children,
}: {
  pools: Pool[];
  resetOutlook?: ResetView;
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
  const confirmed =
    active &&
    read.assembledAt !== null &&
    read.assembledAt <= now &&
    (read.verdict.value !== "paused-by-five-hour-window" || read.verdict.until > now) &&
    read.verdict.value !== "unknown" &&
    read.verdict.value !== "no-plan" &&
    read.verdict.value !== "no-pace-target";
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
    const timing =
      // A confirmed stop can outlive a counter, but only fresh balances can add time.
      candidate &&
      candidate.route === route &&
      shared &&
      matches(shared, service.shared) &&
      ((service.known && (state === "low" || state === "available")) ||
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
  const { primary, alternatives, lanes } = workOutlook(inputs, now);
  const claudeEmpty = lanes.some((lane) => lane.route === "claude" && lane.state === "empty");
  const roomOnClaude = !claudeEmpty && a?.room;
  const constrained = claudeEmpty
    ? "Claude is out of quota."
    : a?.low
      ? "Claude is nearly out."
      : caution ||
        (stop && (primary || !roomOnClaude) ? "The Claude budget calls for a pause." : "");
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
    ? available.length === 4
      ? "All four allowances have room"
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
          : roomOnClaude && !confirmed
            ? "Claude has quota, budget unconfirmed"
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
  const comparison = codex && resetOutlook ? resetImpact(resetOutlook, codex, now) : null;
  const entries = services.map((service) => {
    const { route } = service;
    const claudeRefresh = route === "claude" ? refresh : null;
    const budgetUnknown = route === "claude" && roomOnClaude && !confirmed;
    const exhaustion = rebound.includes(service);
    const note = route === "claude" && !exhaustion ? fable : null;
    const impact = route === "codex" ? comparison : null;
    const message =
      impact ||
      service.notice ||
      note ||
      exhaustion ||
      budgetUnknown ||
      (claudeRefresh && claudeRefresh.state !== "current") ? (
        <>
          {impact}
          {service.notice}
          {exhaustion && (
            <span className="block text-warn-red">
              {service.name} hit its limit. Conductor counts it as exhausted until renewal.
            </span>
          )}
          {budgetUnknown && <span className="block">Claude’s budget is unconfirmed.</span>}
          {note && (
            <span className="block">{pausedFable ? "The pause includes Fable" : note}.</span>
          )}
          {claudeRefresh?.state === "updating" && <span className="block">Updating Claude…</span>}
          {claudeRefresh?.state === "waiting" && (
            <span className="block">
              Waiting for Claude
              {claudeRefresh.earliestAt !== null && claudeRefresh.earliestAt > now
                ? " · Next check possible after " + date.format(claudeRefresh.earliestAt)
                : ""}
            </span>
          )}
          {claudeRefresh?.state === "unavailable" && (
            <span className="block">Claude refresh unavailable</span>
          )}
        </>
      ) : null;
    return {
      route,
      rows: service.shared,
      renewal: renewals[route],
      announcement: route === "codex" ? upcomingReset(resetOutlook, now) : undefined,
      pending: service.pending,
      stamped: service.stamped,
      message,
    };
  });
  return (
    <>
      <section aria-label="Work outlook" className="mb-3">
        <h1 className="text-balance text-2xl font-semibold leading-tight tracking-tight sm:text-3xl">
          {headline}
        </h1>
        {(constrained || advice) && (
          <p className="mt-1.5 text-sm leading-5 text-muted-foreground">
            {constrained && (
              <strong className={claudeEmpty ? "text-warn-red" : "text-warn-amber"}>
                {constrained}{" "}
              </strong>
            )}
            {advice && <span>{advice}</span>}
          </p>
        )}
        <WorkTimeline entries={entries} lanes={lanes} now={now} />
        {resetOutlook && (
          <CodexResetOutlook view={resetOutlook} now={now} compared={!!comparison} />
        )}
      </section>
      {children?.(new Set(rebound.map((s) => s.name)))}
    </>
  );
}
