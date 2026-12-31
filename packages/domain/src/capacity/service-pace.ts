/** Compare private allowance observations. No command, messaging or machine dependencies. */
import { SAME_RENEWAL_MS, WEEK_MINUTES } from "./reset-use";
import { HOUR_MS, PACE_MAX_READING_AGE_MS } from "./pace-measure";
import { CODEX_FRESH_MS } from "./reset-meters";
import type { AllowanceRef } from "./provider-assessment";
import type { PlanProgram } from "./plan-use";

type Program = Extract<PlanProgram, "claude" | "codex" | "antigravity" | "grok">;

interface Reading {
  readonly subject: string;
  readonly observedAt: number;
  readonly receivedAt: number;
  readonly expiresAt: number;
  readonly resetAt: number | null;
  readonly usedPercent: number;
}

interface Replacement {
  readonly subject: string | null;
  readonly from: number;
  readonly to: number;
  readonly confirmedAt: number;
  readonly durationMinutes: number;
  readonly previousResetAt: number;
  readonly resetAt: number;
}

export interface PaceCheck {
  /** Bound upstream to two readings of the replacement period, never a public notice. */
  readonly replacement?: Replacement;
  /** A stored plan can narrow an effective direction, never issue one. */
  readonly plan?: {
    readonly revision: number;
    readonly recordedAt: number;
    readonly validUntil: number | null;
    readonly priority: readonly string[];
    readonly limitPercent: number;
  };
  readonly program: Program;
  readonly allowance: AllowanceRef;
  /** Host-verified opaque binding. A provider name or plan name cannot supply it. */
  readonly subject: string | null;
  readonly expectedBy: number | null;
  readonly reading: Reading | null;
  readonly holds: readonly string[];
}

type Coverage = "current" | "missing" | "unverified" | "stale" | "awaiting-renewal" | "missed";
export interface WindowState extends Omit<PaceCheck, "reading" | "replacement"> {
  readonly receivedAt: number | null;
  readonly expiresAt: number | null;
  readonly coverage: Coverage;
  readonly observedAt: number | null;
  readonly resetAt: number | null;
  readonly usedPercent: number | null;
}

export interface PaceSnapshot {
  /** Opaque same-account comparison evidence, including the last valid read across a gap. */
  readonly entries: readonly {
    readonly row: WindowState;
    readonly baseline: Reading | null;
    readonly gapOpen: boolean;
  }[];
}

interface Observation {
  readonly now: number;
  readonly checks: readonly PaceCheck[];
  readonly prior?: PaceSnapshot;
}

interface PaceChange {
  readonly reason: "renewed" | "coverage-lost" | "recovered";
  readonly windowIndex: number;
}

const instant = (at: number) => Number.isSafeInteger(at) && at > 0 && at <= 8.64e15;

function coverage(check: PaceCheck, now: number): Coverage {
  const { reading, subject, expectedBy } = check;
  if (
    !subject?.trim() ||
    !check.allowance.limitId.trim() ||
    !check.allowance.scope.trim() ||
    !instant(now) ||
    !instant(check.allowance.durationMinutes)
  )
    return "unverified";
  if (expectedBy !== null && !instant(expectedBy)) return "unverified";
  if (!reading) return expectedBy !== null && now >= expectedBy ? "missed" : "missing";
  const { observedAt, receivedAt, expiresAt, resetAt, usedPercent } = reading;
  if (
    subject !== reading.subject ||
    !instant(observedAt) ||
    !instant(receivedAt) ||
    !instant(expiresAt) ||
    observedAt > receivedAt ||
    receivedAt > now ||
    observedAt >= expiresAt ||
    !Number.isFinite(usedPercent) ||
    usedPercent < 0 ||
    usedPercent > 100 ||
    (resetAt !== null && (!instant(resetAt) || resetAt <= observedAt))
  )
    return "unverified";
  const duration = check.allowance.durationMinutes;
  if (
    check.program === "codex" &&
    (resetAt === null ||
      duration > WEEK_MINUTES ||
      resetAt - observedAt > duration * (HOUR_MS / 60))
  )
    return "unverified";
  if (
    check.program === "grok" &&
    (resetAt === null ||
      duration !== WEEK_MINUTES ||
      resetAt - observedAt > WEEK_MINUTES * (HOUR_MS / 60))
  )
    return "unverified";
  if (resetAt !== null && resetAt <= now) return "awaiting-renewal";
  if (
    now >= expiresAt ||
    (check.program === "codex" && now - observedAt >= CODEX_FRESH_MS) ||
    (check.program === "claude" && now - observedAt > PACE_MAX_READING_AGE_MS)
  )
    return "stale";
  if (expectedBy !== null && now >= expectedBy && observedAt < expectedBy) return "missed";
  return "current";
}

function windowState(check: PaceCheck, now: number, status = coverage(check, now)): WindowState {
  const { program, allowance, holds, subject, reading } = check;
  return {
    program,
    allowance,
    holds,
    subject,
    coverage: status,
    ...(check.plan ? { plan: check.plan } : {}),
    expectedBy: check.expectedBy,
    receivedAt: status === "unverified" ? null : (reading?.receivedAt ?? null),
    expiresAt: status === "unverified" ? null : (reading?.expiresAt ?? null),
    observedAt: status === "unverified" ? null : (reading?.observedAt ?? null),
    resetAt: status === "unverified" ? null : (reading?.resetAt ?? null),
    usedPercent: status === "current" ? (reading?.usedPercent ?? null) : null,
  };
}

// Match the provider, independent entitlement, duration and account even if inputs reorder.
function windowKey(w: Pick<PaceCheck, "program" | "subject" | "allowance">) {
  const { limitId, scope, durationMinutes } = w.allowance;
  return JSON.stringify([w.program, w.subject, limitId, scope, durationMinutes]);
}

function renewed(previous: Reading, next: WindowState): boolean {
  return (
    next.coverage === "current" &&
    previous.resetAt !== null &&
    next.observedAt !== null &&
    next.observedAt > previous.observedAt &&
    (next.observedAt >= previous.resetAt || next.program === "codex") &&
    next.resetAt !== null &&
    next.resetAt - previous.resetAt > SAME_RENEWAL_MS
  );
}

type Prior = PaceSnapshot["entries"][number];

function earlyChange(check: PaceCheck, last: Reading, reading: Reading): boolean | null {
  if (
    check.program !== "codex" ||
    last.resetAt === null ||
    reading.resetAt === null ||
    reading.observedAt >= last.resetAt ||
    reading.resetAt - last.resetAt <= SAME_RENEWAL_MS
  )
    return null;
  const proof = check.replacement;
  return (
    !!proof &&
    proof.subject === last.subject &&
    proof.from === last.observedAt &&
    proof.durationMinutes === check.allowance.durationMinutes &&
    proof.previousResetAt === last.resetAt &&
    proof.resetAt === reading.resetAt &&
    instant(proof.to) &&
    proof.to > proof.from &&
    proof.to < last.resetAt &&
    proof.confirmedAt === reading.observedAt &&
    proof.confirmedAt > proof.to
  );
}

function reconcile(
  check: PaceCheck,
  now: number,
  old: Prior | undefined,
  duplicate: boolean
): WindowState {
  if (duplicate) return windowState(check, now, "unverified");
  const last = old?.baseline;
  const reading = check.reading;
  const previousDue = old?.row.expectedBy;
  if (coverage(check, now) === "unverified") return windowState(check, now, "unverified");
  if (!reading && previousDue != null) {
    return windowState(
      { ...check, expectedBy: Math.min(check.expectedBy ?? previousDue, previousDue) },
      now
    );
  }
  if (!last || !reading || !old) return windowState(check, now);
  const sameTime = reading.observedAt === last.observedAt;
  if (sameTime && (reading.resetAt !== last.resetAt || reading.usedPercent !== last.usedPercent)) {
    return windowState(check, now, "unverified");
  }
  if (reading.observedAt <= last.observedAt) {
    // Replays cannot renew the lease of a measurement or roll back an independent hold.
    if (old.row.coverage !== "current") return { ...old.row, holds: check.holds };
    return windowState({ ...check, reading: last, expectedBy: old.row.expectedBy }, now);
  }
  const early = earlyChange(check, last, reading);
  if (early !== null)
    return early ? windowState(check, now) : windowState(check, now, "unverified");
  if (
    last.usedPercent === 100 &&
    last.resetAt !== null &&
    reading.observedAt < last.resetAt &&
    (reading.usedPercent !== 100 || reading.resetAt !== last.resetAt)
  ) {
    return windowState(check, now, "unverified");
  }
  return windowState(check, now);
}

function difference(old: Prior | undefined, next: WindowState): PaceChange["reason"] | null {
  if (old?.baseline && renewed(old.baseline, next)) return "renewed";
  if (next.coverage === "current") return old?.gapOpen ? "recovered" : null;
  if (!old?.gapOpen && (old?.row.coverage === "current" || next.coverage === "missed"))
    return "coverage-lost";
  return null;
}

export function evaluatePace({ now, checks, prior }: Observation) {
  const entries: Prior[] = [];
  const changes: PaceChange[] = [];
  const previous = new Map(prior?.entries.map((item) => [windowKey(item.row), item]));
  const byKey = new Map<string, PaceCheck>();
  const duplicates = new Set<string>();
  for (const check of checks) {
    const key = windowKey(check);
    if (byKey.has(key)) duplicates.add(key);
    byKey.set(key, check);
  }
  for (const [key, check] of byKey) {
    const old = previous.get(key);
    const row = reconcile(check, now, old, duplicates.has(key));
    const reason = difference(old, row);
    if (reason) changes.push({ windowIndex: entries.length, reason });
    const advanced = row.coverage === "current" && row.observedAt !== old?.baseline?.observedAt;
    const gapOpen = row.coverage !== "current" && (!!old?.gapOpen || reason === "coverage-lost");
    entries.push({ row, gapOpen, baseline: advanced ? check.reading : (old?.baseline ?? null) });
  }
  return { windows: entries.map((item) => item.row), changes, snapshot: { entries } };
}
