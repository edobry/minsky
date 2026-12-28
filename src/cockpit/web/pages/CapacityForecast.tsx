import type { Inspect } from "./PaceChart";
import { ChevronDown, FlagTriangleRight, X } from "lucide-react";
import {
  FIVE_HOURS,
  windowOrder,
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
export const heading = "Forecast across providers";
// The axis and the provider rows use the same tracks at every width.
export const forecastGrid =
  "grid grid-cols-[5.75rem_minmax(0,1fr)_4.625rem] items-center gap-x-2 sm:grid-cols-[11rem_minmax(0,1fr)_9.5rem] sm:gap-x-4 lg:grid-cols-[9rem_12rem_minmax(0,1fr)_9.75rem]";
export function rowsOf({ entry }: ComparisonLane) {
  return windowOrder.flatMap((duration) => {
    const row = entry.rows.find((r) => r.durationMinutes === duration);
    return row ? [row] : [];
  });
}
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

export function Axis({ days }: { days: number }) {
  const ticks = days === 1 ? 4 : 7;
  return (
    <div aria-hidden className={cn(forecastGrid, "py-2 text-xs tabular-nums", muted)}>
      <span className="lg:col-start-2">Left now</span>
      <div className="relative mx-1.5 h-4 [container-type:inline-size]">
        {Array.from({ length: ticks + 1 }, (_, i) => (
          <span
            key={i}
            style={{ left: (i * 100) / ticks + "%" }}
            className={cn(
              "absolute whitespace-nowrap",
              i === 0 ? "-translate-x-1" : i === ticks ? "-translate-x-[80%]" : "-translate-x-1/2",
              i > 0 &&
                i < ticks &&
                (i === Math.floor(ticks / 2)
                  ? "hidden [@container_(min-width:7rem)]:block"
                  : days === 1
                    ? "hidden [@container_(min-width:12rem)]:block"
                    : "hidden [@container_(min-width:20rem)]:block")
            )}
          >
            {i === 0 ? "Now" : days === 1 ? "+" + i * 6 + "h" : "+" + i + "d"}
          </span>
        ))}
      </div>
      <span className="text-right sm:text-left">
        <span className="hidden sm:inline">Renewals in local time</span>
        <span className="sm:hidden">Renews</span>
      </span>
    </div>
  );
}

function renewalsOf(item: ComparisonLane, now: number) {
  return windowOrder.flatMap((duration): Mark[] => {
    const r = item.entry.rows.find((row) => row.durationMinutes === duration);
    if (!r || issueOf(r, now) || isAged(r, now) || r.resetAt == null || r.resetAt <= now) return [];
    return [{ at: r.resetAt, kind: duration === WEEK ? "week" : "5h" }];
  });
}

// Choose a scale that shows both Codex dates, without overriding an explicit range.
export function initialDays(items: ComparisonLane[], now: number) {
  const codex = items.find((item) => item.lane.route === "codex");
  const notice = codex?.entry.announcement;
  if (!codex || !notice) return 1;
  const dates = [notice.at, ...renewalsOf(codex, now).map((m) => m.at)];
  return dates.some((at) => at > now + DAY && at <= now + 7 * DAY) ? 7 : 1;
}

// Renewal times describe individual windows. Neither a renewal nor an announcement
// changes the supported interval at the current pace.
export function Track({
  item,
  now,
  days,
  onInspect,
}: {
  item: ComparisonLane;
  now: number;
  days: number;
  onInspect: (request: Inspect) => void;
}) {
  const { label, lane, entry } = item;
  const end = now + days * DAY;
  const position = (at: number) => ((at - now) * 100) / (end - now) + "%";
  const older = entry.rows.some((r) => !issueOf(r, now) && isAged(r, now));
  const renewals = renewalsOf(item, now);
  const notice = entry.announcement;
  const projected = entry.projection?.after;
  const announced = "Announced reset" + (notice?.bound ? " " + notice.bound : " ·");
  const qualifier = notice?.uncertain ? " · Timing unconfirmed" : "";
  const marks: Mark[] = [...renewals];
  if (notice) marks.unshift({ kind: announcement, at: notice.at });
  const out = lane.kind === "runs-out" ? lane.until : null;
  if (out !== null) marks.push({ at: out, kind: "out" });
  const visible = marks.filter((m) => m.at <= end);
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
  const rows = rowsOf(item);
  const endRow = lane.durationMinutes ?? rows[0]?.durationMinutes;
  const noticeDate = notice && (
    <button
      type="button"
      disabled={!rows.length}
      aria-label={"Inspect " + label + " announcement · " + eventTime(notice.at, now) + qualifier}
      onClick={() =>
        onInspect({ key: entry.route + "-" + WEEK, kind: "announcement", at: notice.at })
      }
      className="hover:underline focus-visible:outline-primary col-span-full row-start-1 inline-flex flex-wrap items-center gap-x-1.5 py-1 text-xs font-medium text-primary max-lg:row-start-6 lg:col-start-3"
    >
      <SymbolMark kind={announcement} />
      <span>
        {announced}{" "}
        <time title={localTime.format(notice.at)} dateTime={new Date(notice.at).toISOString()}>
          {eventTime(notice.at, now)}
        </time>
        {qualifier}
      </span>
    </button>
  );
  return (
    <td className="contents">
      {noticeDate}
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
          "relative col-start-2 row-start-2 mx-1.5 grid min-h-8 min-w-0 grid-rows-subgrid self-stretch lg:col-start-3",
          rows.length === 2 && "row-span-3"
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
        {rows.map((row, index) => {
          const kind = row.durationMinutes === WEEK ? "week" : "5h";
          const mark = renewals.find((m) => m.kind === kind);
          const binding = row.durationMinutes === endRow;
          const cross = binding && out !== null && out <= end ? out : null;
          const flag = notice && notice.at <= end && index === 0;
          // Keep x proportional to time. If the run-out cross and renewal would touch,
          // lift the cross one icon height on a stem. cqi measures the track after layout.
          const distance =
            cross !== null && mark && mark.at <= end
              ? (Math.abs(mark.at - cross) * 100) / (end - now)
              : null;
          const lift = distance === null ? "0px" : `clamp(0rem, (1rem - ${distance}cqi) * 8, 1rem)`;
          return (
            <span
              key={kind}
              className={cn(
                "relative min-h-8 [container-type:inline-size]",
                index === 0 ? "row-start-1" : "row-start-3"
              )}
              data-window={kind}
              aria-hidden
            >
              {/* Size each window inside the inherited row. Container sizing on the
                  subgrid itself would make it redistribute space between the rates. */}
              <span
                className="block"
                style={{ minHeight: flag ? `calc(3rem + 2 * ${lift})` : `calc(2rem + ${lift})` }}
              />
              {mark && (
                <>
                  <span
                    className={cn(
                      "absolute left-0 top-1/2 border-t border-dashed",
                      kind === "week" ? "border-primary/50" : "border-foreground/40"
                    )}
                    style={{ width: position(Math.min(mark.at, end)) }}
                  />
                  {mark.at <= end && (
                    <span
                      data-renewal=""
                      className="absolute top-1/2 z-[1] flex -translate-x-1/2 -translate-y-1/2"
                      style={{ left: position(mark.at) }}
                    >
                      <SymbolMark kind={kind} />
                    </span>
                  )}
                </>
              )}
              {projected && row.durationMinutes === WEEK && projected.startAt < end && (
                <span
                  data-conditional=""
                  className="absolute bottom-1.5 h-1 rounded-sm bg-primary/20 border-y border-dashed border-primary"
                  style={{
                    left: position(projected.startAt),
                    right: ((end - Math.min(projected.endAt, end)) * 100) / (end - now) + "%",
                  }}
                />
              )}
              {binding && interval !== null && (
                <span
                  className={cn(
                    "absolute left-0 top-1/2 h-1.5 min-w-px -translate-y-1/2 rounded-r-sm",
                    out !== null ? "bg-warn-amber" : "bg-primary"
                  )}
                  style={{ width: position(Math.min(interval, end)) }}
                />
              )}
              {cross !== null && (
                <span
                  data-runout=""
                  className="absolute bottom-1/2 w-px -translate-x-1/2 bg-warn-amber"
                  style={{ left: position(cross), height: lift }}
                >
                  <span className="absolute left-1/2 top-0 flex -translate-x-1/2 -translate-y-1/2">
                    <SymbolMark kind="out" />
                  </span>
                </span>
              )}
            </span>
          );
        })}
      </div>
      {rows.map((row, index) => {
        const kind = row.durationMinutes === WEEK ? "week" : "5h";
        const m = renewals.find((r) => r.kind === kind);
        return m ? (
          <button
            type="button"
            aria-label={
              "Inspect " +
              label +
              " " +
              (kind === "week" ? "weekly" : "5h") +
              " renewal · " +
              eventTime(m.at, now)
            }
            onClick={() =>
              onInspect({ key: entry.route + "-" + row.durationMinutes, kind: "renewal", at: m.at })
            }
            key={kind}
            className={cn(
              "hover:underline focus-visible:outline-primary col-start-3 inline-flex min-h-8 items-center justify-end gap-2 py-1 text-right text-xs tabular-nums sm:justify-start sm:text-left lg:col-start-4",
              index === 0 ? "row-start-2" : "row-start-4",
              muted
            )}
          >
            <span className="hidden sm:inline-flex">
              <SymbolMark kind={kind} />
            </span>
            <span>
              <span className="sr-only">{kind === "week" ? "Week" : "5h"} </span>
              <time title={localTime.format(m.at)} dateTime={new Date(m.at).toISOString()}>
                {eventTime(m.at, now)}
              </time>
            </span>
          </button>
        ) : null;
      })}
      {interval !== null && (
        <span className="sr-only">
          {timeLeft(interval - now)} {out !== null ? "to empty" : "to renewal"}
        </span>
      )}
    </td>
  );
}

export function CapacityForecast({
  items,
  days,
  setDays,
  open,
  toggle,
  id,
}: {
  items: ComparisonLane[];
  days: number;
  setDays: (days: number) => void;
  open: boolean;
  toggle: () => void;
  id: string;
}) {
  const measured = items.filter((s) => s.lane.until !== null).length;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-2 border-b py-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          aria-label={heading}
          onClick={toggle}
          className="inline-flex min-h-10 items-center gap-1 text-sm font-semibold hover:text-primary focus-visible:outline-primary"
        >
          <ChevronDown aria-hidden size={16} className={cn(!open && "-rotate-90")} />
          <span>{heading}</span>
        </button>
        {open && (
          <div role="group" aria-label="Time range" className="inline-flex rounded-lg border p-0.5">
            {[1, 7].map((d) => (
              <button
                key={d}
                type="button"
                aria-pressed={days === d}
                onClick={() => setDays(d)}
                className={cn(
                  "min-h-9 rounded-md px-2 text-xs font-medium hover:text-foreground focus-visible:outline-primary sm:min-h-8 sm:px-3",
                  days === d ? "bg-foreground/10" : muted
                )}
              >
                {d === 1 ? day : week}
              </button>
            ))}
          </div>
        )}
      </div>
      {open && (
        <>
          <span className="sr-only">
            {measured} of {items.length} estimated
          </span>
        </>
      )}
    </>
  );
}

export function ForecastKey({ items }: { items: ComparisonLane[] }) {
  const measured = items.some((s) => s.lane.until !== null);
  return (
    <p className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t py-2.5 text-xs text-muted-foreground">
      {measured ? (
        <span className="inline-flex items-center gap-1.5">
          <span className="h-1.5 w-4 rounded-sm bg-foreground" aria-hidden />
          At this pace
        </span>
      ) : (
        <span>Time estimates need recent usage.</span>
      )}
      {items.some((s) => s.lane.kind === "runs-out") && (
        <span className="inline-flex items-center gap-1">
          <SymbolMark kind="out" />
          Runs out
        </span>
      )}
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden className="w-4 border-t border-dashed" />
        Renewal only
      </span>
    </p>
  );
}
