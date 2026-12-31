#!/usr/bin/env bun
// Warn when a guard has three or more consecutive errors or skipped checks.
// A new failure resurfaces immediately. For the same signature in one chat,
// the cooldown preserves periodic reminders without repeating every turn
// (385 of 697 turns for one unchanged cause in the original observation).
// The prompt path only needs recovery evidence for possible critical streaks.
//
// @see mt#2812 — this task (original)
// @see mt#3072 — the cooldown + causeClass additions (this revision)
// @see .minsky/hooks/guard-health.ts — the shared record/read/aggregate module
// @see .minsky/hooks/guard-health-escalation-notify-store.ts — the cooldown store
// @see .minsky/hooks/dispatcher.ts — the automatic capture path for every
//      ADR-028-migrated guard's thrown errors
// @see .minsky/hooks/registry.ts — GUARD_REGISTRY entry for this guard

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { readInput, writeOutput } from "./types";
import type { ClaudeHookInput, HookOutput } from "./types";
import type { DispatchContext, GuardOutcome } from "./registry";
import { getFireLogPath, parseFireLogEntries } from "./fire-log";
import {
  computeGuardHealthSummary,
  readGuardHealthEvents,
  STALE_ESCALATION_WINDOW_MS,
  type GuardHealthEvent,
  type GuardHealthSummary,
  type GuardInvocation,
} from "./guard-health";
import { DEFAULT_MAX_DEDUPE_READ_BYTES } from "./transcript";
import { cappedEvidenceLines, truncateToRenderedLength } from "./guard-feedback-format";
import {
  shouldNotifyEscalation,
  escalationSignature,
} from "./guard-health-escalation-notify-store";

/** One extra byte distinguishes a record exactly at the tail budget from an
 * oversized one. Never let a suffix of a skipped row prove recovery.
 */
function* decisionBlocks(fd: number): Generator<string> {
  const end = fstatSync(fd).size;
  const block = Buffer.alloc(DEFAULT_MAX_DEDUPE_READ_BYTES + 1);
  let pending = 0;
  let skipping = false;
  for (let start = 0; start < end; ) {
    const n = readSync(fd, block, pending, Math.min(end - start, block.length - pending), start);
    if (n === 0) throw new Error("Decision log ended before the snapshot boundary");
    start += n;
    const data = block.subarray(0, pending + n);
    const last = data.lastIndexOf("\n") + 1;
    if (last === 0) {
      skipping = skipping || data.length === block.length;
      pending = skipping ? 0 : data.length;
      continue;
    }
    const first = skipping ? data.indexOf("\n") + 1 : 0;
    if (first < last) yield data.toString("utf8", first, last);
    skipping = false;
    pending = data.copy(block, 0, last);
  }
  if (pending) yield block.toString("utf8", 0, pending);
}

/** Keep only the latest clean time for guards in the failure log. On a read
 * error discard partial evidence, as the complete-log reader does. Memory is
 * proportional to a fixed block and the number of affected guards.
 */
export function readPromptDecisions(
  failures: readonly GuardHealthEvent[],
  path = getFireLogPath()
): GuardInvocation[] {
  const affected = new Set(failures.map((entry) => entry.guardName));
  // The log writer uses JSON.stringify, so a row without one of these cannot
  // name an affected guard. Parsing only the others is most of the saving.
  const names = Array.from(affected, (name) => JSON.stringify(name));
  const latest = new Map<string, number>();
  try {
    const fd = openSync(path, "r");
    try {
      for (const text of decisionBlocks(fd)) {
        const rows = text.split("\n").filter((line) => names.some((name) => line.includes(name)));
        for (const row of parseFireLogEntries(rows.join("\n"))) {
          if (row.guardOutcome !== "decided" || !affected.has(row.guardName)) continue;
          const at = Date.parse(row.timestamp);
          if (at > (latest.get(row.guardName) ?? -Infinity)) latest.set(row.guardName, at);
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // intentional-swallow: an unreadable log provides no recovery evidence.
    return [];
  }
  return Array.from(latest, ([guardName, at]) => ({
    guardName,
    timestamp: new Date(at).toISOString(),
  }));
}

/**
 * How far back to look for a recovery, nearest first. The second step is for a
 * guard that runs rarely: in 13,016 past prompts every recovery the first block
 * missed lay within 5 MB of the end, against a log of more than 1 GB.
 */
export const PROMPT_TAIL_BYTES = [
  DEFAULT_MAX_DEDUPE_READ_BYTES,
  32 * DEFAULT_MAX_DEDUPE_READ_BYTES,
] as const;

/** Open before sizing so a log rotation cannot turn a short read into an unbounded one. */
export function readPromptDecisionTail(bytes: number, path = getFireLogPath()): string | undefined {
  try {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      const block = Buffer.alloc(Math.min(bytes, size));
      const n = readSync(fd, block, 0, block.length, size - block.length);
      if (n === block.length) return block.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    // intentional-swallow: missing or incomplete evidence requires the bounded fallback.
  }
  return undefined;
}

interface DecisionHistory {
  recent(bytes: number): string | undefined;
  all(failures: readonly GuardHealthEvent[]): GuardInvocation[];
}

const historyFromDisk: DecisionHistory = {
  recent: readPromptDecisionTail,
  all: readPromptDecisions,
};

/**
 * Clean decisions can only clear failure streaks. If even one possible critical
 * guard lacks proof of recovery, retain the full history for liveness and age.
 * Only the entries of critical guards carry that history. Other consumers of
 * guard health always need their complete summary.
 */
export function promptEscalation(
  failures: readonly GuardHealthEvent[],
  now: Date,
  history: DecisionHistory
): GuardHealthSummary | null {
  const possible = computeGuardHealthSummary(failures, now);
  if (possible.escalation !== "critical") return null;

  for (const bytes of PROMPT_TAIL_BYTES) {
    const tail = history.recent(bytes) ?? "";
    // A bounded read can start inside a row or end during an append. Accept only
    // records surrounded by line breaks, even if a partial row looks like JSON.
    const first = tail.indexOf("\n");
    const last = tail.lastIndexOf("\n");
    if (first < 0 || last <= first) continue;
    const recent = parseFireLogEntries(tail.slice(first + 1, last)).filter(
      (entry) => entry.guardOutcome === "decided"
    );
    if (computeGuardHealthSummary(failures, now, recent).escalation !== "critical") return null;
  }
  const candidates = failures.filter((entry) => possible.criticalGuards.includes(entry.guardName));
  return computeGuardHealthSummary(failures, now, history.all(candidates));
}

function promptWarning(sessionId: string): string | null {
  const summary = promptEscalation(readGuardHealthEvents(), new Date(), historyFromDisk);
  if (!summary) return null;
  const warning = buildCriticalWarning(summary);
  if (!warning || !shouldNotifyEscalation(sessionId, escalationSignature(summary))) return null;
  return warning;
}

export interface UserPromptSubmitInput extends ClaudeHookInput {
  prompt: string;
}

/**
 * Most guards to name per section before collapsing the rest to a count
 * (mt#3705).
 *
 * Without it this banner had NO bound: `live`/`stale` are whatever
 * `summary.criticalGuards` contains, and a multi-guard failure streak is
 * precisely the condition it fires on. Measured pre-cap at 929 chars for three
 * guards and 1649 for six, against a declared ceiling of 600 — the ceiling held
 * only because the canary posed one guard with a short message.
 *
 * Two is enough to act on. The banner is an ALERT, not a report: full detail is
 * one `debug_systemInfo` call away, and the trailing line says so. Two rather
 * than three is worth 314 chars off the bound (1427 -> 1113 with the message cap
 * below), which is the difference between this guard being the largest
 * conditional detector on `UserPromptSubmit` and merely the second.
 */
export const MAX_LISTED_GUARDS = 2;

/**
 * Longest interpolated `lastEvent.message`, in UTF-16 code units (mt#3705).
 *
 * The SECOND unbounded axis, and the one that mattered more: this value is a
 * caught error's `.message`, so its length belongs to whatever threw. A single
 * guard with a 300-char stack-ish message rendered 829 chars — over the ceiling
 * at a list length of ONE, which no per-item cap would have caught.
 *
 * **The UNIT was wrong until mt#4359, and the bound leaked because of it.** This
 * was enforced with `truncateToCodePoints`, which bounds CODE POINTS, while the
 * ceiling it feeds is measured in UTF-16 units — `guard-feedback-shape.test.ts`
 * compares `advisory.length` against the declared number, and the dispatcher
 * SPENDS `rendered.length` against `MERGED_CONTEXT_BUDGET_CHARS`. One emoji is
 * one code point and two units, so a 60-code-point bound admitted a 120-unit
 * message on each of the (at most two) live lines.
 *
 * That is not academic for THIS value: the docblock on `truncateToCodePoints`
 * says a guard's interpolated `Error.message` "routinely carries emoji from a
 * subprocess's own output", and this field is exactly that. Measured 2026-08-20
 * against the live `buildCriticalWarning` at saturation — both lists overflowing
 * `MAX_LISTED_GUARDS` — the all-ASCII render was 1207 against a declared 1300,
 * and the identical all-emoji render was **1327: over the ceiling**. The margin
 * was 93 and the mismatch cost 120.
 *
 * `truncateToRenderedLength` bounds units while still iterating code points, so
 * a surrogate pair is never split. Same defect and same fix as mt#4234 on
 * `ask-routing-deferral-detector`; see that primitive's docblock for why the fix
 * belongs at the cap rather than at the ceiling's unit.
 *
 * **The declared 1300 stays, and is now a MEASURED ceiling rather than an
 * inherited one.** Saturating every axis at once — the two longest names in
 * `GUARD_REGISTRY` (37 chars) across an overflowing live list and an overflowing
 * stale list, six-digit streaks, and an all-emoji message past the cap — renders
 * **1219**. That is the true worst case, not the 1207 an earlier fixture with
 * 36-char names produced. 1300 clears it by 81.
 *
 * Deliberately NOT lowered to 1219. Unlike mt#4234, where the annotation was a
 * SAMPLE the render already exceeded and had to move, this number was never
 * breached on the ASCII path — only the emoji unit bug crossed it, and that is
 * fixed here. Tightening to the exact figure would buy 81 chars of a shared
 * budget (this guard sits in the top-five bucket `MERGED_CONTEXT_BUDGET_CHARS`
 * is derived from) at the cost of a ceiling that breaks on any guard RENAME —
 * the name axis is bounded only by whatever is registered, so the exact figure
 * is a moving target in a way the render text is not.
 */
export const MAX_ERROR_MESSAGE_CHARS = 60;

/** Bound an interpolated error message, marking any elision so it doesn't read as the whole message. */
function truncateMessage(message: string): string {
  return truncateToRenderedLength(message, MAX_ERROR_MESSAGE_CHARS);
}

/**
 * Render up to `MAX_LISTED_GUARDS` lines plus an overflow count.
 *
 * Shared by both sections so neither can regrow independently — the live list
 * and the stale list are separate collections and each needed the same bound.
 */
function cappedLines(names: string[], render: (name: string) => string): string[] {
  return cappedEvidenceLines(names, render, MAX_LISTED_GUARDS);
}

/** Humanize a millisecond age as "Nh Mm" / "Nh" / "Mm" for banner display. mt#2969. */
function formatAge(ms: number | null): string {
  if (ms == null) return "unknown";
  const totalMin = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

/**
 * Build the operator/agent-facing warning naming every currently-critical
 * guard. Returns null when overall escalation is not "critical" (the common
 * case — no injection). mt#2969: critical guards are partitioned into LIVE
 * (a failure within STALE_ESCALATION_WINDOW_MS) and STALE (no failure since —
 * likely recovered or dormant). A stale-only escalation is DE-ALARMED rather
 * than presented as an active incident — a stale ~19h-old streak previously
 * read as a live "CRITICAL" and drove a multi-hour misdiagnosis.
 */
export function buildCriticalWarning(summary: GuardHealthSummary): string | null {
  if (summary.escalation !== "critical" || summary.criticalGuards.length === 0) return null;

  // Freshness-window label derived from the constant so the banner text can't
  // drift from STALE_ESCALATION_WINDOW_MS (mt#2969 review nit).
  const windowLabel = formatAge(STALE_ESCALATION_WINDOW_MS);

  const live: string[] = [];
  const stale: string[] = [];
  for (const name of summary.criticalGuards) {
    (summary.byGuard[name]?.stale ? stale : live).push(name);
  }

  // mt#3072 SC2: append the known cause class when the last event carries
  // one, so a critical streak reads as immediately diagnosable ("infra" ->
  // an external dependency, "logic" -> the guard's own code) instead of an
  // opaque repeat count.
  const causeClassTag = (name: string): string => {
    const causeClass = summary.byGuard[name]?.lastEvent?.causeClass;
    return causeClass ? ` [${causeClass}]` : "";
  };
  const liveLine = (name: string): string => {
    const entry = summary.byGuard[name];
    const streak = entry?.consecutiveStreak ?? 0;
    const lastMessage = truncateMessage(entry?.lastEvent?.message ?? "unknown error");
    return `  - ${name}: ${streak} consecutive failures (last: ${lastMessage})${causeClassTag(name)}`;
  };
  const staleLine = (name: string): string => {
    const entry = summary.byGuard[name];
    const streak = entry?.consecutiveStreak ?? 0;
    const age = formatAge(entry?.lastFailureAgeMs ?? null);
    // mt#3892: say WHICH of the two "likely stale" cases this is, now that the
    // clean-run join can tell them apart. A guard that has decided cleanly
    // since its last failure resets its streak to 0 and never reaches this list
    // at all, so the only cases left here are the two that still need the
    // reader's judgment — and they call for opposite responses.
    const state =
      entry?.liveness === "failing"
        ? "no clean run since the failures — still broken, just not triggered lately"
        : "no clean-run evidence either way — dormant, or broken and unexercised";
    return `  - ${name}: ${streak} failures, last ${age} ago — ${state}${causeClassTag(name)}`;
  };

  if (live.length > 0) {
    const lines = [
      "⚠️ Guard-health escalation: CRITICAL. The following guard(s) have failed " +
        "3+ times in a row and cannot currently be trusted to enforce their " +
        "check — a fail-open guard that crashes permits silently, so its most " +
        'recent "allow" reflects a crash, not a verified check:',
      ...cappedLines(live, liveLine),
    ];
    if (stale.length > 0) {
      lines.push(
        `Also had a failure streak but NONE within the last ${windowLabel} (likely stale — ` +
          "recovered or dormant; verify, don't treat as active):",
        ...cappedLines(stale, staleLine)
      );
    }
    lines.push(
      "Treat the ACTIVE guards' recent permits as unchecked, not verified-allow. See " +
        "`mcp__minsky__debug_systemInfo`'s `guardHealth` field, or the cockpit " +
        "guard-health widget, for full detail."
    );
    return lines.join("\n");
  }

  // Only stale critical guards (mt#2969): de-alarmed. A streak that has gone
  // quiet (no failure within STALE_ESCALATION_WINDOW_MS) is likely recovered
  // or dormant, not an active incident. Surface it (nothing lost) without the
  // "cannot be trusted" active-danger framing; it clears on the 24h age-out.
  return [
    "ℹ️ Guard-health: the following guard(s) had a failure streak but NONE within " +
      `the last ${windowLabel} — likely stale (recovered or dormant), NOT an active incident. ` +
      "Verify via `mcp__minsky__debug_systemInfo`'s `guardHealth` before treating as " +
      "live; a stale streak clears automatically once its last failure ages past 24h:",
    ...cappedLines(stale, staleLine),
  ].join("\n");
}

/**
 * Guard-dispatcher entry point. Fail-safe: any read/aggregation error
 * degrades to "no injection" (mt#2812 acceptance test: "Tracker DB/log
 * unavailable -> guards still run normally") — this guard must never be the
 * next incident it's built to warn about.
 *
 * mt#3072 SC3: before injecting, checks the per-session cooldown store
 * (`guard-health-escalation-notify-store.ts`) — a critical escalation whose
 * signature (every critical guard's name + last-failure timestamp/message)
 * hasn't changed since it was last surfaced to THIS session within the
 * cooldown window is suppressed. `shouldNotifyEscalation` itself fails open
 * toward SURFACING on any cooldown-store read/write error (never the silent
 * direction) — an unreadable cooldown store must not become a new way to
 * hide a live critical guard.
 */
export function run(input: ClaudeHookInput, _ctx: DispatchContext): GuardOutcome | null {
  try {
    const warning = promptWarning(input.session_id);
    return warning ? { additionalContext: warning } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Hook entry point (gated per mt#2835's guard-entrypoint-gate parity test)
// ---------------------------------------------------------------------------

if (import.meta.main) {
  let sessionId = "";
  try {
    const input = await readInput<UserPromptSubmitInput>();
    sessionId = input.session_id;
  } catch {
    process.exit(0);
  }

  try {
    const warning = promptWarning(sessionId);
    if (warning) {
      const output: HookOutput = {
        hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: warning },
      };
      writeOutput(output);
    }
  } catch {
    // Fail-safe — never block the turn.
  }

  process.exit(0);
}
