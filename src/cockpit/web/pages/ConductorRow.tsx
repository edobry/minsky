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
  timeLeft,
} from "../lib/conductor-allowance";
import type { PaceRead } from "../lib/conductor-plan";
import { recentRange, reserveFor, windowOf } from "../lib/conductor-week";
import { cn } from "../lib/utils";
import { limitStatus, refillMotion, type ComparisonLane } from "./WorkTimeline";

export const LINE_MS = 7 * 24 * 3_600_000;
const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const broken = "repeating-linear-gradient(90deg, black 0 4px, transparent 4px 7px)";
const rounded = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

/** Below one percent a rounded number would hide whether anything is left. */
function short(left: number) {
  return left > 0 && left < 1 ? "<1%" : `${rounded.format(left)}%`;
}

function Mark({
  icon: Icon,
  children,
  calm = false,
}: {
  icon: LucideIcon;
  children: string;
  calm?: boolean;
}) {
  return (
    <span
      className={cn(
        "inline-flex w-fit items-center gap-1 whitespace-nowrap text-xs font-medium leading-4",
        calm ? "text-primary" : "text-warn-amber"
      )}
    >
      <Icon aria-hidden size={14} />
      {children}
    </span>
  );
}

function marksFor({ entry, lane }: ComparisonLane, now: number, until?: number) {
  const early =
    lane.kind === "runs-out" && until && entry.announcement && until < entry.announcement.at;
  const week = entry.rows.find((r) => r.durationMinutes === WEEK);
  const limit =
    lane.state === "empty" || lane.state === "low" ? limitStatus(lane, entry.rows, now) : null;
  // The week's own number already says that it is used up. Another limit needs a word.
  const shown = !!limit?.startsWith("Weekly") && week?.left != null && week.left <= NEAR_EMPTY;
  return (
    <>
      {limit && !shown && (
        <Mark icon={limit.startsWith("5") ? Timer : Ban}>
          {(limit.startsWith("5") ? "5h " : "Limit ") +
            (lane.state === "empty" ? (limit.startsWith("5") ? "used up" : "reached") : "low")}
        </Mark>
      )}
      {lane.state === "held" && <Mark icon={Pause}>Paused</Mark>}
      {entry.alert && <Mark icon={AlertTriangle}>{entry.alert}</Mark>}
      {early && <Mark icon={AlertTriangle}>Runs out first</Mark>}
      {entry.mark}
      {entry.recommended && (
        <Mark icon={Star} calm>
          Use first
        </Mark>
      )}
    </>
  );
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
function WeekLine({ item, now, until }: { item: ComparisonLane; now: number; until?: number }) {
  const { announcement, projection, dueUntil } = item.entry;
  const renewsAt = windowOf(item, WEEK)?.resetAt;
  const at = (time: number) => `${Math.min(100, Math.max(0, (100 * (time - now)) / LINE_MS))}%`;
  const runsOut = item.lane.kind === "runs-out";
  const first = announcement && until && runsOut && until < announcement.at;
  return (
    <div className="relative h-6">
      <div aria-hidden className="absolute inset-x-0 top-3 h-px bg-border" />
      {until && (
        <div
          data-through={until}
          role="img"
          aria-label={`${runsOut ? "Limit" : "Recheck"} in ${timeLeft(until - now)}, ${localDateTime.format(until)}`}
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
  item: ComparisonLane;
  now: number;
  read: PaceRead | null;
  until?: number;
  jobsPerHour?: number;
  outside: boolean;
}) {
  const { entry, name, label } = item;
  const week = windowOf(item, WEEK);
  const five = windowOf(item, FIVE_HOURS);
  const reserve = entry.route === "claude" ? reserveFor(week, read, now) : undefined;
  const estimate = week && recentRange(week, item, read, now);
  const known = week && !issueOf(week, now) && week.left !== null ? week : undefined;
  const age = known?.observedAt && isAged(known, now) ? ageOf(now - known.observedAt) : null;
  const detail = [
    estimate && `about ${estimate}`,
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
          {marksFor(item, now, until)}
          {reserve?.left === 0 && <Mark icon={Pause}>Worker limit</Mark>}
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
          <span className="w-12 text-right tabular-nums">
            {known?.left != null ? (
              <strong
                aria-hidden
                className={cn(
                  "text-lg font-semibold leading-5",
                  known.left <= NEAR_EMPTY && "text-warn-amber",
                  age && "text-muted-foreground"
                )}
              >
                {short(known.left)}
              </strong>
            ) : (
              <span aria-hidden className="text-muted-foreground">
                {entry.pending ? "…" : "–"}
              </span>
            )}
            {age && (
              <span className="block whitespace-nowrap text-xs leading-4 text-muted-foreground">
                {age.replace(/ (\d+ min )?ago$/, "")}
              </span>
            )}
          </span>
        </div>
      </td>
      <td className="align-middle md:py-3.5">
        <WeekLine item={item} now={now} until={until} />
        {(jobsPerHour !== undefined || outside) && (
          <p className="text-xs leading-4 text-muted-foreground">
            {jobsPerHour !== undefined ? `${jobsPerHour} jobs/h` : "Outside mix"}
          </p>
        )}
      </td>
    </tr>
  );
}
