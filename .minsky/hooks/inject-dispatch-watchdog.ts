#!/usr/bin/env bun
// UserPromptSubmit hook: inject a warning when the dispatch-watchdog cache
// (mt#2646) has flagged an IN-PROGRESS/IN-REVIEW task whose subagent dispatch
// has gone silent (no commit, no PR/system event, no subagent_invocations
// progress) for the stale window — the CONSUMER side of the producer/
// consumer cached-injection mechanism.
//
// Why this exists. During the mt#2607 burndown (~14 implementer dispatches,
// 2026-07-06/07), 5 dispatches ended without a usable completion report — two
// stalled silently mid-review-convergence for 6.5h, one died with
// uncommitted work and no handoff, one died on an API error mid-convergence.
// Every case required the orchestrator to manually notice the silence and
// probe session state. This hook surfaces the same signal structurally,
// every turn, instead of relying on the orchestrator remembering to check.
//
// Cost discipline (mirrors inject-prod-state.ts / memory 08606f7c): a per-turn
// DB + git query fails the cheap/non-churny injection bar. So this hook reads
// ONLY a local cache file — the PRODUCER (`src/cockpit/dispatch-watchdog.ts`,
// driven by the cockpit cadence sweep `startDispatchWatchdogSweeper`) does the
// periodic DB/git read and writes the cache.
//
// Who sees a flag (mt#5610). The conversation that dispatched the subagent sees
// it with every prompt, until it recovers or closes the dispatch. The others can
// do nothing useful with it: recovering it from there would use up an attempt of
// a dispatch that is not theirs. They see it only when the owner is unknown or
// its conversation is gone, because then nobody else would. Such a flag goes to
// one conversation, the next that gets a prompt, and again to one conversation
// every UNATTENDED_NOTICE_INTERVAL_MS while it stays flagged. That conversation
// is asked to tell its user, not to act.
//
// Override: MINSKY_SKIP_DISPATCH_WATCHDOG_INJECTION=1|true|yes skips
// injection with an audit-log line to stdout.
//
// @see mt#2646 — this hook
// @see mt#5610 — who sees a flag, and how often
// @see src/cockpit/dispatch-watchdog.ts — the producer (refresh + cache write)
// @see mt#2506 .minsky/hooks/inject-prod-state.ts — sibling producer/consumer pattern
// @see memory 08606f7c — structural-injection rule this hook instantiates

import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { withSyncFileLock } from "@minsky/shared/sync-file-lock";
import * as fs from "fs";
import * as path from "path";
import { readInput, writeOutput, formatAge } from "./types";
import type { ClaudeHookInput, HookOutput } from "./types";
import type { DispatchContext, GuardOutcome } from "./registry";

export const DISPATCH_WATCHDOG_INJECTION_OVERRIDE_ENV = "MINSKY_SKIP_DISPATCH_WATCHDOG_INJECTION";

// Cache location — MUST match `src/cockpit/dispatch-watchdog.ts`
// (DISPATCH_WATCHDOG_CACHE_FILENAME + state dir). That module lives in a
// separate module graph and cannot be imported here, so the filename is
// duplicated (keep the two in sync); the state dir comes from the shared helper.
const DISPATCH_WATCHDOG_CACHE_FILENAME = "dispatch-watchdog-cache.json";

/** Resolve the Minsky state dir: MINSKY_STATE_DIR, else XDG_STATE_HOME/minsky, else ~/.local/state/minsky. */
function getStateDir(): string {
  return getMinskyStateDirWithOverride();
}

function getDispatchWatchdogCachePath(): string {
  return path.join(getStateDir(), DISPATCH_WATCHDOG_CACHE_FILENAME);
}

/** When each unattended dispatch was last shown to a conversation, shared by all of them. */
const UNATTENDED_NOTICES_FILENAME = "dispatch-watchdog-notices.json";

function getUnattendedNoticesPath(): string {
  return path.join(getStateDir(), UNATTENDED_NOTICES_FILENAME);
}

/**
 * How often a dispatch without a reachable owner is shown to one of the other
 * conversations (mt#5610).
 *
 * The producer drops a dispatch 24 hours after it started
 * (`DISPATCH_WATCHDOG_MAX_AGE_MS`), so this shows it four times at most. One
 * showing could land in a conversation nobody reads, and the four spread over
 * day and night. The originating incident showed one flag with every prompt of
 * every conversation for more than ten hours.
 */
export const UNATTENDED_NOTICE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface UserPromptSubmitInput extends ClaudeHookInput {
  prompt: string;
}

/**
 * Which signal produced a flag's `lastActivityAt` (mt#3172; mt#3193 adds
 * `"workspace-mtime"`; mirrors src/cockpit/dispatch-watchdog.ts's
 * DispatchWatchdogActivitySource — this hook duplicates the shape rather
 * than importing it, per this file's module-graph-isolation convention, see
 * the cache-path comment above).
 */
export type DispatchWatchdogActivitySourceRecord =
  | "dispatch-start"
  | "commit"
  | "event"
  | "presence"
  | "workspace-mtime";

/**
 * Runtime-reflectable enumeration of every recognized value (PR #2307 R1
 * non-blocking) — kept in lockstep with `DISPATCH_WATCHDOG_ACTIVITY_SOURCES`
 * in `src/cockpit/dispatch-watchdog.ts` via a cross-module parity TEST
 * (`inject-dispatch-watchdog.test.ts`), NOT via a shared import (this file
 * deliberately does not import from `src/cockpit/*` — see the cache-path
 * comment above). Add a new value here AND there, in the same PR, or the
 * parity test fails.
 */
export const RECOGNIZED_ACTIVITY_SOURCES = [
  "dispatch-start",
  "commit",
  "event",
  "presence",
  "workspace-mtime",
] as const satisfies readonly DispatchWatchdogActivitySourceRecord[];

/** One flagged dispatch (mirrors src/cockpit/dispatch-watchdog.ts DispatchWatchdogFlag). */
export interface DispatchWatchdogFlagRecord {
  taskId: string;
  subagentSessionId: string | null;
  agentType: string;
  taskStatus: string;
  startedAt: string;
  lastActivityAt: string;
  staleForMs: number;
  /** Which signal produced lastActivityAt — surfaced in the banner so a flagged dispatch stays diagnosable (mt#3172). */
  activitySource: DispatchWatchdogActivitySourceRecord;
  /** Id of the dispatch's row, or null from a producer that predates the field (mt#5610). */
  invocationId: string | null;
  /** The conversation that dispatched it, or null when unknown (mt#5610). */
  ownerConversationId: string | null;
  /** Whether that conversation is gone; true when it is unknown (mt#5610). */
  ownerGone: boolean;
}

/** The on-disk cache record (mirrors src/cockpit/dispatch-watchdog.ts DispatchWatchdogSnapshot). */
export interface DispatchWatchdogCacheRecord {
  checkedAt: string;
  staleMs: number;
  flags: DispatchWatchdogFlagRecord[];
}

/**
 * Parse + validate the cache JSON. Returns null on malformed/invalid content so the hook
 * fails open (treats it as "no signal" rather than crashing). Pure function for testability.
 */
export function parseDispatchWatchdogCache(raw: string): DispatchWatchdogCacheRecord | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  if (typeof rec.checkedAt !== "string" || rec.checkedAt.length === 0) return null;
  if (typeof rec.staleMs !== "number" || !Number.isFinite(rec.staleMs)) return null;
  if (!Array.isArray(rec.flags)) return null;

  const flags: DispatchWatchdogFlagRecord[] = [];
  for (const raw of rec.flags) {
    if (!raw || typeof raw !== "object") continue;
    const f = raw as Record<string, unknown>;
    if (typeof f.taskId !== "string") continue;
    if (typeof f.agentType !== "string") continue;
    if (typeof f.taskStatus !== "string") continue;
    if (typeof f.startedAt !== "string") continue;
    if (typeof f.lastActivityAt !== "string") continue;
    if (typeof f.staleForMs !== "number" || !Number.isFinite(f.staleForMs)) continue;
    const sid = f.subagentSessionId;
    const owner = typeof f.ownerConversationId === "string" ? f.ownerConversationId : null;
    // mt#3172: normalize a missing/unrecognized activitySource (e.g. a cache
    // file written by a producer build that predates this field, during a
    // rollout window) to "dispatch-start" rather than dropping the whole
    // flag entry — mirrors the subagentSessionId normalization above.
    // Checked against RECOGNIZED_ACTIVITY_SOURCES (single source of truth
    // for this file, kept in lockstep with the producer's own list via the
    // cross-module parity test — see that const's docstring) rather than a
    // hardcoded chain, so adding a new signal only requires updating one
    // array here, not a scattered condition.
    const rawSource = f.activitySource;
    const activitySource: DispatchWatchdogActivitySourceRecord =
      typeof rawSource === "string" &&
      (RECOGNIZED_ACTIVITY_SOURCES as readonly string[]).includes(rawSource)
        ? (rawSource as DispatchWatchdogActivitySourceRecord)
        : "dispatch-start";
    flags.push({
      taskId: f.taskId,
      subagentSessionId: typeof sid === "string" ? sid : null,
      agentType: f.agentType,
      taskStatus: f.taskStatus,
      startedAt: f.startedAt,
      lastActivityAt: f.lastActivityAt,
      staleForMs: f.staleForMs,
      activitySource,
      // mt#5610: a cache from a producer without these fields names no owner, so its
      // flags take the rationed route instead of being shown everywhere or nowhere.
      invocationId: typeof f.invocationId === "string" ? f.invocationId : null,
      ownerConversationId: owner,
      ownerGone: owner === null || f.ownerGone === true,
    });
  }
  return { checkedAt: rec.checkedAt, staleMs: rec.staleMs, flags };
}

/**
 * Cap on how many flagged dispatches the banner enumerates before eliding the
 * rest as "+N more" (mt#3485).
 *
 * Grounded in observed cadence rather than a round number
 * (`decision-defaults.mdc §Thresholds`): the largest simultaneous flag set this
 * watchdog has produced is FOUR (mt#3193, four IN-REVIEW dispatches flagged in
 * one run), and the largest dispatch fleet on record is the mt#2607 burndown's
 * ~14 dispatches, of which 5 ended without a usable completion report. A cap of
 * 5 therefore covers the worst observed simultaneous-flag event with headroom
 * and bounds the worst observed fleet-wide case, while capping this guard's
 * contribution to the merged injection budget — which is the point, since the
 * banner's per-dispatch term is the only part of it that scales with input.
 */
const MAX_ENUMERATED_FLAGS = 5;

/**
 * Format the dispatch-watchdog snapshot into the additionalContext payload.
 *
 * Advisory-text provenance (kept here, not in the injection, per
 * `.minsky/rules/guard-feedback-authoring.mdc`): the recover/escalate branch
 * semantics come from `tasks.dispatch-recover` (mt#2831), which captures
 * session state (git-diff presence, commits-ahead-of-base, handoff.md),
 * classifies per the subagent-outcome taxonomy, and enforces the 2-attempt
 * bound server-side. `escalate` means that bound is reached — no further AUTO
 * resume — NOT that the dispatch is dead; mt#3204 established that
 * `dirtyFileCount` / `gitStatus` / `workspaceMtimeAgoMs` are the discriminating
 * signals there, because push/PR/review activity goes quiet while an agent
 * edits files it has not committed yet.
 *
 * Three shapes:
 *   - null cache (no snapshot yet) → silent (no known-flaggable state; the
 *     producer may just not have ticked yet — this is NOT the same failure
 *     class as inject-prod-state's UNKNOWN, since an empty watchdog is the
 *     overwhelmingly common healthy case and warning on every turn before
 *     the first sweep tick would be pure noise).
 *   - empty flags → silent (nothing stalled).
 *   - non-empty flags → a warning naming each flagged dispatch with a
 *     recovery pointer (probe via session.status, resume protocol in
 *     /orchestrate).
 *
 * The caller passes only the flags of the conversation being prompted (mt#5610);
 * {@link formatUnattendedDispatches} words the note for the others.
 *
 * Pure function for testability; the entrypoint feeds it the parsed cache.
 */
export function formatDispatchWatchdogState(
  record: DispatchWatchdogCacheRecord | null
): string | null {
  if (record === null) return null;
  if (record.flags.length === 0) return null;

  return (
    `DISPATCH WATCHDOG: ${record.flags.length} in-flight subagent dispatch(es) of this ` +
    `conversation silent past the stale window (checked ${record.checkedAt}):\n` +
    `${renderFlagLines(record.flags)}\n` +
    "Call the tasks.dispatch-recover MCP tool with each flagged taskId — do not hand-roll a " +
    "probe — and branch on its `status`: `recover` -> redispatch the returned " +
    "`continuationPrompt` VERBATIM via the Agent tool into the SAME session; " +
    "`escalate` -> read `escalation.probe` first: `dirtyFileCount` / `gitStatus` / " +
    "`workspaceMtimeAgoMs` tell 'working locally' from 'dead', push/PR/review quiet does not; " +
    "`contested` -> do NOT redispatch: a live peer may hold the task, so surface " +
    "`peerActorId` to the operator; `finished` / `indeterminate` -> read the subagent's " +
    "report or handoff note; `healthy` / `not-in-flight` -> no action. Already settled? Call " +
    "it with `closeReason` and its `sessionId`: that uses up no attempt and ends this note. " +
    'Full protocol: the /orchestrate skill\'s "Dispatch watchdog and resume protocol".'
  );
}

/** One line per flag, capped, with the number left out when there are more. */
function renderFlagLines(flags: DispatchWatchdogFlagRecord[]): string {
  const lines = flags.slice(0, MAX_ENUMERATED_FLAGS).map((f) => {
    const age = formatAge(f.staleForMs);
    const sidStr = f.subagentSessionId ?? "(no session id)";
    // mt#3172: name the freshest signal consulted (parity with
    // tasks.dispatch-recover's activitySource field) so a flagged dispatch
    // stays diagnosable — e.g. distinguishing "nothing since dispatch start"
    // from "a commit landed but it's still stale" from "presence activity
    // was seen but it's still stale."
    // `lastActivityAt` is deliberately NOT rendered (mt#3485): the header
    // already carries `checkedAt` and this line carries the silent-for age, so
    // the absolute timestamp is derivable from the two — and at ~40 chars on
    // the one part of this banner that scales per dispatch, it was the most
    // expensive derivable field in the whole injection.
    // PR #2499 R1: `agentType=` keeps its label. The first draft dropped it to
    // save ~10 chars/line, but the labelled `field=value` form is what makes
    // this line scannable, and no consumer had to be broken to save 50 chars at
    // the cap. `lastActivityAt` stays dropped — that one is genuinely derivable.
    return `  - ${f.taskId} (${f.taskStatus}, agentType=${f.agentType}, session=${sidStr}): silent ${age}, source=${f.activitySource}`;
  });
  if (flags.length > MAX_ENUMERATED_FLAGS) {
    lines.push(
      `  ... +${flags.length - MAX_ENUMERATED_FLAGS} more (${MAX_ENUMERATED_FLAGS} of ${flags.length} shown)`
    );
  }
  return lines.join("\n");
}

/**
 * The note for a conversation that did not dispatch these subagents (mt#5610).
 * It asks for one thing, telling the user, because the user is the only one here
 * who may settle a dispatch whose own conversation is gone.
 */
export function formatUnattendedDispatches(record: DispatchWatchdogCacheRecord): string | null {
  if (record.flags.length === 0) return null;
  return (
    `UNATTENDED DISPATCH: ${record.flags.length} subagent dispatch(es) silent, and the ` +
    `conversation that dispatched them is gone or unknown (checked ${record.checkedAt}):\n` +
    `${renderFlagLines(record.flags)}\n` +
    "They are not yours. Do not call tasks.dispatch-recover on them unless the user asks: it can " +
    "use up a recovery attempt. Tell the user in one line that they are unattended. A person can " +
    "end one in a terminal: `minsky tasks dispatch-recover <taskId> --session-id <session> " +
    '--close-reason "<how it was settled>"`.'
  );
}

/** Which flags a conversation is told about, and in which role (mt#5610). */
export interface WatchdogAudience {
  /** Flags of dispatches this conversation made. */
  own: DispatchWatchdogFlagRecord[];
  /** Flags of other dispatches that no owner will see. */
  unattended: DispatchWatchdogFlagRecord[];
}

/** Split the flags for one conversation. Pure. */
export function selectFlagsForConversation(
  flags: DispatchWatchdogFlagRecord[],
  conversationId: string | undefined
): WatchdogAudience {
  const reader = conversationId?.toLowerCase();
  const isOwn = (f: DispatchWatchdogFlagRecord): boolean =>
    reader !== undefined && f.ownerConversationId?.toLowerCase() === reader;
  return {
    own: flags.filter(isOwn),
    unattended: flags.filter((f) => !isOwn(f) && f.ownerGone),
  };
}

/** The key an unattended dispatch is rationed by. */
function noticeKey(f: DispatchWatchdogFlagRecord): string {
  return f.invocationId ?? `${f.taskId}|${f.subagentSessionId ?? ""}|${f.startedAt}`;
}

function readNotices(noticesPath: string): Record<string, string> {
  if (!fs.existsSync(noticesPath)) return {};
  try {
    const parsed: unknown = JSON.parse(String(fs.readFileSync(noticesPath, "utf8")));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => {
        return typeof entry[1] === "string";
      })
    );
  } catch {
    // intentional-swallow: an unreadable record means "not shown yet", and the
    // claim below then replaces the file
    return {};
  }
}

/**
 * Take the unattended flags whose turn it is, for this conversation alone.
 *
 * The record is written before the note is shown, under a lock, so two
 * conversations prompted at the same moment cannot both show one flag. Entries
 * of dispatches that are no longer flagged are dropped with each write.
 *
 * Throws when the record cannot be locked or written. The caller then shows
 * nothing: without a record, every prompt of every conversation would show it.
 */
export function claimUnattendedFlags(
  unattended: DispatchWatchdogFlagRecord[],
  allFlags: DispatchWatchdogFlagRecord[],
  noticesPath: string,
  nowMs: number
): DispatchWatchdogFlagRecord[] {
  const isDue = (f: DispatchWatchdogFlagRecord, notices: Record<string, string>): boolean => {
    const lastShownMs = Date.parse(notices[noticeKey(f)] ?? "");
    return Number.isNaN(lastShownMs) || nowMs - lastShownMs >= UNATTENDED_NOTICE_INTERVAL_MS;
  };
  // Most prompts find nothing due. They take no lock.
  const seen = readNotices(noticesPath);
  if (!unattended.some((f) => isDue(f, seen))) return [];

  return withSyncFileLock(
    noticesPath,
    () => {
      const notices = readNotices(noticesPath);
      // One note names at most MAX_ENUMERATED_FLAGS. The rest stay due for the next
      // conversation, because a flag that is claimed here counts as shown.
      const due = unattended.filter((f) => isDue(f, notices)).slice(0, MAX_ENUMERATED_FLAGS);
      if (due.length === 0) return [];
      const flagged = new Set(allFlags.map(noticeKey));
      const next = Object.fromEntries(Object.entries(notices).filter(([key]) => flagged.has(key)));
      for (const f of due) next[noticeKey(f)] = new Date(nowMs).toISOString();
      fs.writeFileSync(noticesPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      return due;
    },
    { label: "dispatch-watchdog notices" }
  );
}

function isOverrideTruthy(value: string | undefined): boolean {
  return isTruthyEnvValue(value);
}

/**
 * The three distinguishable read outcomes for the cache file. "missing" and
 * "malformed" are both fail-open for the additionalContext path (neither
 * blocks the prompt), but they are NOT the same failure class: "missing"
 * is the routine pre-first-sweep-tick state (silent, expected); "malformed"
 * means the file exists but the producer wrote something the consumer can't
 * parse — a real signal worth an audit line (R1 non-blocking #1).
 */
export type CacheReadResult =
  | { kind: "missing" }
  | { kind: "malformed" }
  | { kind: "ok"; record: DispatchWatchdogCacheRecord };

/** Read + parse the cache file, distinguishing "absent" from "present but malformed". */
export function readCache(cachePath: string): CacheReadResult {
  let exists: boolean;
  try {
    exists = fs.existsSync(cachePath);
  } catch {
    return { kind: "missing" };
  }
  if (!exists) return { kind: "missing" };

  let raw: string;
  try {
    raw = fs.readFileSync(cachePath, { encoding: "utf8" });
  } catch {
    // Existed at the existsSync check but became unreadable (permissions,
    // TOCTOU race, transient FS error) — treat as malformed, not missing:
    // the file IS there and something about it prevented a read.
    return { kind: "malformed" };
  }

  const record = parseDispatchWatchdogCache(raw);
  return record === null ? { kind: "malformed" } : { kind: "ok", record };
}

/**
 * Dispatcher-compatible entry (ADR-028 Phase 2b, mt#2687): returns a
 * `GuardOutcome` instead of writing to stdout. A "malformed cache" audit line
 * (R1 non-blocking #1 in the original hook) is surfaced via `auditLines`, on the
 * dispatcher-owned stderr.
 *
 * A conversation with flags of its own is told about those only. The unattended
 * ones stay unclaimed for the next conversation, which also keeps the note at
 * the size of one list.
 *
 * Its one side effect is the notice record behind {@link claimUnattendedFlags}.
 *
 * @see .minsky/hooks/registry.ts — the guard-dispatcher registration
 * @see .minsky/hooks/dispatch-userpromptsubmit.ts — the dispatcher entrypoint
 */
export function run(
  input: ClaudeHookInput,
  _ctx?: DispatchContext,
  nowMs: number = Date.now()
): GuardOutcome | null {
  if (isOverrideTruthy(process.env[DISPATCH_WATCHDOG_INJECTION_OVERRIDE_ENV])) {
    return {
      auditLines: [
        `[inject-dispatch-watchdog] override active: ${DISPATCH_WATCHDOG_INJECTION_OVERRIDE_ENV}=${process.env[DISPATCH_WATCHDOG_INJECTION_OVERRIDE_ENV]} at ${new Date().toISOString()}\n`,
      ],
    };
  }
  if (input.hook_event_name !== "UserPromptSubmit") return null;

  const cacheResult = readCache(getDispatchWatchdogCachePath());
  if (cacheResult.kind === "malformed") {
    return {
      auditLines: [
        `[inject-dispatch-watchdog] cache file present but malformed at ${getDispatchWatchdogCachePath()} — skipping injection at ${new Date().toISOString()}\n`,
      ],
    };
  }
  if (cacheResult.kind === "missing") return null;

  const { record } = cacheResult;
  const { own, unattended } = selectFlagsForConversation(record.flags, input.session_id);
  const ownNote = formatDispatchWatchdogState({ ...record, flags: own });
  if (ownNote !== null) return { additionalContext: ownNote };

  try {
    const due = claimUnattendedFlags(unattended, record.flags, getUnattendedNoticesPath(), nowMs);
    const note = formatUnattendedDispatches({ ...record, flags: due });
    return note === null ? null : { additionalContext: note };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      auditLines: [
        `[inject-dispatch-watchdog] unattended note held back, its record could not be written: ${safeTruncate(reason, 160, "head")}\n`,
      ],
    };
  }
}

/**
 * Standalone entry. It prints what {@link run} returns: audit lines as plain
 * text, which Claude Code ignores, and the note as the hook's JSON output.
 */
async function main(): Promise<void> {
  let input: UserPromptSubmitInput;
  try {
    input = await readInput<UserPromptSubmitInput>();
  } catch {
    // intentional-swallow: without a payload there is no prompt to add to
    return;
  }
  const outcome = run(input);
  for (const line of outcome?.auditLines ?? []) process.stdout.write(line);
  if (!outcome?.additionalContext) return;
  const output: HookOutput = {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: outcome.additionalContext,
    },
  };
  writeOutput(output);
}

if (import.meta.main) {
  await main();
}
