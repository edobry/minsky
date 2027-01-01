/**
 * HomePage — the triage radiator (mt#2881).
 *
 * The default landing answers, at a glance: "does anything need me, what,
 * how urgent — and is the substrate healthy." Three bands, in attention
 * order (/product-thinking: needs-me over newest, anomaly over inventory,
 * glance over query):
 *
 *   1. Needs you — every pending ask, ranked by display tier then age,
 *      one click from its decision (widgets/TriageBand.tsx).
 *   1b. Main goals — goals that stand still and whose chat did not start a
 *      step, open questions below a goal, and goals that are blocked
 *      (widgets/StandingGoalsCard.tsx, mt#6195); "Nothing stands still" when
 *      the list is empty, and never that for a look that did not happen.
 *   2. Fleet — one compact line of run-liveness counts, linking to /agents.
 *   3. Substrate — ONE calm line when every subsystem is healthy; an
 *      anomalous subsystem expands to its full existing status card, above
 *      the calm line for the rest. Healthy steady-state facts (uptime,
 *      version, widgets-loaded, credentials-all-configured) are receipts —
 *      they live on /settings, not here (mt#2880 audit: the old home gave
 *      "Credentials 6/6 configured" the same card weight as a genuinely
 *      degraded embeddings pipeline).
 *
 * Composition is FIXED (curated), not registry-driven: the widget registry
 * still owns data capability, but the home layout is a designed surface, not
 * a card dump (frontend owns layout per docs/architecture/cockpit.md
 * §Widgets). New registry widgets no longer auto-append here.
 */
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { TriageBand } from "../widgets/TriageBand";
import { StandingGoalsCard } from "../widgets/StandingGoalsCard";
import { SubstrateBand } from "./HomeServiceHealth";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { LoadingState } from "../components/LoadingState";
import { ErrorState } from "../components/ErrorState";
import { fetchWidgetData, type WidgetData } from "../lib/widget-client";
import { useProject } from "../lib/project-context";
import { useOpenAskCount, useUnscopedOpenAskCount } from "../hooks/useOpenAskCount";
import { elsewhereCount } from "../lib/attention-leak";
export { isSubsystemAnomalous } from "./HomeServiceHealth";

// ---------------------------------------------------------------------------
// Needs-you cross-project leak line (mt#4794) — see Rail.tsx's AttentionDigest
// for the sibling instance and the full rationale (mt#4757 audit).
// ---------------------------------------------------------------------------

/**
 * Muted one-line secondary under the "Needs you" band: when a project filter
 * is active and other projects carry pending asks the scoped view doesn't
 * show, name what's outside the current scope instead of letting TriageBand's
 * own "Nothing needs you" / "N pending" read as the whole picture.
 *
 * Reuses the SAME attention-widget hooks the rail's Attention digest reads
 * (`useOpenAskCount` / `useUnscopedOpenAskCount`) rather than TriageBand's
 * `/api/asks` list — one additional unscoped query shared across both
 * surfaces, not a second data source (spec: "no new endpoint").
 */
function NeedsYouElsewhere() {
  const { selectedSlug, setSelectedSlug } = useProject();
  const filterActive = selectedSlug !== null;
  const { data: scoped } = useOpenAskCount();
  const { data: unscoped } = useUnscopedOpenAskCount({ enabled: filterActive });
  const elsewhere = elsewhereCount(filterActive, scoped, unscoped);

  if (elsewhere == null) return null;

  const label =
    scoped === 0
      ? `clear here — ${elsewhere} pending in other projects`
      : `${elsewhere} more pending in other projects`;

  return (
    <Link
      to="/asks"
      data-testid="needs-you-elsewhere"
      onClick={() => setSelectedSlug(null)}
      className="mt-1 block text-xs text-muted-foreground/60 transition-colors hover:text-muted-foreground"
    >
      {label} →
    </Link>
  );
}

// ---------------------------------------------------------------------------
// Fleet strip — liveness counts over the unified run list.
// ---------------------------------------------------------------------------

interface FleetCounts {
  working: number;
  idle: number;
  stale: number;
  total: number;
}

/**
 * Recency window for the STALE count: a session that went stale within the
 * last 24h is a glance-worthy signal ("something died recently"); the
 * long-dead tail is inventory for /agents, not radiator content. 24h is the
 * project's burst-detection window (decision-defaults §Thresholds). Live
 * audit grounding: 217 never-cleaned stale records would otherwise render a
 * permanent "217 stale" alarm — the exact alarm-fatigue failure the radiator
 * exists to avoid. No fake calm, but also no fake alarm.
 */
export const STALE_RECENCY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Count workspace-session liveness states from the agents widget payload.
 * Working (healthy) and idle count unconditionally; stale counts only within
 * {@link STALE_RECENCY_WINDOW_MS}. Terminal/absent states (`exited`,
 * `orphaned`, null) are skipped — a finished session is not an alarm.
 */
export function countFleet(
  data: WidgetData | undefined,
  now: number = Date.now()
): FleetCounts | null {
  if (!data || data.state !== "ok") return null;
  const payload = data.payload as {
    agents?: { liveness: string | null; lastActivityAt?: string | null }[];
  };
  if (!Array.isArray(payload?.agents)) return null;
  const counts: FleetCounts = { working: 0, idle: 0, stale: 0, total: 0 };
  for (const a of payload.agents) {
    if (a.liveness === "healthy") {
      counts.working += 1;
      counts.total += 1;
    } else if (a.liveness === "idle") {
      counts.idle += 1;
      counts.total += 1;
    } else if (a.liveness === "stale") {
      const last = a.lastActivityAt ? new Date(a.lastActivityAt).getTime() : NaN;
      if (Number.isFinite(last) && now - last <= STALE_RECENCY_WINDOW_MS) {
        counts.stale += 1;
        counts.total += 1;
      }
    }
  }
  return counts;
}

/** One instrument-style count segment: big tabular-nums digit + small unit label. */
function FleetGauge({ dotClass, count, unit }: { dotClass: string; count: number; unit: string }) {
  return (
    <span className="flex items-baseline gap-1.5 px-3 first:pl-0">
      <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} aria-hidden />
      <span className="font-mono text-h3 font-semibold tabular-nums text-foreground">
        {count}
      </span>{" "}
      <span className="text-xs text-muted-foreground">{unit}</span>
    </span>
  );
}

function FleetStrip() {
  const { selectedSlug, queryParam } = useProject();
  const query = useQuery<WidgetData, Error>({
    // mt#4731: selectedSlug in the key so switching projects invalidates
    // and refetches — the home fleet strip previously ignored the selected
    // project entirely, unlike its own /agents page.
    queryKey: ["agents", selectedSlug],
    queryFn: () => fetchWidgetData("agents", queryParam),
    staleTime: 10_000,
    refetchInterval: 15_000,
  });

  // Progressive disclosure (mt#2917): the FLEET band always renders SOMETHING
  // now that it carries a visible eyebrow label above it — previously a
  // loading/error/malformed-payload state fell through to `null`, which read
  // as a silent gap under the (unlabeled) band. Genuine zero-fleet still gets
  // its own honest-empty branch below, distinct from loading/error.
  if (query.isLoading) return <LoadingState message="Loading fleet…" />;
  if (query.isError) return <ErrorState prefix="Failed to load fleet" error={query.error} />;

  const counts = countFleet(query.data);
  if (!counts) return null;

  // Honest-empty state (system-speaks voice, warm-mono) rather than a row of
  // zeros — the fleet legitimately being idle is a fact worth stating
  // plainly, not a degraded/loading shell.
  if (counts.total === 0) {
    return (
      <Link
        to="/agents"
        className="flex items-center justify-between rounded border border-border bg-card/50 px-3 py-2.5 hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring transition-colors"
        aria-label="Fleet status — open agents"
      >
        <span className="font-warm-mono italic text-sm text-muted-foreground">
          fleet idle — nothing dispatched
        </span>
        <span className="text-muted-foreground">→</span>
      </Link>
    );
  }

  return (
    <Link
      to="/agents"
      className="flex items-center rounded border border-border bg-card/50 px-3 py-2 hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring transition-colors divide-x divide-border/50"
      aria-label="Fleet status — open agents"
    >
      <FleetGauge
        dotClass={`bg-liveness-healthy${counts.working > 0 ? " animate-status-dot" : ""}`}
        count={counts.working}
        unit="working"
      />
      <FleetGauge dotClass="bg-liveness-idle" count={counts.idle} unit="idle" />
      <FleetGauge dotClass="bg-liveness-stale" count={counts.stale} unit="stale" />
      <span className="ml-auto pl-3 text-muted-foreground">→</span>
    </Link>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

/** Mono-caps structural label shared by every band on the radiator. */
function BandEyebrow({ children }: { children: ReactNode }) {
  return (
    <h2 className="mb-2 text-eyebrow font-mono uppercase text-muted-foreground">{children}</h2>
  );
}

export function HomePage() {
  return (
    <div className="p-4 flex flex-col gap-4 max-w-5xl mx-auto w-full">
      <section aria-label="Needs you">
        <BandEyebrow>Needs you</BandEyebrow>
        <ErrorBoundary id="triage-band">
          <TriageBand />
        </ErrorBoundary>
        <ErrorBoundary id="needs-you-elsewhere">
          <NeedsYouElsewhere />
        </ErrorBoundary>
      </section>

      {/* Main goals that stand still (mt#6195). Here until the page of directions exists. */}
      <section aria-label="Main goals">
        <BandEyebrow>Main goals</BandEyebrow>
        <ErrorBoundary id="standing-goals">
          <StandingGoalsCard />
        </ErrorBoundary>
      </section>

      <section aria-label="Fleet">
        <BandEyebrow>Fleet</BandEyebrow>
        <ErrorBoundary id="fleet-strip">
          <FleetStrip />
        </ErrorBoundary>
      </section>

      <section aria-label="Substrate health">
        <BandEyebrow>Substrate</BandEyebrow>
        <ErrorBoundary id="substrate-band">
          <SubstrateBand />
        </ErrorBoundary>
      </section>
    </div>
  );
}
