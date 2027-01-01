import { useId, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowUpRight,
  CirclePause,
  ClockAlert,
  Minus,
  Plus,
  Radio,
  ChevronRight,
} from "lucide-react";
import { formatRelative } from "../lib/format";
import {
  HISTORY_EVENT_CAP,
  HISTORY_MINUTES,
  type HomeFleetReading,
  type Work,
} from "./home-activity";

const previewCount = 5;
const status = {
  stale: { label: "Stale", className: "text-liveness-stale", icon: ClockAlert },
  working: { label: "Working", className: "text-primary", icon: Radio },
  idle: { label: "Idle", className: "text-liveness-idle", icon: CirclePause },
};

function workspaceAge(work: Work) {
  return work.workspaceTime === null
    ? "Time unknown"
    : formatRelative(new Date(work.workspaceTime).toISOString());
}

function eventTime(minutes: number) {
  if (minutes < 1) return "less than a minute ago";
  return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
}

function Track({ work, reading }: { work: Work; reading: HomeFleetReading }) {
  const { events, sample } = reading;
  const points = events?.get(work.id) ?? [];
  const scope = reading.project ? "Partial history, events with a project task only. " : "";
  const spanMinutes = sample ? Math.max(1, Math.round(sample.spanMs / 60_000)) : HISTORY_MINUTES;
  const cap = sample?.capped
    ? ` Sample capped at ${HISTORY_EVENT_CAP} events; older time in the ${HISTORY_MINUTES}-minute window was not sampled.`
    : "";
  const count = points.length
    ? `${points.length} ${points.length === 1 ? "event" : "events"}`
    : "No matching events";
  const positions = points.map(({ age }) => eventTime(age)).join(", ");
  const summary = events
    ? `${scope}${count} in the latest ${HISTORY_EVENT_CAP} over ${spanMinutes} minutes.${cap}${positions ? " " + positions : ""}`
    : reading.loadingHistory
      ? "Loading activity"
      : "Activity unavailable";
  const newest = points.length ? Math.min(...points.map((point) => point.age)) : null;
  const timing = newest === null ? count : `${count} · ${newest ? `${newest}m ago` : "just now"}`;
  return (
    <span className="block min-w-0">
      <svg
        className="h-6 w-full overflow-visible"
        role="img"
        aria-label={summary}
        viewBox="0 0 100 24"
        preserveAspectRatio="none"
      >
        <title>{summary}</title>
        <path
          d="M0 12H100 M0 3V21 M25 6V18 M50 3V21 M75 6V18 M100 3V21"
          vectorEffect="non-scaling-stroke"
          stroke="currentColor"
          className="text-muted-foreground/35"
          fill="none"
        />
        {points.map(({ x }, index) => (
          <line
            key={index}
            data-event-mark=""
            x1={x}
            x2={x}
            y1="4"
            y2="20"
            vectorEffect="non-scaling-stroke"
            className="text-primary"
            stroke="currentColor"
            strokeWidth="1.75"
          />
        ))}
      </svg>
      {events && (
        <span aria-hidden="true" className="block text-xs tabular-nums text-muted-foreground">
          {timing}
        </span>
      )}
    </span>
  );
}

/** An explicit parent ID is a relation, not evidence of a blocked job. */
export function LinkedWork({
  workspaceId,
  reading,
}: {
  workspaceId: string;
  reading: HomeFleetReading;
}) {
  const work = reading.fleet?.rows.find((w) => w.id === workspaceId);
  if (!work) return null;
  return (
    <div className="mt-2 grid grid-cols-[minmax(0,1fr)_minmax(3rem,0.95fr)] items-center gap-3 border-l border-warn-amber/50 pl-2 text-xs">
      <span className="text-muted-foreground [overflow-wrap:anywhere]">{work.name}</span>
      <Track work={work} reading={reading} />
    </div>
  );
}

const trackColumns = "grid grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)_4.75rem] items-center gap-x-3";

function WorkspaceRow({ work, reading }: { work: Work; reading: HomeFleetReading }) {
  const { icon: Icon, className, label } = status[work.state];
  return (
    <Link
      to={`/agents/${encodeURIComponent(work.id)}`}
      className={`${trackColumns} group min-h-16 border-b border-border py-3 transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
    >
      <span className="flex min-w-0 items-start gap-2">
        <span
          className={`hidden size-7 shrink-0 items-center justify-center rounded-md bg-muted sm:flex ${className}`}
        >
          <Icon className="size-4" aria-hidden="true" />
        </span>
        <span className="flex min-w-0 flex-col gap-1 [overflow-wrap:anywhere]">
          <span className="text-sm font-semibold leading-5">{work.name}</span>
          {work.ref && work.ref !== work.name && (
            <span className="font-mono text-xs text-muted-foreground">{work.ref}</span>
          )}
        </span>
      </span>
      <Track work={work} reading={reading} />
      <span className="flex flex-col items-end gap-1 text-right text-xs">
        <span className={`flex items-center gap-1 font-medium ${className}`}>
          <Icon aria-hidden="true" className="size-3 sm:hidden" />
          {label}
        </span>
        <span className="text-muted-foreground tabular-nums">
          <span className="sr-only">Activity or creation </span>
          {workspaceAge(work)}
        </span>
      </span>
      {work.state === "stale" && (
        <span className="col-span-3 mt-1 inline-flex items-center gap-1 text-xs font-medium text-liveness-stale">
          Check workspace <ArrowUpRight aria-hidden="true" className="size-3" />
        </span>
      )}
    </Link>
  );
}

function AgentIndex({ reading }: { reading: HomeFleetReading }) {
  const counts = reading.fleet?.counts;
  const totalsId = useId();
  return (
    <Link
      to="/agents"
      aria-label="Fleet status — open agents"
      aria-describedby={counts ? totalsId : undefined}
      className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      {counts && (
        <span id={totalsId} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span>Workspaces</span>
          {(["working", "idle", "stale"] as const).map((state) => (
            <span key={state} className="inline-flex items-baseline gap-1">
              <span
                className={`font-mono text-sm font-semibold tabular-nums ${counts[state] ? status[state].className : ""}`}
              >
                {counts[state]}
              </span>{" "}
              {state}
            </span>
          ))}
        </span>
      )}
      <span className="ml-auto inline-flex items-center">
        All agents
        <ChevronRight aria-hidden="true" className="size-3.5" />
      </span>
    </Link>
  );
}

export function HomeFleet({ reading }: { reading: HomeFleetReading }) {
  const [expanded, setExpanded] = useState(false);
  const { fleet, loading, events, loadingHistory, sample } = reading;
  const spanMinutes = sample ? Math.max(1, Math.round(sample.spanMs / 60_000)) : HISTORY_MINUTES;
  const midMinutes = Math.max(1, Math.round(spanMinutes / 2));
  const index = <AgentIndex reading={reading} />;
  if (loading) return <p className="py-2 text-sm text-muted-foreground">Loading agents…</p>;
  if (!fleet)
    return (
      <>
        {index}
        <p className="text-sm text-muted-foreground">Agent status unavailable</p>
      </>
    );
  const { rows, unknown } = fleet;
  if (!rows.length)
    return (
      <>
        {index}
        <p className="py-3 text-sm text-muted-foreground">
          {unknown ? "Agent details unavailable" : "No recent workspace activity"}
        </p>
      </>
    );
  // Show recent stale work by name while reserving space for live activity.
  const stale = rows.filter((w) => w.state === "stale");
  const others = rows.filter((w) => w.state !== "stale");
  const priority = Math.max(2, previewCount - others.length);
  const sorted = [...stale.slice(0, priority), ...others, ...stale.slice(priority)];
  const hasMore = sorted.length > previewCount;
  const shown = expanded ? sorted : sorted.slice(0, previewCount);
  return (
    <div>
      {index}
      <div
        className={`${trackColumns} mt-2 border-b border-border pb-2 text-xs text-muted-foreground`}
      >
        <span>Work</span>
        <span className="flex justify-between tabular-nums">
          <span>−{spanMinutes}m</span>
          <span className="hidden sm:inline">−{midMinutes}m</span>
          <span>Now</span>
        </span>
        <span className="text-right">Activity or creation</span>
      </div>
      {shown.map((work) => (
        <WorkspaceRow key={work.id} work={work} reading={reading} />
      ))}
      {hasMore && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((x) => !x)}
          className="flex min-h-11 w-full items-center justify-between border-b border-border text-sm font-medium hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"
        >
          {expanded ? "Show fewer" : `Show ${sorted.length - previewCount} more`}
          {expanded ? (
            <Minus aria-hidden="true" className="size-4" />
          ) : (
            <Plus aria-hidden="true" className="size-4" />
          )}
        </button>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
        {events ? (
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="h-3 w-0.5 bg-primary" />
            Activity · latest {HISTORY_EVENT_CAP} events
          </span>
        ) : (
          <span>{loadingHistory ? "Loading activity…" : "Activity unavailable"}</span>
        )}
        {events && reading.sample?.capped && (
          <span className="basis-full">
            Sample capped · older time in the {HISTORY_MINUTES}-minute window was not sampled
          </span>
        )}
        {events && reading.project && (
          <span className="basis-full">Partial history · events with a project task only</span>
        )}
        {unknown > 0 && <span>{unknown} unavailable</span>}
      </div>
    </div>
  );
}
