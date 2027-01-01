/** A direction is valid only under the conditions under which it was given.
 * Private comparison only. Nothing here claims an answer or starts work. */
import { isDeepStrictEqual } from "node:util";
import { SAME_RENEWAL_MS } from "./reset-use";
import type { PaceCheck, WindowState } from "./service-pace";
import {
  activeDirection,
  sameWindow,
  type PaceDirection,
  type PaceGuide,
} from "./service-pace-guide";

type Key = Pick<PaceDirection, "program" | "subject" | "allowance">;

interface Premise extends Key {
  readonly observedAt: number;
  readonly resetAt: number;
  readonly stopLinePercent: number;
  readonly exhausted: boolean;
  readonly planRevision?: number;
  /** A conditional entitlement or rate can end before its allowance renews. */
  readonly endsAt?: number;
}

type Reason = "renewed" | "refilled" | "exhausted" | "benefit-ended" | "plan-changed" | "unscoped";

export interface PlanContext extends Key {
  readonly revision: number;
  readonly recordedAt: number;
  readonly sourceRef: string;
  readonly scope: "period" | "standing" | "conditional" | "legacy";
  readonly premises: readonly Premise[];
  /** Only a single stated dependency can select an alternative automatically. */
  readonly alternative?: {
    readonly reason: "refilled" | "exhausted";
    readonly policy: PaceDirection;
  };
}

interface Condition {
  readonly resetAt: number;
  readonly exhausted: boolean;
  readonly ended: boolean;
  readonly planRevision?: number;
}

export interface PlanReview extends Key {
  readonly openedAt: number;
  readonly sourceRef: string;
  readonly revision: number;
  readonly previous: PaceDirection;
  readonly reason: Reason;
  readonly conditions: readonly Condition[];
  readonly recommendation: "review-allocation";
  readonly options: readonly ["replace", "retain", "end"];
}

export interface ReviewInput {
  readonly now: number;
  readonly checks: readonly PaceCheck[];
  readonly directions: readonly PaceDirection[];
  readonly contexts?: readonly PlanContext[];
  /** A verified answer and the matching new direction from the trusted record. */
  readonly answers?: readonly { review: PlanReview; policy: PaceDirection }[];
}

export interface TrackedPlan {
  readonly context: PlanContext;
  readonly original: PaceDirection;
  readonly pending: PlanReview | null;
  readonly permitted: PaceDirection | null;
  readonly expiresAt: number | null;
}

function bound(a: PlanContext, b: PaceDirection) {
  return sameWindow(a, b) && a.revision === b.revision && a.recordedAt === b.recordedAt;
}

function confirmedEarly(p: Premise, row: WindowState, checks: readonly PaceCheck[]) {
  const proof = checks.find((c) => sameWindow(c, p))?.replacement;
  return (
    p.program === "codex" &&
    proof &&
    proof.subject === p.subject &&
    proof.durationMinutes === p.allowance.durationMinutes &&
    proof.previousResetAt === p.resetAt &&
    proof.resetAt === row.resetAt &&
    proof.from >= p.observedAt &&
    proof.from < proof.to &&
    proof.to < p.resetAt &&
    proof.confirmedAt > proof.to &&
    proof.confirmedAt === row.observedAt
  );
}

function assess(
  p: Premise,
  input: ReviewInput,
  windows: readonly WindowState[],
  previous?: Condition
) {
  const row = windows.find((w) => sameWindow(w, p));
  const ended = p.endsAt !== undefined && input.now >= p.endsAt;
  const initial: Condition = {
    resetAt: p.resetAt,
    exhausted: p.exhausted,
    ended: false,
    ...(p.planRevision === undefined ? {} : { planRevision: p.planRevision }),
  };
  const last = previous ?? initial;
  const missing = {
    condition: { ...last, ended },
    until: null,
    reason: ended ? ("benefit-ended" as const) : null,
  };
  if (
    !row ||
    row.coverage !== "current" ||
    row.observedAt === null ||
    row.observedAt < p.observedAt ||
    row.resetAt === null ||
    row.usedPercent === null ||
    row.expiresAt === null ||
    (p.planRevision !== undefined &&
      (!row.plan || row.plan.revision < p.planRevision || row.plan.recordedAt > input.now))
  )
    return missing;
  const advanced = row.resetAt > p.resetAt + SAME_RENEWAL_MS;
  if (
    row.resetAt < last.resetAt - SAME_RENEWAL_MS ||
    (advanced &&
      row.observedAt < p.resetAt &&
      Math.abs(row.resetAt - last.resetAt) > SAME_RENEWAL_MS &&
      !confirmedEarly(p, row, input.checks))
  )
    return missing;
  const exhausted = row.usedPercent >= p.stopLinePercent;
  const condition: Condition = {
    resetAt: Math.abs(row.resetAt - last.resetAt) <= SAME_RENEWAL_MS ? last.resetAt : row.resetAt,
    exhausted,
    ended,
    ...(p.planRevision === undefined ? {} : { planRevision: row.plan?.revision }),
  };
  const until = Math.min(
    row.expiresAt,
    row.expectedBy ?? Infinity,
    row.resetAt,
    row.plan?.validUntil ?? Infinity,
    ended ? Infinity : (p.endsAt ?? Infinity)
  );
  let reason: Reason | null = null;
  if (advanced) reason = "renewed";
  else if (ended) reason = "benefit-ended";
  else if (condition.planRevision !== p.planRevision) reason = "plan-changed";
  else if (exhausted !== p.exhausted || (previous && previous.exhausted !== exhausted))
    reason = exhausted ? "exhausted" : "refilled";
  return { condition, until, reason };
}

function permission(
  input: ReviewInput,
  plan: Pick<TrackedPlan, "context" | "original" | "pending">,
  windows: readonly WindowState[],
  candidate?: PaceDirection
): TrackedPlan {
  const { context, original, pending } = plan;
  const { now } = input;
  const matches = isDeepStrictEqual(candidate, original);
  const blocked = { ...plan, permitted: null, expiresAt: null };
  if (context.scope === "standing")
    return { ...blocked, permitted: matches || original.mode === "pause" ? original : null };
  const facts = context.premises.map((p, i) => assess(p, input, windows, pending?.conditions[i]));
  const conditions = facts.map((f) => f.condition);
  const complete = facts.length > 0 && facts.every((f) => f.until !== null && f.until > now);
  const expiresAt = complete ? Math.min(...facts.map((f) => f.until ?? 0)) : null;
  const reason =
    facts.find((f) => f.reason)?.reason ?? (context.scope === "legacy" ? "unscoped" : null);
  const alternative = context.alternative;
  if (
    matches &&
    complete &&
    !pending &&
    context.scope === "conditional" &&
    alternative &&
    facts.length === 1 &&
    alternative.reason === reason &&
    bound(context, alternative.policy) &&
    alternative.policy.validUntil <= original.validUntil &&
    now < alternative.policy.validUntil
  )
    return { ...plan, expiresAt, permitted: alternative.policy };
  if (!reason && !pending) {
    if (!complete || !matches || context.premises.some((p) => p.resetAt <= now)) return blocked;
    return { ...plan, permitted: original, expiresAt };
  }
  // Reuse the exact request, even if the source has since disappeared. A changed
  // premise supersedes an old response, including in the middle of an absence.
  const review: PlanReview =
    pending && isDeepStrictEqual(pending.conditions, conditions)
      ? pending
      : {
          program: context.program,
          subject: context.subject,
          allowance: context.allowance,
          sourceRef: context.sourceRef,
          revision: context.revision,
          previous: original,
          reason: reason ?? pending?.reason ?? "unscoped",
          openedAt: now,
          conditions,
          recommendation: "review-allocation",
          options: ["replace", "retain", "end"],
        };
  const answers = input.answers?.filter((a) => isDeepStrictEqual(a.review, review)) ?? [];
  if (
    complete &&
    candidate &&
    pending === review &&
    answers.length === 1 &&
    isDeepStrictEqual(answers[0]?.policy, candidate) &&
    candidate.recordedAt >= review.openedAt &&
    candidate.recordedAt > context.recordedAt &&
    candidate.recordedAt <= now &&
    candidate.revision > context.revision &&
    candidate.validUntil > now
  ) {
    const premises = context.premises.map((p, i) => {
      const fact = conditions[i];
      if (!fact) throw new Error("Missing plan condition");
      const { endsAt, ...rest } = p;
      return {
        ...rest,
        observedAt: candidate.recordedAt,
        resetAt: fact.resetAt,
        exhausted: fact.exhausted,
        ...(fact.ended || endsAt === undefined ? {} : { endsAt }),
        ...(fact.planRevision === undefined ? {} : { planRevision: fact.planRevision }),
      };
    });
    const { program, subject, allowance, revision, recordedAt } = candidate;
    return {
      context: {
        program,
        subject,
        allowance,
        revision,
        recordedAt,
        scope: "period",
        sourceRef: context.sourceRef,
        premises,
      },
      original: candidate,
      permitted: candidate,
      pending: null,
      expiresAt,
    };
  }
  return { ...blocked, pending: review };
}

function valid(context: PlanContext) {
  return (
    context.sourceRef.trim().length > 0 &&
    context.subject.trim().length > 0 &&
    context.premises.every(
      (p) =>
        p.subject.trim().length > 0 &&
        Number.isSafeInteger(p.observedAt) &&
        p.observedAt > 0 &&
        p.observedAt <= context.recordedAt &&
        Number.isSafeInteger(p.resetAt) &&
        p.resetAt > p.observedAt &&
        p.stopLinePercent >= 0 &&
        p.stopLinePercent <= 100 &&
        (p.endsAt === undefined || (Number.isSafeInteger(p.endsAt) && p.endsAt > p.observedAt))
    )
  );
}

export function reviewPlans(
  input: ReviewInput,
  windows: readonly WindowState[],
  prior: readonly TrackedPlan[] = [],
  accepted: readonly PaceDirection[] = []
) {
  const targets = [...prior.map((p) => p.context)];
  for (const context of input.contexts ?? [])
    if (!targets.some((c) => sameWindow(c, context))) targets.push(context);
  const openedReviews: PlanReview[] = [];
  const pendingReviews: PlanReview[] = [];
  const plans: TrackedPlan[] = [];
  const unresolved: PlanContext[] = [];
  for (const target of targets) {
    const old = prior.find((p) => sameWindow(target, p.context));
    const stated = (input.contexts ?? []).filter((c) => sameWindow(c, target));
    const given = input.directions.filter((d) => sameWindow(target, d));
    const current = given.length === 1 ? given[0] : undefined;
    const context = stated[0];
    const conflict =
      stated.length > 1 ||
      (context &&
        (!valid(context) ||
          (old &&
            context.revision === old.context.revision &&
            !isDeepStrictEqual(context, old.context))));
    const priorPolicy = accepted.find((d) => sameWindow(target, d));
    // A newer, independent pause supersedes this review. Retire the obsolete
    // context so the cycle retains the pause as its last accepted direction.
    if (
      old &&
      current?.mode === "pause" &&
      !conflict &&
      (!context || context.revision < current.revision) &&
      current.revision > old.context.revision &&
      current.recordedAt > old.context.recordedAt &&
      (!priorPolicy ||
        (current.revision > priorPolicy.revision && current.recordedAt >= priorPolicy.recordedAt))
    ) {
      const window = windows.find((row) => sameWindow(row, current));
      if (window && activeDirection({ window, now: input.now, direction: current })) continue;
    }
    // Apply the same high-water rule even when context arrives after the direction.
    // A late premise cannot replace an already accepted pause or revision.
    if (
      !old &&
      priorPolicy &&
      context &&
      (context.revision < priorPolicy.revision ||
        context.recordedAt < priorPolicy.recordedAt ||
        (context.revision === priorPolicy.revision && !isDeepStrictEqual(current, priorPolicy)))
    ) {
      if (priorPolicy.mode !== "pause") unresolved.push(target);
      continue;
    }
    const fresh =
      !conflict &&
      context &&
      current &&
      bound(context, current) &&
      context.recordedAt <= input.now &&
      (!old ||
        (context.revision > old.context.revision && context.recordedAt > old.context.recordedAt));
    const base = fresh && current && context ? { context, original: current, pending: null } : old;
    if (!base || conflict) unresolved.push(target);
    if (!base) continue;
    const next = conflict
      ? { ...base, permitted: null, expiresAt: null }
      : permission(input, base, windows, current);
    if (next.pending) {
      pendingReviews.push(next.pending);
      if (!isDeepStrictEqual(next.pending, old?.pending)) openedReviews.push(next.pending);
    }
    plans.push(next);
  }
  return { plans, unresolved, openedReviews, pendingReviews };
}

/** Never extend dependent evidence when a passive reader recomputes arithmetic. */
export function limitGuide(
  guide: PaceGuide,
  plan: TrackedPlan | undefined,
  now: number
): PaceGuide {
  if (!plan) return guide;
  if (!guide.policy || !plan.permitted) return { ...guide, priority: [] };
  if (plan.expiresAt === null) return guide;
  const expiresAt = Math.min(plan.expiresAt, guide.expiresAt ?? plan.expiresAt);
  if (expiresAt > now) return { ...guide, expiresAt };
  return {
    ...guide,
    expiresAt,
    policy: null,
    mode: guide.window.holds.length ? "held" : "unverified",
    pointsPerHour: null,
    priority: [],
    band: null,
  };
}
