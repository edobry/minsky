/** One provider on the first screen: marks, a bar for the week and a line of seven days. */
import { AlertTriangle, Ban, Pause, RefreshCw, Star, Timer, type LucideIcon } from "lucide-react";
import { Link } from "react-router-dom";
import { ageOf, isAged, type PlanRow } from "../lib/conductor";
import {
  FIVE_HOURS,
  WEEK,
  NEAR_EMPTY,
  issueOf,
  localDateTime,
  percent,
  perHour,
  timeLeft,
} from "../lib/conductor-allowance";
import type { PaceRead } from "../lib/conductor-plan";
import { recentEstimate, reserveFor, windowOf } from "../lib/conductor-week";
import { cn } from "../lib/utils";
import type { DisplayLane } from "./ConductorDuration";
import { limitStatus, refillMotion, type ComparisonLane } from "./WorkTimeline";

export const LINE_MS = 7 * 24 * 3_600_000;
const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const broken = "repeating-linear-gradient(90deg, black 0 4px, transparent 4px 7px)";
const rounded = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

/** Near either end a rounded number would hide that something is left, or used. */
function short(left: number) {
  if (left > 0 && left < 1) return "<1%";
  return left < 100 && left >= 99.5 ? ">99%" : `${rounded.format(left)}%`;
}

/** The words show what kind of thing it is. The name and the details hold the statement. */
function Mark({
  icon: Icon,
  label,
  detail,
  calm = false,
}: {
  icon: LucideIcon;
  label: string;
  detail: string;
  calm?: boolean;
}) {
  return (
    <Link
      to="?view=details"
      aria-label={`${label}. ${detail}`}
      title={detail}
      className={cn(
        "inline-flex w-fit items-center gap-1 whitespace-nowrap text-xs font-medium leading-4",
        "underline-offset-4 hover:underline",
        calm ? "text-primary" : "text-warn-amber"
      )}
    >
      <Icon aria-hidden size={14} />
      {label}
    </Link>
  );
}

const reading = (row: PlanRow | undefined, now: number) =>
  row && !issueOf(row, now) && row.left !== null ? { ...row, left: row.left } : undefined;

/** Which limits are used up or low, from the lane and from the last balances. */
function limitsOf(item: ComparisonLane, now: number) {
  const { entry, lane } = item;
  const empty = lane.state === "empty";
  const status = empty || lane.state === "low" ? limitStatus(lane, entry.rows, now) : "";
  const fiveBinds = status.startsWith("5");
  const say = (name: string, reached: boolean, row?: PlanRow) =>
    [
      `${name} ${reached ? "reached" : "nearly reached"}${row && isAged(row, now) ? " at the last reading" : ""}.`,
      reached && entry.limitNote,
    ]
      .filter(Boolean)
      .join(" ");
  const week = reading(windowOf(item, WEEK), now);
  const five = reading(windowOf(item, FIVE_HOURS), now);
  const weekLow = !!week && week.left <= NEAR_EMPTY;
  const fiveLow = !!five && five.left <= NEAR_EMPTY;
  const weekReached = week?.left === 0 || (!!status && !fiveBinds && empty);
  const fiveReached = five?.left === 0 || (fiveBinds && empty);
  return {
    // The number already says this, so it gets an icon and no words.
    beside: weekLow
      ? { reached: weekReached, detail: say("Weekly limit", weekReached, week) }
      : undefined,
    five:
      fiveLow || fiveBinds
        ? {
            label: fiveReached ? "5h used up" : "5h low",
            detail: say("5-hour limit", fiveReached, five),
          }
        : undefined,
    // A confirmed weekly limit can outlive a counter that has room again. The five-hour mark
    // does not cover it.
    other:
      status && !fiveBinds && !weekLow && (!fiveLow || /^(Weekly|Both)/.test(status))
        ? {
            label: empty ? "Limit reached" : "Limit low",
            detail: `${status}.${entry.limitNote ? ` ${entry.limitNote}` : ""}`,
          }
        : undefined,
  };
}

function Bar({
  row,
  name,
  now,
  thin = false,
  refilled = false,
  detail,
}: {
  row: PlanRow | undefined;
  name: string;
  now: number;
  thin?: boolean;
  refilled?: boolean;
  detail?: string;
}) {
  const size = thin ? "h-1" : "h-2.5";
  if (!row || issueOf(row, now) || row.left === null)
    return (
      <div
        role="img"
        aria-label={`${name}: no reading`}
        className={cn(size, "w-full rounded-sm border border-dashed border-muted-foreground/40")}
      />
    );
  const old = isAged(row, now);
  return (
    <div
      role="meter"
      aria-label={name}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={row.left}
      aria-valuetext={[
        `${percent(row.left)} left${old ? " at last reading" : ""}`,
        row.resetAt ? `renews ${localDateTime.format(row.resetAt)}` : "no renewal time",
        detail,
      ]
        .filter(Boolean)
        .join(", ")}
      className={cn(size, "w-full overflow-hidden rounded-sm bg-muted")}
    >
      <div
        className={cn(
          "h-full",
          row.left > NEAR_EMPTY ? "bg-primary" : "bg-warn-amber",
          refilled && refillMotion
        )}
        style={{ width: `${row.left}%`, ...(old && { maskImage: broken }) }}
      />
    </div>
  );
}

/** Position on the line carries the time. The accessible name carries the exact one. */
function WeekLine({ item, now, until }: { item: DisplayLane; now: number; until?: number }) {
  const { announcement, projection, dueUntil } = item.entry;
  const renewsAt = windowOf(item, WEEK)?.resetAt;
  const at = (time: number) => `${Math.min(100, Math.max(0, (100 * (time - now)) / LINE_MS))}%`;
  const runsOut = item.lane.kind === "runs-out";
  const endpoint = item.workerLimit
    ? item.earliest
      ? "Earliest worker limit"
      : "Worker limit"
    : runsOut
      ? "Limit"
      : "Recheck";
  const first = announcement && until && runsOut && until < announcement.at;
  return (
    <div className="relative h-6">
      <div aria-hidden className="absolute inset-x-0 top-3 h-px bg-border" />
      {until && (
        <div
          data-through={until}
          role="img"
          aria-label={`${endpoint} in ${timeLeft(until - now)}, ${localDateTime.format(until)}`}
          className="absolute left-0 top-2 h-2 rounded-sm bg-primary"
          style={{ width: at(until) }}
        />
      )}
      {projection && (
        <div
          role="img"
          aria-label={`If reset, until ${localDateTime.format(projection.after.endAt)}`}
          className="absolute top-3 border-t-2 border-dashed border-primary"
          style={{
            left: at(projection.deadline),
            right: `calc(100% - ${at(projection.after.endAt)})`,
          }}
        />
      )}
      {dueUntil && dueUntil > now && (
        <div
          aria-hidden
          className="absolute left-0 top-2 h-2 min-w-4 rounded-sm border border-dashed border-primary"
          style={{ width: at(dueUntil) }}
        />
      )}
      {announcement && announcement.at > now && (
        <div
          role="img"
          aria-label={`Reset announced ${announcement.bound === "by" ? "by" : "for"} ${localDateTime.format(announcement.at)}`}
          className="absolute top-1 h-4 border-l-2 border-dashed border-warn-amber"
          style={{ left: at(announcement.at) }}
        />
      )}
      {until && (
        <span
          className={cn(
            "absolute -top-2 whitespace-nowrap text-xs font-medium tabular-nums",
            (until - now) / LINE_MS > 0.7 && "-translate-x-full",
            first && "text-warn-amber"
          )}
          style={{ left: at(until) }}
        >
          {timeLeft(until - now)}
        </span>
      )}
      {renewsAt && renewsAt > now && (
        <span
          role="img"
          aria-label={`Renews ${localDateTime.format(renewsAt)}`}
          title={`Renews ${localDateTime.format(renewsAt)}`}
          className="absolute top-1 -translate-x-1/2 rounded-full bg-background p-px text-foreground"
          style={{ left: `clamp(9px, ${at(renewsAt)}, calc(100% - 9px))` }}
        >
          <RefreshCw aria-hidden size={14} />
          <span
            className={cn(
              "absolute top-0 text-xs leading-4 text-muted-foreground md:hidden",
              renewsAt - now > LINE_MS / 2 ? "right-full mr-1" : "left-full ml-1"
            )}
          >
            {weekday.format(renewsAt)}
          </span>
        </span>
      )}
    </div>
  );
}

export function ConductorRow({
  item,
  now,
  read,
  until,
  jobsPerHour,
  outside,
}: {
  item: DisplayLane;
  now: number;
  read: PaceRead | null;
  until?: number;
  jobsPerHour?: number;
  outside: boolean;
}) {
  const { entry, lane, name, label } = item;
  const limits = limitsOf(item, now);
  const early =
    lane.kind === "runs-out" && until && entry.announcement && until < entry.announcement.at;
  const week = windowOf(item, WEEK);
  const five = windowOf(item, FIVE_HOURS);
  const reserve = entry.route === "claude" ? reserveFor(week, read, now) : undefined;
  const estimate = week && recentEstimate(week, item, read, now);
  const known = reading(week, now);
  const age = known?.observedAt && isAged(known, now) ? ageOf(now - known.observedAt) : null;
  const ageLabel = age && (
    <span className="ml-auto block whitespace-nowrap text-xs leading-4 text-muted-foreground">
      {age.replace(/ (\d+ min )?ago$/, "")}
    </span>
  );
  const detail = [
    estimate && `about ${estimate.description}`,
    reserve &&
      `${reserve.points} points reserved, ${
        reserve.left ? `${percent(reserve.left)} to the worker limit` : "worker limit reached"
      }`,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <tr
      aria-label={label}
      className="grid grid-cols-1 gap-y-2 border-b py-3 first:border-t md:table-row md:first:border-t"
    >
      <th scope="row" className="text-left align-middle font-normal md:py-3.5 md:pr-4">
        <Link
          to="?view=details"
          className="text-sm font-semibold underline-offset-4 hover:underline"
        >
          {name}
        </Link>
        <span className="flex flex-wrap gap-x-2">
          {limits.other && <Mark icon={Ban} {...limits.other} />}
          {limits.five && <Mark icon={Timer} {...limits.five} />}
          {reserve?.left === 0 ? (
            <Mark
              icon={Pause}
              label="Worker limit"
              detail={`Worker limit reached. ${reserve.points} points are reserved.`}
            />
          ) : (
            lane.state === "held" && (
              <Mark icon={Pause} label="Paused" detail="The Claude budget calls for a pause." />
            )
          )}
          {entry.alerts?.map((alert) => <Mark key={alert.label} icon={AlertTriangle} {...alert} />)}
          {early && (
            <Mark
              icon={AlertTriangle}
              label="Runs out first"
              detail="At this pace the limit comes before the announced reset."
            />
          )}
          {entry.mark}
          {entry.recommended && (
            <Mark icon={Star} label="Use first" detail={entry.recommended} calm />
          )}
        </span>
      </th>
      <td className="align-middle md:py-3.5 md:pr-8">
        <div className="flex items-center gap-3">
          <div className="relative min-w-0 flex-1 space-y-1">
            <Bar
              row={week}
              name="Week left"
              now={now}
              refilled={entry.refilledAt !== undefined}
              detail={detail}
            />
            {reserve && (
              <div
                aria-hidden
                className="absolute top-0 !mt-0 h-2.5 border-l-2 border-background"
                style={{ left: `${reserve.points}%` }}
              />
            )}
            {five && <Bar row={five} name="5h left" now={now} thin />}
          </div>
          <span className="w-14 text-right tabular-nums">
            {known ? (
              <span
                className={cn(
                  "flex items-center justify-end gap-1",
                  limits.beside ? "text-warn-amber" : age && "text-muted-foreground"
                )}
              >
                {limits.beside && (
                  <span role="img" aria-label={limits.beside.detail} title={limits.beside.detail}>
                    {limits.beside.reached ? (
                      <Ban aria-hidden size={14} />
                    ) : (
                      <AlertTriangle aria-hidden size={14} />
                    )}
                  </span>
                )}
                <strong aria-hidden className="text-lg font-semibold leading-5">
                  {short(known.left)}
                </strong>
              </span>
            ) : (
              <span aria-hidden className="text-muted-foreground">
                {entry.pending ? "…" : "–"}
              </span>
            )}
            {!estimate && ageLabel}
          </span>
        </div>
        {estimate && (
          <div className="flex flex-wrap items-baseline justify-between gap-x-1 text-xs leading-4 tabular-nums">
            <span aria-hidden className="whitespace-nowrap">
              ≈{estimate.amount} now
            </span>
            {ageLabel}
          </div>
        )}
      </td>
      <td className="align-middle md:py-3.5">
        <WeekLine item={item} now={now} until={until} />
        {(jobsPerHour !== undefined || outside) && (
          <p className="text-xs leading-4 text-muted-foreground">
            {jobsPerHour !== undefined ? perHour(jobsPerHour) : "Outside mix"}
          </p>
        )}
      </td>
    </tr>
  );
}
