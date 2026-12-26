import type { WorkLane, WorkRoute } from "@minsky/shared/work-outlook";
import { cn } from "../lib/utils";
import type { ReactNode } from "react";
import { CircleAlert, CirclePause, RefreshCw } from "lucide-react";
import { isAged, type PlanRow } from "../lib/conductor";
import { FIVE_HOURS, WEEK, NEAR_EMPTY, issueOf, percent } from "../lib/conductor-allowance";

export const serviceNames: Record<WorkRoute, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Antigravity · Gemini",
  other: "Antigravity · Other models",
};
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const muted = "text-xs text-muted-foreground";
const order: WorkRoute[] = ["claude", "codex", "gemini", "other"];
export function duration(ms: number) {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return "<1 min";
  if (ms < HOUR) return minutes + " min";
  const hours = Math.floor(ms / HOUR);
  if (hours >= 24)
    return Math.floor(hours / 24) + "d" + (hours % 24 ? " " + (hours % 24) + "h" : "");
  return hours + "h" + (minutes % 60 ? " " + (minutes % 60) + "m" : "");
}
const localTime = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  hour: "numeric",
  minute: "2-digit",
  hourCycle: "h23",
});

const dated = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hourCycle: "h23",
});
const columns =
  "grid grid-cols-[1.12fr_1fr_1fr] gap-x-3 lg:grid-cols-[1.1fr_1fr_1fr_2fr] lg:gap-x-6";
const overline = "text-xs font-medium text-muted-foreground";
const EMPTY = "Out of quota";

export type Comparison = {
  route: WorkRoute;
  rows: PlanRow[];
  pending?: boolean;
  message?: ReactNode;
  stamped?: boolean;
  renewal?: number;
};

function Clock({ at, withDate = false }: { at: number; withDate?: boolean }) {
  return (
    <time dateTime={new Date(at).toISOString()} title={dated.format(at)}>
      {(withDate ? dated : localTime).format(at)}
    </time>
  );
}

function Balance({ row, now, pending }: { row?: PlanRow; now: number; pending?: boolean }) {
  const issue = row && issueOf(row, now);
  if (!row || issue || row.left === null) {
    return (
      <td className={cn(muted, "self-center")}>
        {pending && !row
          ? "Checking…"
          : issue === "Renewal passed"
            ? issue
            : !row
              ? "Not reported"
              : "Unknown"}
      </td>
    );
  }
  const value = row.left;
  const previous = isAged(row, now);
  const color = previous
    ? "text-muted-foreground"
    : value === 0
      ? "text-warn-red"
      : value <= NEAR_EMPTY
        ? "text-warn-amber"
        : "text-primary";
  return (
    <td className="min-w-0 tabular-nums">
      <div
        className={cn(
          "flex flex-wrap items-baseline gap-x-1 font-semibold leading-tight",
          color,
          previous ? "text-sm" : "text-lg"
        )}
      >
        <span>
          {previous ? "Last " : ""}
          {percent(value)}
        </span>
      </div>
      <div
        aria-hidden="true"
        className={cn("my-1 h-1.5 overflow-hidden rounded-sm bg-foreground/10", color)}
      >
        <div
          style={{ width: value + "%" }}
          className={cn(
            "h-full rounded-sm bg-current",
            value > 0 && "min-w-px",
            previous && "opacity-60"
          )}
        />
      </div>
      <div className={cn(muted, "leading-4")}>
        {row.resetAt != null ? (
          <>
            <RefreshCw aria-hidden size={10} className="mr-1 inline align-baseline opacity-75" />
            <span className="sr-only">Renews </span>
            <Clock at={row.resetAt} />
          </>
        ) : (
          <>{value === 100 && !previous ? "Full · " : ""}No renewal time</>
        )}
      </div>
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
  return null;
}

function Pace({
  lane,
  entry,
  now,
  span,
}: {
  lane: WorkLane;
  entry: Comparison;
  now: number;
  span: number;
}) {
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
  const durationText = until !== null ? duration(until - now) : "";
  const note = paused
    ? "Paused by budget"
    : empty
      ? EMPTY
      : datedBalance
        ? "Last reading only"
        : lane.state === "unknown" && (!ag || !reportsAll)
          ? "Unconfirmed"
          : "No time estimate";
  const signal =
    lane.state === "low" ? "text-warn-amber" : runsOut ? "text-foreground" : "text-primary";
  const reset = renewal != null && renewal > now ? "Renews in " + duration(renewal - now) : null;
  return (
    <div
      className={cn(
        "col-span-full min-w-0 lg:col-span-1 lg:self-center",
        until !== null ? "mt-2 lg:mt-0" : "sr-only lg:not-sr-only"
      )}
    >
      {until === null ? (
        <div className={cn(muted, "leading-5")}>
          <span className={cn("block", paused || empty ? "sr-only" : "text-sm")}>{note}</span>
          {reset && (
            <span>
              {constraint} · {reset}
            </span>
          )}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs tabular-nums">
            <span className={cn("font-medium", signal)}>
              {runsOut ? (
                <>
                  {constraint} runs out{" "}
                  <strong>
                    <Clock at={until} />
                  </strong>
                </>
              ) : (
                <>
                  {constraint} · Renews in {durationText}
                </>
              )}
            </span>
            <span className={muted}>
              {runsOut ? <>{durationText} at this pace</> : "Should last until renewal"}
            </span>
          </div>
          <div aria-hidden="true" className={cn("relative mx-1.5 mt-1.5 h-1.5", signal)}>
            <div className="absolute inset-x-0 top-1/2 border-t border-dashed border-foreground/20" />
            {[0, 1, 2, 3, 4].map((i) => (
              <span
                key={i}
                style={{ left: i * 25 + "%" }}
                className="absolute inset-y-0 border-l border-foreground/25"
              />
            ))}
            <div
              className="absolute top-1/2 h-0.5 -translate-y-1/2 bg-current"
              style={{ width: ((until - now) * 100) / span + "%" }}
            >
              <span
                className={cn(
                  "absolute right-0 top-1/2 size-2 -translate-y-1/2 translate-x-1/2 bg-current",
                  runsOut ? "rounded-full" : "rotate-45"
                )}
              />
            </div>
          </div>
        </>
      )}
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

export function WorkTimeline({
  entries,
  lanes,
  now,
}: {
  lanes: readonly WorkLane[];
  entries: Comparison[];
  now: number;
}) {
  const ordered = order.flatMap((route) => {
    const entry = entries.find((e) => e.route === route);
    const lane = lanes.find((l) => l.route === route);
    return entry && lane ? [{ lane, entry }] : [];
  });
  const count = (state: WorkLane["state"]) =>
    ordered.filter(({ lane }) => lane.state === state).length;
  const anyReadings = ordered.some(({ entry }) => entry.rows.length > 0);
  const available = count("available");
  const missing = count("unknown");
  const measured = ordered.flatMap(({ lane }) => (lane.until === null ? [] : [lane.until - now]));
  const longest = Math.max(...measured, MINUTE);
  const unit = longest < HOUR ? MINUTE : longest > 2 * DAY ? DAY : HOUR;
  const span = Math.ceil(longest / (4 * unit)) * 4 * unit;

  return (
    <figure
      aria-label="Time at current usage"
      className="mt-3 overflow-hidden rounded-xl border bg-card"
    >
      {anyReadings && (
        <figcaption className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 py-3 sm:px-5">
          <span className="text-sm font-semibold">
            Room on {available} of {ordered.length} allowances
          </span>
          <span className={muted}>{missing > 0 && <span>{missing} unconfirmed</span>}</span>
        </figcaption>
      )}
      <table aria-label="Remaining capacity" className="block w-full text-left">
        <thead className={anyReadings ? "block" : "sr-only"}>
          <tr
            className={cn(columns, "items-center border-y bg-foreground/[0.035] px-3 py-2 sm:px-5")}
          >
            <th scope="col" className={overline}>
              Quota left
            </th>
            <th scope="col" className={overline}>
              Weekly
            </th>
            <th scope="col" className={overline}>
              5 hours
            </th>
            <th scope="col" className={cn(overline, "sr-only lg:not-sr-only")}>
              At current usage{" "}
              <span className="ml-1 font-normal">
                · {measured.length} of {ordered.length} estimated
              </span>
            </th>
          </tr>
        </thead>
        <tbody className="block divide-y divide-border px-3 sm:px-5">
          {ordered.map(({ lane, entry }) => {
            const { route, rows, pending, message } = entry;
            const seen = observation(rows, now);
            const ag = route === "gemini" || route === "other";
            const incompleteRenewals =
              ag &&
              lane.state === "unknown" &&
              rows.length === 2 &&
              rows.every((row) => !issueOf(row, now) && !isAged(row, now)) &&
              rows.some((row) => row.resetAt == null);
            const name =
              route === "gemini"
                ? "Gemini"
                : route === "other"
                  ? "Other models"
                  : serviceNames[route];
            return (
              <tr
                key={route}
                aria-label={serviceNames[route]}
                className={cn(columns, "items-start py-2.5 sm:py-3")}
              >
                <th scope="row" className="min-w-0 text-sm font-semibold leading-5">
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
                      <span className="mt-0.5 block text-xs font-medium text-warn-amber">
                        Not counted
                      </span>
                    )}
                </th>
                {rows.length === 0 ? (
                  <td
                    colSpan={3}
                    className={cn(muted, "col-span-2 self-center leading-5 lg:col-span-3")}
                  >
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
                      />
                    ))}
                    <td
                      className="contents"
                      aria-label={"At current usage · " + serviceNames[lane.route]}
                    >
                      <Pace lane={lane} entry={entry} now={now} span={span} />
                      {incompleteRenewals && (
                        <span className="col-span-full mt-1.5 text-xs font-medium text-warn-amber">
                          Not counted without both renewal times.
                        </span>
                      )}
                      {seen?.aged && (!entry.stamped || seen.mixed) && (
                        <div className={cn(muted, "col-span-full mt-2")}>
                          {seen.mixed ? "Oldest reading" : "Last reading"}{" "}
                          <Clock at={seen.earliest} withDate />
                        </div>
                      )}
                      {message && (
                        <div className="col-span-full mt-1.5 text-xs leading-4 text-muted-foreground">
                          {message}
                        </div>
                      )}
                    </td>
                  </>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {anyReadings && (
        <div
          className={cn(
            muted,
            "flex flex-wrap items-baseline justify-between gap-x-2 border-t px-3 py-2 sm:px-5"
          )}
        >
          <span>
            <RefreshCw aria-hidden size={11} className="mr-1 inline" />
            Renewals in local time
          </span>
          {measured.length > 0 ? (
            <span>Time bars · now to +{duration(span)}</span>
          ) : (
            <span>Time estimates need recent usage.</span>
          )}
        </div>
      )}
    </figure>
  );
}
