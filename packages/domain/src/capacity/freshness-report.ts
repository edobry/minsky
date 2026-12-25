/**
 * Freshness explanation for each allowance of one assessment (mt#5583).
 *
 * Pure rendering of what the assessment already established; it reads no clock
 * and makes no request. Two questions are kept apart because they have
 * different answers:
 *
 * - **last known** — the newest reading the verified account has, with its
 *   source and age. It stays visible however old it is.
 * - **safe to use** — whether that reading may support a fit right now. It may
 *   not once it is stale, undated, from after the assessment, contradicted by
 *   another fresh source, without a usage value, or of uncertain model scope.
 *
 * The rule is the one `adviseCapacity` applies to fit, so the report cannot
 * call a reading safe that the fit refuses to rely on. Collection health is a
 * caveat, not a block: a cached reading inside its horizon still supports a fit
 * but at reduced confidence, as the assessment already says.
 *
 * "Waiting could help" is stated as a fact about eligibility, never as a time
 * for the next reading: a reset is a time the provider reported, a check is
 * bounded by the refresh policy, and a passive source offers neither.
 */
import type { GapReason } from "./advice";
import type { CollectFailure } from "./collector";
import type { NextCheck } from "./refresh-eligibility";
import type { AllowanceRef, ObservationSummary } from "./provider-assessment";
import type { Availability, Freshness } from "./types";

/** Reasons a reading cannot support a fit. */
export type EvidenceBlock = Extract<
  GapReason,
  | "future-evidence"
  | "conflicting-evidence"
  | "stale-evidence"
  | "unknown-freshness"
  | "unknown-usage"
>;

/** Doubts that lower confidence without removing the reading's standing. */
export type Caveat =
  | "collection-offline"
  | "collection-interrupted"
  | "not-reported"
  | "model-scope-unknown";

const EVIDENCE_BLOCKS: readonly GapReason[] = [
  "future-evidence",
  "conflicting-evidence",
  "stale-evidence",
  "unknown-freshness",
  "unknown-usage",
];

export type CollectionOutcome =
  | { readonly status: "collected" }
  | { readonly status: "cached"; readonly failure: CollectFailure };

export interface CollectionHealth {
  readonly status: "collected" | "cached";
  readonly failure?: CollectFailure;
  readonly availability: Availability;
}

export interface LastKnownBalance {
  readonly usedPercent: number;
  readonly headroomPercent: number | null;
  readonly observedAt: number;
  /** Null when the reading is from after the assessment. */
  readonly ageMs: number | null;
}

export interface WaitingHelp {
  /** The reset time the provider reported, only while the allowance is exhausted and it is ahead. */
  readonly forReset: number | null;
  /** How a newer reading could arrive; says nothing about when. */
  readonly forRefresh: "scheduled-check" | "passive-only" | "none";
}

export interface AllowanceFreshness {
  readonly allowance: AllowanceRef;
  readonly source: string | null;
  readonly observedAt: number | null;
  readonly ageMs: number | null;
  readonly freshness: Freshness;
  readonly expiresAt: number | null;
  readonly lastKnown: LastKnownBalance | null;
  readonly safeToUse: boolean;
  readonly blockedBy: readonly EvidenceBlock[];
  readonly caveats: readonly Caveat[];
  readonly collectionHealth: CollectionHealth;
  readonly wait: WaitingHelp;
}

export interface FreshnessReport {
  readonly allowances: readonly AllowanceFreshness[];
  readonly nextCheck: NextCheck;
}

const isBlock = (gap: GapReason): gap is EvidenceBlock => EVIDENCE_BLOCKS.includes(gap);

function refreshOf(nextCheck: NextCheck): WaitingHelp["forRefresh"] {
  if (nextCheck.kind === "on-demand") return "none";
  if (nextCheck.kind === "passive") return "passive-only";
  return nextCheck.kind === "unavailable" ? "none" : "scheduled-check";
}

function caveatsOf(obs: ObservationSummary): Caveat[] {
  const caveats: Caveat[] = [];
  if (obs.availability === "offline") caveats.push("collection-offline");
  if (obs.availability === "interrupted") caveats.push("collection-interrupted");
  if (!obs.reported) caveats.push("not-reported");
  if (obs.applicability === "uncertain") caveats.push("model-scope-unknown");
  return caveats;
}

function explainOne(
  obs: ObservationSummary,
  collection: CollectionOutcome,
  nextCheck: NextCheck,
  assessedAt: number
): AllowanceFreshness {
  const ageMs =
    obs.observedAt !== null && obs.observedAt <= assessedAt ? assessedAt - obs.observedAt : null;
  const blockedBy = obs.gaps.filter(isBlock);
  const lastKnown =
    obs.usedPercent !== null && obs.observedAt !== null
      ? {
          usedPercent: obs.usedPercent,
          headroomPercent: obs.headroomPercent,
          observedAt: obs.observedAt,
          ageMs,
        }
      : null;
  return {
    allowance: obs.allowance,
    source: obs.source,
    observedAt: obs.observedAt,
    ageMs,
    freshness: obs.freshness,
    expiresAt: obs.expiresAt,
    lastKnown,
    safeToUse:
      obs.freshness === "fresh" && obs.applicability === "applies" && blockedBy.length === 0,
    blockedBy,
    caveats: caveatsOf(obs),
    collectionHealth:
      collection.status === "cached"
        ? { status: "cached", failure: collection.failure, availability: obs.availability }
        : { status: "collected", availability: obs.availability },
    wait: {
      forReset:
        obs.exhaustion === "exhausted" && obs.resetAt !== null && obs.resetAt > assessedAt
          ? obs.resetAt
          : null,
      forRefresh: refreshOf(nextCheck),
    },
  };
}

export function explainFreshness(input: {
  readonly observations: readonly ObservationSummary[];
  readonly collection: CollectionOutcome;
  readonly nextCheck: NextCheck;
  readonly assessedAt: number;
}): FreshnessReport {
  return {
    allowances: input.observations.map((obs) =>
      explainOne(obs, input.collection, input.nextCheck, input.assessedAt)
    ),
    nextCheck: input.nextCheck,
  };
}
