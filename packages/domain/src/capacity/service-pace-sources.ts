/** Convert already owner-bound private observations. Never run a client or infer a missing duration. */
import type { AntigravityPlan } from "./antigravity";
import type { GrokPlan } from "./grok";
import { codexObservationView, type CodexPage } from "./codex-observation";
import { PACE_MAX_READING_AGE_MS } from "./pace-measure";
import { planInForce, type StoredPacePlan } from "./pace-plan";
import type { RecentReading } from "./recent-history";
import { CODEX_FRESH_MS } from "./reset-meters";
import { FABLE_SCOPE, SAME_RENEWAL_MS, SHARED_SCOPE, WEEK_MINUTES } from "./reset-use";
import type { PaceCheck } from "./service-pace";

interface Source {
  readonly now: number;
  readonly owner: string | null;
  readonly holds?: readonly string[];
}

interface CodexInput extends Source {
  readonly controlsExpireAt?: number;
  readonly page: CodexPage | null;
}

export function checksForCodex({
  now,
  owner,
  page,
  controlsExpireAt,
  holds = [],
}: CodexInput): PaceCheck[] {
  if (!owner || !page) return [];
  const { current, changes } = codexObservationView(page, owner, now);
  if (!current || !current.plan) return [];
  const { checkedAt, observedAt } = current;
  const expiresAt = Math.min(observedAt + CODEX_FRESH_MS, controlsExpireAt ?? Infinity);
  const { records, prior } = page;
  const first = records.at(-2);
  function replacement(durationMinutes: number, resetAt: number) {
    if (
      !current ||
      first?.kind !== "observed" ||
      first.binding !== owner ||
      first.plan !== current.plan ||
      first.observedAt >= observedAt ||
      !first.windows.some((w) => w.durationMinutes === durationMinutes && w.resetAt === resetAt)
    )
      return;
    // An unused window can advance with the clock before its end settles.
    // Cross only contiguous, unused observations of this same rolling limit.
    // The first two equal ends still have to match the exact prior baseline.
    let candidate = first;
    let candidateEnd = resetAt;
    for (let i = records.length - 3; i >= -1; i--) {
      const last = i < 0 ? prior : records[i];
      if (last?.kind !== "observed" || last.binding !== owner || last.plan !== current.plan) return;
      const window = last.windows.find((w) => w.durationMinutes === durationMinutes);
      if (!window || window.resetAt > candidateEnd) return;
      // The comparison can miss the first matching pair. Walk back through
      // that settled period only, retaining the newest balance for the read.
      if (window.resetAt === candidateEnd) {
        if (candidateEnd !== resetAt) return;
        candidate = last;
        continue;
      }
      if (candidateEnd - window.resetAt <= SAME_RENEWAL_MS) {
        if (
          window.usedPercent !== 0 ||
          candidate.observedAt - last.observedAt >= CODEX_FRESH_MS ||
          last.observedAt + durationMinutes * 60_000 - window.resetAt > SAME_RENEWAL_MS
        )
          return;
        candidate = last;
        candidateEnd = window.resetAt;
        continue;
      }
      const change = changes.find(
        (c) => !c.planChanged && c.from === last.observedAt && c.to === candidate.observedAt
      );
      const period = change?.periods.find(
        (p) =>
          p.durationMinutes === durationMinutes &&
          p.resetAt === candidateEnd &&
          p.previousResetAt === window.resetAt &&
          p.previousResetAt > first.observedAt
      );
      if (!change || !period) return;
      return {
        ...period,
        resetAt,
        subject: owner,
        from: change.from,
        to: first.observedAt,
        confirmedAt: observedAt,
      };
    }
  }
  return current.windows.map(({ durationMinutes, usedPercent, resetAt }) => ({
    program: "codex",
    subject: owner,
    holds,
    allowance: { limitId: "codex", scope: "none", durationMinutes },
    expectedBy: expiresAt,
    replacement: replacement(durationMinutes, resetAt),
    reading: { subject: owner, observedAt, receivedAt: checkedAt, expiresAt, resetAt, usedPercent },
  }));
}

interface ClaudeInput extends Source {
  /** Only a previously verified plan binding for the same private subscription. */
  readonly previous?: Pick<PaceCheck, "subject" | "plan" | "allowance"> & {
    readonly resetAt: number | null;
  };
  readonly readings: readonly RecentReading[] | null;
  readonly plans: readonly StoredPacePlan[] | null;
}

/** Every supplied row and plan belongs to this same owner. Keep only real windows.
 * Retain ties that disagree so the comparison marks the result unverified. */
export function checksForClaude({
  now,
  owner,
  readings,
  plans,
  previous,
  holds = [],
}: ClaudeInput): PaceCheck[] {
  if (!owner || !readings) return [];
  const latest = new Map<string, RecentReading[]>();
  for (const row of readings) {
    if (
      row.observedAt > now ||
      row.receivedAt > now ||
      (row.scope !== SHARED_SCOPE && row.scope !== FABLE_SCOPE)
    )
      continue;
    const key = JSON.stringify([row.scope, row.durationMinutes, row.limitId]);
    const group = latest.get(key);
    const first = group?.[0];
    if (!first || first.observedAt < row.observedAt) latest.set(key, [row]);
    else if (
      group &&
      first.observedAt === row.observedAt &&
      (first.resetAt !== row.resetAt || first.usedPercent !== row.usedPercent)
    )
      group.push(row);
  }
  const applied = plans && planInForce(plans, now);
  const stored = applied?.state === "active" ? applied.stored : null;
  const shared = [...latest.values()]
    .flat()
    .filter((r) => r.scope === SHARED_SCOPE && r.durationMinutes === WEEK_MINUTES);

  const anchor = shared.length === 1 ? shared[0] : null;
  const sharedVerified =
    anchor &&
    anchor.usedPercent !== null &&
    anchor.usedPercent >= 0 &&
    anchor.usedPercent <= 100 &&
    anchor.observedAt <= anchor.receivedAt &&
    now - anchor.observedAt <= PACE_MAX_READING_AGE_MS &&
    anchor.resetAt !== null &&
    anchor.resetAt > now;
  // A rolling "latest plan" is not evidence that its reserve belongs to a new week.
  // Preserve the bound week when the collector is between reads, including on restart.
  const original =
    stored &&
    readings.filter(
      (r) =>
        r.scope === SHARED_SCOPE &&
        r.durationMinutes === WEEK_MINUTES &&
        r.limitId === anchor?.limitId &&
        r.observedAt <= stored.plan.chosenAt &&
        r.receivedAt <= stored.recordedAt &&
        r.observedAt <= r.receivedAt &&
        stored.plan.chosenAt - r.observedAt <= PACE_MAX_READING_AGE_MS &&
        r.resetAt !== null &&
        r.resetAt > stored.plan.chosenAt &&
        r.usedPercent !== null &&
        r.usedPercent >= 0 &&
        r.usedPercent <= 100
    );
  const tied =
    stored &&
    sharedVerified &&
    anchor &&
    anchor.resetAt !== null &&
    stored.plan.chosenAt <= stored.recordedAt &&
    stored.recordedAt <= now &&
    ((previous?.subject === owner &&
      previous.allowance.limitId === anchor.limitId &&
      previous.allowance.scope === SHARED_SCOPE &&
      previous.allowance.durationMinutes === WEEK_MINUTES &&
      previous.plan?.revision === stored.seq &&
      previous.resetAt === anchor.resetAt &&
      previous.plan.recordedAt === stored.recordedAt &&
      previous.plan.validUntil !== null &&
      previous.plan.validUntil <= anchor.resetAt) ||
      (original?.length && original.every((r) => r.resetAt === anchor.resetAt)) ||
      (stored.plan.validUntil === anchor.resetAt &&
        stored.plan.chosenAt >= anchor.resetAt - WEEK_MINUTES * 60000));
  const plan = tied && stored ? stored.plan : null;
  const limit = plan ? Math.min(100 - (plan.reservePoints ?? 0), plan.stopLinePercent ?? 100) : 100;
  const reserved =
    limit < 100 && (limit === 0 || shared.some((row) => (row.usedPercent ?? 0) >= limit));
  const restrictions = [
    ...new Set([
      ...holds,
      ...(reserved ? ["reserved"] : []),
      ...(stored && !sharedVerified ? ["shared-unverified"] : []),
      ...(stored && !tied ? ["plan-period-unverified"] : []),
      ...(plans === null ? ["plan-unavailable"] : []),
    ]),
  ];
  return [...latest.values()].flat().map((row) => {
    const { limitId, scope, durationMinutes, observedAt, receivedAt, resetAt, usedPercent } = row;
    const expiresAt = observedAt + PACE_MAX_READING_AGE_MS + 1;
    return {
      program: "claude",
      subject: owner,
      holds: restrictions,
      ...(plan && stored && anchor?.resetAt
        ? {
            plan: {
              revision: stored.seq,
              recordedAt: stored.recordedAt,
              priority: plan.priority,
              validUntil: Math.min(plan.validUntil ?? Infinity, anchor.resetAt),
              limitPercent:
                scope === SHARED_SCOPE && durationMinutes === WEEK_MINUTES ? limit : 100,
            },
          }
        : {}),
      allowance: { limitId, scope, durationMinutes },
      expectedBy: expiresAt,
      reading:
        usedPercent === null
          ? null
          : { subject: owner, observedAt, receivedAt, expiresAt, resetAt, usedPercent },
    };
  });
}

/** Identity and the lease of the observation must come from the enrolled collector.
 * A plan name, the caller's local label and usage output alone provide neither. */
interface SubscriptionInput extends Source {
  readonly subject: string | null;
  readonly observedAt: number;
  readonly receivedAt: number;
  readonly expectedBy: number;
  readonly expiresAt: number;
  readonly entitlement:
    | { readonly kind: "included" }
    | { readonly kind: "trial"; readonly end: number }
    | null;
  readonly plan: AntigravityPlan | GrokPlan;
}

const FIVE_HOUR_MINUTES = 300;

export function checksForSubscription(input: SubscriptionInput): PaceCheck[] {
  const { plan, now, subject, owner, observedAt, receivedAt, entitlement, expectedBy } = input;
  const holds = new Set(input.holds);
  let expiresAt = input.expiresAt;
  if (!entitlement) holds.add("entitlement-unverified");
  if (entitlement?.kind === "trial") {
    if (!Number.isSafeInteger(entitlement.end) || entitlement.end <= now) holds.add("trial-ended");
    expiresAt = Math.min(expiresAt, entitlement.end);
  }
  function check(
    program: "grok" | "antigravity",
    scope: string,
    durationMinutes: number,
    limit: { readonly remainingFraction: number; readonly resetsAt: string | null } | null,
    restrictions: readonly string[]
  ): PaceCheck {
    const reading =
      limit && subject
        ? {
            subject,
            observedAt,
            receivedAt,
            expiresAt,
            resetAt: limit.resetsAt === null ? null : Date.parse(limit.resetsAt),
            usedPercent: 100 - limit.remainingFraction * 100,
          }
        : null;
    return {
      program,
      subject: subject ? owner : null,
      expectedBy,
      reading,
      holds: restrictions,
      allowance: { limitId: program, scope, durationMinutes },
    };
  }

  if ("weekly" in plan) {
    if (plan.paidUsage === "unverified") holds.add("billing-unverified");
    return [check("grok", SHARED_SCOPE, WEEK_MINUTES, plan.weekly, [...holds])];
  }

  return plan.groups.flatMap((group) => {
    const scope = group.models === "Gemini" ? "gemini" : "3p";
    const restrictions = new Set(holds);
    if (!group.weekly?.resetsAt || !group.fiveHour?.resetsAt) restrictions.add("window-unverified");
    if (group.availability === "exhausted") restrictions.add("group-exhausted");
    return [
      check("antigravity", scope, WEEK_MINUTES, group.weekly, [...restrictions]),
      check("antigravity", scope, FIVE_HOUR_MINUTES, group.fiveHour, [...restrictions]),
    ];
  });
}
