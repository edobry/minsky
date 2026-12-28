import { useId, useState } from "react";
import { ChevronDown, FlagTriangleRight, X } from "lucide-react";
import {
  FIVE_HOURS,
  WEEK,
  issueOf,
  clockOptions,
  localDateTime,
  localTime,
  timeLeft,
} from "../lib/conductor-allowance";
import { isAged } from "../lib/conductor";
import { cn } from "../lib/utils";
import type { ComparisonLane } from "./WorkTimeline";

const HOUR = 3600000;
const DAY = 24 * HOUR;
const withYear = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  ...clockOptions,
});

// Off-scale events can be weeks apart and still share a weekday and time.
// Keep their labels stable when switching between the day and week views.
function eventTime(at: number, now: number) {
  if (new Date(at).getFullYear() !== new Date(now).getFullYear()) return withYear.format(at);
  return (at - now >= DAY ? localDateTime : localTime).format(at);
}
const week = "7 days";
const day = "24 hours";
const muted = "text-muted-foreground";
const heading = "Forecast across providers";
const track =
  "grid grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-x-2 sm:grid-cols-[8rem_minmax(0,1fr)] lg:grid-cols-[9rem_minmax(0,1fr)_15rem] xl:grid-cols-[minmax(0,1fr)_8.5rem] lg:gap-x-4";

const announcement = "announcement";
type EventKind = "week" | "5h" | "out" | typeof announcement;
type Mark = { at: number; kind: EventKind };
const marker = {
  week: "size-2 rotate-45 border-2 border-primary bg-card",
  "5h": "size-2.5 rounded-full border-2 border-foreground bg-card",
  out: "size-4 rounded-full text-warn-amber bg-card",
  [announcement]: "size-3.5 text-primary",
};

function SymbolMark({ kind }: { kind: EventKind }) {
  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0 items-center justify-center", marker[kind])}
    >
      {kind === "out" && <X size={16} strokeWidth={3} />}
      {kind === announcement && <FlagTriangleRight size={14} fill="currentColor" />}
    </span>
  );
}

function Guideline({ ticks }: { ticks: number }) {
  return (
    <div className="absolute inset-0 flex justify-between" aria-hidden>
      {Array.from({ length: ticks + 1 }, (_, i) => (
        <div key={i} className="h-full border-l border-foreground/10" />
      ))}
    </div>
  );
}

function Axis({ days }: { days: number }) {
  const ticks = days === 1 ? 4 : 7;
  return (
    <div
      className={cn(
        track,
        "text-xs tabular-nums xl:col-start-2 xl:row-start-3 xl:mr-5 xl:self-end xl:border-b",
        muted
      )}
      aria-hidden
    >
      <span className="xl:hidden">Local time</span>
      <div className="relative mx-2 h-6">
        {Array.from({ length: ticks + 1 }, (_, i) => (
          <span
            key={i}
            style={{ left: (i * 100) / ticks + "%" }}
            className={cn(
              "absolute whitespace-nowrap",
              i === 0 ? "-translate-x-1" : i === ticks ? "-translate-x-[80%]" : "-translate-x-1/2",
              days === 7 && ![0, 2, 4, 7].includes(i) && "max-sm:hidden",
              days === 1 && i % 2 === 1 && "max-[375px]:hidden"
            )}
          >
            {i === 0 ? "Now" : days === 1 ? "+" + i * 6 + "h" : "+" + i + "d"}
          </span>
        ))}
      </div>
      <span className="hidden lg:inline">Renewals in local time</span>
    </div>
  );
}

function renewalsOf(item: ComparisonLane, now: number) {
  return item.entry.rows
    .flatMap((r): Mark[] => {
      if (
        issueOf(r, now) ||
        isAged(r, now) ||
        r.resetAt == null ||
        r.resetAt <= now ||
        (r.durationMinutes !== WEEK && r.durationMinutes !== FIVE_HOURS)
      )
        return [];
      return [{ at: r.resetAt, kind: r.durationMinutes === WEEK ? "week" : "5h" }];
    })
    .sort((a, b) => a.at - b.at || Number(a.kind === "week") - Number(b.kind === "week"));
}

// Choose a scale that shows both Codex dates, without overriding an explicit range.
function initialDays(items: ComparisonLane[], now: number) {
  const codex = items.find((item) => item.lane.route === "codex");
  const notice = codex?.entry.announcement;
  if (!codex || !notice) return 1;
  const dates = [notice.at, ...renewalsOf(codex, now).map((m) => m.at)];
  return dates.some((at) => at > now + DAY && at <= now + 7 * DAY) ? 7 : 1;
}

// Renewal times describe individual windows. Neither a renewal nor an announcement
// changes the supported interval at the current pace.
function Track({ item, now, days }: { item: ComparisonLane; now: number; days: number }) {
  const { label, name, lane, entry } = item;
  const end = now + days * DAY;
  const position = (at: number) => ((at - now) * 100) / (end - now) + "%";
  const older = entry.rows.some((r) => !issueOf(r, now) && isAged(r, now));
  const renewals = renewalsOf(item, now);
  const notice = entry.announcement;
  const announced = "Announced reset" + (notice?.bound ? " " + notice.bound : " ·");
  const qualifier = notice?.uncertain ? " · Timing unconfirmed" : "";
  const marks: Mark[] = [...renewals];
  if (notice) marks.push({ kind: announcement, at: notice.at });
  const out = lane.kind === "runs-out" ? lane.until : null;
  if (out !== null) marks.push({ at: out, kind: "out" });
  marks.sort((a, b) => a.at - b.at);
  const dates = marks.filter((m) => m.kind !== "out");
  const visible = marks.filter((m) => m.at <= end);
  const ordinary = visible.filter((m) => m.kind !== announcement);
  const empty = older
    ? "Last reading"
    : entry.pending
      ? "Awaiting reading"
      : !entry.rows.length
        ? "No reading"
        : entry.rows.every((r) => issueOf(r, now))
          ? issueOf(entry.rows[0]!, now)
          : "No renewal time";
  const beyond = "Beyond " + (days === 1 ? day : week);
  const labelText = marks.length
    ? marks
        .map((m) => {
          const time = eventTime(m.at, now);
          if (m.kind === announcement) return `${announced} ${time}${qualifier}`;
          return (m.kind === "out" ? "runs out" : m.kind + " renews") + " " + time;
        })
        .join(", ")
    : empty;
  const interval = lane.until;
  const coverage =
    interval !== null && lane.kind === "on-pace"
      ? ", should last until " +
        (lane.durationMinutes === FIVE_HOURS ? "5h" : "weekly") +
        " renewal"
      : "";
  return (
    <li className={cn(track, "min-h-12 text-xs sm:min-h-14 xl:min-w-0")}>
      <span className="font-medium leading-4 max-lg:row-span-2 sm:text-sm xl:hidden">
        {name}
        {interval !== null && (
          <span
            className={cn(
              "mt-1 block text-xs tabular-nums",
              out !== null ? "text-warn-amber" : "text-primary"
            )}
          >
            {timeLeft(interval - now)} {out !== null ? "to empty" : "to renewal"}
          </span>
        )}
      </span>
      <div
        role="img"
        aria-label={
          label +
          " — " +
          (!visible.length && marks.length ? beyond + ". " : "") +
          labelText +
          coverage
        }
        className={cn(
          "relative mx-2 min-w-0 self-stretch lg:h-auto",
          notice ? "h-20 lg:min-h-20" : "h-14 lg:min-h-14"
        )}
      >
        <Guideline ticks={days === 1 ? 4 : 7} />
        {notice && notice.at <= end && (
          <span
            data-announcement=""
            aria-hidden
            className="absolute inset-y-0 w-px bg-primary/60"
            style={{ left: position(notice.at) }}
          >
            <span
              className={cn(
                "absolute top-0 flex",
                notice.at > now + (end - now) / 2 ? "-right-0.5 -scale-x-100" : "-left-0.5"
              )}
            >
              <SymbolMark kind={announcement} />
            </span>
          </span>
        )}
        {renewals.map((m) => (
          <span
            key={m.kind}
            aria-hidden
            className={cn(
              "absolute left-0 border-t border-dashed",
              m.kind === "week" ? "top-1/4 border-primary/50" : "top-3/4 border-foreground/40"
            )}
            style={{ width: position(Math.min(m.at, end)) }}
          />
        ))}
        {interval !== null && (
          <div
            aria-hidden
            className={cn(
              "absolute left-0 top-1/2 h-1.5 min-w-px -translate-y-1/2 rounded-r-sm",
              out !== null ? "bg-warn-amber" : "bg-primary"
            )}
            style={{ width: position(Math.min(interval, end)) }}
          />
        )}
        {ordinary.map((m) => (
          <span
            aria-hidden
            key={m.kind}
            style={{ left: position(m.at) }}
            className={cn(
              "absolute flex -translate-x-1/2 -translate-y-1/2",
              m.kind === "out" ? "top-1/2" : m.kind === "5h" ? "top-3/4" : "top-1/4"
            )}
          >
            <SymbolMark kind={m.kind} />
          </span>
        ))}
        {interval === null && !visible.length && (
          <span
            className={cn(
              "absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap bg-card px-2",
              muted
            )}
          >
            {marks.length ? beyond : empty}
          </span>
        )}
      </div>
      <span
        className={cn(
          "flex flex-wrap items-center gap-x-4 gap-y-0.5 tabular-nums max-lg:col-start-2 max-lg:pb-2 xl:flex-col xl:items-start xl:gap-y-2",
          muted
        )}
      >
        {dates.map((m) => {
          const bonus = m.kind === announcement;
          return (
            <span
              className={cn(
                "inline-flex min-w-0 max-w-full items-center gap-1.5",
                bonus && "font-medium text-primary"
              )}
              key={m.kind}
            >
              <SymbolMark kind={m.kind} />
              <span>
                {bonus ? announced : m.kind === "week" ? "Week" : "5h"}{" "}
                <time title={localTime.format(m.at)} dateTime={new Date(m.at).toISOString()}>
                  {eventTime(m.at, now)}
                </time>
                {bonus && qualifier}
              </span>
            </span>
          );
        })}
      </span>
    </li>
  );
}

export function CapacityForecast({
  items,
  now,
  open,
  toggle,
}: {
  items: ComparisonLane[];
  now: number;
  open: boolean;
  toggle: () => void;
}) {
  const [chosenDays, setDays] = useState<number | null>(null);
  const days = chosenDays ?? initialDays(items, now);
  const id = useId();
  const measured = items.filter((s) => s.lane.until !== null).length;
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={toggle}
        className={cn(
          "flex w-full flex-wrap items-center gap-x-1.5 border-t px-3 py-3 text-left text-sm font-semibold hover:text-primary focus-visible:outline-primary sm:px-5",
          open && "xl:col-start-1 xl:row-start-2 xl:border-t-0"
        )}
      >
        <ChevronDown aria-hidden size={16} className={cn(!open && "-rotate-90")} />
        <span>{heading}</span>
        <span className={cn("text-xs font-normal", muted)}>
          {measured} of {items.length} estimated
        </span>
      </button>
      <div
        id={id}
        role="group"
        aria-label={heading}
        hidden={!open}
        className={cn("px-3 pb-3 sm:px-5", open && "xl:contents")}
      >
        <div className="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-2 xl:col-start-2 xl:row-start-2 xl:mb-0 xl:py-2 xl:pr-5">
          <div className={cn("grid grid-cols-2 gap-x-2 gap-y-1.5 text-xs", muted)}>
            {measured > 0 && (
              <span className="inline-flex items-center gap-1">
                <span className="h-1 w-3 bg-current" aria-hidden />
                At this pace
              </span>
            )}
            {items.some((s) => s.lane.kind === "runs-out") && (
              <span className="inline-flex items-center gap-1">
                <SymbolMark kind="out" />
                Runs out
              </span>
            )}
            <span className="inline-flex items-center gap-1.5">
              <SymbolMark kind="week" />
              Week renews
            </span>
            <span className="inline-flex items-center gap-1.5">
              <SymbolMark kind="5h" />
              5h renews
            </span>
          </div>
          <div role="group" aria-label="Time range" className="inline-flex rounded-lg border p-0.5">
            {[1, 7].map((d) => (
              <button
                key={d}
                type="button"
                aria-pressed={days === d}
                onClick={() => setDays(d)}
                className={cn(
                  "min-h-10 rounded-md px-2 sm:px-2.5 text-xs font-medium hover:bg-foreground/10 focus-visible:outline-primary sm:min-h-8",
                  days === d ? "bg-foreground/10" : muted
                )}
              >
                {d === 1 ? day : week}
              </button>
            ))}
          </div>
        </div>
        <Axis days={days} />
        <ol className="divide-y divide-border/70 xl:col-start-2 xl:grid xl:[grid-row:4/span_4] xl:grid-rows-subgrid xl:pr-5">
          {items.map((item) => (
            <Track key={item.lane.route} item={item} now={now} days={days} />
          ))}
        </ol>
        <p
          className={cn(
            "mt-2 text-xs leading-5 xl:col-span-full xl:row-start-[8] xl:mt-0 xl:border-t xl:px-5 xl:py-2",
            muted
          )}
        >
          <span>
            {measured === 0
              ? "Time estimates need recent usage."
              : "Solid bars show time left at this pace, up to the next renewal."}
          </span>{" "}
          {measured < items.length && "Dashed lines show renewals only."}
        </p>
      </div>
    </>
  );
}
