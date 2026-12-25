// Declarative guard registry — ADR-028 D2.
//
// The registry is the single source of truth that today's copy-pasted
// `.claude/settings.json` matcher strings approximate by hand. Each entry
// maps a guard's pure-function module to the lifecycle event + tool-name
// matcher it runs under, its budget, its calibration-log wiring, and
// whether it participates in first-deny-wins short-circuiting.
//
// This module (and its sibling `dispatcher.ts`) is dependency-free — only
// imports from `./types` and `./transcript`, matching the sibling shared-hook
// module shape (`pr-context.ts`'s "no cross-imports from src/" SHAPE — since
// mt#4373 that is a description of these modules, not a convention binding them).
// It lives inside the hooks tree because that is where its only consumers are,
// not because a rule requires it. (It formerly cited `.minsky/hooks/SPEC.md`'s
// self-containment invariant — "hooks keep working even when the main codebase
// has type errors" — which mt#4373 retired: Bun strips types at import and never
// type-checks, so that failure mode does not exist. Placement here still stands
// on locality.)
//
// @see docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md — D1/D2
// @see mt#2650 — this framework's tracking task (ADR-028 Phase 1)
// @see mt#2652 — Phase 2a family migration (UserPromptSubmit guidance detectors)
// @see .minsky/hooks/dispatcher.ts — the core dispatcher loop that consumes this registry
// @see .minsky/hooks/dispatch-pretooluse.ts — the PreToolUse pilot entrypoint
// @see .minsky/hooks/dispatch-userpromptsubmit.ts — the UserPromptSubmit Phase 2a entrypoint

import type { TuningOwnership } from "../../packages/domain/src/guard-events/fire-log-vocabulary";
import type { ClaudeHookInput } from "./types";
import type { DerivedBudgets } from "./types";
import type { TranscriptLine } from "./transcript";
import type { RecordedTurnAnchor } from "./turn-anchor-store";
import { COMMAND_STRING_GUARDS } from "./registry-command-string-guards";
import { PR_CREATE_GUARDS } from "./registry-pr-create-guards";
import { TASK_CREATE_GUARDS } from "./registry-task-create-guards";
import { DELEGATION_GUARDS } from "./registry-delegation-guards";
import { PROMPT_INJECTION_GUARDS } from "./registry-prompt-injection-guards";
import { PROMPT_SCAN_GUARDS } from "./registry-prompt-scan-guards";
import { TURN_END_GUARDS } from "./registry-turn-end-guards";

// The canary fixture helpers that used to live here moved out with the entries
// that consumed them (mt#4115): `CANARY_NONEXISTENT_SESSION_PATH` now sits in
// `./registry-command-string-guards` beside `check-guessed-session-path`, its
// only consumer, and the `./canary-transcript` line builders are imported by
// whichever family module still uses them. A fixture belongs next to the canary
// it feeds; keeping them here would have left this file importing `node:os` and
// `node:path` for entries it no longer contains.

// ---------------------------------------------------------------------------
// Lifecycle events
// ---------------------------------------------------------------------------

/** The seven Claude Code lifecycle events Minsky's guards currently hook. */
export type LifecycleEvent =
  | "PreToolUse"
  | "PostToolUse"
  | "UserPromptSubmit"
  | "SessionStart"
  | "Stop"
  | "SubagentStop"
  | "SessionEnd";

// ---------------------------------------------------------------------------
// D6 — per-invocation dispatch context (resolved once, passed to every guard)
// ---------------------------------------------------------------------------

/**
 * Shared context the dispatcher resolves ONCE per invocation (D6) and passes
 * to every matched guard's `run()`. Guards never call `readHostCap`,
 * `resolveTranscriptCandidates`, or `readInput` themselves — this closes the
 * entire class of "guard written against `transcript_path` naively, breaks
 * for background-dispatched subagents" bugs (mt#2637) at the framework
 * boundary instead of per-guard.
 *
 * Forward-compat note (Phase 4, NOT this task): the `session_pr_merge`
 * merge-gate stack shares a `pr-context.ts`-fetched `PrContextResult` today
 * via each gate's own call. When that stack migrates onto the dispatcher
 * (ADR-028 Phase 4, blocked on mt#2617), the natural extension is an
 * optional `prContext?: PrContextResult` field here, resolved once by
 * `resolveDispatchContext` behind a registration-level opt-in flag
 * (mirroring `needsTranscript` below) — this interface is a plain object the
 * framework owns, so that extension needs no structural change, only a new
 * field and a new opt-in check. Not built now: doing so would start the
 * Phase 4 migration this task explicitly excludes.
 */
export interface DispatchContext {
  event: LifecycleEvent;
  /** Host-imposed timeout cap (seconds) for the dispatcher process itself. */
  hostCapSec: number;
  /** Derived sub-budgets (overall/fetch/git) from `hostCapSec` — see `deriveBudgets` in `./types`. */
  budgets: DerivedBudgets;
  /**
   * Resolved transcript candidate paths (mt#2637 `resolveTranscriptCandidates`),
   * in scan order. Empty when the invocation carried no `transcript_path`.
   */
  transcriptCandidates: string[];
  /**
   * **The PARENT conversation's parsed lines — never a subagent's** (mt#3293).
   * Empty when there is no transcript_path.
   *
   * When this invocation resolved MORE THAN ONE transcript candidate (i.e. the
   * conversation has dispatched subagents), this is the parent transcript
   * re-parsed ALONE, via {@link resolveParentTranscriptLines}. It is NOT the
   * concatenation of every candidate, which is what it used to be and what the
   * plural name still suggests.
   *
   * **Why the change.** The old flattened value placed every sibling subagent
   * transcript after the parent's lines with no per-line file-origin marker. Turn
   * extraction over that array — `findRealPromptIndices`, `extractLastAssistantTurn`,
   * `extractFinalTurn` — could anchor inside a subagent's already-completed,
   * no-longer-growing segment and then re-measure that same frozen turn on every
   * later firing. mt#3003 diagnosed it and fixed two detectors individually;
   * mt#3293 found the set had grown to sixteen consumers (three of them authored in
   * the six days between that task being filed and implemented, each reaching for
   * this field exactly as its name invites), and hoisted the resolution here so
   * correctness is a property of the field rather than of each consumer remembering.
   *
   * **If you genuinely want every candidate's lines** — a guard doing per-candidate
   * short-circuit scanning, or one whose job IS reading subagent transcripts — walk
   * `transcriptCandidates` and parse them yourself. That is cheap (`parseTranscript`
   * is a pure read with no shared state) and, unlike the old default, it is explicit.
   *
   * **A guard judging the CALLER's own claim wants the WRITER's lines, not the
   * parent's** (mt#5108) — when `agent_id` is set, the calls backing a subagent's
   * commit message or PR body are in its `agent-<agent_id>.jsonl`, not here. That
   * consumption is shared: `resolveWriterTranscriptLines` in `transcript.ts`
   * selects the per-agent candidate by `agent_id` and falls back to this field
   * only for a main-thread call. Both provenance guards use it.
   */
  transcriptLines: TranscriptLine[];
  /**
   * The turn anchor recorded by the `Stop`-side recorder for THIS conversation,
   * or `undefined` when none was recorded (mt#3490, ADR-031).
   *
   * Resolved once per dispatch here — the extension this interface's header
   * already anticipated ("a new field and a new opt-in check") — so no guard
   * reads the anchor store itself, exactly as none reads `transcript_path`
   * itself. Populated only when the registration sets `needsTranscript`, since
   * an anchor is only meaningful to a guard that also has lines to slice.
   *
   * **`undefined` is a NORMAL, expected value, not an error.** A turn that
   * ended on an API error ran `StopFailure` instead of `Stop`; a first run
   * after this shipped has nothing recorded yet; a compacted transcript may no
   * longer contain the anchored line. In every such case the consumer falls
   * back to {@link resolveCompletedTurn} — i.e. to the pre-mt#3490 behaviour —
   * so anchor-absence degrades to today rather than to a gap. Do NOT write a
   * guard that treats a missing anchor as a reason to skip its scan.
   */
  recordedAnchor?: RecordedTurnAnchor;
}

// ---------------------------------------------------------------------------
// Guard module contract
// ---------------------------------------------------------------------------

/**
 * A guard's outcome for a single dispatch. `null`/`undefined`/`void` means
 * "no output" — the guard neither denies nor wants to contribute context
 * (the historical "exit 0, write nothing" allow path every guard already
 * implements).
 */
export interface GuardOutcome {
  /**
   * Set to deny the tool call. Only honored when the guard's registration
   * has `denyCapable: true` — the dispatcher short-circuits the remaining
   * guards on the first denial (D1's first-deny-wins ordering, now an
   * explicit registry-order property instead of an implicit settings.json
   * array-position accident).
   */
  deny?: { reason: string };
  /**
   * Set to contribute an `additionalContext` fragment. The dispatcher
   * concatenates every matched guard's fragment (by `contextPriority`, then
   * registry order; one paragraph per guard) into a single consolidated
   * `HookOutput` (D1).
   */
  additionalContext?: string;
  /**
   * The place of THIS result's note, in place of the registration's
   * `contextPriority`. For a guard that usually informs and in one branch asks
   * for an action: that branch sets `ACTION_REQUEST_PRIORITY` (mt#6046).
   */
  contextPriority?: number;
  /**
   * Raw non-JSON line(s) the guard wants written verbatim to STDERR — e.g.
   * its own legacy per-guard override audit line (the "legacy vars remain
   * honored by the guards themselves" carve-out; deprecation-shim removal is
   * Phase 7, not this task). Each string should include its own trailing
   * newline.
   *
   * STDERR, not stdout (mt#3625). These went to stdout until the dispatch's
   * JSON was found to be discarded wholesale by Claude Code whenever stdout
   * carried anything else — so an audit line could silently void a later
   * guard's deny on the same call.
   *
   * That behavior is reproducible on demand: `bun
   * scripts/run-dispatcher-scenario.ts --scenario override-deny-precedence`
   * (mt#3756). It is deliberately NOT a unit test — `dispatcher.test.ts`
   * injects `recordFireLogFn`/`resolveDispatchContextFn`, so it cannot observe
   * the real write path this bug lived on, which is why the original
   * measurement was taken against the live dispatcher and left 19 fixture
   * records in the production fire-log.
   */
  auditLines?: string[];
  /**
   * Optional calibration record to log via `logCalibrationRecord` (D4).
   * Requires the guard's registration to declare a `calibrationLog` name;
   * silently ignored otherwise.
   */
  calibration?: Record<string, unknown>;
  /**
   * More records for the same log, written after `calibration`, each as its own
   * line. For a guard with more than one side, where each side reached its own
   * outcome on the same call: one side may have spoken while the other passed,
   * and one merged record could carry only one of the two outcomes (mt#6190).
   * Same requirement as `calibration`: silently ignored without a `calibrationLog`.
   */
  extraCalibration?: Record<string, unknown>[];
  /**
   * UserPromptSubmit-only: sets the session's display title. Added for
   * `auto-session-title.ts` (ADR-028 Phase 2b, mt#2687) — the one guard in
   * the family whose output is a scalar session label rather than additive
   * `additionalContext`. Unlike `additionalContext` (concatenated across
   * every matched guard), `sessionTitle` is last-write-wins across the
   * matched set — in practice only one guard in any registered family sets
   * it, so ordering is moot.
   */
  sessionTitle?: string;
  /**
   * PreToolUse-only: replaces the tool's ARGUMENTS before it runs, forwarded
   * verbatim as `hookSpecificOutput.updatedInput` (mt#3612). A third output
   * shape alongside `deny` (short-circuit) and `additionalContext`
   * (concatenate) — it is a REPLACEMENT value, so neither of those rules
   * applies to it.
   *
   * Aggregation: **first guard in registry order wins.** A later guard's
   * rewrite is DISCARDED and the discard is written as a stderr audit line
   * naming both guards (stderr because Claude Code drops a PreToolUse hook's
   * whole output if stdout holds anything but the one JSON object). Registry order is ADR-028 D1's explicit declared ordering
   * property (the same one first-deny-wins rests on) — deliberately NOT the
   * last-write-wins that `sessionTitle` above uses, because that rule is
   * documented as moot for a single-writer field and a silently dropped
   * argument rewrite is a correctness failure rather than a cosmetic one.
   *
   * A guard returning both `deny` and `updatedInput` gets the deny: the tool
   * never runs, so its arguments are irrelevant.
   *
   * Claude Code honors the field on PreToolUse only. The dispatcher forwards
   * it on whatever event the guard is registered for — same as `sessionTitle`
   * above, which is documented UserPromptSubmit-only and likewise forwarded
   * unconditionally. Scoping is the harness's; the dispatcher does not silently
   * drop a value a guard deliberately returned.
   */
  updatedInput?: Record<string, unknown>;
}

export type GuardRunResult = GuardOutcome | null | undefined | void;

/**
 * The pure-function contract every dispatcher-migrated guard module exports.
 *
 * Phase 2a generalization (mt#2652): `run`'s input parameter is typed as the
 * BASE `ClaudeHookInput` — the fields every lifecycle event's payload
 * carries (`session_id`, `transcript_path`, `cwd`, `hook_event_name`,
 * `agent_id`). Tool-scoped guards (PreToolUse/PostToolUse) declare their own
 * `run(input: ToolHookInput, ctx)` — a narrower parameter type than the
 * interface's `ClaudeHookInput` — which is permitted because this member is
 * declared with METHOD SHORTHAND syntax (`run(...)`, not `run: (...) => ...`
 * as a property), and TypeScript checks method parameters bivariantly. That
 * lets a single `GuardModule` contract cover both tool-scoped guards
 * (`ToolHookInput`, a `ClaudeHookInput` subtype — e.g.
 * `check-guessed-session-path.ts`) and non-tool-scoped guards
 * (`ClaudeHookInput` exactly — e.g. the UserPromptSubmit guidance-detector
 * family migrated in this phase) without a union type or per-event generic
 * parameter. Phase 1's deferred-generalization note (superseded by this
 * comment) predicted exactly this: "will need to generalize... when that
 * phase lands."
 */
export interface GuardModule {
  run(input: ClaudeHookInput, ctx: DispatchContext): GuardRunResult | Promise<GuardRunResult>;
}

// ---------------------------------------------------------------------------
// Registration schema (D2)
// ---------------------------------------------------------------------------

/**
 * Declarative registration for one guard (ADR-028 D2). The registry is the
 * single source of truth for event, matcher, timeout, and calibration
 * wiring — replacing the copy-pasted `.claude/settings.json` matcher strings
 * (e.g. the literal string `"Edit|Write|NotebookEdit"` appearing verbatim in
 * three separate `PreToolUse` blocks today).
 */
export interface GuardRegistration {
  /** Guard name — also the `MINSKY_HOOK_OVERRIDE` key (D3) and the default calibration-log discriminator. */
  name: string;
  /** Which dispatcher loads this guard. */
  event: LifecycleEvent;
  /**
   * Tool-name regex (PreToolUse/PostToolUse only), tested against
   * `tool_name` via `new RegExp(matcher).test(...)`. Omit for
   * non-tool-scoped events (`UserPromptSubmit`, `SessionStart`, `Stop`,
   * `SubagentStop`, `SessionEnd`) — those always match once the event
   * matches, mirroring today's `matcher`-less settings.json blocks.
   */
  matcher?: string;
  /** Dynamic import of the guard's pure-function module — mirrors D2's `() => Promise<GuardModule>`. */
  module: () => Promise<GuardModule>;
  /** Per-guard budget (ms) within the dispatcher's overall process budget. */
  timeoutMs: number;
  /**
   * Logical calibration-log name (D4) — e.g. `"causal-premise"` maps to
   * `.minsky/causal-premise-calibration.jsonl`, preserving the exact
   * filenames `CALIBRATION_LOG_REGISTRY`
   * (`src/domain/calibration/calibration-sweep.ts`) already expects. Omit
   * for guards that never log calibration records.
   *
   * A LIST when one guard writes more than one log (mt#3519). The join the
   * coverage-receipt check builds has always been many-to-many on the read
   * side — `operator-deferral` and `retrospective-trigger` are each written by
   * two guards — but the declaration side could only express one log per
   * guard, so a guard writing two had no way to declare the second. The
   * execution-evidence merge gate is the case: it writes
   * `execution-evidence-at-coverage` itself and `execution-evidence-test-first`
   * through `test-first-evidence.ts`, which it calls in-process.
   *
   * When it IS a list, the FIRST entry is the primary log — the one the
   * dispatcher writes this guard's `outcome.calibration` record to. The rest
   * name logs the guard writes itself; they are declared so the
   * coverage-receipt join can find the guard's invocation evidence, not so the
   * dispatcher can write to them (writing one record to N logs would inflate
   * every downstream fire count).
   *
   * The list type is NON-EMPTY by construction (PR #2543 R1). `[]` is truthy,
   * so a plain `string[]` let an empty declaration pass every `if
   * (reg.calibrationLog)` check and then write nothing — a guard silently
   * logging no calibration records at all, which is the exact failure class
   * this task exists to make visible. Registrations are hand-authored, so the
   * empty state must not be representable.
   */
  calibrationLog?: string | [string, ...string[]];
  /** Whether this guard participates in first-deny-wins short-circuiting (D1). */
  denyCapable: boolean;
  /**
   * Per-effect verdict-shape + failure-posture declarations (thin-hooks RFC
   * rev. 2 phase 1, mt#3981). Non-empty — every guard produces at least one
   * distinguishable effect (a pure denier's is `"deny"`). See
   * `GuardEffectDeclaration` for the shape and the phase-1 INERTNESS note:
   * this field is descriptive metadata only, consumed by nothing in the
   * dispatch path — the mt#2597 fail-open-on-throw semantics are unchanged.
   */
  effects: [GuardEffectDeclaration, ...GuardEffectDeclaration[]];
  /**
   * Tuning-ownership class (mt#3518; mem#802; beyond-Minsky RFC amendment
   * 2026-08-01 §3). Names WHO may move this guard's thresholds and through
   * WHAT surface — the registration-schema sibling of `attentionCost`
   * (mt#2597) and `contextPriority` (mt#3394):
   *
   * - `"invariant"` — safety/correctness-relevant. Vendor-fixed: changes only
   *   via a code change in this repo; never auto-relaxed by local dismissal
   *   behavior, never locally configurable.
   * - `"preference"` — encodes a workflow-style choice (report length,
   *   heartbeat cadence). The shipped constant is the vendor default; local
   *   override via a registered `MINSKY_*` env var (see `readPositiveIntEnv`
   *   in `types.ts`). Customer-facing tuning questions, where they exist,
   *   are phrased as preference consent — never flip/tune/keep review.
   * - `"advisory"` — calibration-first detectors and informational
   *   injections. Freely adjustable/mutable locally (ack/skip vars);
   *   flip/tune/keep disposition stays vendor-side, fed by the calibration
   *   stream.
   *
   * Typed optional so an unrated guard fails soft at runtime, but
   * `registry.test.ts` requires every entry to carry it — new guards are
   * stamped at birth.
   */
  tuningOwnership?: TuningOwnership;
  /**
   * Ordering weight for this guard's `additionalContext` fragment within the
   * dispatcher's MERGED output block (mt#3394). Higher survives first.
   *
   * This orders the OUTPUT only — it does NOT reorder evaluation. Guards are
   * still evaluated in registry order, because first-deny-wins
   * short-circuiting depends on that order and must not shift.
   *
   * For a `UserPromptSubmit` guard, decide from what its note says (mt#6046):
   *
   * - It ASKS the agent to do something: set `ACTION_REQUEST_PRIORITY`
   *   (`registry-effects.ts`). Omitting it puts the note below every state
   *   note, where it is among the first dropped.
   * - It only INFORMS: stay below `ACTION_REQUEST_PRIORITY`. Use 10 where
   *   dropping it would cost a fact the turn's claims rest on, else omit.
   *
   * A guard that asks in one branch only sets `GuardOutcome.contextPriority`
   * for that branch. Fragments at equal priority keep registry order. Other
   * events' guards are not classed this way.
   *
   * Applies to `additionalContext` ONLY (PR #2476 R1). It has no effect on
   * `sessionTitle`, which is a scalar the dispatcher last-write-wins rather
   * than a merged list — there is nothing to order or budget there, so a
   * priority on a title-emitting guard is inert by design, not by oversight.
   *
   * @see composeAdditionalContext in dispatcher.ts — where this is applied.
   */
  contextPriority?: number;
  /**
   * Whether the dispatcher should resolve+parse transcripts before invoking
   * this guard (D6). Guards that don't read transcripts should omit this —
   * the dispatcher still resolves `hostCapSec`/`budgets` unconditionally for
   * every matched guard, but transcript resolution is comparatively more
   * expensive (fs reads across every candidate) and is worth gating.
   */
  needsTranscript?: boolean;
  /**
   * Static attention-cost annotation (mt#2597, evaluation-loop RFC Part 1).
   * Per the RFC: "Attention cost is annotated, not measured... a static
   * per-guard annotation derived from the guard's denial-message size and
   * option count — a registry field, not a per-fire measurement." Latency
   * (the fire-log's `durationMs`) is the LESSER cost dimension; this field
   * captures the vivid cost — reading a denial message, choosing among its
   * remediation options, writing an override rationale.
   *
   * Optional and NOT populated for every guard as of this Phase-1 landing —
   * see `docs/architecture/evaluation-loop-fire-log.md`'s "Known gaps"
   * section. A follow-up sweep should populate this for the remaining
   * guards; the field exists now so that sweep has a documented shape to
   * fill in.
   */
  attentionCost?: {
    /**
     * Character-length CEILING for the guard's rendered denial/warning body —
     * enforced, not descriptive (mt#3479). `guard-feedback-shape.test.ts` runs
     * each guard's canary and fails if the real output exceeds this number, so a
     * guard whose text grows past its declared cost is caught at test time.
     *
     * Until mt#3479 nothing compared these to reality and 14 of 26 had drifted
     * below actual output — `inject-dispatch-watchdog` declared 450 against a
     * measured 1668. That mattered beyond bookkeeping: `dispatcher.ts`'s
     * `MERGED_CONTEXT_BUDGET_CHARS` is DERIVED from these numbers, so the
     * understatement made the merged budget too small and it silently dropped
     * reminders on ordinary turns. Raising a value here widens that budget —
     * treat an increase as a real cost, and prefer trimming the text.
     *
     * For a guard whose output scales with its input (dispatch-watchdog per
     * in-flight dispatch, guard-health per unhealthy guard, memory-search per
     * retrieved record) this is a ratchet against drift measured from ONE canary
     * sample, not a worst-case bound.
     */
    denialMessageSizeChars: number;
    /** Number of distinct remediation options the guard's message presents (e.g. "override X, or do Y, or do Z" = 3). */
    optionCount: number;
  };
  /**
   * Canary declaration (mt#2889, evaluation-loop Phase 1 completion) — the
   * RFC's load-bearing broken-vs-dormant disambiguator. A guard with a
   * declared canary can be run through a SYNTHETIC input known to trigger a
   * specific outcome; a guard that stops firing on its own canary is BROKEN,
   * not merely dormant (low real-world trigger frequency). Without this,
   * mt#2057's dead retrospective-trigger hook (9 days silent) and mt#2835's
   * dead UserPromptSubmit dispatcher (7 days silent, killed by a sibling
   * guard's ungated `main()`) were both indistinguishable from "nobody
   * happened to trip this guard yet" until an operator noticed by hand.
   *
   * `input` is a `ClaudeHookInput`/`ToolHookInput` FRAGMENT — only the fields
   * this specific guard's `run()` actually reads need to be populated (the
   * canary runner, `scripts/run-guard-canaries.ts`, merges it onto a minimal
   * base input). `transcriptLines` is populated directly (bypassing a real
   * `transcript_path` file read) for `needsTranscript` guards — synthetic
   * `TranscriptLine[]` content, reusing phrases already present in the
   * guard's own source or `.test.ts` fixtures per this task's instruction
   * ("existing unit-test fixtures qualify as canary inputs — reuse them, do
   * not invent new ones").
   *
   * `expects` names which `GuardOutcome` field the canary input should
   * populate on a HEALTHY guard: `"deny"` (outcome.deny set), `"warn"`
   * (outcome.additionalContext set — the RFC's fire-log `"warn"` decision),
   * `"calibration"` (outcome.calibration set — a calibration-first detector
   * like `causal-premise-detector` with `INJECTION_ENABLED=false`), or
   * `"sessionTitle"` (outcome.sessionTitle set — `auto-session-title`'s
   * scalar-output shape), or `"updatedInput"` (outcome.updatedInput set — a
   * guard that rewrites the tool call's arguments).
   *
   * `"updatedInput"` exists because a guard whose PRIMARY output is the rewrite
   * would otherwise be canaried on a secondary field, and that canary would
   * keep passing after the rewrite stopped being emitted. No guard rewrites a
   * call today: `record-agent-dispatch` did until mt#5792. Before adding one,
   * note that Claude Code's auto mode voids its review of a rewritten call.
   */
  canary?: GuardCanary;

  /**
   * A SECOND canary posed at the guard's WORST CASE, for guards whose feedback
   * length scales with their input (mt#3705).
   *
   * `canary` above is a single fixed sample, so for a guard that renders one
   * line per matched item — or interpolates a value with no length bound of its
   * own, like a caught `Error.message` — measuring it establishes the FLOOR of
   * the rendered size, not the ceiling. `guard-feedback-shape.test.ts` checks
   * `attentionCost.denialMessageSizeChars` against whatever it can render, so
   * for those guards the annotation was only ever a ratchet against drift; its
   * own header said so and named three examples. That was mt#3479's documented,
   * deliberate deferral, taken without a magnitude estimate. The estimate turned
   * out to be 2.7x (`guard-health-escalation-detector`: declared 600, rendered
   * 1649 at six failing guards), which is what promoted the deferral to work.
   *
   * Declare this on any guard classified GROWTH-SHAPED — either axis: an
   * uncapped iteration over a runtime-length collection, or an unbounded
   * interpolated value. Pose it at the largest input the guard can actually
   * face, not a comfortable one; the point is to make the annotation a true
   * ceiling rather than a sample. A guard that CAPS its own output (the
   * `…and N more` pattern) is bounded by construction and needs no second
   * canary — capping is the preferred fix, since the ceiling exists to be
   * spent against rather than raised.
   *
   * Same shape as `canary` so the runner treats them identically; the shape
   * test renders BOTH and enforces the ceiling against the larger.
   */
  worstCaseCanary?: GuardCanary;

  /**
   * For a CALIBRATION-FIRST guard — one whose module gates injection off — a
   * function that renders the advisory the guard WOULD emit, at its worst case
   * (mt#4002).
   *
   * Declaring this asserts two things about the guard, and both are consumed:
   *
   * 1. **It renders but does not inject.** `guard-feedback-shape.test.ts`
   *    enforces `attentionCost.denialMessageSizeChars` against a guard's live
   *    `additionalContext`, and such a guard returns NONE — so the ceiling was
   *    being checked against an empty string. Measured 2026-08-12 across the
   *    whole population: five guards, ceilings declared 400-1650, every one
   *    measured at 0. `operator-deferral-detector` declared 600 against a
   *    1049-char render and nothing noticed for the guard's entire lifetime.
   *    With this declared, the test measures THIS instead.
   * 2. **It contributes no chars to a real turn.** So it is excluded from the
   *    top-five conditional bucket `MERGED_CONTEXT_BUDGET_CHARS` is derived
   *    from. A never-injecting guard in that bucket models a turn that cannot
   *    occur, and inflates the shared per-turn budget for text that is never
   *    sent — which is what mt#3533 did (6156 -> 7206) and what mt#3997 avoided
   *    hours earlier by trimming its guard instead.
   *
   * Pose it SATURATED, exactly as `worstCaseCanary` requires: every axis at its
   * cap at once, not the axis you happened to change.
   *
   * Async and self-importing, mirroring `module` — the registry must not eagerly
   * import guard modules. Point it at a `renderWorstCase()` the MODULE exports,
   * rather than constructing the renderer's input here: the guard owns its own
   * input types and its own caps, and building a saturated `BatchMatch` (say) in
   * the registry would drag guard-internal types into it and go stale the moment
   * either changes.
   *
   * DELETE this when the guard's injection gate flips to true — at that point the
   * live `additionalContext` is real and both consumers above should see it.
   */
  renderProbe?: () => Promise<string>;
}

/**
 * A canary declaration — a synthetic input plus the outcome kind a healthy
 * guard should produce from it.
 *
 * Extracted to a named type (mt#3705) so `canary` and `worstCaseCanary` are
 * the same shape by construction rather than by two copies kept in sync.
 */
export interface GuardCanary {
  input: Partial<ClaudeHookInput> & Record<string, unknown>;
  transcriptLines?: TranscriptLine[];
  expects: "deny" | "warn" | "calibration" | "sessionTitle" | "updatedInput";
  /**
   * Optional pre-invocation priming hook for STATEFUL guards whose real
   * outcome depends on a prior invocation (e.g. `skill-staleness-detector`
   * only warns on its SECOND call for a given session — the first
   * establishes a baseline). Receives the SAME dynamically-imported guard
   * module and synthetic `DispatchContext` the real canary check will use,
   * so it can call `mod.run()` itself as many times as needed to prime
   * state before the canary runner's own (checked) invocation. May
   * optionally RETURN a partial input patch (e.g. a dynamically-generated
   * temp `cwd`/`session_id` the checked invocation must reuse) — merged
   * onto `canary.input` after `setup` completes, so the checked call sees
   * whatever state `setup` just primed. Most guards don't need this — omit
   * for anything whose outcome is determined by a single `run()` call.
   *
   * Make every temporary folder inside `tempDir`, never under `os.tmpdir()`:
   * the runner creates it for this one invocation and removes it afterwards.
   */
  setup?: (
    mod: GuardModule,
    ctx: DispatchContext,
    tempDir: string
  ) => Record<string, unknown> | void | Promise<Record<string, unknown> | void>;
  /**
   * Removes what the guard wrote OUTSIDE the runner's sandbox (mt#5853). Runs
   * after the checked invocation, with the input it was given, also when the
   * guard threw. Only needed for a guard that writes to a fixed place such as
   * `~/.claude`: `tempDir` and the state dir are in the sandbox and go with it.
   */
  cleanup?: (input: ClaudeHookInput) => void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Failure posture + verdict shape (thin-hooks RFC, phase 1 — mt#3981)
// ---------------------------------------------------------------------------

/**
 * Verdict shape for one guard EFFECT, along SEP-2624's validator/mutator
 * taxonomy plus the two additive shapes `GuardOutcome` already has:
 *
 * - `"validator"` — a deny/allow decision (`GuardOutcome.deny`).
 * - `"mutator"` — a payload transform (`GuardOutcome.updatedInput`).
 * - `"injector"` — an additive side-channel a turn can run without
 *   (`additionalContext`, `sessionTitle`).
 * - `"recorder"` — a write with no in-turn consumer (`calibration`,
 *   `auditLines`, or an out-of-band store write, e.g. the turn-anchor).
 */
export type VerdictShape = "validator" | "mutator" | "injector" | "recorder";

/**
 * Two-axis failure posture for ONE guard effect (thin-hooks RFC — Notion page
 * `3b9937f0-3cb4-81a1-8604-c32c862a0329`, rev. 2 — "Failure posture is
 * per-EFFECT, declared, and two-axis" finding). Vocabulary adopted from
 * Kubernetes admission `failurePolicy` (Fail/Ignore) and SEP-2624's
 * `failOpen`, primary-source-verified in mt#3754's field-alignment synthesis.
 *
 * *** THIS DATA IS INERT IN PHASE 1. NOTHING READS IT. *** The dispatcher's
 * existing mt#2597 semantics — a THROWN guard fails OPEN, unconditionally,
 * regardless of what any registration declares here — are UNCHANGED by this
 * field (see `dispatcher.ts:894` and its own mt#2597 comment). A
 * `failurePolicy: "closed"` entry below is a declared FUTURE intent, not
 * enforced behavior; it becomes live only once the RFC's phase 4 explicitly
 * scopes the mt#2597 reversal. Do not read a `"closed"` value here as "this
 * guard currently denies when the daemon is unreachable" — there is no
 * daemon relay yet for any guard to be unreachable FROM.
 */
export interface EffectFailurePosture {
  /**
   * Axis 1 — posture when the daemon ITSELF is unreachable (down, or the
   * relay's connection attempt fails outright). `"closed"` denies with a
   * stated reason, `"open"` proceeds silently (today's mt#2597 default for
   * every guard, since nothing routes through a daemon yet), `"spool"`
   * writes locally for the daemon to ingest once it returns (today's JSONL
   * calibration-log pattern, already in production use for every
   * `calibrationLog`-bearing guard).
   */
  failurePolicy: "closed" | "open" | "spool";
  /**
   * Axis 2 (new in RFC rev. 2 — rev. 1's matrix had only one axis) —
   * posture when the daemon IS reachable but a dependency (the WAN
   * Postgres) is degraded or unreachable. Adds `"open-with-warning"` to the
   * axis-1 vocabulary: per the RFC, "many enforcement effects want
   * fail-closed on the first and open-with-warning on the second; a laptop
   * on a plane should be able to commit" — a daemon that is up but cannot
   * reach its DB should still let an offline commit through, with a visible
   * warning rather than either a silent pass or a hard deny. Also accepts
   * `"spool"` for a RECORDER effect: a local write (today's JSONL pattern)
   * needs no DB dependency at all, so a degraded-Postgres condition doesn't
   * change its posture — it keeps spooling either way.
   */
  degradedPolicy: "closed" | "open" | "open-with-warning" | "spool";
}

/**
 * One guard EFFECT's declared verdict shape + failure posture. A guard
 * declares ONE of these per distinguishable output it can produce — most
 * guards (a pure denier, a pure injector) have exactly one; a MIXED-PURITY
 * guard declares one per effect because the posture genuinely differs
 * between them: a rewrite computed from the payload alone must not be lost
 * because the same guard's database write, which can be recovered later,
 * failed.
 */
export interface GuardEffectDeclaration {
  /** Which `GuardOutcome` field (or named out-of-band write) this declares. */
  effect:
    | "deny"
    | "additionalContext"
    | "updatedInput"
    | "sessionTitle"
    | "calibration"
    | (string & {});
  verdictShape: VerdictShape;
  failurePolicy: EffectFailurePosture;
  /**
   * Required when the assignment is not the obvious default for a guard/
   * effect of this shape (SC5: "enforcement guards closed, advisory
   * injectors open, recorders spool — any deviation is justified inline").
   */
  rationale?: string;
}

/**
 * SC5-default effect-declaration factories + posture constants. Exported
 * (mt#3981) so both `GUARD_REGISTRY` below AND
 * `scripts/lib/standalone-guard-canaries.ts`'s `STANDALONE_GUARD_CANARIES`
 * build their `effects` declarations from the SAME defaults — the mt#3586
 * constraint against hand-copied mirrors applies to these too, so the
 * standalone-canary population imports them rather than redefining the SC5
 * posture triad a second time.
 */

// Extracted to `./registry-effects` (mt#3658) so this file stays under its
// 1500-line ceiling — it sat at 1499, one line from refusing the next guard.
// Imported once and re-exported from those bindings, so every existing import
// site is unchanged and the module specifier appears exactly once.
import {
  ENFORCEMENT_POSTURE,
  ADVISORY_POSTURE,
  RECORDER_POSTURE,
  enforcementEffect,
  advisoryEffect,
  recorderEffect,
  mutatorEffect,
} from "./registry-effects";

export {
  ENFORCEMENT_POSTURE,
  ADVISORY_POSTURE,
  RECORDER_POSTURE,
  enforcementEffect,
  advisoryEffect,
  recorderEffect,
  mutatorEffect,
};

// ---------------------------------------------------------------------------
// Registry (Phase 1: one entry — the pilot migration)
// ---------------------------------------------------------------------------

/**
 * Declarative guard registry (D2). Phase 1 (mt#2650) shipped exactly ONE
 * entry — `check-guessed-session-path`, the pilot migration — proving the
 * architecture end-to-end. Family migrations (Phase 2+) append entries here;
 * a straightforward guard migration needs no dispatcher/framework code
 * changes, only a new registration + the guard's own exported `run()`.
 *
 * Phase 2a (mt#2652) adds the six UserPromptSubmit guidance detectors
 * (substrate-bypass, retrospective-trigger, pre-narration, causal-premise,
 * code-mechanism-assertion, ask-routing-deferral). All six are
 * `needsTranscript: true` (D6 resolves `ctx.transcriptLines` once for the
 * whole family instead of each guard re-parsing the transcript itself) and
 * `denyCapable: false` (informational — additionalContext / calibration
 * only, never a permission denial). Order mirrors the pre-migration
 * `.claude/settings.json` UserPromptSubmit block's relative order.
 *
 * NOT migrated in Phase 2a: `policy-coverage-detector`, despite being named
 * as one of the "seven detectors" in mt#2652's spec — ground-truth check of
 * `.claude/settings.json` found it registered on `PreToolUse` (matcher
 * `Edit|Write|NotebookEdit|mcp__minsky__session_edit_file|...`), not
 * `UserPromptSubmit`. Left as an independent PreToolUse registration per the
 * task's scope-precision instruction; recorded as a spec discrepancy.
 *
 * Phase 2b (mt#2687) adds the remaining UserPromptSubmit hooks: the 8 named
 * by the ADR's "auto-session-title through mcp-daemon-staleness-detector"
 * span (`auto-session-title`, `inject-current-time`, `inject-git-state`,
 * `inject-prod-state`, `inject-dispatch-watchdog`, `memory-search`,
 * `skill-staleness-detector`, `mcp-daemon-staleness-detector`) PLUS
 * `calibration-review-cadence-detector` — ground-truth inspection of
 * `.claude/settings.json` found NINE standalone UserPromptSubmit entries
 * remaining, not seven: the ADR text under-counts by one (mirroring Phase
 * 2a's own `policy-coverage-detector` discrepancy), and Phase 2a's own
 * "guards NOT migrated" comment (in `dispatch-userpromptsubmit.ts`, written
 * before `inject-dispatch-watchdog.ts` existed) separately omitted that
 * hook. Migrating all nine is required for this task's own acceptance test
 * ("ONE UserPromptSubmit process spawn... where 14 existed pre-ADR") to
 * literally hold — any leftover standalone hook would mean more than one
 * spawn. None of the nine needs transcript access (`needsTranscript`
 * omitted for all) — none reads `transcript_path`/`ctx.transcriptLines`,
 * unlike the Phase 2a detector family above.
 */
// Registry order for UserPromptSubmit entries below was made byte-preserving at
// migration (Success Criterion 3): it follows the pre-migration
// `.claude/settings.json` block — auto-session-title .. mcp-daemon-staleness-detector
// (Phase 2b's 8), THEN the Phase 2a dispatcher's original slot (the six
// guidance detectors, which took `substrate-bypass-detector`'s position when
// Phase 2a folded them in). The merged block is ordered by `contextPriority`
// (mt#3394, mt#6046); array order decides only between notes at the same
// priority. mt#2812 x mt#2824 merge (2026-07-16): guard-health-
// escalation-detector (mt#2812) and silent-stretch-detector (mt#2824) were
// each independently authored to land right after calibration-review-
// cadence-detector; both are appended here, BEFORE calibration-review-
// cadence-detector, which is relocated to stay the true last entry (its
// documented invariant — see the comment on that registration below).
// A registration here is NOT sufficient to make a guard run (mt#3823).
// `.claude/settings.json` must ALSO route the guard's event — and, for a
// tool-scoped event, its exact `matcher` string — to the matching
// `dispatch-*.ts` entrypoint; the dispatcher process is spawned by that entry,
// not by this array. Adding a registration on a matcher no settings.json block
// carries yields a guard that is fully declared, fully tested, and never once
// invoked: `require-duplicate-check-record` and `duplicate-signature-scan` sat
// that way from the day they shipped until 2026-08-10, with zero fire-log
// records the whole time. `registry.test.ts`'s parity block is what fails now
// when the pair comes apart; ADR-028 Phase 7 retires it by generating the
// settings.json `hooks` block from this array.
export const GUARD_REGISTRY: GuardRegistration[] = [
  // Composed from per-family modules (mt#4115). Each family is the SEAM its
  // guards fire on — the tool boundary, the prompt, the turn's close — not one
  // tool name; `registry-pr-create-guards.ts` recorded that distinction for
  // itself when its own boundary widened, and this split generalizes it.
  //
  // ORDER IS LOAD-BEARING, but only within a co-matching set:
  // `getGuardsForEvent` filters by event then matcher, and the dispatcher runs
  // the filtered list with first-deny-wins. Families on disjoint matchers are
  // therefore order-independent of each other, while the guards inside one
  // family are not. Every family below preserves its original internal order,
  // and the two `UserPromptSubmit` families spread adjacently so that event's
  // full 24-guard sequence is unchanged. `scripts/dump-guard-registry.ts`
  // renders the per-(event, tool) dispatch lists for exactly this check.

  // PreToolUse — tool-boundary families.
  ...TASK_CREATE_GUARDS,
  ...PR_CREATE_GUARDS,
  ...COMMAND_STRING_GUARDS,
  ...DELEGATION_GUARDS,

  // UserPromptSubmit — context in, turn-scan out. Adjacent by requirement, not
  // by taste: together they are this event's whole sequence bar the last entry.
  ...PROMPT_INJECTION_GUARDS,
  ...PROMPT_SCAN_GUARDS,

  // Stop — the turn's closing message.
  ...TURN_END_GUARDS,

  // The one entry that stays inline (mt#4115), because its position IS its
  // contract. Filing it in a module named for a one-member family would restate
  // the very one-entry-module pattern that split exists to retire, and would
  // move the invariant below somewhere a reader of this array cannot see it.
  // -------------------------------------------------------------------------
  // Phase 2b (mt#2687) — calibration-review-cadence-detector sat AFTER the
  // Phase 2a dispatcher slot in the pre-migration settings.json order. Kept
  // as the LAST entry across the mt#2812 x mt#2824 merge (2026-07-16): both
  // new guards above were independently appended right after this entry on
  // their respective branches; re-appending it last here preserves the
  // documented invariant
  // (docs/architecture/hooks/calibration-review-cadence-detector.md: "the
  // LAST entry") through the additive merge of both new guards.
  // -------------------------------------------------------------------------
  {
    name: "calibration-review-cadence-detector",
    effects: [advisoryEffect()],
    tuningOwnership: "advisory",
    event: "UserPromptSubmit",
    module: () => import("./calibration-review-cadence-detector").then((m) => ({ run: m.run })),
    timeoutMs: 10000,
    denyCapable: false,
    // The note informs: a busy chat need not act. 10 rather than none, because
    // the guard records a log as named before the block is composed, so a note
    // dropped for budget stays unsaid for a whole cooldown.
    contextPriority: 10,
    // 450, unchanged (mt#3824 R2): the OLD 450 was a moving target because the
    // render was uncapped — a due-log count driven by real activity AND by
    // wall-clock (`liveSinceDate + reviewByDays` window closures) scaled the
    // message linearly, with no worst case. `formatCadenceWarning` is now a
    // dynamic byte-budget fit against ADVISORY_BUDGET_CHARS in the module
    // itself (see that constant's doc comment) — the render is
    // self-enforcing and can never exceed 450, so the number does not need
    // to move. MUST equal that module's `ADVISORY_BUDGET_CHARS`.
    attentionCost: { denialMessageSizeChars: 450, optionCount: 1 },
    canary: {
      input: {}, // cwd populated dynamically by setup below
      expects: "warn",
      // Seed a registered calibration log (causal-premise) with >= FIRES_THRESHOLD
      // (10) fires and >= DIVERSITY_THRESHOLD (3) distinct phrases, no watermark
      // present -> pastThreshold fires review-due. Resolved relative to
      // input.cwd (this guard resolves every path via `resolve(input.cwd)`).
      setup: async (_mod, _ctx, tempDir) => {
        const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
        const { join } = await import("node:path");
        const cwd = mkdtempSync(join(tempDir, "mt2889-cadence-canary-"));
        mkdirSync(join(cwd, ".minsky"), { recursive: true });
        const lines = Array.from({ length: 10 }, (_, i) =>
          JSON.stringify({
            timestamp: new Date().toISOString(),
            session_id: "mt2889-canary",
            matchedPhrases: [`canary-phrase-${i % 4}`],
            hadSameTurnVerification: false,
          })
        ).join("\n");
        writeFileSync(join(cwd, ".minsky", "causal-premise-calibration.jsonl"), `${lines}\n`);
        return { cwd };
      },
    },
  },
];

// ---------------------------------------------------------------------------
// Matcher filtering
// ---------------------------------------------------------------------------

/**
 * Filter `registrations` to guards matching `event` and (for tool-scoped
 * registrations) `toolName`. A registration with no `matcher` always matches
 * once its `event` matches. A registration WITH a `matcher` but no `toolName`
 * supplied (the non-tool-event dispatch case) does not match — matchers are
 * meaningless without a tool name to test. Malformed matcher regex is
 * treated as non-matching (fail-open — a bad regex must never crash the
 * dispatcher).
 */
export function getGuardsForEvent(
  registrations: GuardRegistration[],
  event: LifecycleEvent,
  toolName?: string
): GuardRegistration[] {
  return registrations.filter((reg) => {
    if (reg.event !== event) return false;
    if (!reg.matcher) return true;
    if (!toolName) return false;
    try {
      return new RegExp(reg.matcher).test(toolName);
    } catch {
      return false;
    }
  });
}

// The D7(2) duplicate-registration check moved to ./registry-matcher-pairs (mt#4055),
// alongside the intentional-pair list it consults — one overlap concern, one module.
// Re-exported so every existing importer is unaffected.
export {
  INTENTIONAL_MATCHER_PAIRS,
  isIntentionalPair,
  NON_TOOL_SCOPED_EVENTS,
  findDuplicateRegistrations,
} from "./registry-matcher-pairs";
export type { DuplicateRegistration } from "./registry-matcher-pairs";
