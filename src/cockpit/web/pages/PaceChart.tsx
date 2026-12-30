import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { ArrowDownToLine, Flag, Gauge, Milestone, RefreshCcw, Target, Timer } from "lucide-react";
import { WEEK, localDateTime } from "../lib/conductor-allowance";
import {
  rateLabel,
  stamp,
  splitObservations,
  type Moment,
  type Series,
} from "../lib/conductor-series";
import { cn } from "../lib/utils";

const DAY = 86_400_000;
const digits = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const muted = "text-muted-foreground";
const line = { fill: "none", vectorEffect: "non-scaling-stroke", strokeWidth: 2 } as const;
const icons = {
  target: Target,
  advice: Gauge,
  plan: Milestone,
  budget: Target,
  instruction: Milestone,
  renewal: RefreshCcw,
  refill: ArrowDownToLine,
  announcement: Flag,
  estimate: Timer,
};
// Identical labels can describe different orders issued together. Use exact
// receipt values because the visible timestamps are rounded to minutes.
const identity = (event: Moment) =>
  JSON.stringify([
    event.at,
    event.kind,
    event.title,
    event.source,
    event.instruction ?? event.detail,
  ]);
const unique = (events: Moment[]) =>
  [...new Map(events.map((event) => [identity(event), event])).values()].sort(
    (a, b) => a.at - b.at
  );
const kindLabel = (duration: number) => (duration === WEEK ? "week" : "5h allowance");

type View = { series: Series; name: string; key: string };
type Scale = { now: number; span: number; x: (at: number) => number };

function Observations({
  series,
  scale,
  balance,
  children,
}: {
  children: ReactNode;
  series: Series;
  scale: Scale;
  balance: boolean;
}) {
  const { now, span, x } = scale;
  const rates = series.rates.filter((r) => r.to >= now - span);
  const points = series.balances.filter((p) => p.at >= now - span);
  const targets = series.targets.filter((r) => r.to >= now - span && r.from <= now);
  const max = balance
    ? 100
    : Math.max(1, ...[...rates, ...targets].map((r) => r.value), series.target ?? 0);
  const y = (value: number) => 98 - (value / max) * 94;
  const projection = series.projection;
  const measured = balance ? points.length : rates.length;
  const below = !balance && targets.length > 0;
  const notice = !measured && (
    <p className={below ? "mt-1" : "absolute inset-y-0 left-1 flex w-[43%] items-center"}>
      No {balance ? "earlier balances" : "pace history"} in this range
    </p>
  );
  const plot = (
    <div className="relative h-28">
      <div className="absolute inset-y-0 left-1/2 right-0 bg-foreground/[0.025]" />
      <div className="absolute inset-y-0 left-1/2 border-l border-foreground/40" />
      <svg
        aria-hidden
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        className="absolute inset-0 size-full overflow-hidden"
      >
        {[4, 51, 98].map((t) => (
          <path
            key={t}
            d={"M0 " + t + " H100"}
            {...line}
            strokeWidth={1}
            stroke="currentColor"
            opacity=".1"
          />
        ))}
        {balance ? (
          <>
            {splitObservations(points).map((run, i) => (
              <polyline
                key={i}
                data-observations=""
                points={run.map((p) => x(p.at) + "," + y(p.left)).join(" ")}
                {...line}
                className="stroke-primary"
              />
            ))}
            {projection && (
              <path
                {...line}
                className="stroke-warn-amber"
                strokeDasharray="4 3"
                d={
                  "M" +
                  x(projection.from) +
                  " " +
                  y(projection.left) +
                  " L" +
                  x(projection.to) +
                  " " +
                  y(0)
                }
              />
            )}
          </>
        ) : (
          <>
            {rates.map((r, i) => (
              <path
                key={i}
                data-rate=""
                d={"M" + x(r.from) + " " + y(r.value) + " H" + x(r.to)}
                {...line}
                strokeWidth={3}
                className="stroke-primary"
              />
            ))}
            {targets.map((r, i) => (
              <path
                key={i}
                data-target=""
                d={"M" + x(r.from) + " " + y(r.value) + " H" + x(r.to)}
                {...line}
                strokeDasharray="4 3"
                className="stroke-foreground/75"
              />
            ))}
          </>
        )}
      </svg>
      {balance &&
        points.map((p, i) => (
          <span
            aria-hidden
            key={i}
            className="absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary"
            style={{ left: x(p.at) + "%", top: y(p.left) + "%" }}
          />
        ))}
      <span className="absolute -left-1 top-0 -translate-x-full">
        {digits.format(max)}
        {balance ? "%" : ""}
      </span>
      <span className="absolute -left-1 bottom-0 -translate-x-full">0</span>
      {!below && notice}
    </div>
  );
  // Event stems reach up exactly one plot height from the marker strip.
  return (
    <>
      {plot}
      {children}
      {below && notice}
    </>
  );
}

// Marker stems are at exact times. Group nearby hits for touch without nudging
// their timestamps, keeping separate keyboard-accessible choices in the list.
function Markers({
  events,
  scale,
  selected,
  select,
}: {
  events: Moment[];
  scale: Scale;
  selected?: Moment;
  select: (value: Moment) => void;
}) {
  const { x } = scale;
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(210);
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) setWidth(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const groups: { center: number; group: Moment[] }[] = [];
  for (const event of events) {
    const at = x(event.at);
    if (at < 0 || at > 100) continue;
    const center = Math.min(width - 18, Math.max(18, (width * at) / 100));
    const prior = groups.at(-1);
    if (prior && center - prior.center < 40) prior.group.push(event);
    else groups.push({ center, group: [event] });
  }
  return (
    <div ref={ref} className="relative h-10">
      {groups.map(({ center, group }) => {
        const active = selected ? group.findIndex((e) => identity(e) === identity(selected)) : -1;
        const next = group[(active + 1) % group.length]!;
        const shown = active < 0 ? next : group[active]!;
        const Icon = icons[shown.kind];

        return (
          <div key={identity(group[0]!)}>
            {group.map((e) => (
              <span
                key={identity(e)}
                aria-hidden
                className={cn(
                  "absolute bottom-full h-28 border-l border-dotted",
                  selected === e ? "border-primary" : "border-muted-foreground/50"
                )}
                style={{ left: x(e.at) + "%" }}
              />
            ))}
            <button
              type="button"
              aria-label={
                "Explore " +
                group.length +
                (group.length === 1 ? " event" : " events") +
                " near " +
                stamp(group[0]!.at)
              }
              title={group.map((e) => e.title).join(" · ")}
              aria-pressed={active >= 0}
              className={cn(
                "absolute top-0 inline-flex h-10 min-w-9 -translate-x-1/2 items-center justify-center gap-0.5 rounded-md hover:bg-foreground/5 focus-visible:outline-primary",
                active >= 0 ? "bg-primary/10 text-primary" : "text-foreground"
              )}
              style={{ left: center + "px" }}
              onClick={() => select(next)}
            >
              <Icon size={15} aria-hidden />
              {group.length > 1 && <span>{group.length}</span>}
            </button>
          </div>
        );
      })}
    </div>
  );
}

function EventDetails({
  events,
  selected,
  select,
}: {
  events: Moment[];
  selected: Moment;
  select: (e: Moment) => void;
}) {
  const same = events.filter((event) => event.at === selected.at);
  return (
    <div className="mt-2 rounded-md bg-foreground/[0.035] px-3 py-2">
      <section aria-label="Event details" aria-live="polite">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
          <strong className="text-sm font-medium text-foreground">{selected.title}</strong>
          <time dateTime={new Date(selected.at).toISOString()}>{stamp(selected.at)}</time>
        </div>
        <p className="mt-0.5 leading-5">
          {selected.detail}
          {selected.source && (
            <>
              {" "}
              <a
                href={selected.source}
                className="underline underline-offset-2 hover:text-foreground"
                target="_blank"
                rel="noopener noreferrer"
              >
                {selected.source.startsWith("https://x.com/") ? "Read announcement" : "Source"}
              </a>
            </>
          )}
        </p>
        {same.length > 1 && (
          <span>
            {same.indexOf(selected) + 1} of {same.length} at this time
          </span>
        )}
      </section>
      <details>
        <summary className="mt-1 cursor-pointer py-1 font-medium hover:text-foreground">
          All changes ({events.length})
        </summary>
        <div className="max-h-52 overflow-auto">
          {events.map((event) => (
            <button
              key={identity(event)}
              type="button"
              aria-pressed={selected === event}
              className={cn(
                "flex min-h-10 w-full flex-wrap items-center justify-between gap-x-2 text-left hover:text-foreground",
                selected === event && "text-primary"
              )}
              onClick={() => select(event)}
            >
              <span>
                {event.title}
                {event.instruction && (
                  <span className="ml-2 text-xs text-muted-foreground">
                    {event.instruction.minutes != null && (
                      <>{event.instruction.minutes} min/hour · </>
                    )}
                    {event.instruction.ended ? "Ended " : "Until "}
                    {stamp(event.instruction.ended ?? event.instruction.until)}
                  </span>
                )}
              </span>
              <span>{stamp(event.at)}</span>
            </button>
          ))}
        </div>
      </details>
    </div>
  );
}

function plotLabel(row: View, balance: boolean) {
  return (
    row.name +
    " " +
    (row.series.duration === WEEK ? "weekly " : "5h ") +
    (balance ? "balance" : "pace")
  );
}

export type Inspect = { key: string } & (
  | { kind: "announcement" | "renewal"; at: number }
  | { kind: "chart"; event?: string }
);
export function PaceChart({
  views,
  now,
  days,
  inspect,
  onSelect,
}: {
  views: View[];
  now: number;
  days: number;
  inspect?: Inspect;
  onSelect: (pick: Inspect) => void;
}) {
  const [mode, setMode] = useState<"balance" | "pace">();
  const label = useId();
  const detail = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!inspect || inspect.kind === "chart") return;
    detail.current?.focus({ preventScroll: true });
    detail.current?.scrollIntoView?.({ block: "nearest" });
  }, [inspect]);
  const active =
    views.find((v) => v.key === inspect?.key) ??
    views.find((v) => v.series.rates.length) ??
    views.find((v) => v.series.balances.length) ??
    views[0];
  if (!active) return null;
  const { name, series } = active;
  const balance = mode ? mode === "balance" : !series.rates.length && series.balances.length > 0;
  const span = days * DAY;
  const scale = { now, span, x: (at: number) => 50 + ((at - now) * 50) / span };
  const events = unique(series.events);
  const selected =
    events.find((e) =>
      inspect?.kind === "chart"
        ? identity(e) === inspect.event
        : inspect?.kind === e.kind && inspect.at === e.at
    ) ??
    events.filter((e) => e.at <= now).at(-1) ??
    events[0];
  const pick = (e: Moment) => onSelect({ key: active.key, kind: "chart", event: identity(e) });
  const rate = series.current;
  const accessibility = balance
    ? "Percent left in the " + name + " " + kindLabel(series.duration)
    : "Points of the " + name + " " + kindLabel(series.duration) + " per hour";
  const ranges = [stamp(now - span), stamp(now + span)];
  return (
    <section
      ref={detail}
      tabIndex={-1}
      aria-label="Pace and decisions"
      className="border-t py-3 text-xs text-muted-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">Pace and decisions</h2>
        <div className="flex gap-1 rounded-lg border p-0.5">
          {(["Pace", "Balance"] as const).map((text) => (
            <button
              type="button"
              key={text}
              aria-pressed={balance === (text === "Balance")}
              onClick={() => setMode(text === "Pace" ? "pace" : "balance")}
              className={cn(
                "min-h-8 rounded-md px-2.5 hover:text-foreground",
                balance === (text === "Balance") && "bg-foreground/10 text-foreground"
              )}
            >
              {text}
            </button>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-1.5">
        <label className="inline-flex max-w-full items-center text-foreground">
          <span className="sr-only">Allowance history</span>
          <select
            className="min-h-9 max-w-full rounded-md border bg-card px-1.5 text-sm"
            value={active.key}
            onChange={(e) => {
              onSelect({ key: e.target.value, kind: "chart" });
              setMode(undefined);
            }}
          >
            {views.map((v) => (
              <option key={v.key} value={v.key}>
                {v.name} · {v.series.duration === WEEK ? "Week" : "5h"}
              </option>
            ))}
          </select>
        </label>
        {!balance && rate && (
          <span className="inline-flex flex-wrap items-baseline gap-x-2">
            <strong className="text-base font-semibold text-primary">
              {rateLabel(rate.value)}
            </strong>
            <span>
              {stamp(rate.from)} – {stamp(rate.to)}
            </span>
          </span>
        )}
      </div>
      <div id={label}>
        {accessibility}
        {series.period && " · " + series.period}
      </div>
      <div
        role="group"
        aria-label={plotLabel(active, balance)}
        aria-describedby={label}
        className="mb-1 ml-10 mr-2 mt-3 tabular-nums"
      >
        <div className="mb-1 grid grid-cols-[1fr_auto_1fr] items-end gap-1">
          <span>{ranges[0]}</span>
          <span className="text-foreground">Now</span>
          <span className="text-right">{ranges[1]}</span>
        </div>
        <Observations series={series} scale={scale} balance={balance}>
          {!!events.length && (
            <Markers events={events} scale={scale} selected={selected} select={pick} />
          )}
        </Observations>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span className="inline-flex items-center gap-1">
          <span className="w-3 border-t-2 border-primary" />
          {balance ? "Observed" : "Measured"}
        </span>
        {!balance && series.targets.length > 0 && (
          <span className="inline-flex items-center gap-1">
            <span className="w-3 border-t-2 border-dashed" />
            Target
          </span>
        )}
        {balance && series.projection && (
          <span className="inline-flex items-center gap-1">
            <span className="w-3 border-t-2 border-dashed border-warn-amber" />
            At this pace
          </span>
        )}
        {series.truncated && <span>Partial history</span>}
      </div>
      {selected && <EventDetails events={events} selected={selected} select={pick} />}
      <details className={cn("mt-1", muted)}>
        <summary className="cursor-pointer py-1 hover:text-foreground">Measurements</summary>
        <div className="max-h-44 overflow-auto leading-6 tabular-nums">
          {balance
            ? series.balances
                .filter((p) => p.at >= now - span)
                .map((p, i) => (
                  <p key={i}>
                    {stamp(p.at)} · {digits.format(p.left)}% left
                  </p>
                ))
            : series.rates
                .filter((r) => r.to >= now - span)
                .map((r, i) => (
                  <p key={i}>
                    {localDateTime.format(r.from)} – {stamp(r.to)} · {digits.format(r.value)} points
                    per hour
                  </p>
                ))}
        </div>
      </details>
    </section>
  );
}
