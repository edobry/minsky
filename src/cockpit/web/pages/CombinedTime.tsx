import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { localDateTime, localTime, timeLeft } from "../lib/conductor-allowance";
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
  const gap = deadline - (before?.endAt ?? now);
  const updated = [...others, { item: codex, from: gap ? deadline : now, to: after.endAt }];
  if (gap && before) updated.push({ item: codex, from: now, to: before.endAt });
  const steps = timeline(updated, now);
  const first = steps[0];
  if (!first) return null;
  const same = others.filter((i) => i.to === first.to && i.to < (codex.lane.until ?? now));
  const length = timeLeft(first.to - now);
  const title = gap
    ? timeLeft(gap) + " gap on Codex"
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
        other refill.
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
            {label(from, now)} – {label(to, now)} ·{" "}
            {active.length ? names(active) : "No measured coverage"}
          </p>
        ))}
      </details>
    </section>
  );
}

export function CombinedTime({
  items,
  days,
  now,
  grid,
}: {
  items: ComparisonLane[];
  days: number;
  now: number;
  grid: string;
}) {
  const [show, setShow] = useState(false);
  const id = useId();
  const intervals = items.flatMap((item) => {
    const { state, kind, until } = item.lane;
    if (state !== "available" && state !== "low") return [];
    if (until === null || until <= now || (kind !== "runs-out" && kind !== "on-pace")) return [];
    return [{ item, from: now, to: until }];
  });
  const steps = timeline(intervals, now);
  const first = steps[0];
  const scenario = (
    <ResetComparison intervals={intervals} items={items} now={now} days={days} grid={grid} />
  );
  if (!first) return scenario;
  const measured = first.items.length;
  const next = first.items.filter((s) => s.lane.until === first.to);
  const unknown = items.filter(
    ({ lane }) =>
      (lane.state === "available" || lane.state === "unknown" || lane.state === "low") &&
      lane.until === null
  );
  const actions = next.map(
    ({ name, lane }) => name + (lane.kind === "runs-out" ? " runs out" : " renews")
  );
  const title =
    timeLeft(first.to - now) + (measured > 1 ? " together" : " on " + names(first.items));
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
          <span className="lg:col-span-2">
            <strong className="block text-base font-semibold leading-tight tracking-tight sm:text-xl">
              {title}
            </strong>
            <span className="block text-xs text-muted-foreground">
              {measured} of {items.length} allowances measured
            </span>
          </span>
          <StepChart steps={steps} days={days} now={now} total={items.length} />
          <span className="flex min-w-0 items-center justify-end gap-1 text-right text-xs sm:justify-between sm:text-left">
            <span>
              <span className="block font-medium">
                {list.format(actions)}
                {steps.length > 1 ? " first" : ""}
              </span>
              <time
                className="tabular-nums text-muted-foreground"
                dateTime={new Date(first.to).toISOString()}
              >
                {label(first.to, now)}
              </time>
            </span>
            <ChevronDown
              size={14}
              aria-hidden
              className={cn("hidden shrink-0 sm:block", show && "rotate-180")}
            />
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
                {i ? (active.length === 1 ? " continues" : " continue") : ""} for{" "}
                {timeLeft(to - from)}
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
