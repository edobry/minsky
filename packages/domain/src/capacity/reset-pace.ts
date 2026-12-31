import type { measuredResetPace } from "./reset-meters";
import type { ResetBudget } from "./reset-budget";
import type { ResetInterval } from "./reset-interval";
import type { assessResetHost } from "./reset-host";

const TICK = 60_000;
const SOURCE = "https://x.com/thsottiaux/status/";
export const RESET_PACES = ["hold", "reduced", "normal", "elevated", "push"] as const;
type Pace = (typeof RESET_PACES)[number];
type Stage = "prepare" | "accelerate" | "reduce" | "verify" | "ended";
type Budget = Pick<
  ResetBudget,
  | "jobs"
  | "usablePoints"
  | "feasible"
  | "reason"
  | "validUntil"
  | "recentPointsPerHour"
  | "targetPointsPerHour"
>;

/** Derived only from an accepted, normalized notice. A missing verification expires admission. */
export interface ResetOffer {
  readonly id: string;
  readonly sourceUrl: string;
  readonly announcedAt: number;
  readonly deadline: number;
  readonly status: "scheduled" | "cancelled" | "confirmed" | "uncertain";
  readonly checkedAt: number;
  /** Timing interpretation is transient. Old records carry neither field. */
  readonly bound?: "by" | "at";
  readonly updatedAt?: number;
  readonly verifiedUntil: number | null;
  readonly forecast: null;
}

export interface ResetPaceInput {
  readonly now: number;
  readonly offer: ResetOffer | null;
  readonly interval: ResetInterval;
  /** Loaded only from this verified account's journal, never from a tracker. */
  readonly priorEnd: { id: string; by: number } | null;
  readonly readings: {
    observedAt: number;
    receivedAt: number;
    renewal: number;
    matched: boolean;
    exhausted?: true;
  } | null;
  readonly policy:
    | { approved: boolean; enabled: boolean; until: number }
    | { supervisorOnly: true; enabled: boolean; until: number };
  readonly host: ReturnType<typeof assessResetHost>;
  readonly budget: Budget | null;
  readonly measured?: ReturnType<typeof measuredResetPace>;
  readonly applied: Pace | null;
}

type Status = ResetOffer["status"] | "none" | "expired";
const valid = (n: number) => Number.isSafeInteger(n) && n > 0 && n < 8.64e15;

function safeSource(offer: ResetOffer | null, now: number) {
  if (
    !offer ||
    !valid(now) ||
    !valid(offer.announcedAt) ||
    !valid(offer.deadline) ||
    offer.announcedAt > now ||
    offer.announcedAt >= offer.deadline ||
    !/^[1-9]\d{0,19}$/.test(offer.id) ||
    offer.sourceUrl !== SOURCE + offer.id
  )
    return null;
  return offer;
}

function validUntil(readings: ResetPaceInput["readings"], now: number) {
  if (!readings || !readings.matched) return 0;
  const { observedAt, receivedAt, renewal } = readings;
  if (
    ![observedAt, receivedAt, renewal].every(valid) ||
    observedAt > receivedAt ||
    receivedAt > now
  )
    return 0;
  // Two one-minute sample intervals allow a collection and its write to finish on different ticks.
  return Math.min(observedAt + 2 * TICK, renewal);
}

function terminal(offer: ResetOffer | null, input: ResetPaceInput) {
  if (!offer) return null;
  const { priorEnd, interval, now } = input;
  if (priorEnd?.id === offer.id && priorEnd.by <= now && priorEnd.by > offer.announcedAt)
    return priorEnd;
  if (
    interval.status !== "observed" ||
    !valid(interval.after) ||
    !valid(interval.by) ||
    interval.after < offer.announcedAt ||
    interval.by <= interval.after ||
    interval.by > now
  )
    return null;
  return { id: offer.id, by: interval.by };
}

/** The caller authenticates the account before reading its journal. Each additional start
 * has a one-tick ceiling. No old period, published prediction or late offset buys extra time. */
export function decideResetPace(input: ResetPaceInput) {
  const { now, budget, interval, policy, host } = input;
  const offer = safeSource(input.offer, now);
  const finishBy = offer?.deadline ?? null;
  const end = terminal(offer, input);
  const freshUntil = validUntil(input.readings, now);
  const next = now + TICK;
  const comparison = input.measured;
  const usableEstimate =
    comparison &&
    freshUntil > now &&
    finishBy !== null &&
    finishBy > now &&
    !end &&
    offer?.status === "scheduled" &&
    interval.status === "pending" &&
    comparison.to > now - 2 * TICK &&
    comparison.to <= now &&
    comparison.from < comparison.to &&
    [
      comparison.low,
      comparison.high,
      comparison.recentPointsPerHour,
      comparison.targetPointsPerHour,
    ].every((v) => Number.isFinite(v) && v >= 0)
      ? comparison
      : null;
  const measuredRequired = input.measured !== undefined;

  function reply(stage: Stage, status: Status, recommended: Pace, reason: string, checkAt = next) {
    const active = stage === "accelerate";
    const confirmation: "observed" | "pending" | "unknown" = end
      ? "observed"
      : (interval.status === "pending" || interval.status === "candidate") && offer
        ? "pending"
        : "unknown";
    const expiresAt = Math.min(next, checkAt);
    const refresh = stage === "verify" || (stage !== "ended" && !!offer && freshUntil <= now);
    return {
      version: 1 as const,
      stage,
      end,
      starts: active ? 1 : 0,
      expiresAt,
      nextCheckAt: expiresAt,
      finishBy,
      refresh,
      outlook: {
        asOf: now,
        status,
        announcedAt: offer?.announcedAt ?? null,
        deadline: offer?.deadline ?? null,
        sourceUrl: offer?.sourceUrl ?? null,
        forecast: null,
        confirmation,
        expiresAt,
        usablePoints: active || recommended === "elevated" ? (budget?.usablePoints ?? null) : null,
        targetPointsPerHour: measuredRequired
          ? (usableEstimate?.targetPointsPerHour ?? null)
          : active
            ? (budget?.targetPointsPerHour ?? null)
            : null,
        recentPointsPerHour: measuredRequired
          ? (usableEstimate?.recentPointsPerHour ?? null)
          : freshUntil > now
            ? (budget?.recentPointsPerHour ?? null)
            : null,
        recommended,
        applied: input.applied,
        reason,
        gains: null,
      },
    };
  }

  if (!offer || finishBy === null)
    return reply(
      "prepare",
      input.offer ? "uncertain" : "none",
      "normal",
      "No dated reset to plan around."
    );
  if (end)
    return reply(
      "ended",
      "confirmed",
      "normal",
      "The account entered a new week. The extra allocation has ended."
    );
  if (offer.status === "cancelled")
    return reply("ended", "cancelled", "normal", "The announcement was cancelled.");
  if (now >= offer.deadline)
    return reply(
      "verify",
      "expired",
      "normal",
      "The stated time has passed. Check the account before counting a refill."
    );
  if (offer.status === "confirmed")
    return reply(
      "verify",
      "uncertain",
      "normal",
      "A public report is awaiting confirmation on this account."
    );
  if (
    offer.status !== "scheduled" ||
    !valid(offer.checkedAt) ||
    offer.checkedAt > now ||
    offer.checkedAt < offer.announcedAt ||
    offer.verifiedUntil === null ||
    !valid(offer.verifiedUntil) ||
    offer.verifiedUntil <= now ||
    offer.verifiedUntil > offer.deadline
  ) {
    return reply("prepare", "uncertain", "normal", "The schedule needs fresh, matching evidence.");
  }
  const boundary = Math.min(offer.deadline, offer.verifiedUntil);
  if (interval.status !== "pending") {
    const reason =
      interval.status === "observed"
        ? "The account observation does not match the announcement or current time."
        : interval.reason;
    return reply("verify", "scheduled", "normal", reason, boundary);
  }
  const adviceOnly = "supervisorOnly" in policy;
  if (
    !policy.enabled ||
    (!adviceOnly && !policy.approved) ||
    !valid(policy.until) ||
    policy.until <= now
  )
    return reply(
      "prepare",
      "scheduled",
      "normal",
      "No current authorization for extra starts.",
      boundary
    );
  if (freshUntil <= now)
    return reply(
      "verify",
      "scheduled",
      "normal",
      "Waiting for two matching quota sources.",
      boundary
    );
  const until = Math.min(freshUntil, boundary, finishBy, policy.until);
  if (input.readings?.exhausted)
    return reply(
      "reduce",
      "scheduled",
      "normal",
      "A current Codex limit is exhausted. Keep extra work off.",
      until
    );
  if (
    usableEstimate &&
    (usableEstimate.low > usableEstimate.targetPointsPerHour ||
      (adviceOnly && usableEstimate.recentPointsPerHour > usableEstimate.targetPointsPerHour))
  ) {
    // A whole-point counter can straddle the target. Don't claim a definite shortfall,
    // but don't suggest maintaining a rate that projects early exhaustion either.
    const clear = usableEstimate.low > usableEstimate.targetPointsPerHour;
    const reason = clear
      ? "Codex is on course to run out before the announced reset. Start fewer tasks in parallel and continue ordinary work."
      : "Codex may run out early at this rate. Limit new starts while the rounded readings settle.";
    return reply(
      clear || !host.light ? "reduce" : "prepare",
      "scheduled",
      "reduced",
      host.light ? reason : `${reason} ${host.reason}`,
      until
    );
  }
  if (!host.light) return reply("reduce", "scheduled", "normal", host.reason, until);
  if (measuredRequired && !usableEstimate)
    return reply(
      "prepare",
      "scheduled",
      "normal",
      "Waiting for a consistent half hour of this week's usage.",
      until
    );
  if (usableEstimate && usableEstimate.low === usableEstimate.targetPointsPerHour)
    return reply(
      "prepare",
      "scheduled",
      "normal",
      "Recent work is already using quota fast enough. No extra starts.",
      until
    );
  if (
    !budget ||
    !Number.isSafeInteger(budget.jobs) ||
    budget.jobs <= 0 ||
    budget.validUntil === null ||
    !valid(budget.validUntil) ||
    budget.validUntil <= now ||
    budget.usablePoints === null ||
    !Number.isFinite(budget.usablePoints) ||
    budget.usablePoints <= 0 ||
    budget.usablePoints > 100 ||
    budget.recentPointsPerHour === null ||
    !Number.isFinite(budget.recentPointsPerHour) ||
    budget.recentPointsPerHour < 0 ||
    budget.targetPointsPerHour === null ||
    !Number.isFinite(budget.targetPointsPerHour) ||
    budget.targetPointsPerHour <= 0
  )
    return reply(
      "prepare",
      "scheduled",
      "normal",
      usableEstimate && usableEstimate.high < usableEstimate.targetPointsPerHour
        ? "Below the target pace, but no measured work fits a verified budget. No extra starts."
        : "Waiting for a verified work budget. No extra starts.",
      until
    );
  if (adviceOnly) {
    // Consumption uncertainty that spans the target is insufficient reason to speed up.
    if (usableEstimate && usableEstimate.high < usableEstimate.targetPointsPerHour)
      return reply(
        "prepare",
        "scheduled",
        "elevated",
        "Below the target pace. The Conductor supervisor can consider one review on supplied material.",
        Math.min(until, budget.validUntil)
      );
    return reply(
      "prepare",
      "scheduled",
      "normal",
      "There is no clear shortfall in the current pace.",
      until
    );
  }
  return reply(
    "accelerate",
    "scheduled",
    "push",
    budget.reason,
    Math.min(until, budget.validUntil)
  );
}
export type ResetDecision = ReturnType<typeof decideResetPace> & {
  readonly outlook: { readonly appliedAt?: number; readonly appliedMinutesPerHour?: number };
};
