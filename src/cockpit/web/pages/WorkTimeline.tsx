import type { WorkLane, WorkRoute } from "@minsky/shared/work-outlook";
import { cn } from "../lib/utils";
import { CapacityForecast } from "./CapacityForecast";
import type { upcomingReset } from "./CodexResetOutlook";
import { useState, type ReactNode } from "react";
import { CircleAlert, CirclePause, CircleCheck } from "lucide-react";
import { isAged, type PlanRow } from "../lib/conductor";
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
  gemini: "Antigravity · Gemini",
  other: "Antigravity · Other models",
};
const muted = "text-xs text-muted-foreground";
const order: WorkRoute[] = ["claude", "codex", "gemini", "other"];
const EMPTY = "Out of quota";

export type Comparison = {
  route: WorkRoute;
  rows: PlanRow[];
  pending?: boolean;
  message?: ReactNode;
  stamped?: boolean;
  renewal?: number;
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
const columns =
  "grid grid-cols-[minmax(5rem,30%)_minmax(0,1fr)] sm:grid-cols-[8rem_minmax(0,1fr)] gap-x-2 sm:gap-x-4";
const barColumns =
  "grid grid-cols-[2.25rem_minmax(0,1fr)_3.5rem] gap-x-1.5 items-center sm:grid-cols-[2.5rem_minmax(0,1fr)_3.75rem] sm:gap-x-2";
const ticks = [0, 25, 50, 75, 100];
function Scale({ labels = false }: { labels?: boolean }) {
  return (
    <div
      aria-hidden
      className={cn(
        "flex justify-between",
        labels ? "relative h-4" : "pointer-events-none absolute inset-0"
      )}
    >
      {ticks.map((value) => (
        <span key={value} className={cn("w-px", !labels ? "bg-foreground/10" : "relative")}>
          {labels && (
            <span
              className={cn(
                "absolute",
                value === 0 ? "left-0" : value === 100 ? "right-0" : "left-0 -translate-x-1/2",
                (value === 25 || value === 75) && "max-sm:hidden",
                value === 50 && "max-[375px]:hidden"
              )}
            >
              {value}%
            </span>
          )}
        </span>
      ))}
    </div>
  );
}

function Balance({
  row,
  now,
  pending,
  weekly,
  name,
}: {
  row?: PlanRow;
  now: number;
  pending?: boolean;
  weekly: boolean;
  name: string;
}) {
  const issue = row && issueOf(row, now);
  const caption = weekly ? "Weekly" : "5 hours";
  const label = (
    <span aria-hidden className={cn(muted, "text-left font-medium")}>
      {weekly ? "Week" : "5h"}
    </span>
  );
  if (!row || issue || row.left === null)
    return (
      <td className={cn(barColumns, muted, "col-start-2 min-h-6")}>
        {label}
        <span className="col-span-2">
          {issue ?? (pending && !row ? "Checking…" : !row ? "Not reported" : "Unknown")}
        </span>
      </td>
    );
  const value = row.left;
  const previous = isAged(row, now);
  const color = previous
    ? "text-muted-foreground"
    : value === 0
      ? "text-warn-red"
      : value <= NEAR_EMPTY
        ? "text-warn-amber"
        : weekly
          ? "text-primary"
          : "text-foreground";
  return (
    <td className={cn(barColumns, "col-start-2 min-h-6 tabular-nums", color)}>
      {label}
      <div className="relative flex h-full items-center">
        <Scale />
        <div
          role="meter"
          aria-label={name + " · " + caption}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={value}
          aria-valuetext={(previous ? "Last reading, " : "") + percent(value) + " left"}
          className={cn(
            "relative w-full rounded-sm bg-foreground/[0.07]",
            weekly ? "h-2.5" : "h-1.5"
          )}
        >
          <div
            style={{ width: value + "%" }}
            className={cn(
              "h-full rounded-sm bg-current",
              value > 0 && "min-w-px",
              previous && "opacity-50",
              !weekly && value > NEAR_EMPTY && "opacity-65"
            )}
          />
        </div>
      </div>
      <span
        className={cn(
          "text-right leading-4",
          previous ? "text-xs" : weekly ? "text-base font-semibold" : "text-sm font-medium"
        )}
      >
        {previous ? "Last " : ""}
        {percent(value)}
      </span>
      {row.resetAt != null ? (
        <span className="sr-only">
          Renews <Clock at={row.resetAt} />
        </span>
      ) : (
        <span className={cn(muted, "col-span-2 col-start-2")}>
          {value === 100 && !previous ? "Full · " : ""}No renewal time
        </span>
      )}
    </td>
  );
}

function State({ lane }: { lane: WorkLane }) {
  const style = "mt-1 flex items-center gap-1 text-xs font-medium";
  if (lane.state === "empty")
    return (
      <span className={cn(style, "text-warn-red")}>
        <CircleAlert aria-hidden size={13} />
        {EMPTY}
      </span>
    );
  if (lane.state === "held")
    return (
      <span className={cn(style, "text-warn-amber")}>
        <CirclePause aria-hidden size={13} />
        Budget pause
      </span>
    );
  if (lane.state === "low")
    return (
      <span className={cn(style, "text-warn-amber")}>
        <CircleAlert aria-hidden size={13} />
        Almost out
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
  const windowMinutes =
    lane.durationMinutes ?? entry.rows.find((row) => row.resetAt === renewal)?.durationMinutes;
  const constraint = windowMinutes === FIVE_HOURS ? "5h limit" : "Week";
  const durationText = until !== null ? timeLeft(until - now) : "";
  const note = paused
    ? "Paused by budget"
    : empty
      ? EMPTY
      : datedBalance
        ? "Last reading only"
        : lane.state === "unknown" && (!ag || !reportsAll)
          ? "Unconfirmed"
          : "No time estimate";

  const reset = renewal != null && renewal > now ? "Renews in " + timeLeft(renewal - now) : null;
  // Exact dates for all fresh windows share one plot. Only call attention to
  // the limiting window here. An unknown rate is not a zero length forecast.
  if (until === null) {
    const restricted = lane.state === "low" || empty || paused;
    return (
      <>
        <span className="sr-only">{note}</span>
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

function BalanceRow({ item, now }: { item: ComparisonLane; now: number }) {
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
  const showNote =
    !!message ||
    lane.until !== null ||
    incompleteRenewals ||
    seen?.aged ||
    lane.state === "held" ||
    lane.state === "low" ||
    lane.state === "empty";
  return (
    <tr aria-label={label} className={cn(columns, "items-center content-center py-2 sm:py-3")}>
      <th scope="row" className="row-span-2 min-w-0 text-sm font-semibold leading-5 sm:text-base">
        {ag && <span className={cn(muted, "block font-normal")}>Antigravity</span>}
        {name}
        {route === "other" && (
          <span className={cn(muted, "block font-normal")}>Includes Claude</span>
        )}
        <State lane={lane} />
        {!incompleteRenewals &&
          lane.state === "unknown" &&
          !pending &&
          rows.some((r) => !issueOf(r, now) && !isAged(r, now)) && (
            <span className="mt-0.5 block text-xs font-medium text-warn-amber">Not counted</span>
          )}
      </th>
      {rows.length === 0 ? (
        <td colSpan={3} className={cn(muted, "col-start-2 row-span-2 py-2 leading-5")}>
          {message ?? (pending ? "Checking…" : "No reading available")}
        </td>
      ) : (
        <>
          {[WEEK, FIVE_HOURS].map((d) => (
            <Balance
              key={d}
              now={now}
              pending={pending}
              row={rows.find((r) => r.durationMinutes === d)}
              weekly={d === WEEK}
              name={label}
            />
          ))}
          <td
            className={cn(
              "col-span-full text-xs leading-5 text-muted-foreground sm:col-span-1 sm:col-start-2",
              showNote ? "mt-1" : "sr-only"
            )}
            aria-label={"At current usage · " + label}
          >
            <Pace lane={lane} entry={entry} now={now} />
            {incompleteRenewals && (
              <span className="block font-medium text-warn-amber">
                Excluded from advice until both renewal times are known.
              </span>
            )}
            {seen?.aged && (!entry.stamped || seen.mixed) && (
              <div>
                {seen.mixed ? "Oldest reading" : "Last reading"}{" "}
                <Clock at={seen.earliest} withDate />
              </div>
            )}
            {message}
          </td>
        </>
      )}
    </tr>
  );
}

export function WorkTimeline({
  entries,
  lanes,
  now,
}: {
  lanes: readonly WorkLane[];
  entries: Comparison[];
  now: number;
}) {
  const [open, setOpen] = useState(true);
  const ordered = order.flatMap((route) => {
    const entry = entries.find((e) => e.route === route);
    const lane = lanes.find((l) => l.route === route);
    const label = serviceNames[route];
    const name = route === "gemini" ? "Gemini" : route === "other" ? "Other models" : label;
    return entry && lane ? [{ entry, lane, label, name }] : [];
  });
  const count = (state: WorkLane["state"]) =>
    ordered.filter(({ lane }) => lane.state === state).length;
  const anyReadings = ordered.some(({ entry }) => entry.rows.length > 0);
  const missing = count("unknown");
  // Both plots keep their own reading order at narrow widths. On wide screens
  // they share one scale row and four provider rows, even when notices wrap.
  const showForecast = anyReadings || ordered.some(({ entry }) => entry.announcement);
  const paired = showForecast && open;
  return (
    <figure
      aria-label="Capacity across providers"
      className={cn("mt-4 rounded-xl border bg-card", paired && "xl:grid xl:grid-cols-[54%_46%]")}
    >
      {anyReadings && (
        <figcaption className="col-span-full flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 border-b px-3 py-3 sm:px-5">
          <span className="text-sm font-semibold">Capacity left</span>
          <span className={muted}>
            Room on {count("available")} of {ordered.length} allowances
            {missing > 0 && <span> · {missing} unconfirmed</span>}
          </span>
        </figcaption>
      )}
      <table
        aria-label="Remaining capacity"
        className={cn(
          "block w-full text-left",
          paired && "xl:col-start-1 xl:grid xl:grid-rows-subgrid",
          paired && (anyReadings ? "xl:[grid-row:3/span_5]" : "xl:[grid-row:4/span_4]")
        )}
      >
        <thead className="sr-only">
          <tr>
            <th scope="col">Allowance</th>
            <th scope="col">Weekly</th>
            <th scope="col">5 hours</th>
            <th scope="col">At current usage</th>
          </tr>
        </thead>
        <tbody
          className={cn(
            "block divide-y divide-border px-3 sm:px-5",
            paired && "xl:grid xl:grid-rows-subgrid xl:row-span-full xl:pr-4"
          )}
        >
          {anyReadings && (
            <tr aria-hidden="true" className={cn(columns, "py-2", muted)}>
              <th colSpan={4} className={cn(barColumns, "col-start-2 font-normal")}>
                <div className="col-start-2">
                  <Scale labels />
                </div>
              </th>
            </tr>
          )}
          {ordered.map((item) => (
            <BalanceRow item={item} now={now} key={item.lane.route} />
          ))}
        </tbody>
      </table>
      {showForecast && (
        <CapacityForecast items={ordered} now={now} open={open} toggle={() => setOpen(!open)} />
      )}
    </figure>
  );
}
