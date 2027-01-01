import { PaceChart, type Inspect } from "./PaceChart";
import type { ResetView } from "../lib/conductor-reset";
import { CodexResetOutlook } from "./CodexResetOutlook";
import { rateLabel, type Series } from "../lib/conductor-series";
import type { Projection } from "../lib/conductor-projection";
import { CombinedTime, CoverageHeading, coverageAt } from "./CombinedTime";
import type { WorkLane, WorkRoute } from "@minsky/shared/work-outlook";
import { cn } from "../lib/utils";
import {
  Axis,
  CapacityForecast,
  ForecastKey,
  Track,
  forecastGrid,
  heading,
  initialDays,
  rowsOf,
} from "./CapacityForecast";
import type { upcomingReset } from "./CodexResetOutlook";
import { useId, useState, type ReactNode } from "react";
import { CircleAlert, CirclePause, CircleCheck } from "lucide-react";
import { isAged, type Alert, type PlanRow } from "../lib/conductor";
import {
  localDateTime as dated,
  FIVE_HOURS,
  WEEK,
  NEAR_EMPTY,
  issueOf,
  percent,
  localTime,
  timeLeft,
} from "../lib/conductor-allowance";

export const serviceNames: Record<WorkRoute, string> = {
  claude: "Claude",
  codex: "Codex",
  grok: "Grok Build",
  gemini: "Antigravity · Gemini",
  other: "Antigravity · Other models",
};
const muted = "text-xs text-muted-foreground";
const order: WorkRoute[] = ["claude", "codex", "gemini", "other", "grok"];

/** The bar fills once when the page opens. The reset it stands for is a recorded event. */
export const refillMotion = "origin-left motion-safe:animate-refill";

export type Comparison = {
  route: WorkRoute;
  rows: PlanRow[];
  pending?: boolean;
  message?: ReactNode;
  /** A small sign beside the name. Unlike a message, it does not stand in for an estimate. */
  mark?: ReactNode;
  /** Marks for the first screen. The message states the same in full. */
  alerts?: Alert[];
  /** Added to the limit mark when a confirmed limit outlives the counter. */
  limitNote?: string;
  /** Suggested for compatible work while others have room too. */
  recommended?: string;
  /** End of the day for which a reset is announced without an hour. */
  dueUntil?: number;
  /** The current week was refilled within the last day. */
  refilledAt?: number;
  checking?: boolean;
  details?: ReactNode;
  stamped?: boolean;
  renewal?: number;
  projection?: Projection;
  reset?: { view: ResetView; compared: boolean };
  history?: Series[];
  announcement?: ReturnType<typeof upcomingReset>;
};

function Clock({ at, withDate = false }: { at: number; withDate?: boolean }) {
  return (
    <time dateTime={new Date(at).toISOString()} title={dated.format(at)}>
      {(withDate ? dated : localTime).format(at)}
    </time>
  );
}

export type ComparisonLane = { entry: Comparison; lane: WorkLane; label: string; name: string };
const barColumns =
  "grid grid-cols-[auto_minmax(0,1fr)] gap-x-1.5 items-center text-xs leading-4 sm:grid-cols-[2.25rem_minmax(0,1fr)_4.25rem] sm:gap-x-2";

function Balance({
  pace,
  row,
  now,
  first,
  name,
  open,
  refilled,
}: {
  refilled: boolean;
  pace?: Series;
  row: PlanRow;
  now: number;
  first: boolean;
  name: string;
  open: boolean;
}) {
  const weekly = row.durationMinutes === WEEK;
  const position = cn(
    barColumns,
    "col-start-1 min-h-8 py-1 tabular-nums lg:col-start-2",
    first ? "row-start-2" : "row-start-4",
    !open && "col-span-full"
  );
  const issue = issueOf(row, now);
  const caption = weekly ? "Weekly" : "5 hours";
  const label = <span className={cn(muted, "font-medium")}>{weekly ? "Week" : "5h"}</span>;
  if (issue || row.left === null) {
    return (
      <td className={cn(position, muted)}>
        {label}
        <span className="col-span-full break-words sm:col-span-2">{issue ?? "Unknown"}</span>
      </td>
    );
  }
  const value = row.left;
  const previous = isAged(row, now);
  const color =
    value === 0 && !previous
      ? "text-warn-red"
      : value <= NEAR_EMPTY
        ? "text-warn-amber"
        : previous
          ? "text-muted-foreground"
          : weekly
            ? "text-primary"
            : "text-foreground";
  return (
    <td className="contents">
      <div className={cn(position, color)}>
        {label}
        <div
          role="meter"
          aria-label={name + " · " + caption}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={value}
          aria-valuetext={(previous ? "Last reading, " : "") + percent(value) + " left"}
          className="relative col-span-full row-start-2 h-1 overflow-hidden rounded-sm bg-foreground/10 sm:col-span-1 sm:col-start-2 sm:row-start-1 sm:h-1.5"
        >
          <div
            className={cn(
              "h-full rounded-sm bg-current",
              value > 0 && "min-w-px",
              previous && "opacity-70",
              refilled && refillMotion
            )}
            style={{ width: value + "%" }}
          />
        </div>
        <span className="text-right font-semibold sm:text-sm">
          {previous ? <span className="sr-only">Last </span> : null}
          {percent(value)}
        </span>
        {row.resetAt != null ? (
          <span className="sr-only">
            Renews <Clock at={row.resetAt} />
          </span>
        ) : (
          <span className={cn(muted, "col-span-full")}>
            {value === 100 && !previous ? "Full · " : ""}No renewal time
          </span>
        )}
      </div>
      {pace && (pace.current || pace.target != null) && (
        <span
          className={cn(
            "col-span-full flex flex-wrap items-baseline gap-x-3 pb-1 text-xs leading-4 tabular-nums text-muted-foreground lg:col-start-2",
            first ? "row-start-3" : "row-start-5"
          )}
        >
          <span className="sr-only">{caption} pace in percentage points per hour</span>
          {pace.current && (
            <span>
              {rateLabel(pace.current.value)} · last {timeLeft(pace.current.to - pace.current.from)}
            </span>
          )}
          {pace.target != null && <span>Target {rateLabel(pace.target)}</span>}
        </span>
      )}
    </td>
  );
}

// A short interruption says nothing about how much of the week remains.
// A matched exhaustion can still bind after the displayed counter rebounds.
export function limitStatus(lane: WorkLane, rows: PlanRow[], now: number) {
  const empty = lane.state === "empty";
  const affected = rows.filter(
    (row) =>
      !issueOf(row, now) &&
      !isAged(row, now) &&
      row.left !== null &&
      (empty ? row.left === 0 : row.left <= NEAR_EMPTY)
  );
  const durations = new Set(affected.map((r) => r.durationMinutes));
  if (lane.kind === "used-up" && lane.durationMinutes !== null) durations.add(lane.durationMinutes);
  const week = durations.has(WEEK);
  const short = durations.has(FIVE_HOURS);
  const label =
    week && short ? "Both limits" : week ? "Weekly limit" : short ? "5-hour limit" : "Limit";
  return label + (empty ? " reached" : " nearly reached");
}

function State({ lane, rows, now }: { lane: WorkLane; rows: PlanRow[]; now: number }) {
  const style = "inline-flex items-center gap-1 text-xs font-medium";
  if (lane.state === "empty" || lane.state === "low")
    return (
      <span className={cn(style, lane.state === "empty" ? "text-warn-red" : "text-warn-amber")}>
        <CircleAlert aria-hidden size={13} className="shrink-0" />
        {limitStatus(lane, rows, now)}
      </span>
    );
  if (lane.state === "held")
    return (
      <span className={cn(style, "text-warn-amber")}>
        <CirclePause aria-hidden size={13} />
        Budget pause
      </span>
    );
  if (lane.state === "available")
    return (
      <span className={cn(style, "text-primary")}>
        <CircleCheck aria-hidden size={13} />
        Available
      </span>
    );
  return null;
}

function Pace({ lane, entry, now }: { lane: WorkLane; entry: Comparison; now: number }) {
  const renewal = lane.resetAt ?? entry.renewal;
  const ag = lane.route === "gemini" || lane.route === "other";
  const datedBalance = entry.rows.some((r) => !issueOf(r, now) && isAged(r, now));
  const reportsAll = entry.rows.length > 0 && entry.rows.every((r) => !issueOf(r, now));
  const paused = lane.state === "held";
  const empty = lane.state === "empty";
  const until = lane.until;
  const runsOut = lane.kind === "runs-out";
  const matching = entry.rows.filter(
    (row) =>
      row.resetAt === renewal &&
      !issueOf(row, now) &&
      !isAged(row, now) &&
      (empty
        ? row.left === 0
        : lane.state !== "low" || (row.left !== null && row.left <= NEAR_EMPTY))
  );
  const windowMinutes =
    lane.durationMinutes ?? (matching.length === 1 ? matching[0]?.durationMinutes : null);
  const constraint =
    windowMinutes === FIVE_HOURS ? "5h limit" : windowMinutes === WEEK ? "Week" : "Limit";
  const durationText = until !== null ? timeLeft(until - now) : "";
  const note = paused
    ? "Paused by budget"
    : empty
      ? null
      : datedBalance
        ? "Last reading only"
        : lane.state === "unknown" && ((lane.route !== "claude" && !ag) || !reportsAll)
          ? "Unconfirmed"
          : "No time estimate";

  const reset = renewal != null && renewal > now ? "Renews in " + timeLeft(renewal - now) : null;
  // Exact dates for all fresh windows share one plot. Only call attention to
  // the limiting window here. An unknown rate is not a zero length forecast.
  if (until === null) {
    const restricted = lane.state === "low" || empty || paused;
    return (
      <>
        {note && <span className="sr-only">{note}</span>}
        {reset && (
          <span className={restricted ? "block font-medium" : "sr-only"}>
            {constraint} · {reset}
          </span>
        )}
      </>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
      <span className={cn("font-semibold", runsOut ? "text-warn-amber" : "text-foreground")}>
        {runsOut ? (
          <>
            {constraint} runs out <Clock at={until} />
          </>
        ) : (
          <>
            {constraint} · Renews in {durationText}
          </>
        )}
      </span>
      <span>{runsOut ? <>{durationText} at this pace</> : "Should last until renewal"}</span>
    </div>
  );
}
function observation(rows: PlanRow[], now: number) {
  const stamps = rows.flatMap((r) =>
    r.observedAt != null && !issueOf(r, now) ? [r.observedAt] : []
  );
  if (!stamps.length) return null;
  const earliest = Math.min(...stamps);
  const aged = rows.some((r) => !issueOf(r, now) && isAged(r, now));
  return { earliest, aged, mixed: earliest !== Math.max(...stamps) };
}

function BalanceRow({
  inspect,
  item,
  now,
  days,
  open,
}: {
  inspect: (request: Inspect) => void;
  item: ComparisonLane;
  now: number;
  days: number;
  open: boolean;
}) {
  const { entry, lane, label, name } = item;
  const { route, rows, pending, message } = entry;
  const seen = observation(rows, now);
  const ag = route === "gemini" || route === "other";
  const incompleteRenewals =
    ag &&
    lane.state === "unknown" &&
    rows.length === 2 &&
    rows.every((row) => !issueOf(row, now) && !isAged(row, now)) &&
    rows.some((row) => row.resetAt == null);
  const windows = rowsOf(item);
  const plot = open && (windows.length > 0 || !!entry.announcement);
  const previousLow = rows.find(
    (r) => isAged(r, now) && !issueOf(r, now) && r.left !== null && r.left <= NEAR_EMPTY
  );
  const showNote =
    !!entry.reset ||
    entry.history?.some((series) => !!series.applied) ||
    !!message ||
    lane.until !== null ||
    incompleteRenewals ||
    seen?.aged ||
    lane.state === "held" ||
    lane.state === "low" ||
    lane.state === "empty";
  return (
    <tr aria-label={label} className={cn(forecastGrid, "py-2")}>
      <th
        scope="row"
        className={cn(
          "col-span-full row-start-1 flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-sm font-semibold leading-5 lg:col-span-1 lg:col-start-1 lg:row-start-2 lg:flex-col lg:items-start lg:text-base",
          windows.length === 2 && "lg:row-span-3"
        )}
      >
        <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
          {name}
          {ag && <span className={cn(muted, "font-normal")}>Antigravity</span>}
          {route === "other" && <span className="sr-only">Includes Claude</span>}
          {entry.checking && (
            <span
              role="status"
              aria-label="Checking Claude limits"
              className="inline-block size-2 rounded-full bg-primary motion-safe:animate-pulse"
            />
          )}
        </span>
        {previousLow && lane.state === "unknown" ? (
          <span className="text-xs font-medium text-warn-amber">
            {previousLow.left === 0 ? "Out at last check" : "Almost out at last check"}
          </span>
        ) : (
          <State lane={lane} rows={rows} now={now} />
        )}
        {entry.mark}
        {!incompleteRenewals &&
          lane.state === "unknown" &&
          !pending &&
          rows.some((r) => !issueOf(r, now) && !isAged(r, now)) && (
            <span className="text-xs font-medium text-warn-amber">
              {route === "claude" ? "Balance only" : "Not counted"}
            </span>
          )}
      </th>
      {windows.length === 0 ? (
        <td
          colSpan={plot ? 2 : open ? 4 : 3}
          className={cn(
            muted,
            "row-start-2 min-w-0 py-2 leading-5 [overflow-wrap:anywhere] lg:col-start-2",
            plot ? "col-start-1" : "col-span-full"
          )}
        >
          {message ?? (pending ? "Checking…" : "No reading available")}
        </td>
      ) : (
        windows.map((row, i) => (
          <Balance
            key={row.durationMinutes}
            row={row}
            now={now}
            first={i === 0}
            name={label}
            pace={entry.history?.find((series) => series.duration === row.durationMinutes)}
            open={open}
            refilled={entry.refilledAt !== undefined && row.durationMinutes === WEEK}
          />
        ))
      )}
      {plot && <Track onInspect={inspect} item={item} now={now} days={days} />}
      {windows.length > 0 && (
        <td
          className={cn(
            "col-span-full row-start-7 text-xs leading-5 text-muted-foreground lg:col-start-2",
            open && entry.announcement && "[&_[data-comparison-time]]:sr-only",
            showNote || entry.details ? "mt-0.5" : "sr-only"
          )}
          aria-label={"At current usage · " + label}
        >
          <div className="flex flex-wrap items-baseline justify-between gap-x-2">
            <Pace lane={lane} entry={entry} now={now} />
            {incompleteRenewals && (
              <span className="font-medium text-warn-amber">
                Excluded from advice until both renewal times are known.
              </span>
            )}
            {seen?.aged && (!entry.stamped || seen.mixed) && (
              <span>
                {seen.mixed ? "Oldest reading" : "Last reading"}{" "}
                <Clock at={seen.earliest} withDate />
              </span>
            )}
            {entry.details && (
              <details className="ml-auto text-xs">
                <summary className="cursor-pointer py-1 font-medium hover:text-foreground focus-visible:outline-primary">
                  {name} details
                </summary>
                {entry.details}
              </details>
            )}
          </div>
          {message}
          {entry.reset && (
            <CodexResetOutlook
              view={entry.reset.view}
              now={now}
              compared={entry.reset.compared}
              adjacent={!!entry.announcement && open}
            />
          )}
        </td>
      )}
    </tr>
  );
}

export function comparisonLanes(
  entries: Comparison[],
  lanes: readonly WorkLane[]
): ComparisonLane[] {
  return order.flatMap((route) => {
    const entry = entries.find((e) => e.route === route);
    const lane = lanes.find((l) => l.route === route);
    const label = serviceNames[route];
    const name = route === "gemini" ? "Gemini" : route === "other" ? "Other models" : label;
    return entry && lane ? [{ entry, lane, label, name }] : [];
  });
}

export function WorkTimeline({
  entries,
  lanes,
  now,
  fallback,
  children,
}: {
  fallback: string;
  children?: ReactNode;
  lanes: readonly WorkLane[];
  entries: Comparison[];
  now: number;
}) {
  const [open, setOpen] = useState(true);
  const [inspect, chooseEvent] = useState<Inspect>();
  const ordered = comparisonLanes(entries, lanes);
  const count = (state: WorkLane["state"]) =>
    ordered.filter(({ lane }) => lane.state === state).length;
  const anyReadings = ordered.some(({ entry }) => entry.rows.length > 0);
  const missing = count("unknown");
  const id = useId();
  const [choice, choose] = useState<number | null>(null);
  const days = choice ?? initialDays(ordered, now);
  const views = ordered.flatMap((item) =>
    rowsOf(item).flatMap((row) => {
      const series = item.entry.history?.find((h) => h.duration === row.durationMinutes);
      if (!series) return [];
      return [{ name: item.name, series, key: item.lane.route + "-" + series.duration }];
    })
  );
  const history = views.some(
    ({ series }) =>
      series.balances.length ||
      series.rates.length ||
      series.events.some((e) => e.kind !== "renewal" && e.kind !== "estimate")
  );
  const showForecast = anyReadings || ordered.some(({ entry }) => entry.announcement);
  const expanded = showForecast && open;
  const coverage = coverageAt(ordered, now);
  return (
    <figure aria-label="Capacity across providers">
      <figcaption className="mb-3">
        <CoverageHeading
          steps={coverage.steps}
          total={ordered.length}
          fallback={fallback}
          now={now}
        />
        {children}
        {anyReadings && (
          <span className="sr-only">
            <span>Capacity left</span>{" "}
            <span>
              Room on {count("available")} of {ordered.length} allowances
            </span>
            {missing > 0 && <span> · {missing} unconfirmed</span>}
          </span>
        )}
      </figcaption>
      <div
        className="rounded-xl border bg-card px-2.5 sm:px-5"
        role={expanded ? "group" : undefined}
        aria-label={expanded ? heading : undefined}
      >
        {showForecast && (
          <CapacityForecast
            items={ordered}
            days={days}
            setDays={choose}
            id={id}
            open={open}
            toggle={() => setOpen(!open)}
          />
        )}
        {expanded && (
          <CombinedTime
            coverage={coverage}
            items={ordered}
            now={now}
            days={days}
            grid={forecastGrid}
          />
        )}
        {expanded && <Axis days={days} />}
        <table id={id} aria-label="Remaining capacity" className="block w-full text-left">
          <thead className="sr-only">
            <tr>
              <th scope="col">Allowance</th>
              <th scope="col">Weekly</th>
              <th scope="col">5 hours</th>
              {expanded && <th scope="col">Timeline and renewals</th>}
              <th scope="col">At current usage</th>
            </tr>
          </thead>
          <tbody className="block divide-y divide-border">
            {ordered.map((item) => (
              <BalanceRow
                inspect={chooseEvent}
                item={item}
                now={now}
                key={item.lane.route}
                days={days}
                open={expanded}
              />
            ))}
          </tbody>
        </table>
        {expanded && <ForecastKey items={ordered} />}
        {expanded && (history || !!inspect) && (
          <PaceChart views={views} now={now} days={days} inspect={inspect} onSelect={chooseEvent} />
        )}
      </div>
    </figure>
  );
}
