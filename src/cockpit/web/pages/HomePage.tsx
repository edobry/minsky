/** Home pairs decisions with measured workspace activity. Service health
 * and main goals keep their own readings even when the Ask list is empty. */
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { HomeFleet, LinkedWork } from "./HomeFleet";
import { useHomeFleet } from "./home-activity";
import { TriageBand } from "../widgets/TriageBand";
import { StandingGoalsCard } from "../widgets/StandingGoalsCard";
import { SubstrateBand } from "./HomeServiceHealth";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { useProject } from "../lib/project-context";
import { useOpenAskCount, useUnscopedOpenAskCount } from "../hooks/useOpenAskCount";
import { elsewhereCount } from "../lib/attention-leak";
export { countFleet, STALE_RECENCY_WINDOW_MS } from "./home-activity";
export { isSubsystemAnomalous } from "./HomeServiceHealth";

// ---------------------------------------------------------------------------
// Needs-you cross-project leak line (mt#4794) — see Rail.tsx's AttentionDigest
// for the sibling instance and the full rationale (mt#4757 audit).
// ---------------------------------------------------------------------------

/**
 * Muted one-line secondary under the "Needs you" band: when a project filter
 * is active and other projects carry pending asks the scoped view doesn't
 * show, name what's outside the current scope instead of letting TriageBand's
 * own "No pending Asks" / "N pending" read as the whole picture.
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
      className="mt-1 inline-flex min-h-11 items-center text-xs text-muted-foreground transition-colors hover:text-muted-foreground"
    >
      {label} →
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
  const reading = useHomeFleet();
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-6 px-4 py-5 sm:p-6 xl:p-8">
      <div className="grid min-w-0 grid-cols-1 gap-x-8 gap-y-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.06fr)] xl:gap-x-10">
        <section aria-label="Needs you" className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight">Needs you</h2>
          <ErrorBoundary id="triage-band">
            <TriageBand linkedWork={(id) => <LinkedWork workspaceId={id} reading={reading} />} />
          </ErrorBoundary>
          <ErrorBoundary id="needs-you-elsewhere">
            <NeedsYouElsewhere />
          </ErrorBoundary>
        </section>
        <section aria-label="Fleet" className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight">With agents</h2>
          <ErrorBoundary id="fleet-strip">
            <HomeFleet key={reading.project ?? ""} reading={reading} />
          </ErrorBoundary>
        </section>
      </div>
      <section aria-label="Main goals" className="min-w-0 border-t border-border pt-4">
        <BandEyebrow>Main goals</BandEyebrow>
        <ErrorBoundary id="standing-goals">
          <StandingGoalsCard />
        </ErrorBoundary>
      </section>
      <section aria-label="Substrate health" className="min-w-0">
        <BandEyebrow>Substrate</BandEyebrow>
        <ErrorBoundary id="substrate-band">
          <SubstrateBand />
        </ErrorBoundary>
      </section>
    </div>
  );
}
