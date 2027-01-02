#!/usr/bin/env bun
// UserPromptSubmit hook: warn when a hook-calibration JSONL log has crossed its
// review threshold (or has sat unreviewed for too long) so a calibration
// review cannot silently lapse again (mt#2619).
//
// Why this exists. `.minsky/calibration-review-watermarks.json` showed exactly
// ONE calibration review had ever occurred (retrospective-trigger, watermark
// stuck at count=12 since 2026-06-13) despite THREE detectors sitting
// permanently gated at INJECTION_ENABLED=false past their own documented
// "review after ~10 fires" thresholds (ask-routing-deferral: 43 fires;
// code-mechanism-assertion: 52 fires), and a fourth log
// (policy-coverage-calibration.jsonl) growing to 973KB / 1,457 lines with zero
// reviews. The `/calibration-review` skill and the
// `mcp__minsky__observability_calibration-review` command already do the
// mechanical sweep — but nothing PROMPTS an agent to run them. This is the
// same class of gap `skill-staleness-detector.ts` closed for stale
// skill/agent/rule files (mt#1622): the fix that exists is discoverable only
// if someone remembers to look for it.
//
// Two independent review-due conditions (mirrors calibration-sweep.ts's
// pure logic exactly, plus a time-based extension):
//   1. pastThreshold (existing count+diversity-aware bar from
//      calibration-sweep.ts): fires-since-last-review >= FIRES_THRESHOLD (10)
//      AND distinctPhrases >= DIVERSITY_THRESHOLD (3).
//   2. time-stale: the log HAS been reviewed before (a watermark exists), has
//      >= 1 new fire since that review, AND the review is >= STALE_DAYS_MS
//      old. This closes the exact gap that let retrospective-trigger sit
//      forgotten for 3+ weeks: 8 new fires since 2026-06-13 never crossed the
//      10-fire count bar, so the mechanical sweep alone would never flag it.
//
// Re-warning is suppressed via a small persisted last-warned state file
// (mirrors the skill-staleness-detector.ts `lastReported` pattern): a log is
// named at most once per COOLDOWN_MS, however much it grows in between.
//
// mt#2659 — ask-aware suppression.
// Re-running /calibration-review while
// the PRIOR disposition ask (flip/tune/keep) is still open just reproduces
// the same pending question — the nag demands work that is blocked on the
// operator. Fixed by checking the watermark's `openAskId` (written by the
// /calibration-review skill's Step 5): while it's set, this hook shows a
// single "disposition pending on ask <id>" line at most once per
// `session_id`, instead of the full per-turn warning.
//
// INFORMATIONAL ONLY: always exits 0, never blocks the prompt (fail-open).
//
// Override: MINSKY_SKIP_CALIBRATION_CADENCE=1|true|yes skips the hook with an
// audit-log line to stdout.
//
// @see mt#2619 — this hook (Track-1 item of the mt#2607 tech-debt burndown).
// @see mt#2659 — ask-aware suppression
//      (this comment block and the code it documents).
//      The mt#2619 task spec documents two constraints discovered during
//      implementation: the mt#2304 hooks-compile-pipeline PR collision
//      (blocks detector .ts edits — INJECTION_ENABLED flips/pattern tuning
//      are recorded as dispositions, not code changes, in this PR) and the
//      live-registry chicken-and-egg (a newly-registered log's watermark
//      can't be `--ack`'d until the live MCP server has this PR's code).
// @see ask 483dbcb0-788a-4159-9d8a-ba718ba1f2b0 — the FP-classification +
//      flip/tune/retire disposition recommendations for the four
//      past-threshold logs found by this task's review pass.
// @see .claude/hooks/skill-staleness-detector.ts — architectural template
//      (re-warning suppression, per-turn UserPromptSubmit injection)
// @see .claude/hooks/inject-prod-state.ts — sibling cache-staleness framing
// @see src/domain/calibration/calibration-sweep.ts — the pure sweep logic
//      this hook reuses (CALIBRATION_LOG_REGISTRY, runSweep, computeLogResult)
// @see .claude/skills/calibration-review/SKILL.md — the skill this hook
//      points the agent at when a log is review-due

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { getMinskyStateDir, getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import { isClaudeAppChat } from "./bare-entity-ref-scan";
import {
  calibrationReviewStorePath,
  projectStateKey,
  WATERMARK_STORE_FILENAME,
  LAST_WARNED_STORE_FILENAME,
} from "@minsky/shared/calibration-review-store-paths";
import { readInput, writeOutput, findRepoRoot, formatAge } from "./types";
import type { ClaudeHookInput, HookOutput } from "./types";
// mt#3744 deliberately removed the `./domain-bootstrap` import: this hook no longer resolves
// a persistence provider on the per-turn path. `resolveAskStates` reads a cached snapshot the
// cockpit sweep writes (`src/cockpit/ask-state-cache.ts`) — see that function's doc comment
// for the ADR-028 D7(5) reasoning, and the test that asserts this module names no provider.
import {
  CALIBRATION_LOG_REGISTRY,
  runSweep,
  computeReviewDueLogs,
  deriveCalibrationLogEntries,
  STALE_DAYS_MS,
  NEVER_REVIEWED_DAYS,
  type WatermarkStore,
  type ReviewDueLog,
} from "../../src/domain/calibration/calibration-sweep";
// mt#3716: this hook lives in the `.minsky/hooks/` tree, so — unlike
// `src/adapters/shared/commands/calibration.ts` — it can safely import the
// shared declaration accessor (which itself reads `.minsky/hooks/registry.ts`
// and `scripts/lib/standalone-guard-canaries.ts`) directly.
import { getDeclaredCalibrationLogNames } from "../../scripts/lib/calibration-log-declarations";
import type { DispatchContext, GuardOutcome } from "./registry";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const OVERRIDE_ENV_VAR = "MINSKY_SKIP_CALIBRATION_CADENCE";

// ---------------------------------------------------------------------------
// mt#4880 — the watermark / last-warned stores are state-dir, project-keyed
// ---------------------------------------------------------------------------
//
// The two repo-rooted `.minsky/calibration-review-*.json` constants that stood
// here are gone; both stores resolve through
// `@minsky/shared/calibration-review-store-paths`, which every writer AND the
// cockpit READER (`src/cockpit/ask-state-cache.ts`) now share.
//
// The comment below used to say they "stay repo-rooted … still correctly
// gitignored." That justification was a minsky-repo-only property — the exact
// premise mt#4748 exists to retire — and mt#4816 allowlisted these three modules
// as `DELIBERATE, AND UNDECIDED` pending the decision mt#4880 records.
//
// ---------------------------------------------------------------------------
// mt#4748 R1 — calibration/evaluation log READ path (state-dir, project-keyed)
// ---------------------------------------------------------------------------
//
// The LOGS this hook reads via
// `readContent` below moved: `.minsky/hooks/dispatcher.ts`'s
// `calibrationLogPath`/`evaluationLogPath` now resolve under
// `getMinskyStateDir()/projects/<key>/`, not `<repoRoot>/.minsky/`. This
// detector's whole job is noticing when a log is review-due; reading the old
// (now-empty) location makes it report nothing, silently, forever — the
// exact can't-fail-probe class mt#4748's R1 fix exists to prevent.
//
// `projectStateKey` is imported from `@minsky/shared` — the same function the write
// side (`dispatcher.ts`) uses, so this reader looks in the same project subdirectory.
// (It deliberately does NOT come from the guard-events ingest module, whose
// `drizzle-orm` / DB-schema imports would land in every UserPromptSubmit cold start.)

/**
 * Resolve a `CALIBRATION_LOG_REGISTRY` / derived-entry `path` (still
 * repo-relative — e.g. `.minsky/<name>-calibration.jsonl` or
 * `.minsky/<name>-evaluations.jsonl`, see that field's docblock in
 * `calibration-sweep.ts`) at its ACTUAL post-mt#4748 location.
 */
export function resolveCalibrationStatePath(repoRoot: string, relPath: string): string {
  const bareName = relPath.replace(/^\.minsky\//, "");
  return join(getMinskyStateDir(), "projects", projectStateKey(repoRoot), bareName);
}

/**
 * Re-warning cooldown: once a log is flagged review-due and the operator has
 * NOT acted (no new watermark advance), re-remind every COOLDOWN_MS — so the warning doesn't evaporate into a
 * single easily-missed turn. 3 days matches the CLAUDE.md
 * `decision-defaults.mdc §Thresholds` calibration-window family (5-day budget
 * windows, 24h burst-detection) scaled down slightly since this is a repeat
 * nag rather than a single escalation.
 */
export const COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Hard ceiling for the rendered advisory, in characters. MUST equal this
 * guard's declared `attentionCost.denialMessageSizeChars` in
 * `.minsky/hooks/registry.ts` — `guard-feedback-shape.test.ts` (mt#3479)
 * asserts the rendered text against the registry declaration, so drift
 * between the two fails there mechanically.
 *
 * Why a ceiling is enforced in code and not just measured in tests (2026-08-08):
 * the due-log list is unbounded — `never-fired` legs join it purely by
 * wall-clock (`liveSinceDate + reviewByDays`), independent of any workspace
 * state — so an unbounded render grows past any declared figure as the
 * registry ages. It did: the advisory crossed 450 chars when registry legs
 * aged into review-due, failing guard-feedback-shape on main and in every PR's
 * CI. Bounding the render is the contract; the declaration is the promise.
 */
const ADVISORY_BUDGET_CHARS = 450;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface UserPromptSubmitInput extends ClaudeHookInput {
  prompt: string;
}

/** Per-log last-warned record, keyed by log path. */
export interface LastWarnedRecord {
  /** When the note last named this log; empty when only the pending-ask line has. */
  lastWarnedAt: string;
  lastWarnedFireCount: number;
  /**
   * `session_id` that last received the "disposition pending on ask <id>"
   * line for this log (mt#2659).
   */
  pendingAskWarnedSessionId?: string;
  /**
   * Every `session_id` that has received that line, newest last. The single id
   * above is not enough: two chats taking turns each overwrite the other, and
   * the line comes back on every prompt.
   */
  pendingAskWarnedSessionIds?: string[];
  /** The ask those chats were told about. A later ask on the log starts the list over. */
  pendingAskId?: string;
}
export type LastWarnedStore = Record<string, LastWarnedRecord>;

interface CadenceInputs {
  now(): number;
  readWarned(): LastWarnedStore;
}

export async function sweepPromptLogs(
  entries: Parameters<typeof runSweep>[0],
  readContent: Parameters<typeof runSweep>[1],
  watermarks: WatermarkStore,
  inputs: CadenceInputs
) {
  // Only logs still cooling down can be skipped. Pending dispositions use
  // different, per-conversation rules. Keep them even after a recent warning.
  const before = inputs.now();
  const initial = recordsSinceReview(inputs.readWarned(), watermarks);
  const selected = entries.filter(
    (entry) => watermarks[entry.path]?.openAskId || shouldReWarn(entry, initial, before)
  );
  let results = await runSweep(selected, readContent, watermarks);
  let now = inputs.now();
  let lastWarned = inputs.readWarned();

  // Recheck at the original decision point. A cooldown can expire while
  // reading or another conversation can replace the warning store. In either
  // case fall back to the complete sweep, preserving its original tie order.
  if (selected.length !== entries.length) {
    const current = recordsSinceReview(lastWarned, watermarks);
    const covered = new Set(selected);
    if (entries.some((entry) => !covered.has(entry) && shouldReWarn(entry, current, now))) {
      results = await runSweep(entries, readContent, watermarks);
      now = inputs.now();
      lastWarned = inputs.readWarned();
    }
  }
  const due = computeReviewDueLogs(results, watermarks, now);
  return { due, lastWarned, now };
}

/** How many chats the pending-ask line remembers per log and ask; keeps the state file small. */
const PENDING_ASK_SESSION_MEMORY = 500;

/**
 * Should this due log be (re-)named this turn? True when never named before,
 * or when the cooldown has elapsed while still unaddressed. Growth of the log
 * does not count: a busy log grows between any two prompts.
 *
 * NOTE: this function does NOT consult `due.openAskId` — `planCadence` routes
 * openAskId logs to the "disposition pending" line instead.
 */
export function shouldReWarn(
  due: Pick<ReviewDueLog, "path">,
  lastWarned: LastWarnedStore,
  nowMs: number,
  cooldownMs: number = COOLDOWN_MS
): boolean {
  const prior = lastWarned[due.path];
  if (!prior) return true;
  const warnedMs = Date.parse(prior.lastWarnedAt);
  if (Number.isNaN(warnedMs)) return true;
  return nowMs - warnedMs >= cooldownMs;
}

/**
 * Split `due` logs that carry an open disposition ask (`openAskId` set) from
 * those that don't have already been shown their pending-line this
 * `session_id` (mt#2659).
 *
 * Returns the SUBSET of openAskId-bearing logs that should show the
 * "disposition pending" line THIS turn — i.e. `openAskId` is set AND no
 * prior turn in this same session already showed it (tracked via
 * `pendingAskWarnedSessionIds`). A log with `openAskId` set whose pending
 * line was already shown this session is fully suppressed (no line at all,
 * not even a repeat) until either the session changes, the log's ask changes,
 * or the ask resolves.
 */
export function selectPendingAskLogs(
  due: ReviewDueLog[],
  lastWarned: LastWarnedStore,
  sessionId: string
): ReviewDueLog[] {
  return due.filter((d) => {
    if (!d.openAskId) return false;
    const prior = lastWarned[d.path];
    if (prior?.pendingAskId && prior.pendingAskId !== d.openAskId) return true;
    if (prior?.pendingAskWarnedSessionId === sessionId) return false;
    return !prior?.pendingAskWarnedSessionIds?.includes(sessionId);
  });
}

/**
 * Build the `LastWarnedRecord` to persist when showing the "disposition
 * pending" line for a log this turn (mt#2659 review fix, non-blocking b).
 *
 * `lastWarnedAt` and `lastWarnedFireCount` carry forward from the last full
 * note (empty and 0 if there never was one): the pending line is not a full
 * note, so it neither starts a cooldown nor counts as having named the log.
 */
export function buildPendingAskRecord(
  priorRecord: LastWarnedRecord | undefined,
  sessionId: string,
  askId: string | undefined
): LastWarnedRecord {
  const sameAsk = !priorRecord?.pendingAskId || priorRecord.pendingAskId === askId;
  const told = sameAsk ? (priorRecord?.pendingAskWarnedSessionIds ?? []) : [];
  return {
    lastWarnedAt: priorRecord?.lastWarnedAt ?? "",
    lastWarnedFireCount: priorRecord?.lastWarnedFireCount ?? 0,
    pendingAskWarnedSessionId: sessionId,
    pendingAskWarnedSessionIds: [...told, sessionId].slice(-PENDING_ASK_SESSION_MEMORY),
    pendingAskId: askId,
  };
}

/**
 * Build the additionalContext warning message for a set of due logs, bounded
 * to ADVISORY_BUDGET_CHARS. Lists as many due logs as fit; the remainder is
 * summarized as one "…and K more" line so the count is never silently
 * truncated (the full list is one `/calibration-review` run away).
 *
 * Deliberately a dynamic byte-budget fit rather than a fixed item count
 * (mt#3824 R2): a fixed count (e.g. "show 2") still needs its declared
 * ceiling hand-verified against the longest plausible name/reason, which is
 * exactly the kind of manual worst-case estimate that drifted silently
 * before (mt#3479's 450 was measured against a SILENT guard). Greedily
 * fitting against the actual budget is self-enforcing: it can never render
 * more than ADVISORY_BUDGET_CHARS regardless of how long a future registry
 * entry's name or reason clause gets, without anyone having to re-measure.
 */
export function fitCadenceWarning(due: ReviewDueLog[]): { text: string; named: ReviewDueLog[] } {
  const header = "[calibration-review-cadence-detector] Calibration log(s) are review-due:";
  const action =
    "Whoever maintains the detectors reviews these with /calibration-review; " +
    "a chat busy with other work need not act.";

  const legLine = (d: ReviewDueLog): string => {
    // mt#4904 (PR #3572 R1): handled BEFORE the shared line below, not as
    // another label on it. Both halves of that line are wrong for this leg —
    // it quotes `injectedFiresSinceLastReview`, which the stranding clamps to
    // 0, so a stranded log would read "0 new fire(s)" while being reported as
    // needing review. The fabricated zero is the defect, not a detail.
    //
    // Note this leg had ALSO inherited the ternary's final `else`, labelling
    // itself "unreviewed for >= N days" — the time-stale text.
    if (d.reason === "watermark-stranded") {
      return (
        `  - ${d.name}: watermark ${d.watermarkCount} EXCEEDS ${d.totalFires} record(s) — ` +
        `the log was rotated, truncated or re-rooted under it, so its new-fire count is ` +
        `not meaningful and every other review trigger silently declined it. ` +
        `Re-reviewing resets the watermark to the current count.`
      );
    }
    // mt#4049: handled BEFORE the shared line, for the same reason the stranded
    // leg is — the shared line quotes `injectedFiresSinceLastReview`, which this
    // leg requires to be ZERO, so it would read "0 new fire(s)" about a log
    // being reported as needing review. That fabricated zero is what mt#3197's
    // deferral note predicted, and it is why this leg needed its own text
    // rather than another label on the ternary.
    //
    // The question is also different in kind. Every other leg asks the reviewer
    // to RATE fires; there are none here to rate. This asks whether the gate is
    // too broad — which is what the suppressed count actually evidences.
    if (d.reason === "all-suppressed") {
      return (
        `  - ${d.name}: suppressed ${d.suppressedSinceLastReview} of ` +
        `${d.firesSinceLastReview} detection(s) and injected NONE — the detector is ` +
        `running and the operator has seen nothing. Is this gate too broad? ` +
        `Judge the suppressions, not a false-positive rate: there are no fires to rate.`
      );
    }
    // mt#4970: the same shape one column over, and it needs its own sentence for
    // the same reason the leg above does. Saying "suppressed N" here would be
    // false — nothing was suppressed; these matches were never eligible to
    // inject — and the number to judge is the log-only volume, not a
    // suppression count that is 0 on this leg by construction.
    if (d.reason === "all-withheld") {
      return (
        `  - ${d.name}: matched ${d.logOnlyFamilySinceLastReview} of ` +
        `${d.firesSinceLastReview} detection(s) in LOG-ONLY families and injected NONE — the ` +
        `detector is running and the operator has seen nothing. Is this arm too broad? ` +
        `Judge the matches, not a false-positive rate: there are no fires to rate.`
      );
    }
    const reasonLabel =
      d.reason === "past-threshold"
        ? "past review threshold (fires + diversity)"
        : d.reason === "never-reviewed"
          ? `never reviewed; first fire >= ${d.reviewByDays ?? NEVER_REVIEWED_DAYS} days ago`
          : d.reason === "never-fired"
            ? `alive but zero real fires >= ${d.reviewByDays ?? NEVER_REVIEWED_DAYS} days`
            : `unreviewed for >= ${Math.floor(STALE_DAYS_MS / (24 * 60 * 60 * 1000))} days`;
    // mt#3197: quote the INJECTED count — the detections that actually
    // reached the operator. The positional count includes suppressed ones,
    // which made a correctly-tuned detector look like a review backlog.
    return (
      `  - ${d.name}: ${d.injectedFiresSinceLastReview} new fire(s) ` +
      `${
        d.suppressedSinceLastReview > 0 ? `(+${d.suppressedSinceLastReview} suppressed) ` : ""
      }(${d.totalFires} total, ${d.distinctPhrases} distinct) — ${reasonLabel}`
    );
  };

  const render = (listed: string[], omitted: number): string => {
    const lines = [header, "", ...listed];
    if (omitted > 0) lines.push(`  …and ${omitted} more review-due log(s)`);
    lines.push("", action);
    return lines.join("\n");
  };

  // Greedily list legs while the FULL render (including a potential
  // "…and K more" line for the rest) stays within budget.
  const listed: string[] = [];
  for (const [index, d] of due.entries()) {
    const omitted = due.length - index - 1;
    const fits = (line: string) =>
      render([...listed, line], omitted).length <= ADVISORY_BUDGET_CHARS;
    let line = legLine(d);
    if (!fits(line)) {
      // Every note names at least one log, so a long first line cannot leave a
      // log unnamed and the note returning on every prompt.
      if (listed.length > 0) break;
      line = `  - ${d.name}`;
    }
    listed.push(line);
  }
  return { text: render(listed, due.length - listed.length), named: due.slice(0, listed.length) };
}

/** The note's text alone. See {@link fitCadenceWarning}. */
export function formatCadenceWarning(due: ReviewDueLog[]): string {
  return fitCadenceWarning(due).text;
}

/**
 * The records that still hold. A review ends the period a log was named for, so
 * a log that was named before its last review counts as never named.
 */
function recordsSinceReview(
  lastWarned: LastWarnedStore,
  watermarks: WatermarkStore
): LastWarnedStore {
  return Object.fromEntries(
    Object.entries(lastWarned).filter(([path, record]) => {
      const reviewedMs = Date.parse(watermarks[path]?.lastReviewedAt ?? "");
      return !(reviewedMs > Date.parse(record.lastWarnedAt));
    })
  );
}

/**
 * Decide what this prompt says and what to remember about it. Pure.
 *
 * Only a log the note names is recorded. One that only counts toward
 * "…and K more" stays as it was, so a later prompt names it. Logs that were
 * never named go first, then the ones named longest ago.
 */
export function planCadence(
  due: ReviewDueLog[],
  lastWarned: LastWarnedStore,
  sessionId: string,
  nowMs: number,
  watermarks: WatermarkStore = {}
): { warning: string | null; pending: ReviewDueLog[]; updated: LastWarnedStore } {
  const pending = selectPendingAskLogs(
    due.filter((d) => d.openAskId),
    lastWarned,
    sessionId
  );
  const current = recordsSinceReview(lastWarned, watermarks);
  const namedMs = (d: ReviewDueLog): number => Date.parse(current[d.path]?.lastWarnedAt ?? "") || 0;
  const toWarn = due
    .filter((d) => !d.openAskId && shouldReWarn(d, current, nowMs))
    .sort((a, b) => namedMs(a) - namedMs(b));

  const updated: LastWarnedStore = { ...lastWarned };
  const nowIso = new Date(nowMs).toISOString();
  for (const d of pending) {
    updated[d.path] = buildPendingAskRecord(lastWarned[d.path], sessionId, d.openAskId);
  }

  if (toWarn.length === 0) return { warning: null, pending, updated };
  const { text, named } = fitCadenceWarning(toWarn);
  for (const d of named) {
    updated[d.path] = {
      ...lastWarned[d.path],
      lastWarnedAt: nowIso,
      lastWarnedFireCount: d.totalFires,
    };
  }
  return { warning: text, pending, updated };
}

/**
 * What a lookup of one `openAskId` established.
 *
 * The four "could not establish it" kinds are deliberately distinct, and each names a
 * DIFFERENT fault (mt#3744 SC3/SC4). Before mt#3270 this detector reached no persistence
 * layer at all; mt#3270 added a live lookup whose every failure collapsed into one
 * `unavailable` reason, which is what made the original diagnosis point at configuration
 * instead of at the connect timeout that was actually firing. A snapshot that has never been
 * written, one that has gone stale, one that simply does not cover this id, and one that
 * cannot be parsed are four separate things to fix — so they render as four separate lines.
 */
export type AskLookup =
  | { kind: "open"; state: string; shortId?: string }
  | { kind: "settled"; state: string; shortId?: string }
  | { kind: "not-found" }
  /** A snapshot exists but is older than {@link ASK_STATE_STALENESS_MS}; asserts no state. */
  | { kind: "stale"; checkedAt: string; ageMs: number }
  /** A fresh snapshot exists and does not mention this id — the producer never asked about it. */
  | { kind: "not-in-snapshot"; checkedAt: string; ageMs: number }
  /** No snapshot file at all — the cockpit refresh has never run here. */
  | { kind: "absent" }
  /** A genuine producer-side fault: the snapshot exists and cannot be read or parsed. */
  | { kind: "unavailable"; reason: string };

/**
 * Cache age beyond which the snapshot no longer supports a disposition claim.
 *
 * Six ticks of the producer's 5-minute cadence (`ASK_STATE_REFRESH_INTERVAL_MS` in
 * `src/cockpit/sweepers.ts`), so a healthy sweep never trips it and only a stopped or
 * failing producer does — the same fresh/stale margin `inject-prod-state.ts` uses against its
 * own producer. Erring toward stale is the safe direction here: the failure mt#3270 exists to
 * prevent is asserting that an ANSWERED ask is still pending.
 */
export const ASK_STATE_STALENESS_MS = 30 * 60 * 1000;

// Cache location — MUST match `src/cockpit/ask-state-cache.ts` (ASK_STATE_CACHE_FILENAME +
// state-dir resolution). The state dir comes from the shared `getMinskyStateDirWithOverride`
// (MINSKY_STATE_DIR, else XDG_STATE_HOME/minsky, else ~/.local/state/minsky), the same resolution
// the producer uses. The filename is duplicated because that module lives in a separate module
// graph and cannot be imported here; keep the two in sync. This mirrors `inject-prod-state.ts`.
const ASK_STATE_CACHE_FILENAME = "ask-state-cache.json";

export function getAskStateCachePath(): string {
  return join(getMinskyStateDirWithOverride(), ASK_STATE_CACHE_FILENAME);
}

/** One resolved ask in the on-disk snapshot (mirrors `src/cockpit/ask-state-cache.ts`). */
export type AskStateEntry =
  | { found: true; state: string; open: boolean; shortId?: string }
  | { found: false };

/** The on-disk snapshot (mirrors `src/cockpit/ask-state-cache.ts` AskStateCacheRecord). */
export interface AskStateCacheRecord {
  checkedAt: string;
  asks: Record<string, AskStateEntry>;
}

/** What reading the snapshot file established — the three outcomes render differently. */
export type AskStateCacheRead =
  | { kind: "ok"; record: AskStateCacheRecord }
  | { kind: "absent" }
  | { kind: "unreadable"; reason: string };

/**
 * Parse + validate the snapshot JSON. Returns null on malformed content, which the caller
 * turns into `unreadable` — deliberately NOT into `absent`, because a corrupt file and a
 * never-written one call for different fixes.
 *
 * `open` is read from the record rather than recomputed here: the producer owns the
 * open-state policy (`OPEN_ASK_STATES`), and duplicating that set in the consumer is exactly
 * how the two would drift.
 */
export function parseAskStateCache(raw: string): AskStateCacheRecord | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  if (typeof rec.checkedAt !== "string" || rec.checkedAt.length === 0) return null;
  if (!rec.asks || typeof rec.asks !== "object" || Array.isArray(rec.asks)) return null;

  const asks: Record<string, AskStateEntry> = {};
  for (const [id, value] of Object.entries(rec.asks as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    if (entry.found === false) {
      asks[id] = { found: false };
      continue;
    }
    if (entry.found !== true) continue;
    if (typeof entry.state !== "string" || typeof entry.open !== "boolean") continue;
    asks[id] = {
      found: true,
      state: entry.state,
      open: entry.open,
      ...(typeof entry.shortId === "string" ? { shortId: entry.shortId } : {}),
    };
  }
  return { checkedAt: rec.checkedAt, asks };
}

/**
 * Read the snapshot file. The ONLY IO on this path — no database connection, no domain
 * bootstrap, no provider resolution (mt#3744). Kept separate from {@link resolveAskStates} so
 * that function stays pure and every rendering branch is unit-testable without a filesystem.
 */
export function readAskStateCache(cachePath: string = getAskStateCachePath()): AskStateCacheRead {
  try {
    if (!existsSync(cachePath)) return { kind: "absent" };
    const record = parseAskStateCache(readFileSync(cachePath, "utf-8"));
    if (!record) return { kind: "unreadable", reason: "snapshot is not a valid ask-state record" };
    return { kind: "ok", record };
  } catch (err) {
    return { kind: "unreadable", reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Resolve the state of each referenced ask from a snapshot read.
 *
 * PURE — takes the already-performed read rather than doing it. Before mt#3744 this function
 * called `ensureHookDomainBootstrap()` -> `resolvePersistenceProvider()` and opened a
 * Postgres connection from hook context: unbounded-latency network I/O inside a synchronous
 * dispatcher budget, which ADR-028 D7(5) routes to the cache+sweep precedent instead. The
 * measured cold connect from a hook-shaped process is 2.5-5.5s (mt#3879) against this guard's
 * declared `timeoutMs: 10000`, and the dispatcher writes every guard's injections in ONE
 * end-of-loop write (mt#3757) — so one slow guard is a whole-turn risk, not just its own.
 *
 * An unparseable snapshot resolves every id to `unavailable`; a healthy snapshot that simply
 * lacks an id resolves only THAT id to `not-in-snapshot`.
 */
export function resolveAskStates(
  read: AskStateCacheRead,
  askIds: string[],
  nowMs: number
): Map<string, AskLookup> {
  const out = new Map<string, AskLookup>();
  if (askIds.length === 0) return out;

  const all = (lookup: AskLookup): Map<string, AskLookup> => {
    for (const id of askIds) out.set(id, lookup);
    return out;
  };

  if (read.kind === "absent") return all({ kind: "absent" });
  if (read.kind === "unreadable") {
    process.stderr.write(
      `[calibration-review-cadence-detector] ask-state snapshot unreadable: ${read.reason}\n`
    );
    return all({ kind: "unavailable", reason: read.reason });
  }

  const checkedMs = Date.parse(read.record.checkedAt);
  // An unparseable timestamp is treated as infinitely old rather than as fresh — the same
  // direction `inject-prod-state.ts` errs in, and the one that cannot assert a wrong state.
  const ageMs = Number.isNaN(checkedMs) ? Number.POSITIVE_INFINITY : nowMs - checkedMs;
  if (ageMs > ASK_STATE_STALENESS_MS) {
    return all({ kind: "stale", checkedAt: read.record.checkedAt, ageMs });
  }

  for (const id of askIds) {
    const entry = read.record.asks[id];
    if (!entry) {
      out.set(id, { kind: "not-in-snapshot", checkedAt: read.record.checkedAt, ageMs });
      continue;
    }
    if (!entry.found) {
      out.set(id, { kind: "not-found" });
      continue;
    }
    out.set(id, {
      kind: entry.open ? "open" : "settled",
      state: entry.state,
      ...(entry.shortId ? { shortId: entry.shortId } : {}),
    });
  }
  return out;
}

/**
 * `[label](minsky://ask/<uuid>)` per cockpit-deeplinks.mdc, so the id is openable from the
 * line. A Claude app chat, a Grok Build Agents Window chat, or an Antigravity chat refuses that
 * scheme (mt#5919, mt#6881, mt#6920), so there the full id is given bare, for the agent to look up the web link.
 */
function askDeeplink(askId: string, shortId: string | undefined, claudeApp: boolean): string {
  const label = shortId ?? askId.slice(0, 8);
  return claudeApp ? `${label} (ask id ${askId})` : `[${label}](minsky://ask/${askId})`;
}

/**
 * Render one line per past-threshold log carrying an `openAskId`.
 *
 * Before mt#3270 every line read "awaiting operator response" without the ask's state ever
 * being consulted — so a closed, answered ask was reported as pending for days, and the
 * principal tried to action an ask that could no longer be opened. Each branch below now says
 * only what the lookup actually established.
 *
 * `lookups` is REQUIRED, deliberately. It briefly had a default of `new Map()`, and the CLI
 * entrypoint was then left un-updated — every line it rendered read "ask store unreachable (no
 * lookup performed)" (PR #2374 R1). A default turns "this call site forgot to resolve state"
 * into a wrong message at runtime; requiring the argument turns it into a compile error.
 */
export function formatPendingAskLines(
  pending: ReviewDueLog[],
  lookups: Map<string, AskLookup>,
  claudeApp = false
): string {
  const askRef = (askId: string, shortId?: string): string =>
    askDeeplink(askId, shortId, claudeApp);
  const lookupFor = (d: ReviewDueLog): AskLookup =>
    lookups.get(d.openAskId as string) ?? { kind: "unavailable", reason: "no lookup performed" };

  // "no action needed" is only true when every referenced ask is genuinely still open.
  const allOpen = pending.every((d) => lookupFor(d).kind === "open");
  const header = allOpen
    ? "[calibration-review-cadence-detector] Calibration disposition pending — no action needed:"
    : "[calibration-review-cadence-detector] Calibration disposition status:";

  const lines: string[] = [header, ""];

  for (const d of pending) {
    const askId = d.openAskId as string;
    const lookup = lookupFor(d);
    const fires = `(${d.totalFires} total fires)`;

    switch (lookup.kind) {
      case "open":
        lines.push(
          `  - ${d.name}: disposition pending on ask ${askRef(askId, lookup.shortId)} ` +
            `${fires} — awaiting operator response.`
        );
        break;
      case "settled":
        lines.push(
          `  - ${d.name}: prior ask ${askRef(askId, lookup.shortId)} is ${lookup.state} ` +
            `${fires} — this log still needs a disposition; the ask is spent.`
        );
        break;
      case "not-found":
        lines.push(
          `  - ${d.name}: referenced ask ${askRef(askId)} could not be found ` +
            `${fires} — disposition state unknown.`
        );
        break;
      case "stale":
        lines.push(
          `  - ${d.name}: ask ${askRef(askId)} ${fires} — the ask-state snapshot is ` +
            `${formatAge(lookup.ageMs)} old (last refreshed ${lookup.checkedAt}); the cockpit ` +
            "refresh may be stopped, so no disposition state is asserted."
        );
        break;
      case "not-in-snapshot":
        lines.push(
          `  - ${d.name}: ask ${askRef(askId)} ${fires} — not covered by the current ` +
            `ask-state snapshot (${formatAge(lookup.ageMs)} old); the refresh did not ask ` +
            "about this id, so its disposition state is unknown."
        );
        break;
      case "absent":
        lines.push(
          `  - ${d.name}: ask ${askRef(askId)} ${fires} — no ask-state snapshot exists ` +
            "yet (the cockpit refresh has not run here); disposition state unknown."
        );
        break;
      case "unavailable":
        lines.push(
          `  - ${d.name}: ask ${askRef(askId)} ${fires} — the ask-state snapshot could ` +
            `not be read (${lookup.reason}); disposition state unknown.`
        );
        break;
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

function readJsonOrDefault<T>(path: string, fallback: T): T {
  try {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

function writeLastWarnedStore(path: string, store: LastWarnedStore): void {
  try {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[calibration-review-cadence-detector] failed to write last-warned store: ${msg}\n`
    );
  }
}

function isOverrideTruthy(value: string | undefined): boolean {
  return isTruthyEnvValue(value);
}

// ---------------------------------------------------------------------------
// Dispatcher-compatible pure function (ADR-028 Phase 2b, mt#2687)
// ---------------------------------------------------------------------------

/**
 * Guard-dispatcher entry point. Mirrors `main()`'s orchestration but returns
 * a `GuardOutcome` instead of writing to stdout / calling `process.exit` —
 * the dispatcher owns stdout and aggregates every matched guard's output
 * (D1). Legacy bespoke override var (`MINSKY_SKIP_CALIBRATION_CADENCE`) is
 * still honored here, independent of the dispatcher's unified
 * `MINSKY_HOOK_OVERRIDE` check (D3). Side effects (`writeLastWarnedStore`)
 * are preserved exactly as `main()` performs them.
 */
export async function run(
  input: ClaudeHookInput,
  _ctx: DispatchContext
): Promise<GuardOutcome | null> {
  if (isOverrideTruthy(process.env[OVERRIDE_ENV_VAR])) {
    return {
      auditLines: [
        `[calibration-review-cadence-detector] override active: ${OVERRIDE_ENV_VAR}=${process.env[OVERRIDE_ENV_VAR]} at ${new Date().toISOString()}\n`,
      ],
    };
  }

  // mt#2710: `input.cwd` (or the `process.cwd()` fallback) is routinely a
  // repo SUBDIRECTORY, not the repo root — findRepoRoot walks up to the
  // nearest `.git` so the watermark/last-warned state files land in
  // `<repo>/.minsky/`, not a stray subdirectory `.minsky/`.
  const repoRoot = findRepoRoot(input.cwd ?? process.cwd());
  const watermarkPath = calibrationReviewStorePath(WATERMARK_STORE_FILENAME, repoRoot);
  const lastWarnedPath = calibrationReviewStorePath(LAST_WARNED_STORE_FILENAME, repoRoot);

  try {
    const watermarks = readJsonOrDefault<WatermarkStore>(watermarkPath, {});
    // mt#4748 R1: the logs themselves live under the state dir now, not
    // `<repoRoot>/.minsky/` — see the module note above `projectStateKey`.
    const readContent = async (relPath: string): Promise<string | null> => {
      try {
        return readFileSync(resolveCalibrationStatePath(repoRoot, relPath), "utf-8");
      } catch {
        return null;
      }
    };
    // mt#3716: sweep the DERIVED set (the three declaration surfaces' union,
    // merged with CALIBRATION_LOG_REGISTRY's hand-typed entries) rather than
    // the static registry alone, so a newly-declared detector's log is
    // visited without a human editing calibration-sweep.ts.
    const entries = deriveCalibrationLogEntries(
      getDeclaredCalibrationLogNames(),
      CALIBRATION_LOG_REGISTRY
    );
    const { due, now, lastWarned } = await sweepPromptLogs(entries, readContent, watermarks, {
      now: Date.now,
      readWarned: () => readJsonOrDefault<LastWarnedStore>(lastWarnedPath, {}),
    });
    if (due.length === 0) return null;

    const { warning, pending, updated } = planCadence(
      due,
      lastWarned,
      input.session_id,
      now,
      watermarks
    );
    if (warning === null && pending.length === 0) return null;
    writeLastWarnedStore(lastWarnedPath, updated);

    const parts: string[] = [];
    if (warning !== null) parts.push(warning);
    if (pending.length > 0) {
      // Gated on there being something to render, and now a local file read rather than a
      // database connection (mt#3744) — the ordinary turn touches neither.
      const askStates = resolveAskStates(
        readAskStateCache(),
        [...new Set(pending.map((d) => d.openAskId as string))],
        now
      );
      parts.push(formatPendingAskLines(pending, askStates, isClaudeAppChat(process.env)));
    }

    return { additionalContext: parts.join("\n\n") };
  } catch (err) {
    process.stderr.write(
      `[calibration-review-cadence-detector] error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    return null;
  }
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
  if (isOverrideTruthy(process.env[OVERRIDE_ENV_VAR])) {
    process.stdout.write(
      `[calibration-review-cadence-detector] override active: ${OVERRIDE_ENV_VAR}=${process.env[OVERRIDE_ENV_VAR]} at ${new Date().toISOString()}\n`
    );
    process.exit(0);
  }

  let input: UserPromptSubmitInput;
  try {
    input = await readInput<UserPromptSubmitInput>();
  } catch {
    process.exit(0);
  }

  // mt#2710: `input.cwd` (or the `process.cwd()` fallback) is routinely a
  // repo SUBDIRECTORY, not the repo root — findRepoRoot walks up to the
  // nearest `.git` so the watermark/last-warned state files land in
  // `<repo>/.minsky/`, not a stray subdirectory `.minsky/`.
  const repoRoot = findRepoRoot(input.cwd ?? process.cwd());
  const watermarkPath = calibrationReviewStorePath(WATERMARK_STORE_FILENAME, repoRoot);
  const lastWarnedPath = calibrationReviewStorePath(LAST_WARNED_STORE_FILENAME, repoRoot);

  try {
    const watermarks = readJsonOrDefault<WatermarkStore>(watermarkPath, {});
    // mt#4748 R1: the logs themselves live under the state dir now, not
    // `<repoRoot>/.minsky/` — see the module note above `projectStateKey`.
    const readContent = async (relPath: string): Promise<string | null> => {
      try {
        return readFileSync(resolveCalibrationStatePath(repoRoot, relPath), "utf-8");
      } catch {
        return null;
      }
    };
    // mt#3716: sweep the DERIVED set (the three declaration surfaces' union,
    // merged with CALIBRATION_LOG_REGISTRY's hand-typed entries) rather than
    // the static registry alone, so a newly-declared detector's log is
    // visited without a human editing calibration-sweep.ts.
    const entries = deriveCalibrationLogEntries(
      getDeclaredCalibrationLogNames(),
      CALIBRATION_LOG_REGISTRY
    );
    const { due, now, lastWarned } = await sweepPromptLogs(entries, readContent, watermarks, {
      now: Date.now,
      readWarned: () => readJsonOrDefault<LastWarnedStore>(lastWarnedPath, {}),
    });
    if (due.length === 0) process.exit(0);

    const { warning, pending, updated } = planCadence(
      due,
      lastWarned,
      input.session_id,
      now,
      watermarks
    );
    if (warning === null && pending.length === 0) process.exit(0);
    writeLastWarnedStore(lastWarnedPath, updated);

    const parts: string[] = [];
    if (warning !== null) parts.push(warning);
    if (pending.length > 0) {
      // Same lookup as the dispatcher path in `run()` — both entrypoints render the same
      // surface, so both must resolve state. Leaving this one unresolved made every CLI-path
      // line read "ask store unreachable (no lookup performed)" (PR #2374 R1 BLOCKING).
      const askStates = resolveAskStates(
        readAskStateCache(),
        [...new Set(pending.map((d) => d.openAskId as string))],
        now
      );
      parts.push(formatPendingAskLines(pending, askStates, isClaudeAppChat(process.env)));
    }

    const output: HookOutput = {
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: parts.join("\n\n"),
      },
    };
    writeOutput(output);
  } catch (err) {
    process.stderr.write(
      `[calibration-review-cadence-detector] error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(0);
  }
}

if (import.meta.main) {
  await main();
}
