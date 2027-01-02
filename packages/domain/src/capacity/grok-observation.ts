/** Idle Grok Build observation. A scheduled end is a cue to check, never a refill. */
import type { GrokPlan } from "./grok";

export type GrokContinuity = "same" | "changed" | "unknown" | "unauthenticated";
export type GrokCleanup = "witnessed" | "missing" | "pending";
export type GrokTrial = { kind: "unknown" } | { kind: "none" } | { kind: "ends"; endsAt: number };

export interface GrokHolds {
  readonly claude: string;
  readonly codex: string;
  readonly grok: string;
}

export interface GrokAcceptedSample {
  readonly owner: string;
  readonly plan: string;
  readonly remainingFraction: number;
  readonly resetsAt: string;
  readonly observedAt: number;
  readonly receivedAt: number;
  readonly trialEndsAt: number | null;
}

export type GrokChangeKind =
  | "renewed"
  | "corrected"
  | "exhausted"
  | "outage"
  | "auth-lost"
  | "account-changed"
  | "continuity-unknown"
  | "trial-ended"
  | "late"
  | "cleanup-missing"
  | "plan-changed";

export interface GrokChange {
  readonly key: string;
  readonly kind: GrokChangeKind;
  readonly observedAt: number;
  readonly previousResetsAt: string | null;
  readonly resetsAt: string | null;
}

export interface GrokObservationState {
  readonly accepted: GrokAcceptedSample | null;
  readonly lastChange: GrokChange | null;
  readonly pendingCleanup: boolean;
}

export interface GrokObservationInput {
  readonly now: number;
  readonly receivedAt: number;
  readonly owner: string | null;
  readonly continuity: GrokContinuity;
  readonly trial: GrokTrial;
  readonly cleanup: GrokCleanup;
  readonly plan: GrokPlan;
  readonly holds: GrokHolds;
}

export interface GrokObservationResult {
  readonly state: GrokObservationState;
  readonly change: GrokChange | null;
  readonly availability: "headroom" | "exhausted" | "unknown";
  readonly actionable: boolean;
  readonly eligibleUntil: number | null;
  readonly holds: GrokHolds;
}

export function emptyGrokObservation(): GrokObservationState {
  return { accepted: null, lastChange: null, pendingCleanup: false };
}

function change(
  kind: GrokChangeKind,
  observedAt: number,
  previousResetsAt: string | null,
  resetsAt: string | null
): GrokChange {
  return {
    key: `${kind}:${previousResetsAt ?? "none"}:${resetsAt ?? "none"}:${observedAt}`,
    kind,
    observedAt,
    previousResetsAt,
    resetsAt,
  };
}

function trialEnd(trial: GrokTrial): number | null {
  return trial.kind === "ends" ? trial.endsAt : null;
}

function eligibleUntil(sample: GrokAcceptedSample | null, trial: GrokTrial, now: number) {
  const weekly = sample ? Date.parse(sample.resetsAt) : null;
  const trialAt = trialEnd(trial) ?? sample?.trialEndsAt ?? null;
  const ends = [weekly, trialAt].filter((value): value is number => value !== null);
  if (!ends.length) return null;
  const until = Math.min(...ends);
  return until > now ? until : until;
}

function sameChange(previous: GrokChange | null, next: GrokChange | null) {
  if (!previous || !next) return false;
  return (
    previous.kind === next.kind &&
    previous.previousResetsAt === next.previousResetsAt &&
    previous.resetsAt === next.resetsAt
  );
}

function result(
  state: GrokObservationState,
  next: GrokChange | null,
  availability: GrokObservationResult["availability"],
  actionable: boolean,
  input: GrokObservationInput
): GrokObservationResult {
  const recorded = sameChange(state.lastChange, next) ? null : next;
  // The live client reports no trial signal. Keep the dated sample, withhold action.
  const trialUnknown = input.trial.kind === "unknown";
  return {
    state: { ...state, lastChange: recorded ?? state.lastChange },
    change: recorded,
    availability: trialUnknown ? "unknown" : availability,
    actionable: trialUnknown ? false : actionable,
    eligibleUntil: eligibleUntil(state.accepted, input.trial, input.now),
    holds: input.holds,
  };
}

function usable(plan: GrokPlan) {
  return Boolean(plan.weekly && plan.plan);
}

/** Classify one injected reading against the last accepted sample. */
export function applyGrokObservation(
  previous: GrokObservationState,
  input: GrokObservationInput
): GrokObservationResult {
  const prior = previous.accepted;
  if (input.cleanup !== "witnessed") {
    return result(
      { ...previous, pendingCleanup: true },
      change("cleanup-missing", input.now, prior?.resetsAt ?? null, null),
      "unknown",
      false,
      input
    );
  }
  if (input.receivedAt < (prior?.receivedAt ?? 0) || input.receivedAt > input.now) {
    return result(
      previous,
      change("late", input.now, prior?.resetsAt ?? null, prior?.resetsAt ?? null),
      prior ? (prior.remainingFraction === 0 ? "exhausted" : "headroom") : "unknown",
      false,
      input
    );
  }
  if (input.continuity === "unauthenticated") {
    return result(
      previous,
      change("auth-lost", input.now, prior?.resetsAt ?? null, null),
      "unknown",
      false,
      input
    );
  }
  if (input.continuity === "unknown" || !input.owner) {
    return result(
      previous,
      change("continuity-unknown", input.now, prior?.resetsAt ?? null, null),
      "unknown",
      false,
      input
    );
  }
  const trialAt = trialEnd(input.trial);
  if (trialAt !== null && trialAt <= input.now) {
    return result(
      previous,
      change("trial-ended", input.now, prior?.resetsAt ?? null, prior?.resetsAt ?? null),
      "unknown",
      false,
      input
    );
  }
  if (!usable(input.plan) || !input.plan.weekly || !input.plan.plan) {
    return result(
      previous,
      change("outage", input.now, prior?.resetsAt ?? null, null),
      "unknown",
      false,
      input
    );
  }
  const sample: GrokAcceptedSample = {
    owner: input.owner,
    plan: input.plan.plan,
    remainingFraction: input.plan.weekly.remainingFraction,
    resetsAt: input.plan.weekly.resetsAt,
    observedAt: input.now,
    receivedAt: input.receivedAt,
    trialEndsAt: trialAt,
  };
  if (input.continuity === "changed" || (prior && prior.owner !== input.owner)) {
    const next = { accepted: sample, lastChange: previous.lastChange, pendingCleanup: false };
    return result(
      next,
      change("account-changed", input.now, prior?.resetsAt ?? null, sample.resetsAt),
      "unknown",
      false,
      input
    );
  }
  if (!prior) {
    const next = { accepted: sample, lastChange: previous.lastChange, pendingCleanup: false };
    return result(
      next,
      null,
      sample.remainingFraction === 0 ? "exhausted" : "headroom",
      sample.remainingFraction > 0,
      input
    );
  }
  if (sample.remainingFraction === 0 && prior.remainingFraction > 0) {
    const next = { accepted: sample, lastChange: previous.lastChange, pendingCleanup: false };
    return result(
      next,
      change("exhausted", input.now, prior.resetsAt, sample.resetsAt),
      "exhausted",
      false,
      input
    );
  }
  const priorEnd = Date.parse(prior.resetsAt);
  const nextEnd = Date.parse(sample.resetsAt);
  if (nextEnd > priorEnd && input.now >= priorEnd) {
    const next = { accepted: sample, lastChange: previous.lastChange, pendingCleanup: false };
    return result(
      next,
      change("renewed", input.now, prior.resetsAt, sample.resetsAt),
      sample.remainingFraction === 0 ? "exhausted" : "headroom",
      sample.remainingFraction > 0,
      input
    );
  }
  if (sample.plan !== prior.plan) {
    const next = { accepted: sample, lastChange: previous.lastChange, pendingCleanup: false };
    return result(
      next,
      change("plan-changed", input.now, prior.resetsAt, sample.resetsAt),
      "unknown",
      false,
      input
    );
  }
  if (
    sample.resetsAt !== prior.resetsAt ||
    sample.remainingFraction !== prior.remainingFraction ||
    sample.trialEndsAt !== prior.trialEndsAt
  ) {
    const next = { accepted: sample, lastChange: previous.lastChange, pendingCleanup: false };
    return result(
      next,
      change("corrected", input.now, prior.resetsAt, sample.resetsAt),
      sample.remainingFraction === 0 ? "exhausted" : "headroom",
      sample.remainingFraction > 0,
      input
    );
  }
  const next = { accepted: sample, lastChange: previous.lastChange, pendingCleanup: false };
  return result(
    next,
    null,
    sample.remainingFraction === 0 ? "exhausted" : "headroom",
    sample.remainingFraction > 0,
    input
  );
}

/** One private change record for the coordinator. Duplicate reads keep the same key. */
export function grokChangeForCoordinator(state: GrokObservationState) {
  if (!state.lastChange) return null;
  const { key, kind, observedAt, previousResetsAt, resetsAt } = state.lastChange;
  return { key, kind, observedAt, previousResetsAt, resetsAt };
}
