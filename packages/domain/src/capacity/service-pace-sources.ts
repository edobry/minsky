/** Convert already owner-bound private observations. Never run a client or infer a missing duration. */
import type { AntigravityPlan } from "./antigravity";
import type { GrokPlan } from "./grok";
import { codexObservationView, type CodexPage } from "./codex-observation";
import { PACE_MAX_READING_AGE_MS } from "./pace-measure";
import { planInForce, type StoredPacePlan } from "./pace-plan";
import type { RecentReading } from "./recent-history";
import { CODEX_FRESH_MS } from "./reset-meters";
import { FABLE_SCOPE, SHARED_SCOPE, WEEK_MINUTES } from "./reset-use";
import type { PaceCheck } from "./service-pace";

interface Source {
  readonly now: number;
  readonly owner: string | null;
  readonly holds?: readonly string[];
}

interface CodexInput extends Source {
  readonly page: CodexPage | null;
}

export function checksForCodex({ now, owner, page, holds = [] }: CodexInput): PaceCheck[] {
  if (!owner || !page) return [];
  const { current, changes } = codexObservationView(page, owner, now);
  if (!current || !current.plan) return [];
  const { checkedAt, observedAt } = current;
  const expiresAt = observedAt + CODEX_FRESH_MS;
  const first = page.records.at(-2);
  const last = page.records.at(-3) ?? page.prior;
  function replacement(durationMinutes: number, resetAt: number) {
    if (
      !current ||
      first?.kind !== "observed" ||
      last?.kind !== "observed" ||
      last.binding !== owner ||
      first.binding !== owner ||
      first.plan !== current.plan ||
      last.plan !== current.plan ||
      first.observedAt >= observedAt ||
      !first.windows.some((w) => w.durationMinutes === durationMinutes && w.resetAt === resetAt)
    )
      return;
    const change = changes.find(
      (c) => !c.planChanged && c.from === last.observedAt && c.to === first.observedAt
    );
    const period = change?.periods.find(
      (p) =>
        p.durationMinutes === durationMinutes &&
        p.resetAt === resetAt &&
        p.previousResetAt > first.observedAt &&
        p.resetAt > p.previousResetAt
    );
    if (!change || !period) return;
    return { ...period, subject: owner, from: change.from, to: change.to, confirmedAt: observedAt };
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
  const plan = applied?.state === "active" ? applied.stored.plan : null;
  const shared = [...latest.values()]
    .flat()
    .filter((r) => r.scope === SHARED_SCOPE && r.durationMinutes === WEEK_MINUTES);
  const limit = plan ? Math.min(100 - (plan.reservePoints ?? 0), plan.stopLinePercent ?? 100) : 100;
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
  const reserved =
    limit < 100 && (limit === 0 || shared.some((row) => (row.usedPercent ?? 0) >= limit));
  const restrictions = [
    ...new Set([
      ...holds,
      ...(reserved ? ["reserved"] : []),
      ...(limit < 100 && !reserved && !sharedVerified ? ["shared-unverified"] : []),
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
      ...(plan && applied
        ? {
            plan: {
              revision: applied.stored.seq,
              recordedAt: applied.stored.recordedAt,
              priority: plan.priority,
              validUntil: plan.validUntil,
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
    if (!plan.includedOnly) holds.add("billing-unverified");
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
