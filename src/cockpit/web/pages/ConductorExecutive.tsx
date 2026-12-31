import { useState } from "react";
import { ageOf, isAged, isOverdue, type PlanRow } from "../lib/conductor";
import {
  FIVE_HOURS,
  WEEK,
  NEAR_EMPTY,
  issueOf,
  localDateTime,
  percent,
  timeLeft,
} from "../lib/conductor-allowance";
import { projectedInterval, type FleetInterval, type FleetPace } from "../lib/conductor-fleet";
import { CodexResetSummary } from "./CodexResetOutlook";
import type { PaceRead } from "../lib/conductor-plan";
import { rateLabel } from "../lib/conductor-series";
import { cn } from "../lib/utils";
import { ConductorFleetPace } from "./ConductorFleetPace";
import { coverageAt, CoverageHeading } from "./CombinedTime";
import { limitStatus, refillMotion, type ComparisonLane } from "./WorkTimeline";

type Source = FleetInterval["sources"][number];
type Props = {
  items: ComparisonLane[];
  now: number;
  read: PaceRead | null;
  fleet?: FleetPace;
  advice: string | null;
  caution: string;
};
const hour = 3_600_000;
const brief = "text-xs leading-4 text-muted-foreground";
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const fmt = number.format;

function DateAt({ at }: { at: number }) {
  return <time dateTime={new Date(at).toISOString()}>{localDateTime.format(at)}</time>;
}

function windowOf(item: ComparisonLane, period: number) {
  return item.entry.rows.find((r) => r.durationMinutes === period);
}

function matchesWeek(read: PaceRead | null, row: PlanRow | undefined, now: number) {
  if (
    !row ||
    !read ||
    row.left == null ||
    !row.observedAt ||
    !row.resetAt ||
    issueOf(row, now) ||
    !row.expiresAt ||
    !read.assembledAt ||
    read.assembledAt > now ||
    read.assembledAt < row.observedAt ||
    read.plan.state !== "active" ||
    read.plan.chosenAt > read.assembledAt ||
    (read.plan.validUntil.known && read.plan.validUntil.value <= now)
  )
    return;
  const levels = read.levels.filter((l) => l.level === "shared-week");
  const sample = levels[0];
  if (
    levels.length !== 1 ||
    sample?.state !== "read" ||
    row.observedAt !== sample.readAt ||
    row.resetAt !== sample.renewsAt ||
    Math.abs(row.left + sample.usedPercent - 100) > 1e-8
  )
    return;
  return { sample, plan: read.plan, verdict: read.verdict };
}

// These are two conditional continuations of measured rates. They neither update
// the meter nor imply a probability or permission to assign more work.
function recentRange(row: PlanRow, item: ComparisonLane, read: PaceRead | null, now: number) {
  if (
    item.entry.route !== "claude" ||
    row.durationMinutes !== WEEK ||
    !isAged(row, now) ||
    row.left === null ||
    !row.observedAt ||
    isOverdue(row.observedAt, now) ||
    item.lane.state === "held" ||
    item.lane.state === "empty"
  )
    return;
  const week = matchesWeek(read, row, now);
  if (!week) return;
  const { sample, plan, verdict } = week;
  if (
    verdict.value === "stopped-for-today" ||
    verdict.value === "paused-by-five-hour-window" ||
    verdict.value === "no-plan" ||
    (verdict.value === "unknown" && verdict.code !== "reading-old") ||
    plan.recordedAt > sample.readAt ||
    plan.chosenAt > sample.readAt ||
    read?.events.some((e) => e.at > sample.readAt) ||
    item.entry.rows.some(
      (r) =>
        issueOf(r, now) ||
        !r.expiresAt ||
        r.observedAt !== sample.readAt ||
        r.left == null ||
        r.left <= NEAR_EMPTY
    )
  )
    return;
  const elapsed = now - sample.readAt;
  if (elapsed <= 0) return;
  const amounts = new Set<number>();
  for (const pace of [sample.pace.lastHour, sample.pace.today]) {
    if (!pace.known) continue;
    const span = pace.to - pace.from;
    if (
      pace.to !== sample.readAt ||
      pace.from < plan.chosenAt ||
      span < elapsed ||
      span > pace.windowMs ||
      !Number.isInteger(pace.readings) ||
      pace.readings < 2 ||
      pace.from < sample.renewsAt - WEEK * 60_000 ||
      !Number.isFinite(pace.perHour) ||
      pace.perHour < 0 ||
      (pace.perHour * span) / hour > sample.usedPercent + 1e-8
    )
      continue;
    amounts.add(Math.max(0, row.left - (pace.perHour * elapsed) / hour));
  }
  if (!amounts.size) return;
  const low = Math.min(...amounts);
  const high = Math.max(...amounts);
  if (plan.stopLinePercent.known && low <= 100 - plan.stopLinePercent.value) return;
  return (
    (fmt(low) === fmt(high) ? percent(low) : fmt(low) + "–" + percent(high)) +
    " now if recent rates held"
  );
}

function reserveFor(week: PlanRow | undefined, read: PaceRead | null, now: number) {
  const match = matchesWeek(read, week, now);
  if (!match || !week || isAged(week, now)) return;
  const { plan, sample, verdict } = match;
  const reserve = plan.reservePoints;
  const line = plan.stopLinePercent;
  if (
    !reserve.known ||
    !line.known ||
    !Number.isFinite(reserve.value) ||
    reserve.value <= 0 ||
    reserve.value > 100 ||
    line.value > 100 - reserve.value ||
    verdict.value === "unknown" ||
    verdict.value === "no-plan" ||
    verdict.usedPercent !== sample.usedPercent
  )
    return;
  const left = Math.max(0, line.value - sample.usedPercent);
  return (
    <p>
      {fmt(reserve.value)} {reserve.value === 1 ? "point" : "points"} reserved ·{" "}
      {left ? fmt(left) + " points to the worker limit" : "Worker limit reached"}
    </p>
  );
}

function WindowAmount({
  item,
  now,
  read,
  duration,
}: {
  item: ComparisonLane;
  now: number;
  read: PaceRead | null;
  duration: number;
}) {
  const row = windowOf(item, duration);
  const name = duration === WEEK ? "Week" : "5h";
  const error = row && issueOf(row, now);
  if (!row || error || row.left === null)
    return (
      <div className={brief}>
        <span className="md:hidden">{name} · </span>
        {error ?? (item.entry.pending ? "Checking" : "No reading")}
      </div>
    );
  const old = isAged(row, now);
  const estimate = recentRange(row, item, read, now);
  const ink = old || row.left > NEAR_EMPTY ? "bg-primary" : "bg-warn-amber";
  return (
    <div className="min-w-0 tabular-nums">
      <div className="flex flex-wrap items-baseline gap-x-1.5">
        <span className="text-xs text-muted-foreground md:hidden">{name}</span>
        <strong className="text-base font-semibold">{percent(row.left)}</strong>
        {old && <span className={brief}>last read</span>}
      </div>
      <div
        role="meter"
        aria-label={name + " left"}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={row.left}
        aria-valuetext={percent(row.left) + " left" + (old ? " at last reading" : "")}
        className="mt-1 mb-1.5 h-1 w-full overflow-hidden rounded-sm bg-muted"
      >
        <div
          className={cn(
            "h-full",
            ink,
            duration === WEEK && item.entry.refilledAt !== undefined && refillMotion
          )}
          style={{
            width: row.left + "%",
            ...(old
              ? { maskImage: "repeating-linear-gradient(90deg, black 0 4px, transparent 4px 6px)" }
              : {}),
          }}
        />
      </div>
      <p className={brief}>
        {row.resetAt ? (
          <>
            Renews <DateAt at={row.resetAt} />
          </>
        ) : (
          "No renewal time"
        )}
      </p>
      {estimate && <p className="mt-1 text-xs text-foreground">About {estimate}</p>}
    </div>
  );
}

type RowProps = Pick<Props, "now" | "read"> & {
  item: ComparisonLane;
  end: number;
  until?: number;
  source?: Source;
  outside: boolean;
};

function TimeStrip({ item, until, now, end, source, outside }: RowProps) {
  const { renewal, projection, announcement, history, reset } = item.entry;
  // The attributed comparison already names the earlier reassessment and its time.
  const recheckShown =
    reset?.compared &&
    item.lane.kind === "on-pace" &&
    announcement &&
    until &&
    until < announcement.at;
  const weekly = history?.find((h) => h.duration === WEEK);
  const point = (date: number) => (100 * (date - now)) / (end - now);
  return (
    <div className="min-w-0">
      {end > now && (
        <div className="relative my-2 h-1.5 bg-muted" aria-hidden="true">
          {until && (
            <div
              data-through={until}
              className="absolute inset-y-0 left-0 bg-primary"
              style={{ width: point(until) + "%" }}
            />
          )}
          {projection && (
            <div
              className="absolute top-2.5 h-0.5 border-t-2 border-dashed border-primary"
              style={{
                left: point(projection.deadline) + "%",
                width: point(projection.after.endAt) - point(projection.deadline) + "%",
              }}
            />
          )}
          {renewal && renewal > now && renewal <= end && (
            <div
              className="absolute -top-1 h-3.5 border-l-2 border-foreground"
              style={{ left: point(renewal) + "%" }}
            />
          )}
          {announcement && announcement.at >= now && announcement.at <= end && (
            <div
              className="absolute -top-1 h-3.5 border-l-2 border-dashed border-warn-amber"
              style={{ left: point(announcement.at) + "%" }}
            />
          )}
        </div>
      )}
      {until ? (
        !recheckShown && (
          <p className="font-medium">
            {item.lane.kind === "on-pace" ? "Recheck" : "Limit in " + timeLeft(until - now)}
            {" · "}
            <DateAt at={until} />
          </p>
        )
      ) : outside ? (
        <p className={brief}>Outside this work mix</p>
      ) : !source?.availableRate &&
        !item.entry.message &&
        item.lane.state !== "held" &&
        item.lane.state !== "empty" ? (
        <p className={brief}>{item.entry.pending ? "Checking" : "No time estimate"}</p>
      ) : null}
      {weekly?.current && <p className={brief}>{rateLabel(weekly.current.value)} this week</p>}
      {weekly?.applied && <p>{weekly.applied}</p>}
      {item.entry.reset && !item.entry.reset.compared && (
        <CodexResetSummary view={item.entry.reset.view} now={now} />
      )}
      {projection && (
        <p className={brief}>
          If reset, work could continue until <DateAt at={projection.after.endAt} />.
        </p>
      )}
    </div>
  );
}

function SourceRow(props: RowProps) {
  const { item, source, read, now } = props;
  const { entry, lane, name, label } = item;
  const week = windowOf(item, WEEK);
  const observed = entry.rows.flatMap((r) =>
    r.observedAt && r.observedAt <= now && !issueOf(r, now) ? [r.observedAt] : []
  );
  const at = observed.length ? Math.min(...observed) : null;
  const ag = entry.route === "gemini" || entry.route === "other";
  const limit = lane.state === "low" || lane.state === "empty";
  const reserve = entry.route === "claude" ? reserveFor(week, read, now) : null;
  return (
    <tr
      aria-label={label}
      className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-2 border-b py-3 align-top text-sm md:table-row"
    >
      <th scope="row" className="col-span-2 text-left font-normal md:py-4 md:pr-4">
        <div className="flex flex-wrap items-baseline gap-x-1.5">
          <span className="font-semibold">{name}</span>
          {ag && <span className={brief}>Antigravity</span>}
        </div>
        {limit && (
          <span className="font-medium text-warn-amber">{limitStatus(lane, entry.rows, now)}</span>
        )}
        {lane.state === "held" && <span className="font-medium text-warn-amber">Work paused</span>}
        {entry.mark}
        {at && (
          <p className={brief}>
            Read <DateAt at={at} />
            {now - at >= 60_000 && (
              <>
                {" "}
                · <span className="whitespace-nowrap">{ageOf(now - at)}</span>
              </>
            )}
          </p>
        )}
      </th>
      {[WEEK, FIVE_HOURS].map((duration) => (
        <td key={duration} className="min-w-0 md:py-4 md:pr-6">
          <WindowAmount item={item} read={read} now={now} duration={duration} />
        </td>
      ))}
      <td className="col-span-2 min-w-0 space-y-1 md:py-4">
        {source?.availableRate && <p>{fmt(source.availableRate.value)} jobs/h available</p>}
        <TimeStrip {...props} />
        {reserve}
        <div className={brief}>
          {entry.message}
          {entry.details}
        </div>
      </td>
    </tr>
  );
}

function PresentLimits({ items, now }: Pick<Props, "items" | "now">) {
  const present = items.filter((i) => i.lane.state === "empty" || i.lane.state === "held");
  if (!present.length) return null;
  return (
    <p className="mt-1 text-sm text-warn-amber">
      {present
        .map((i) => {
          if (i.lane.state === "held") return i.name + " is paused.";
          const label = limitStatus(i.lane, i.entry.rows, now).replace(" reached", "");
          return i.name + " is already at its " + label[0]?.toLowerCase() + label.slice(1) + ".";
        })
        .join(" ")}
    </p>
  );
}

// Retain only the scale while the ordinary horizon is unchanged. An expired
// forecast must not make the remaining work look larger or supply any bars.
function useTimeScale(ordinary: number, conditional: number) {
  const end = Math.max(ordinary, Math.ceil(conditional / hour) * hour);
  const [scale, setScale] = useState({ ordinary, end });
  if (scale.ordinary !== ordinary || end > scale.end) {
    setScale({ ordinary, end });
    return end;
  }
  return ordinary ? scale.end : end;
}

export function ConductorExecutive({ items, now, read, fleet, advice, caution }: Props) {
  const active = fleet && projectedInterval(fleet, now);
  const { steps, intervals } = coverageAt(items, now);
  const claude = items.find((i) => i.entry.route === "claude");
  const week = claude && windowOf(claude, WEEK);
  const left =
    week && !issueOf(week, now) && week.left !== null && !isAged(week, now)
      ? "Claude has " + percent(week.left) + " of its week left"
      : null;
  const title =
    left || (items.some((i) => i.entry.pending) ? "Checking capacity" : "No measured duration yet");
  const end = useTimeScale(
    Math.max(0, ...intervals.map((i) => i.to)),
    Math.max(0, ...items.map((i) => i.entry.projection?.after.endAt ?? 0))
  );
  return (
    <>
      {fleet && active ? (
        <ConductorFleetPace data={fleet} active={active} now={now} />
      ) : (
        <header className="space-y-1">
          <CoverageHeading steps={steps} total={items.length} fallback={title} now={now} />
          <p className="text-sm">
            {left && steps.length > 0 && claude?.lane.until == null && left + ". "}
            Combined duration unknown. Each estimate uses that provider’s own pace.
          </p>
        </header>
      )}
      <PresentLimits items={items} now={now} />
      {(advice || caution) && (
        <p className="mt-1 text-sm text-muted-foreground">
          {caution && <span className="text-warn-amber">{caution} </span>}
          {advice}
        </p>
      )}
      <table
        aria-label="Provider capacity"
        className="mt-4 block w-full table-fixed border-t text-left [overflow-wrap:anywhere] md:table"
      >
        <thead className="sr-only border-b text-xs text-muted-foreground md:not-sr-only">
          <tr>
            <th scope="col" className="w-[22%] py-2 font-medium">
              Provider
            </th>
            <th scope="col" className="w-[19%] py-2 font-medium">
              Week left
            </th>
            <th scope="col" className="w-[19%] py-2 font-medium">
              5h left
            </th>
            <th scope="col" className="py-2 font-medium">
              {end > now ? (
                <span className="flex justify-between gap-1">
                  <span>Now</span>
                  <DateAt at={end} />
                </span>
              ) : (
                "Outlook"
              )}
            </th>
          </tr>
        </thead>
        <tbody className="block md:table-row-group">
          {items.map((item) => (
            <SourceRow
              key={item.entry.route}
              item={item}
              read={read}
              now={now}
              end={end}
              outside={!!active && !active.sources.some((s) => s.route === item.entry.route)}
              source={active?.sources.find((s) => s.route === item.entry.route)}
              until={intervals.find((i) => i.item === item)?.to}
            />
          ))}
        </tbody>
      </table>
      {end > now && (
        <p className={"mt-2 " + brief}>
          Bars show time at each provider’s own pace. The scale ends <DateAt at={end} />. A tick
          marks a renewal to recheck.
        </p>
      )}
    </>
  );
}
