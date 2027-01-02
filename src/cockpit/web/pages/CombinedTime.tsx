import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { FIVE_HOURS, WEEK, localDateTime, localTime, timeLeft } from "../lib/conductor-allowance";
import { cn } from "../lib/utils";
import type { ComparisonLane } from "./WorkTimeline";

const day = 86_400_000;
const list = new Intl.ListFormat("en", { type: "conjunction" });
const names = (items: ComparisonLane[]) => list.format(items.map((i) => i.name));
const label = (at: number, now: number) => (at - now >= day ? localDateTime : localTime).format(at);

type Interval = { item: ComparisonLane; from: number; to: number };

// Each step counts allowances that can sustain their own measured use. When a limit
// renews we need a new reading. We cannot assign the workload to a different service.
function timeline(intervals: Interval[], now: number) {
  const boundaries = [...new Set(intervals.flatMap(({ from, to }) => [from, to]))]
    .filter((at) => at > now)
    .sort((a, b) => a - b);
  return boundaries.map((to, index) => {
    const from = boundaries[index - 1] ?? now;
    const active = intervals.filter((i) => i.from <= from && i.to > from);
    return { from, to, items: active.map((i) => i.item) };
  });
}

type Steps = ReturnType<typeof timeline>;

function StepChart({
  steps,
  now,
  days,
  total,
  conditional = false,
}: {
  steps: Steps;
  now: number;
  days: number;
  total: number;
  conditional?: boolean;
}) {
  const span = days * day;
  const x = (at: number) => Math.min(100, (100 * (at - now)) / span);
  const y = (count: number) => 98 - (count * 90) / total;
  const visible = steps.filter((p) => p.from < now + span);
  const line = visible
    .map(
      ({ from, to, items }, i) =>
        (i === 0 ? "M" : "L") + x(from) + " " + y(items.length) + " H" + x(to)
    )
    .join(" ");
  const end = visible.at(-1);
  if (!end) return null;
  return (
    <div aria-hidden className="relative mx-1.5 h-12">
      <svg
        className="absolute inset-0 size-full text-primary"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
      >
        <path d={line + " V100 H0 Z"} fill="currentColor" opacity="0.12" />
        <path
          d={line}
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeDasharray={conditional ? "4 3" : undefined}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      {visible.map((part) => (
        <span key={part.from}>
          {part.to <= now + span && (
            <span
              className="absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary"
              style={{ left: x(part.to) + "%", top: y(part.items.length) + "%" }}
            />
          )}
          {x(part.to) - x(part.from) >= 15 && (
            <span
              className="absolute -translate-x-1/2 text-xs font-semibold"
              style={{
                left: (x(part.from) + x(part.to)) / 2 + "%",
                top:
                  (y(part.items.length) > 50
                    ? y(part.items.length) - 37
                    : y(part.items.length) + 3) + "%",
              }}
            >
              {part.items.length}
            </span>
          )}
        </span>
      ))}
    </div>
  );
}

function intervalLabel(from: number, to: number, now: number) {
  const start = label(from, now);
  const end = label(to, now);
  // Even a millisecond can straddle two different minute labels.
  return to - from < 60_000 || start === end
    ? `${start} · ${timeLeft(to - from)}`
    : `${start} – ${end}`;
}

function ResetComparison({
  intervals,
  items,
  now,
  days,
  grid,
}: {
  intervals: Interval[];
  items: ComparisonLane[];
  now: number;
  days: number;
  grid: string;
}) {
  const codex = items.find((item) => item.entry.route === "codex");
  const forecast = codex?.entry.projection;
  if (!codex || !forecast) return null;
  const { before, after, deadline, basis } = forecast;
  const others = intervals.filter((i) => i.item !== codex);
  const byDeadline = codex.entry.announcement?.bound === "by";
  const gap = deadline - (before?.endAt ?? now);
  const updated = [...others, { item: codex, from: gap ? deadline : now, to: after.endAt }];
  if (gap && before) updated.push({ item: codex, from: now, to: before.endAt });
  const steps = timeline(updated, now);
  const first = steps[0];
  if (!first) return null;
  const same = others.filter((i) => i.to === first.to && i.to < (codex.lane.until ?? now));
  const length = timeLeft(first.to - now);
  const title = gap
    ? `${byDeadline ? "Possible " : ""}${timeLeft(gap)} gap on Codex`
    : length + (first.items.length > 1 ? " together" : " on Codex");
  const rate = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
  const reason =
    after.durationMinutes === 300 && after.endCause === "reassess"
      ? "5h renewal"
      : after.endCause === "reassess"
        ? "Check again"
        : "Runs out";
  return (
    <section aria-label="If Codex resets" className="border-b border-dashed pb-2 text-xs">
      <div className={cn(grid, "py-1")}>
        <div className="lg:col-span-2">
          <span className="font-medium text-primary">If Codex resets</span>
          <strong className="block text-sm leading-tight">{title}</strong>
        </div>
        <StepChart steps={steps} now={now} days={days} total={items.length} conditional />
        <div className="text-right sm:text-left">
          <span className="block font-medium">
            {gap
              ? timeLeft(after.endAt - deadline) + " after"
              : "Codex for " + timeLeft(after.endAt - now)}
          </span>
          <span className="text-muted-foreground">
            {reason} · {label(after.endAt, now)}
          </span>
        </div>
      </div>
      {same.length === 1 && same[0]?.item.lane.kind === "runs-out" && (
        <span>{same[0].item.name} still runs out first. </span>
      )}
      <span className="text-muted-foreground">
        Assumes one full week replaces the current week at {label(deadline, now)}. Same pace, no
        other refill.{byDeadline && " Codex could reset earlier."}
      </span>
      <details className="mt-1 text-muted-foreground">
        <summary className="cursor-pointer py-1 hover:text-foreground">
          How the estimate works
        </summary>
        <p>
          Measured {rate.format(forecast.rate)} points of the Codex week per hour (
          {rate.format(basis.lowPointsPerHour)}–{rate.format(basis.highPointsPerHour)}) from{" "}
          {label(basis.measuredFrom, now)} to {label(basis.observedAt, now)}. The account hasn’t
          confirmed the reset.
        </p>
        {steps.map(({ from, to, items: active }) => (
          <p key={from}>
            {intervalLabel(from, to, now)} ·{" "}
            {active.length ? names(active) : "No measured coverage"}
          </p>
        ))}
      </details>
    </section>
  );
}

// Both the first line and the graph use the same unmodified path. An announced
// refill can extend only the separately labelled scenario.
export function coverageAt(items: ComparisonLane[], now: number) {
  const intervals = items.flatMap((item) => {
    const { state, kind, until } = item.lane;
    if (state !== "available" && state !== "low") return [];
    if (until === null || until <= now || (kind !== "runs-out" && kind !== "on-pace")) return [];
    return [{ item, from: now, to: until }];
  });
  return { intervals, steps: timeline(intervals, now) };
}

function firstChange(changes: ComparisonLane[]): string {
  const first = changes[0];
  if (!first) return "";
  const { kind, durationMinutes } = first.lane;
  if (changes.some(({ lane }) => lane.kind !== kind || lane.durationMinutes !== durationMinutes)) {
    return list.format(changes.map((item) => firstChange([item])));
  }
  const period =
    durationMinutes === WEEK ? "weekly " : durationMinutes === FIVE_HOURS ? "5-hour " : "";
  const group = names(changes);
  const plural = changes.length > 1 || first.lane.route === "other";
  if (kind === "on-pace") {
    return plural ? `The ${period}limits for ${group} renew` : `The ${group} ${period}limit renews`;
  }
  return plural ? `${group} reach their ${period}limits` : `${group} reaches its ${period}limit`;
}

export function CoverageHeading({
  steps,
  total,
  fallback,
  now,
  short = false,
}: {
  /** The duration alone. The rows below draw what ends it and when. */
  short?: boolean;
  steps: Steps;
  total: number;
  fallback: string;
  now: number;
}) {
  const [first, second] = steps;
  const heading = "text-balance text-2xl font-semibold leading-tight tracking-tight sm:text-3xl";
  if (!first) {
    return (
      <>
        <h1 className={heading}>{fallback}</h1>
        <p className="mt-1 text-sm text-muted-foreground">Time at this pace is unknown.</p>
      </>
    );
  }
  const changes = first.items.filter(({ lane }) => lane.until === first.to);
  const renewal = changes.some(({ lane }) => lane.kind === "on-pace");
  const measured = first.items.length;
  const title =
    timeLeft(first.to - now) + (measured > 1 ? " together" : " on " + names(first.items));
  if (short) return <h1 className={heading}>{title}</h1>;
  return (
    <>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h1 className={heading}>
          <span>{title}</span> at this pace
        </h1>
        <span className="text-xs text-muted-foreground">
          {measured} of {total} {total === 1 ? "allowance" : "allowances"} measured
        </span>
      </div>
      <p className="mt-1 text-sm leading-5">
        {firstChange(changes)}{" "}
        <time className="font-medium tabular-nums" dateTime={new Date(first.to).toISOString()}>
          {label(first.to, now)}
        </time>
        .{renewal && " A new reading is needed then."}{" "}
        {second && (
          <span>
            {names(second.items)} {renewal ? "could" : "can"} continue for{" "}
            {timeLeft(second.to - second.from)} more{renewal && " if the new reading supports it"}.
          </span>
        )}
      </p>
    </>
  );
}

export function CombinedTime({
  coverage,
  items,
  days,
  now,
  grid,
}: {
  items: ComparisonLane[];
  days: number;
  now: number;
  grid: string;
  coverage: ReturnType<typeof coverageAt>;
}) {
  const [show, setShow] = useState(false);
  const id = useId();
  const { intervals, steps } = coverage;
  const first = steps[0];
  const scenario = (
    <ResetComparison intervals={intervals} items={items} now={now} days={days} grid={grid} />
  );
  if (!first) return scenario;
  const unknown = items.filter(
    ({ lane }) =>
      (lane.state === "available" || lane.state === "unknown" || lane.state === "low") &&
      lane.until === null
  );
  return (
    <>
      <section aria-label="Time at current pace" className="border-b pb-2">
        <button
          type="button"
          className={cn(
            grid,
            "w-full rounded-sm py-1 text-left hover:bg-foreground/[0.04] focus-visible:outline-primary"
          )}
          aria-label="Capacity changes"
          aria-expanded={show}
          aria-controls={id}
          onClick={() => setShow(!show)}
        >
          <span className="text-xs font-medium leading-4 lg:col-span-2">Allowances over time</span>
          <StepChart steps={steps} days={days} now={now} total={items.length} />
          <span className="flex items-center justify-end gap-1 text-xs sm:justify-start">
            Details
            <ChevronDown size={14} aria-hidden className={cn("shrink-0", show && "rotate-180")} />
          </span>
        </button>
        <div hidden={!show} id={id} className="py-2 text-sm">
          <p className="mb-2 text-xs text-muted-foreground">
            Each step counts allowances at their own recent pace. A renewal needs a new reading.
          </p>
          {steps.map(({ from, to, items: active }, i) => (
            <div key={from} className="flex flex-wrap justify-between gap-x-4 py-1">
              <span>
                {names(active)}
                {i
                  ? intervals.some(({ item, to: at }) => at <= from && item.lane.kind === "on-pace")
                    ? " could continue"
                    : active.length === 1
                      ? " continues"
                      : " continue"
                  : ""}{" "}
                for {timeLeft(to - from)}
              </span>
              <span className="tabular-nums text-muted-foreground">Until {label(to, now)}</span>
            </div>
          ))}
          {!!unknown.length && (
            <p className="mt-1 text-xs text-muted-foreground">No estimate for {names(unknown)}.</p>
          )}
        </div>
      </section>
      {scenario}
    </>
  );
}
