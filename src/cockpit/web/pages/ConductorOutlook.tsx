import type { ResetView } from "../lib/conductor-reset";
import { CodexResetOutlook } from "./CodexResetOutlook";
import {
  workOutlook,
  type RouteTiming,
  type WorkRoute,
  type WorkInput,
} from "@minsky/shared/work-outlook";
import { WorkTimeline, serviceNames, duration } from "./WorkTimeline";
import { isAged, type PlanRow } from "../lib/conductor";
import {
  allowance,
  FIVE_HOURS,
  WEEK,
  issueOf,
  percent,
  NEAR_EMPTY,
} from "../lib/conductor-allowance";
import type { PlanReading } from "../lib/conductor-plan";
import type { Refresh } from "../lib/conductor-claude";
import { cn } from "../lib/utils";

export type Pool = { name: string; rows: PlanRow[]; pending?: boolean; eligible?: boolean };
const date = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hourCycle: "h23",
});
const claude = "Claude";

const muted = "text-xs text-muted-foreground";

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

function Cell({ row, now }: { row?: PlanRow; now: number }) {
  if (!row) return <td className={muted}>—</td>;
  const issue = issueOf(row, now);
  if (issue || row.left === null)
    return <td className={muted}>{issue === "Renewal passed" ? "Renewal passed" : "Unknown"}</td>;
  const old = isAged(row, now);
  const n = row.left;
  const tone = old
    ? "text-muted-foreground"
    : n === 0
      ? "text-warn-red"
      : n <= NEAR_EMPTY
        ? "text-warn-amber"
        : "text-primary";
  return (
    <td className={cn("py-2 text-sm font-semibold tabular-nums", tone)}>
      <span>
        {old ? "Last " : ""}
        {percent(n)}
      </span>
      <div className="mt-1 h-1.5 rounded-full bg-foreground/10" aria-hidden="true">
        <div style={{ width: n + "%" }} className="h-full rounded-full bg-current" />
      </div>
      {old && row.observedAt != null ? (
        <span className={cn(muted, "block mt-1 font-normal")}>
          As of {date.format(row.observedAt)}
        </span>
      ) : (
        !old && (
          <span className={cn(muted, "block mt-1 font-normal")}>
            {row.resetAt == null ? "Renewal unknown" : date.format(row.resetAt)}
          </span>
        )
      )}
    </td>
  );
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
}: {
  pools: Pool[];
  resetOutlook?: ResetView;
  timings?: Timings;
  plan?: PlanReading | null;
  now: number;
  refresh?: Refresh;
}) {
  const services = pools.map((pool) => summarize(pool, now));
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
  const constrained = a?.empty
    ? "Claude is out of quota."
    : a?.low
      ? "Claude is nearly out."
      : stop
        ? "The Claude budget calls for a pause."
        : caution;
  const renewals: Partial<Record<WorkRoute, number>> = {};
  const inputs: WorkInput[] = services.flatMap((service) => {
    const route = routeByName[service.name];
    if (!route) return [];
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
    // An earlier reset cannot free an exhausted limit. Every empty window must renew.
    const windows = service.shared.filter(
      (r) => !isAged(r, now) && !issueOf(r, now) && (!service.empty || r.left === 0)
    );
    const resets = windows.flatMap((r) => (r.resetAt && r.resetAt > now ? [r.resetAt] : []));
    if (resets.length && (!service.empty || resets.length === windows.length)) {
      renewals[route] = service.empty ? Math.max(...resets) : Math.min(...resets);
    }
    return [{ route, state, timing }];
  });
  const { primary, alternatives, lanes } = workOutlook(inputs, now);
  const lead = lanes.find((l) => l.route === primary);
  const name = primary ? serviceNames[primary] : "";
  const headline =
    lead?.until != null
      ? lead.kind === "on-pace"
        ? `Work can continue on ${name} until renewal in ${duration(lead.until - now)}`
        : `Work can continue for about ${duration(lead.until - now)} on ${name}`
      : primary === "codex" && confirmed && (stop || a?.empty || a?.low)
        ? "Work can continue on Codex"
        : primary
          ? `${name} has room`
          : services.some((s) => s.pending)
            ? "Checking available capacity"
            : a?.room && stop
              ? "Pause Claude work"
              : a?.room && !confirmed
                ? "Claude has quota, budget unconfirmed"
                : "No confirmed spare capacity";
  const advice = primary
    ? lead?.until != null
      ? lead.kind === "on-pace"
        ? "At this rate, the allowance should renew before it runs out."
        : `At this rate, the ${lead.durationMinutes === FIVE_HOURS ? "five-hour" : "weekly"} limit runs out first.`
      : "There’s no measured time estimate for this option."
    : stop
      ? "Conductor recommends pausing Claude work."
      : "There isn’t enough confirmed capacity to recommend a provider.";
  const fable = a && allowance(a.rows, now).note;
  // A later counter can rise in the same period without lifting confirmed exhaustion.
  const rebound = services.filter(
    (s) =>
      !s.empty && lanes.some((lane) => lane.route === routeByName[s.name] && lane.state === "empty")
  );
  const room = services.filter((s) => s.room && !rebound.includes(s)).length;
  const missing = services.filter((s) => !s.known && !s.empty && !rebound.includes(s)).length;
  return (
    <section aria-label="Work outlook" className="mb-5">
      {resetOutlook && (
        <CodexResetOutlook
          view={resetOutlook}
          now={now}
          lane={lanes.find((l) => l.route === "codex")}
        />
      )}
      <h1 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl">{headline}</h1>
      <p className="mt-1 text-sm leading-5">
        {constrained && (
          <strong className={a?.empty ? "text-warn-red" : "text-warn-amber"}>{constrained} </strong>
        )}
        {advice}
      </p>
      <p className={cn(muted, "mt-1")}>
        {alternatives.length > 0
          ? `Compatible work could also use ${alternatives.map((r) => serviceNames[r]).join(" or ")}. `
          : ""}
        Running work stays where it is.
      </p>
      <WorkTimeline primary={primary} lanes={lanes} now={now} renewals={renewals} />
      <figure className="mt-4 rounded-xl border bg-card p-3 sm:p-5">
        <figcaption className="text-sm font-medium">
          {room} of {services.length} allowances above {NEAR_EMPTY}% on reported limits
          {missing > 0 ? ` · ${missing} unconfirmed` : ""}
        </figcaption>
        <table className="mt-2 w-full table-fixed text-left [&_td]:pl-3">
          <thead className={muted}>
            <tr>
              <th className="w-[34%] font-normal">Left / renews</th>
              <th className="pl-3 font-normal">Weekly</th>
              <th className="pl-3 font-normal">5 hours</th>
            </tr>
          </thead>
          <tbody>
            {services.map((s, i) => (
              <tr key={s.name} className="border-b border-foreground/5">
                <th className="py-2 text-sm font-medium leading-tight">
                  {i >= 2 && <span className={cn(muted, "block font-normal")}>Antigravity</span>}
                  {s.name}
                </th>
                {[WEEK, FIVE_HOURS].map((duration) => (
                  <Cell
                    key={duration}
                    now={now}
                    row={s.shared.find((r) => r.durationMinutes === duration)}
                  />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {rebound.map((s) => (
          <p key={s.name} className="mt-2 text-sm text-warn-red">
            {s.name} hit its limit. Conductor counts it as exhausted until renewal.
          </p>
        ))}
        {fable && <p className="mt-2 text-sm">{fable}. Fable draws on Claude’s limits.</p>}
        <p className={cn(muted, "mt-2")}>
          Bars show separate limits. — means unreported. The Other models group includes Claude on
          Antigravity.
        </p>
        {refresh?.state === "updating" && <p className={muted}>Updating Claude…</p>}
        {refresh?.state === "waiting" && (
          <p className={muted}>
            Waiting for Claude
            {refresh.earliestAt !== null && refresh.earliestAt > now
              ? " · Next check possible after " + date.format(refresh.earliestAt)
              : ""}
          </p>
        )}
        {refresh?.state === "unavailable" && <p className={muted}>Claude refresh unavailable</p>}
      </figure>
    </section>
  );
}
