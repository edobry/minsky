// Per-session cooldown store for the guard-health critical-escalation banner
// (mt#3072).
//
// guard-health-escalation-detector.ts re-surfaces its CRITICAL banner on
// EVERY UserPromptSubmit turn while any guard remains critical — by design,
// per that module's own header comment: "a dead gate silently forgotten
// after one mention would defeat the point of an ESCALATING signal." That
// design intent is right for a signal that keeps CHANGING; it produces
// unbounded noise for one that doesn't. The standalone-duplicate-matcher
// incident (2026-07-19 -> 07-22, mt#3072) sustained ONE streak — 14
// check-skips, the last at 07-21T07:36Z — whose escalation state (guard
// name, streak, last message) never changed between failures, yet the
// banner re-injected on 385 of 697 turns (55%) across ~3 days: nothing
// distinguished "the same known cause, still true" from "something new the
// operator/agent needs to hear."
//
// This store lets the detector answer that question per session: has THIS
// exact critical-escalation signature (every currently-critical guard's
// name + its last failure's timestamp + message, see `escalationSignature`)
// already been surfaced to this conversation within the cooldown window? If
// so, suppress. The signal reappears the instant either (a) a NEW failure
// extends a streak or a guard newly turns critical (the composite signature
// changes), or (b) the cooldown elapses (a periodic reminder — preserving
// the "not silently forgotten" intent) — never suppressed forever.
//
// Scope is per-session (mirrors turn-end-scan-store.ts's per-session-file
// pattern), not global: a brand-new conversation that has never seen the
// warning still sees it at least once, even if some unrelated concurrent
// session's cooldown is already running. A shared/global file would also
// invite a read-modify-write race between concurrent sessions that
// turn-end-scan-store.ts's per-session layout was chosen specifically to
// avoid.
//
// @see .minsky/hooks/guard-health-escalation-detector.ts — the consumer
// @see .minsky/hooks/turn-end-scan-store.ts — the per-session-file precedent
// @see .minsky/hooks/guard-health.ts — GuardHealthSummary / getGuardHealthStateDir
// @see mt#3072 — this task

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getGuardHealthStateDir } from "./guard-health";
import { storeFileName } from "./turn-end-scan-store";
import type { GuardHealthSummary } from "./guard-health";
import { FIRE_LOG_BLOCK_BYTES, scanDecisionsBackward, type FireLogSource } from "./fire-log";

/**
 * Minimum time between two notifications of the SAME critical-escalation
 * signature, within one session. Chosen to match `STALE_ESCALATION_WINDOW_MS`
 * (guard-health.ts) in magnitude — a proven, already-vetted freshness cadence
 * in this same subsystem — while staying an independently tunable constant,
 * since the two concerns (stale-vs-live classification, notification
 * cadence) are conceptually separate. 1h bounds even a fast-moving
 * conversation (many turns in an hour) to at most one repeat notification
 * per hour for an UNCHANGED critical state, while still surfacing again
 * well before the guard-health log's own 24h streak age-out — so the
 * escalation is never silently forgotten for the streak's full lifetime.
 */
export const ESCALATION_NOTIFY_COOLDOWN_MS = 60 * 60 * 1000;

interface NotifyState {
  signature: string;
  lastSurfacedAt: string;
}

export interface EscalationNotifyFsDeps {
  existsSync: (p: string) => boolean;
  mkdirSync: (p: string, opts?: { recursive?: boolean }) => void;
  readFileSync: (p: string, encoding: "utf-8") => string;
  writeFileSync: (p: string, data: string) => void;
}

const REAL_FS: EscalationNotifyFsDeps = { existsSync, mkdirSync, readFileSync, writeFileSync };

function storeDir(env?: NodeJS.ProcessEnv): string {
  return join(getGuardHealthStateDir(env), "guard-health-escalation-notify");
}

/**
 * Composite identity for the CURRENT critical-escalation state: every
 * currently-critical guard's name plus its last failure's timestamp and
 * message, sorted by guard name and joined. Deliberately EXCLUDES
 * `consecutiveStreak` / `failureCount24h` / `failureCount7d` — those drift
 * over time purely from the clock advancing (events aging out of the 24h/7d
 * windows) even with NO new failure, and must not by themselves re-trigger a
 * notification. The signature changes only when a genuinely new event
 * occurs: a new failure extends a streak (fresh timestamp/message) or a
 * guard newly becomes (or stops being) critical.
 */
export function escalationSignature(summary: GuardHealthSummary): string {
  return summary.criticalGuards
    .slice()
    .sort()
    .map((name) => {
      const lastEvent = summary.byGuard[name]?.lastEvent;
      return `${name}:${lastEvent?.timestamp ?? ""}:${lastEvent?.message ?? ""}`;
    })
    .join("|");
}

export interface EscalationNotifyOptions {
  fs?: EscalationNotifyFsDeps;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  cooldownMs?: number;
  /** Test seam — override the resolved store directory directly. */
  dir?: string;
}

/** Was this signature already shown to this session within the cooldown? Reads only. */
export function isEscalationCoolingDown(
  sessionId: string,
  signature: string,
  options?: EscalationNotifyOptions
): boolean {
  const fs = options?.fs ?? REAL_FS;
  const now = (options?.now ?? (() => new Date()))();
  const cooldownMs = options?.cooldownMs ?? ESCALATION_NOTIFY_COOLDOWN_MS;
  const path = join(options?.dir ?? storeDir(options?.env), `${storeFileName(sessionId)}.json`);

  let prior: NotifyState | null = null;
  try {
    if (fs.existsSync(path)) {
      const parsed = JSON.parse(fs.readFileSync(path, "utf-8")) as Partial<NotifyState>;
      if (typeof parsed.signature === "string" && typeof parsed.lastSurfacedAt === "string") {
        prior = { signature: parsed.signature, lastSurfacedAt: parsed.lastSurfacedAt };
      }
    }
  } catch {
    prior = null; // fail-open: unreadable store reads as "never surfaced"
  }

  return (
    prior !== null &&
    prior.signature === signature &&
    now.getTime() - new Date(prior.lastSurfacedAt).getTime() < cooldownMs
  );
}

export const CLEAN_RUNS_FILE = "clean-runs.json";

/** Per guard: when a clean run was found, or how far the log was searched without one. */
interface CleanRunMemo {
  logId: number;
  guards: Record<string, { cleanAt?: number; checkedTo?: number }>;
}

/**
 * Find any clean run of these guards in the whole decision log. For a guard
 * that never had one that means reading all of it, so the answer is kept, for
 * every chat, with the size of the log it was given for. A lost or unreadable
 * file only means searching again.
 */
export function everRanClean(
  guardNames: readonly string[],
  source: FireLogSource,
  options?: EscalationNotifyOptions
): Map<string, number> {
  const fs = options?.fs ?? REAL_FS;
  const dir = options?.dir ?? storeDir(options?.env);
  const path = join(dir, CLEAN_RUNS_FILE);

  let memo: CleanRunMemo = { logId: source.id, guards: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(path, "utf-8")) as Partial<CleanRunMemo>;
    if (parsed.logId === source.id && parsed.guards) memo = { ...memo, guards: parsed.guards };
  } catch {
    // intentional-swallow: nothing remembered yet, or not readable. Search the whole log.
  }

  const found = new Map<string, number>();
  const open: string[] = [];
  let floor = source.size;
  for (const name of guardNames) {
    const known = memo.guards[name];
    if (typeof known?.cleanAt === "number") {
      found.set(name, known.cleanAt);
      continue;
    }
    open.push(name);
    const checkedTo = typeof known?.checkedTo === "number" ? known.checkedTo : 0;
    floor = Math.min(floor, checkedTo > source.size ? 0 : checkedTo);
  }
  if (open.length === 0) return found;

  // One block earlier, for a row that was only partly written at that size.
  const newly = scanDecisionsBackward(
    source,
    open,
    (latest) => latest.size === open.length,
    Math.max(0, floor - FIRE_LOG_BLOCK_BYTES)
  );
  for (const name of open) {
    const cleanAt = newly.get(name);
    memo.guards[name] = cleanAt === undefined ? { checkedTo: source.size } : { cleanAt };
    if (cleanAt !== undefined) found.set(name, cleanAt);
  }
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path, JSON.stringify(memo));
  } catch {
    // intentional-swallow: the next note that needs this searches again.
  }
  return found;
}

/**
 * Decide whether `signature` should surface a notification to `sessionId`
 * right now, and persist that decision for next time. Pure decision, real
 * (best-effort) I/O — mirrors `guard-health.ts`'s own fail-open posture:
 *
 * - No prior record for this session -> surface (first time this
 *   conversation has seen ANY critical escalation).
 * - Prior record with a DIFFERENT signature -> surface (something changed:
 *   a new failure, or a different set of critical guards).
 * - Prior record with the SAME signature, cooldown elapsed -> surface (the
 *   periodic reminder that keeps this from being silently forgotten).
 * - Prior record with the SAME signature, still within cooldown -> suppress.
 *
 * Fail-open on any store read/write error: an unreadable or unwritable store
 * must never SILENTLY suppress a critical warning — that would recreate
 * exactly the opacity this task exists to remove. A write failure only means
 * the NEXT call also surfaces (never blocks the surface decision already made
 * this call).
 */
export function shouldNotifyEscalation(
  sessionId: string,
  signature: string,
  options?: EscalationNotifyOptions
): boolean {
  const fs = options?.fs ?? REAL_FS;
  const now = (options?.now ?? (() => new Date()))();
  const dir = options?.dir ?? storeDir(options?.env);
  const path = join(dir, `${storeFileName(sessionId)}.json`);

  if (isEscalationCoolingDown(sessionId, signature, { ...options, now: () => now })) return false;

  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const next: NotifyState = { signature, lastSurfacedAt: now.toISOString() };
    fs.writeFileSync(path, JSON.stringify(next));
  } catch {
    // Best-effort — a failed write just means the NEXT call also surfaces;
    // never suppress the (already-decided) surface this call.
  }
  return true;
}
