/**
 * ServicesPage — the status card of every Minsky service, healthy or not (mt#5482).
 *
 * The home page is anomaly-only (mt#2881): a healthy MCP server, reviewer, or
 * embeddings pipeline earns one calm line there, and its card renders only
 * when something is off. This page is the drill-down that line links to — the
 * same cards, always rendered, so a healthy service's status is still
 * readable (reviewer provider, review/failure counts, latency, last error,
 * each ops loop's mode and last run). All four daemons the tray supervises
 * have a card here; the cockpit daemon's is served by the process it
 * describes, so it can show that daemon stale or restarting often, never down.
 *
 * The cards read the same `["widget", "<id>"]` query keys the home page's
 * health probe uses, so there is one cache across both surfaces.
 */
import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import type { HostSleep } from "../../host-sleep";
import { apiFetchJson } from "../lib/api-client";
import { formatDurationShort } from "../lib/format-duration";
import { Link, useLocation } from "react-router-dom";
import { InstanceScopeCue } from "../components/InstanceScopeCue";
import { ErrorBoundary } from "../components/ErrorBoundary";
import {
  COCKPIT_DAEMON_WIDGET_ID,
  CockpitDaemonStatus,
  OPS_DAEMON_WIDGET_ID,
  OpsDaemonStatus,
} from "../widgets/DaemonStatus";
import { EmbeddingsHealth } from "../widgets/EmbeddingsHealth";
import { McpServerStatus } from "../widgets/McpServerStatus";
import { ReviewerBotStatus } from "../widgets/ReviewerBotStatus";

/** How long a fragment visit keeps re-aligning to its card while data loads. */
const SETTLE_WINDOW_MS = 5_000;

/** Service cards in display order; `id` is the widget id and the anchor id. */
export const SERVICES: {
  id: string;
  label: string;
  Card: React.ComponentType<{ title?: string }>;
}[] = [
  { id: "mcp-server-status", label: "MCP", Card: McpServerStatus },
  { id: "reviewer-bot-status", label: "reviewer", Card: ReviewerBotStatus },
  { id: OPS_DAEMON_WIDGET_ID, label: "ops", Card: OpsDaemonStatus },
  { id: COCKPIT_DAEMON_WIDGET_ID, label: "cockpit", Card: CockpitDaemonStatus },
  { id: "embeddings-health", label: "embeddings", Card: EmbeddingsHealth },
];

function HostSleepLine() {
  const { data, isPending, isError } = useQuery({
    queryKey: ["host-sleep"],
    queryFn: ({ signal }) =>
      apiFetchJson<HostSleep>("/api/host-sleep", undefined, { global: true }, { signal }),
    staleTime: 20_000,
    refetchInterval: 30_000,
    retry: false,
  });

  let label = "Host sleep data unavailable.";
  if (isPending) label = "Checking host sleep…";
  else if (!isError && data?.state === "none") label = "No Mac sleep recorded since boot.";
  else if (
    !isError &&
    data?.state === "recorded" &&
    Number.isFinite(data.sleptAtMs) &&
    Number.isFinite(data.wokeAtMs) &&
    data.sleptAtMs > 0 &&
    data.wokeAtMs > data.sleptAtMs
  ) {
    const start = new Date(data.sleptAtMs).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    const length = formatDurationShort(data.wokeAtMs - data.sleptAtMs);
    label = `Mac last slept ${start} for ${length} (macOS kernel).`;
  }
  return <p className="text-sm text-muted-foreground">{label}</p>;
}

export function ServicesPage() {
  const { hash } = useLocation();
  const headerRef = useRef<HTMLElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  // Router navigation does not scroll to a fragment on its own; the calm
  // line on home links to `/services#<widget-id>`. The cards load
  // asynchronously and grow as their data arrives, so a single scroll on a
  // cold visit lands before the layout is final. Re-scroll whenever the grid
  // resizes, until the reader scrolls or interacts, or the settle window
  // ends — so periodic polling never snaps the page back.
  useEffect(() => {
    if (!hash) return;
    const target = () => document.getElementById(hash.slice(1));
    const scrollToTarget = () => target()?.scrollIntoView?.({ block: "start" });
    scrollToTarget();

    const grid = gridRef.current;
    if (!grid || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(scrollToTarget);
    observer.observe(grid);
    // The sleep reading can wrap above the grid, moving it without resizing it.
    if (headerRef.current) observer.observe(headerRef.current);
    const stop = () => observer.disconnect();
    const interactions = ["wheel", "touchstart", "keydown", "mousedown"] as const;
    for (const type of interactions) window.addEventListener(type, stop, { once: true });
    const timer = setTimeout(stop, SETTLE_WINDOW_MS);

    return () => {
      stop();
      clearTimeout(timer);
      for (const type of interactions) window.removeEventListener(type, stop);
    };
  }, [hash]);

  return (
    <div className="p-4 flex flex-col gap-4 max-w-5xl mx-auto w-full">
      <header ref={headerRef} className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold">Services</h1>
        <p className="text-sm text-muted-foreground">
          Status of the MCP server, the reviewer, the ops daemon and its loops, the cockpit daemon,
          and the embeddings pipeline, whether or not anything is wrong.
        </p>
        {/* These services are single instances serving every project. */}
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          <InstanceScopeCue />
          <HostSleepLine />
        </div>
      </header>

      <div ref={gridRef} className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {SERVICES.map(({ id, Card }) => (
          <section key={id} id={id} aria-label={id} className="scroll-mt-4">
            {id === "reviewer-bot-status" && (
              <Link className="text-sm underline underline-offset-2" to="/reviewer">
                Open Reviewer
              </Link>
            )}
            <ErrorBoundary id={id}>
              <Card />
            </ErrorBoundary>
          </section>
        ))}
      </div>
    </div>
  );
}
