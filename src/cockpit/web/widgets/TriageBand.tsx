/**
 * TriageBand — the home page's needs-me band (mt#2881).
 *
 * The radiator's top surface: every pending ask, ranked by display tier then
 * age (oldest first — age is accumulated attention debt), each row one click
 * from its decision (`/ask/:id`). This is GLANCE altitude (/product-thinking):
 * no inline respond affordances — those live on the /asks console.
 *
 * Tier discipline (ISA-18.2 via /product-thinking §audit): the 7-band
 * kind-priority ladder (P1–P7, AskDetail's KIND_PRIORITY — the ask-kind
 * taxonomy itself is mt#1034's and is NOT changed here) is collapsed to
 * THREE display tiers: high (P1–P2), medium (P3–P4), low (P5–P7). Two
 * queue-health signals render alongside the rows:
 *
 *   - Tier-distribution health: when the queue is large enough for the
 *     distribution to be meaningful (n ≥ MIN_N_FOR_DISTRIBUTION), a high-tier
 *     share above HIGH_SHARE_CEILING flags the TIERING as unhealthy — too
 *     much "urgent" devalues urgent (ISA-18.2's ~5/15/80 target).
 *   - Flood mode: above FLOOD_THRESHOLD pending items the list collapses to
 *     per-kind summary rows — a scrolling wall of items is unreadable at
 *     glance altitude; grouped counts are not.
 *
 * Data: GET /api/asks via the SAME ["asks", selectedSlug] query key AsksPage's
 * pending view uses — one cache serves the console and the radiator, now
 * project-scoped in lockstep (mt#4731) so neither can show the other
 * project's asks under the operator's current selection.
 */
import type { ReactNode } from "react";
import {
  ChevronRight,
  CircleCheck,
  FolderSearch,
  KeyRound,
  ListChecks,
  MessageSquareText,
} from "lucide-react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { fetchAsksScoped, KIND_PRIORITY, type AskItem, type AsksListResponse } from "./AskDetail";
import { projectLabelById, shouldShowProjectIndicator, useProject } from "../lib/project-context";
import { entityToPath } from "../lib/entity-codec";
import { answerModeFor } from "../lib/ask-groups";
import { formatDeadlineRemaining, formatRelative } from "../lib/format";
import { filterParamKey } from "../lib/useListControls";

// ---------------------------------------------------------------------------
// Display tiers
// ---------------------------------------------------------------------------

export type DisplayTier = "high" | "medium" | "low";

const TIER_ORDER: Record<DisplayTier, number> = { high: 0, medium: 1, low: 2 };

/** Collapse the 7-band kind priority into the 3 display tiers. */
export function displayTier(ask: Pick<AskItem, "kind">): DisplayTier {
  const p = KIND_PRIORITY[ask.kind] ?? 7;
  if (p <= 2) return "high";
  if (p <= 4) return "medium";
  return "low";
}

/**
 * Display-tier badge colors (mt#2917 register pass). Per
 * docs/design-system.md §5.1's red-scarcity rule, a priority/tier badge is
 * classification, not an active alarm — never red, regardless of tier. The
 * mt#2914 audit found "high" rendering bg-destructive (red) at volume (a P2
 * kind collapsed into "high" on nearly every row); tiers now differentiate
 * by amber weight only, reserving red for a genuinely escalated ask
 * (deadline missed — see the isOverdue text-destructive treatment below,
 * which is unchanged and correct).
 */
const TIER_STYLES: Record<DisplayTier, { badge: string; label: string }> = {
  high: { badge: "bg-warn-amber text-background font-semibold", label: "high" },
  medium: { badge: "bg-warn-amber/35 text-foreground", label: "med" },
  low: { badge: "bg-muted text-muted-foreground", label: "low" },
};

/**
 * Queue sizes below this make tier-distribution percentages meaningless
 * (1 high ask in a queue of 6 is 17% but is not a tiering failure). ISA-18.2's
 * distribution target presumes volume; below the floor the check stays quiet.
 */
export const MIN_N_FOR_DISTRIBUTION = 10;

/** ISA-18.2 target: ~5% of items at the top tier. Above this, tiering itself is the anomaly. */
export const HIGH_SHARE_CEILING = 0.05;

/** Above this many pending items, collapse to per-kind summary rows (flood mode). */
export const FLOOD_THRESHOLD = 10;

/** Rank: display tier first, then oldest first within a tier. */
export function rankAsks(asks: AskItem[]): AskItem[] {
  return [...asks].sort((a, b) => {
    const tierDiff = TIER_ORDER[displayTier(a)] - TIER_ORDER[displayTier(b)];
    if (tierDiff !== 0) return tierDiff;
    return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  });
}

export interface KindGroup {
  kind: string;
  tier: DisplayTier;
  count: number;
  oldestCreatedAt: string;
  overdueCount: number;
  nextDeadline?: string;
}

/** Flood-mode grouping: one summary row per kind, ranked like the rows. */
export function groupByKind(asks: AskItem[]): KindGroup[] {
  const groups = new Map<string, KindGroup>();
  for (const ask of asks) {
    const remaining = formatDeadlineRemaining(ask.deadline);
    const overdue = remaining === "overdue";
    const upcoming = remaining && !overdue ? ask.deadline : undefined;
    const existing = groups.get(ask.kind);
    if (!existing) {
      groups.set(ask.kind, {
        kind: ask.kind,
        tier: displayTier(ask),
        count: 1,
        oldestCreatedAt: ask.createdAt,
        overdueCount: overdue ? 1 : 0,
        nextDeadline: upcoming,
      });
    } else {
      existing.count += 1;
      if (overdue) existing.overdueCount += 1;
      if (
        upcoming &&
        (!existing.nextDeadline || Date.parse(upcoming) < Date.parse(existing.nextDeadline))
      )
        existing.nextDeadline = upcoming;
      if (new Date(ask.createdAt) < new Date(existing.oldestCreatedAt)) {
        existing.oldestCreatedAt = ask.createdAt;
      }
    }
  }
  return [...groups.values()].sort((a, b) => {
    const tierDiff = TIER_ORDER[a.tier] - TIER_ORDER[b.tier];
    if (tierDiff !== 0) return tierDiff;
    return b.count - a.count;
  });
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

function TierBadge({ tier }: { tier: DisplayTier }) {
  const s = TIER_STYLES[tier];
  return (
    <span
      className={`text-xs px-1.5 py-0.5 rounded-full font-medium flex-shrink-0 w-10 text-center ${s.badge}`}
    >
      {s.label}
    </span>
  );
}

type LinkedWork = (workspaceId: string) => ReactNode;

/** Where the ask record says to act — from its question text, not parentage or evidence alone. */
export type HomeResolutionPath = "inline" | "workspace" | "unknown";

export function homeResolutionPath(ask: Pick<AskItem, "question">): HomeResolutionPath {
  const text = ask.question?.trim().toLowerCase();
  if (!text) return "unknown";
  if (text.includes("no workspace visit is needed")) return "inline";
  if (text.includes("answer here without opening")) return "inline";
  if (text.includes("reply here to choose")) return "inline";
  if (text.includes("before replying") && text.includes("workspace")) return "workspace";
  if (text.includes("inspect the workspace before")) return "workspace";
  if (text.includes("in this workspace before replying")) return "workspace";
  if (text.includes("inspect the logs before replying")) return "workspace";
  if (text.includes("open the workspace and inspect")) return "workspace";
  return "unknown";
}

function workspaceEvidenceRefs(ask: AskItem): string[] {
  const refs = new Set<string>();
  if (Array.isArray(ask.contextRefs)) {
    for (const item of ask.contextRefs) {
      if (item?.kind === "session" && typeof item.ref === "string" && item.ref.trim())
        refs.add(item.ref.trim());
    }
  }
  return [...refs];
}

function decisionAction(ask: AskItem) {
  if (homeResolutionPath(ask) === "workspace") {
    return { icon: FolderSearch, label: "Check workspace first" };
  }
  switch (answerModeFor(ask)) {
    case "panel":
      return { icon: KeyRound, label: "Review access" };
    case "options":
      return { icon: ListChecks, label: "Choose an option" };
    case "default":
      return {
        icon: CircleCheck,
        label: ask.kind === "quality.review" ? "Approve or request changes" : "Approve or deny",
      };
    case "words":
      return { icon: MessageSquareText, label: "Write a reply" };
  }
}

// A workspace cited as evidence is a place to investigate. Parentage alone
// says where a question came from, not that it needs work there.
function Decision({ ask, linkedWork }: { ask: AskItem; linkedWork?: LinkedWork }) {
  const refs = workspaceEvidenceRefs(ask);
  const path = homeResolutionPath(ask);
  const parent = ask.parentSessionId?.trim();
  const showParent = parent && !refs.includes(parent) && path !== "inline";
  const question = ask.question?.trim();
  const instruction =
    question === ask.title.trim() ? null : question || "Workspace requirement unknown";
  // Keep the complete condition on Home. Only the request text is shown,
  // never access-panel fields. A link alone cannot establish a requirement.
  const expandedText = instruction && instruction.length > 180 ? instruction : null;
  const answer = (
    <TriageRow ask={ask} linkedWork={linkedWork} instruction={expandedText ? null : instruction} />
  );
  const showEvidenceLinks = path === "workspace" && refs.length > 0;
  if (!showEvidenceLinks && !showParent && !expandedText) return answer;
  return (
    <div>
      {answer}
      {expandedText && (
        <details className="group/instructions px-3 text-sm [overflow-wrap:anywhere]">
          <summary className="min-h-11 cursor-pointer py-3 font-medium text-primary focus-visible:ring-2 focus-visible:ring-ring">
            Read full instructions
          </summary>
          <p className="hidden whitespace-pre-wrap pb-2 group-open/instructions:block">
            {expandedText}
          </p>
        </details>
      )}
      {showParent && (
        <Link
          to={entityToPath("session", parent)}
          className="flex min-h-11 items-center gap-2 px-3 text-sm font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          Open parent workspace
          <ChevronRight className="size-4" aria-hidden="true" />
        </Link>
      )}
      {showEvidenceLinks &&
        refs.map((id, index) => (
          <Link
            key={id}
            to={entityToPath("session", id)}
            className="flex min-h-11 items-center gap-2 px-3 text-sm font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            Inspect workspace{refs.length > 1 ? ` ${index + 1}` : ""}
            <ChevronRight className="size-4" aria-hidden="true" />
          </Link>
        ))}
    </div>
  );
}

function TriageRow({
  ask,
  linkedWork,
  instruction,
}: {
  ask: AskItem;
  linkedWork?: LinkedWork;
  instruction: string | null;
}) {
  const deadline = formatDeadlineRemaining(ask.deadline);
  const { projects, selectedSlug } = useProject();
  const project = shouldShowProjectIndicator(projects, selectedSlug)
    ? projectLabelById(projects, ask.projectId ?? null)
    : null;
  const { icon: Icon, label } = decisionAction(ask);
  return (
    <Link
      to={`/ask/${encodeURIComponent(ask.id)}`}
      className="group block min-w-0 rounded-xl border border-border bg-card px-3 py-3 transition-colors hover:border-muted-foreground/60 hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex items-start gap-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-warn-amber/10 text-warn-amber">
          <Icon className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-1.5">
            <p className="min-w-0 flex-1 text-sm font-semibold leading-5 text-foreground [overflow-wrap:anywhere]">
              {ask.title}
            </p>
            <ChevronRight
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 text-muted-foreground group-hover:text-foreground"
            />
          </div>
          {instruction && (
            <p className="mt-1 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
              {instruction}
            </p>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span className="font-medium text-foreground" title={ask.kind}>
              {label}
            </span>
            {deadline && (
              <span
                className={
                  deadline === "overdue"
                    ? "font-medium text-destructive"
                    : "font-medium tabular-nums text-warn-amber"
                }
              >
                {deadline}
              </span>
            )}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            <TierBadge tier={displayTier(ask)} />
            {project && <span>{project}</span>}
            {ask.shortId && <span className="font-mono">{ask.shortId}</span>}
            {ask.parentTaskId && <span className="font-mono">{ask.parentTaskId}</span>}
            <time className="ml-auto tabular-nums" dateTime={ask.createdAt}>
              {formatRelative(ask.createdAt)}
            </time>
          </div>
          {ask.parentSessionId && linkedWork?.(ask.parentSessionId)}
        </div>
      </div>
    </Link>
  );
}

/** The Asks list showing one kind: its `asks`-prefixed `kind` filter, preset. */
function asksOfKindPath(kind: string): string {
  const search = new URLSearchParams({ [filterParamKey("asks", "kind")]: kind });
  return `/asks?${search.toString()}`;
}

function FloodRow({ group }: { group: KindGroup }) {
  return (
    <Link
      to={asksOfKindPath(group.kind)}
      className="flex min-h-12 flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring transition-colors"
    >
      <TierBadge tier={group.tier} />
      <span className="flex-1 basis-36 text-xs font-medium text-foreground [overflow-wrap:anywhere]">
        {group.count} × {group.kind}
      </span>
      {group.overdueCount > 0 ? (
        <span className="text-xs font-medium text-destructive">{group.overdueCount} overdue</span>
      ) : (
        group.nextDeadline && (
          <span className="text-xs tabular-nums text-warn-amber">
            {formatDeadlineRemaining(group.nextDeadline)}
          </span>
        )
      )}
      <span className="text-xs text-muted-foreground flex-shrink-0 tabular-nums">
        oldest {formatRelative(group.oldestCreatedAt)}
      </span>
    </Link>
  );
}

// ---------------------------------------------------------------------------
// Band
// ---------------------------------------------------------------------------

export function TriageBand({ linkedWork }: { linkedWork?: LinkedWork } = {}) {
  const { selectedSlug, queryParam } = useProject();
  const query = useQuery<AsksListResponse, Error>({
    queryKey: ["asks", selectedSlug],
    queryFn: () => fetchAsksScoped(queryParam),
    staleTime: 10_000,
    refetchInterval: 10_000,
  });

  if (query.isError) {
    return <p className="text-sm text-destructive">Failed to load asks: {query.error.message}</p>;
  }
  if (query.isLoading || !query.data) {
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  }

  const asks = query.data.asks;
  if (!Array.isArray(asks)) {
    return <p className="text-sm text-muted-foreground">Ask queue unavailable</p>;
  }
  if (asks.length === 0) {
    return (
      <Link
        to="/asks"
        className="flex min-h-12 items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm text-muted-foreground hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <CircleCheck className="size-4" aria-hidden="true" /> No pending Asks
        <ChevronRight className="ml-auto size-4" aria-hidden="true" />
      </Link>
    );
  }

  const ranked = rankAsks(asks);
  const highCount = ranked.filter((a) => displayTier(a) === "high").length;
  const highShare = highCount / ranked.length;
  const tieringUnhealthy =
    ranked.length >= MIN_N_FOR_DISTRIBUTION && highShare > HIGH_SHARE_CEILING;
  const flood = ranked.length > FLOOD_THRESHOLD;

  return (
    <div className="min-w-0 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <Link
          to="/asks"
          className="inline-flex min-h-9 items-center text-sm font-medium text-muted-foreground hover:text-foreground transition-colors"
        >
          {ranked.length} pending →
        </Link>
        {tieringUnhealthy && (
          <span
            className="rounded bg-warn-amber/30 px-1.5 py-0.5 text-xs text-foreground"
            title={`${highCount} of ${ranked.length} pending asks are top-tier (${Math.round(
              highShare * 100
            )}%). Above ~5%, "urgent" stops meaning urgent — re-tier or resolve (ISA-18.2 distribution discipline).`}
          >
            tiering: {Math.round(highShare * 100)}% high
          </span>
        )}
      </div>

      {flood
        ? groupByKind(ranked).map((g) => <FloodRow key={g.kind} group={g} />)
        : ranked.map((ask) => <Decision key={ask.id} ask={ask} linkedWork={linkedWork} />)}
    </div>
  );
}
