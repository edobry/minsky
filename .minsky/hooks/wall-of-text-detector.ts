#!/usr/bin/env bun
// UserPromptSubmit hook: measure the just-completed turn's FINAL assistant
// text block (the turn-end report) against the Tier-1 turn-report contract
// shape (communication-contract.mdc, mt#2713) and log a calibration record
// when it reads as a wall of text. Per mt#2870.
//
// **Why this exists.** The communication-altitude RFC's Phase 3 enforcement
// half has two sibling failure modes: UNDER-signaling (long silent tool-only
// stretches — the shipped silent-stretch-detector, mt#2824) and
// OVER-signaling (multi-screen turn-end reports that blow the contract's
// budget and lead with skill-internal audit vocabulary — this detector).
// Originating incident: the 2026-07-15 mt#2777 planning output that led with
// a four-part premise audit and a 14-row criterion table, prompting "This is
// too much information."
//
// **Calibration-first (mt#2263 detector ladder / ADR-024), graduated to LIVE
// by mt#3112.** v1 logged matches to JSONL and injected nothing while the FP
// rate was measured. mt#3112 (below) flips `INJECTION_ENABLED` to `true` —
// every matched fire still logs unconditionally, and `additionalContext` is
// now emitted too, EXCEPT when the depth-request override (also mt#3112)
// determines the principal recently asked for exactly this depth.
//
// **Measured signals (v1 — deterministic, no LLM):**
//   - word/line count of the turn's FINAL assistant text block (the report);
//   - skill-internal label patterns (gate/criterion letters, parenthesized
//     roman-numeral premise labels, `SC#N` refs) inside the report's OPENING
//     window — the contract allows them in a trailing audit block, so only
//     the lead is scanned;
//   - entity deeplink count (`minsky://` or web form) vs named-artifact refs (`mt#N`, `PR #N`) —
//     the pointer-presence signal (detail should live behind pointers).
//
// **Thresholds.** The contract's Tier-1 budget is verbatim "hard budget:
// readable in under 30 seconds (~200 words)". A record is logged at
// OVER_BUDGET_MULTIPLIER times that budget — 1.5x since mt#3942, so >= 300
// words at the default budget — a clear violation, not a borderline expanded
// report (severity legitimately pierces the register; calibration data will
// show how often that happens) — OR on any lead-label hit. Both factors are
// tunable (the budget via MINSKY_WALL_OF_TEXT_WORD_BUDGET), so read the
// constants rather than the figures quoted here.
//
// **mt#3028 — two measurement-integrity fixes (2026-07-21 calibration review,
// ask 8bf53c54, tune-both disposition).**
//
// (1) Cross-transcript contamination, not in-turn summing. The 3,117/3,557-
// word fires (session e1a0c941) matched NO rendered final message because
// `ctx.transcriptLines` (D6) is `transcriptCandidates.flatMap(parse)` —
// the PARENT transcript concatenated with EVERY sibling subagent transcript
// under the session's `subagents/` dir (`resolveTranscriptCandidates`'s
// unconditional "every sibling" fallback, mt#2637), with no per-line
// file-origin marker. Turn-boundary extraction over that flattened array
// can land inside a SUBAGENT's own transcript, misattributing ITS final
// report as this session's turn-end report. Empirically reproduced against
// the live e1a0c941 transcript + its `subagents/*.jsonl` siblings: the
// "final text" resolved to an "Adversarial Review — RFC:..." report that
// belongs to a dispatched review subagent, never rendered to the principal
// in the parent conversation. This is ALSO what produced session 820a6f06's
// identical 1,497-word record logged 6x — reparsing that session's PARENT
// transcript alone at each of the six firing timestamps yields six
// DIFFERENT small (27-337 word) reports, none matching 1,497 or each
// other — proving the duplication was an artifact of the same contaminated
// multi-file read, not a genuinely-unchanged report. Fix: `resolveTurnLines`
// below re-parses the PARENT candidate alone (registry.ts's own D6 doc
// comment sanctions exactly this: "a guard that needs per-candidate
// short-circuit scanning... can still walk `transcriptCandidates` itself and
// re-parse") whenever more than one candidate is present, instead of
// trusting the merged array.
//
// (2) Defense-in-depth dedupe. Even with (1) fixed, a session whose parent
// thread genuinely produces the identical measured report across back-to-back
// prompts (e.g. a task-notification firing with zero new parent-thread
// content) should still log at most once. `run()`/`main()` now hash the
// measured final text and skip logging when ANY record for this `session_id`
// within a bounded tail of the calibration log (`MAX_DEDUPE_READ_BYTES`)
// already carries the same hash — not just the single most-recent record, so
// an A -> B -> A sequence still dedupes the repeat A (PR #2165 R1 BLOCKING #1),
// while the bounded tail keeps the lookback window finite rather than
// "forever" (PR #2165 R1 BLOCKING #2).
//
// **mt#3112 — flip to live injection + depth-request override-awareness
// (2026-07-23, operator-confirmed disposition, ask 109807e1 / ask#5425).**
// The mt#2483 calibration-review sweep found 60 lifetime fires, all
// over-budget-shaped, including a confirmed operator-bounced true positive on
// 07-22 ("way too much for me to read") — the same failure drew operator
// correction 4x in 14 days, tripping mt#2838's escalation budget.
// `INJECTION_ENABLED` flips to `true` below, graduating this detector off the
// mt#2263 calibration-first ladder, paired with the override the review
// required as a CONDITION of the flip: suppress (but still LOG)
// `additionalContext` when the principal recently asked for depth
// in-conversation — "walk me through everything", "show me the detail",
// "give me the full breakdown" (see `DEPTH_REQUEST_PATTERNS`) — so a report
// that is long BECAUSE it was asked for does not train the operator to tune
// out the reminder. The lookback scans the last
// `DEPTH_REQUEST_LOOKBACK_TURNS` real user prompts up to and including the
// one that opened the measured turn (never the CURRENT prompt, which arrives
// AFTER the report and so cannot have caused it — `findOpeningPromptIndex`
// fails CLOSED, i.e. treats the fire as unsuppressed, when fewer than 2 real
// prompts exist to anchor on, rather than guessing an index). Every DISTINCT
// (measured text, suppression state) matched fire logs a calibration record
// — now carrying a `suppressedByDepthRequest` field — whether or not
// injection actually fires; the mt#3028 dedupe (below) now keys on BOTH
// dimensions (`sessionHasLoggedTextAndSuppression`) so a report that
// coincidentally repeats verbatim under a DIFFERENT depth-request context
// still logs its own record, instead of silently inheriting a stale
// suppression verdict from an unrelated earlier turn (PR #2228 R1 BLOCKING).
//
// **mt#3718 — question-answer override widening (2026-08-04 calibration
// review, ask#6891, "Approve: keep 1, file tunes for 2 and 3").** The
// review found the residual FP shape shared one property: each flagged turn
// directly ANSWERED a substantive question the principal had just asked
// (depth was solicited, not volunteered) — distinct from mt#3112's
// depth-request phrases, which are explicit imperative requests ("walk me
// through everything"). Two confirmed FPs from the live calibration log:
// the Bun-bug research answer (2026-08-03T21:48:54Z) and the Telegram
// three-questions reply (2026-08-03T22:38:07Z), both opened by an
// interrogative. `detectSubstantiveQuestion` / `resolveQuestionAnswerCheck`
// add a SECOND, independent suppression gate (`SUPPRESSION_QUESTION_ANSWER`)
// alongside the depth-request override: unlike the depth-request lookback,
// it originally anchored on the single OPENING prompt of the measured turn
// only (widened by mt#3972 below), and it is gated to the PURE `over-budget`
// trigger — a label-led report (`lead-labels` or `both`) is NEVER excused by
// a preceding question, per the spec's SC3. Every matched fire still logs
// (now via `suppressedByQuestionAnswer` alongside `suppressedByDepthRequest`),
// and `sessionHasLoggedTextAndSuppression`'s dedupe check now compares the
// COMBINED suppression verdict across both gates via the generalized
// `isRecordSuppressed` helper.
//
// **mt#3972 — lookback widened past non-principal turn openers (2026-08-11
// calibration review).** The single-opening-prompt anchor above under-covers
// the shape a background-heavy session produces constantly: the principal
// asks a substantive question, one or more harness-injected turns land
// before the agent's answer (a `<task-notification>` background-task
// completion notice, mt#3396; a `<system-reminder>` block, e.g. from
// memory-search.ts or another hook's injected nudge — the "hook-continuation
// message" case), and the turn that carries the answer OPENS with that
// injected content rather than the question itself. `findOpeningPromptIndex`
// still correctly identifies THAT line as the turn boundary (it IS a "real"
// user prompt per `isRealUserPrompt` — it carries text, not a tool_result),
// but it is not principal-authored, so anchoring on it directly reads "no
// question" even though the principal asked one moments earlier. Confirmed
// against the live 2026-08-11 calibration log (session `25a27bdb`): the
// 17:21:47Z and 19:16:53Z fires both opened on exactly this shape and both
// logged `suppressedByQuestionAnswer: false`. `resolveQuestionAnswerCheck`
// now walks backward through the SAME `findRealPromptIndices` list
// `recentUserPromptTexts` already draws from, skipping entries classified as
// `isNonPrincipalTurnOpener`, until it finds the most recent PRINCIPAL
// prompt — bounded to `QUESTION_ANSWER_LOOKBACK_TURNS` real-prompt slots (see
// that constant for why the bound exists and how it was sized) so the
// widening cannot regress into the exact FP risk that motivated the original
// narrow anchor: an unbounded lookback would excuse ANY long report in a
// question-heavy session, not just one genuinely answering the question that
// triggered it. A question found several REAL PRINCIPAL turns back — i.e.
// past another turn the principal actually typed, not past injected content
// — still does NOT suppress; only non-principal openers are skipped.
//
// @see .minsky/hooks/silent-stretch-detector.ts — the under-signaling sibling this file mirrors structurally
// @see .minsky/rules/communication-contract.mdc — the Tier-1 contract shape being measured; its
//   rationale doc (docs/rules-rationale/communication-contract.md §Override) names the
//   altitude-register override vocabulary DEPTH_REQUEST_PATTERNS is calibrated from
// @see mt#2263 — detector ladder (calibration before injection)
// @see mt#2713 — the contract this measures against
// @see mt#2870 — this task (origin)
// @see mt#3003 — sibling task whose disposition narrowed/superseded scope for wall-of-text at planning;
//   on completion, mt#3003 hoisted this file's `resolveTurnLines` candidate-resolution logic and
//   dedupe-log primitives (`sessionHasLoggedHash`/`readCalibrationLogText`) into shared `transcript.ts`
//   helpers (`resolveParentTranscriptLines`/`sessionHasLoggedKey`/`readLogTailText`) that
//   silent-stretch-detector.ts now also consumes — this file's own exported functions/behavior are
//   unchanged, they just delegate internally now.
// @see mt#3028 — the two fixes above
// @see mt#3112 — this task (live-injection flip + depth-request override); mt#2838 — the
//   escalation budget this flip's disposition tripped; mt#2870 — RFC Phase-3 enforcement pair
// @see mt#3718 — question-answer override widening (ask#6891 disposition)
// @see mt#3972 — question-answer lookback widened past non-principal turn openers
// @see .minsky/hooks/registry.ts — ADR-028 GUARD_REGISTRY entry for this guard; D6 `DispatchContext` doc comment sanctions the per-candidate re-parse pattern used here

import { readInput, readHostCap, deriveBudgets, readTunedThreshold } from "./types";
import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import { readTunedValue } from "./guard-tuning-store";
import type { ClaudeHookInput, HookOutput } from "./types";
import {
  extractLastAssistantTurn,
  extractAssistantText,
  findRealPromptIndices,
  resolveCompletedTurn,
  resolveParentTranscriptLinesForPath,
  readLogTailText,
  sessionHasLoggedKey,
  DEFAULT_MAX_DEDUPE_READ_BYTES,
} from "./transcript";
import type { TranscriptLine } from "./transcript";
import { calibrationLogPath, logCalibrationRecord } from "./dispatcher";
import type { DispatchContext, GuardOutcome } from "./registry";

// ---------------------------------------------------------------------------
// Calibration gate — LIVE since mt#3112
// ---------------------------------------------------------------------------

/**
 * LIVE since mt#3112 (2026-07-23) — flipped from calibration-only after the
 * mt#2483 review (ask 109807e1 / ask#5425) disposed the residual signal as a
 * confirmed operator-bounced true positive plus a 4x/14-day recurrence
 * (tripping the mt#2838 escalation budget). Paired, in the same flip, with
 * the depth-request override below: a matched fire LOGS (unless it is a
 * stale re-measurement of an already-logged (text, suppression-state) pair —
 * see `sessionHasLoggedTextAndSuppression`), but `additionalContext` is
 * withheld when the principal recently asked for depth (see
 * `detectDepthRequest` / `DEPTH_REQUEST_PATTERNS`).
 */
export const INJECTION_ENABLED = true;

// ---------------------------------------------------------------------------
// Public API: exported constants
// ---------------------------------------------------------------------------

/**
 * Bespoke opt-out, checked directly inside `run()`/`main()` in addition to
 * the shared `MINSKY_HOOK_OVERRIDE` channel every GUARD_REGISTRY entry gets
 * for free via the dispatcher's `checkOverride()`.
 */
export const OVERRIDE_ENV_VAR = "MINSKY_SKIP_WALL_OF_TEXT";

// PR #2928 R1: `captureArtifact` only — deliberately NOT `CAPTURE_SCHEMA_FIELD`.
// That marker means "this writer captured its JUDGED input", and
// `hasJudgedInputCapture` is what downstream consumers key on to decide whether
// a record is re-classifiable. This detector's judged input is the report
// (`excerpt` + `textHash`), captured on every record since long before the
// shared scheme existed; the preceding prompt is an auxiliary, optional
// capture of a DIFFERENT message. Stamping the marker here would have made
// `hasJudgedInputCapture` true for some wall-of-text records and false for
// others while the judged-text capture never changed. Whether this writer
// should join the scheme for its judged text is mt#4001's census question,
// not this task's.
import { captureArtifact, hashJudgedText } from "./judged-input-capture";
// The same elision every turn-text capture uses. Imported rather than
// re-implemented, as `negative-existence-claim-detector.ts` already does.
import { elideBlocksAndQuotes } from "./code-mechanism-assertion-detector";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { findEntityWebLinks } from "../../src/adapters/shared/entity-links";

const CALIBRATION_LOG_NAME = "wall-of-text";

/**
 * Reason string for this detector's ONE suppression gate — the mt#3112
 * depth-request override (mt#3207).
 *
 * Stable and greppable, following `code-mechanism-assertion`'s vocabulary
 * (`same-turn-read`, `deduped`, ...) rather than free-form prose: a calibration
 * reviewer must be able to tell WHICH gate fired from the record alone.
 */
export const SUPPRESSION_DEPTH_REQUEST = "depth-request-override";

/**
 * Reason string for this detector's SECOND suppression gate — the mt#3718
 * question-answer override (see the section below). Distinct from
 * {@link SUPPRESSION_DEPTH_REQUEST} because a calibration reviewer must be
 * able to tell WHICH gate suppressed a given fire from the record alone —
 * an explicit depth request ("walk me through everything") and a report
 * that merely ANSWERED a substantive question the principal just asked are
 * different phenomena with different false-positive risk profiles.
 */
export const SUPPRESSION_QUESTION_ANSWER = "question-answer-override";

// ---------------------------------------------------------------------------
// Thresholds (grounded in the contract — see header comment)
// ---------------------------------------------------------------------------

/**
 * The Tier-1 contract's lead budget. The shipped default (200) is verbatim
 * from communication-contract.mdc — a PREFERENCE-class threshold encoding this
 * operator's report-length taste, not a universal constant (mt#3518,
 * mem#802). Locally overridable via `MINSKY_WALL_OF_TEXT_WORD_BUDGET`
 * (registered in HOOK_ONLY_ENV_VARS); malformed values fall back to the
 * default.
 */
export const LEAD_WORD_BUDGET = readTunedThreshold("MINSKY_WALL_OF_TEXT_WORD_BUDGET", 200, {
  readTunedValueFn: (key) => readTunedValue(key),
});

/**
 * A record is logged at this multiple of the budget — clear violation, not
 * borderline.
 *
 * Lowered 2 → 1.5 (400 → 300 words) by mt#3942. At 2× a report could run
 * 100% over the contract's stated budget and produce no signal at all, and the
 * 201–399 band is where reports actually land: on 2026-08-10 the principal said
 * "Just too much information" about a run of reports in that band, and the
 * calibration log holds no record for any of them — correctly, since a record
 * is written only on a fire. The human was the enforcement.
 *
 * Why 1.5 and not 1.25: this is a first calibration move on a single operator
 * complaint, and 1.5 still leaves a 50% margin over the target so ordinary
 * variation does not fire. It covers the observed band; 1.25 can follow if
 * reports keep landing at 250–299.
 *
 * The fire-count delta could NOT be measured from the existing corpus before
 * changing it, and that is structural rather than an omission: records are
 * written only when the trigger matches, so every sub-threshold turn — exactly
 * the population this change newly covers — is absent from the log by
 * construction. mt#3649 (records carry no input text) would block a replay even
 * if they were present. The measurement becomes possible only after this ships.
 */
export const OVER_BUDGET_MULTIPLIER = 1.5;

/**
 * Word count at which the over-budget trigger fires.
 *
 * `Math.ceil` because the multiplier is no longer an integer (mt#3942): a tuned
 * odd budget — say 141 — yields 211.5, and no word count can ever equal that.
 * Anything comparing a measured count against the threshold for EQUALITY (the
 * threshold-edge tests do) then under-shoots by half a word and reads as under
 * budget. Rounding up keeps the constant in the same domain as the thing it is
 * compared against, and ceil rather than round so the threshold is never
 * quietly LOWER than the configured multiple. (PR #2798 R2 BLOCKING.)
 */
export const WORD_COUNT_THRESHOLD = Math.ceil(LEAD_WORD_BUDGET * OVER_BUDGET_MULTIPLIER);

/**
 * Size of the OPENING window (in words) scanned for skill-internal labels.
 * The contract requires the lead be label-free; a trailing audit block may
 * legitimately carry them, so the scan never extends past this window.
 */
export const LEAD_WINDOW_WORDS = 150;

/**
 * Hard character cap on the retained excerpt (mt#3576).
 *
 * The excerpt IS the lead — the same `LEAD_WINDOW_WORDS` slice the label
 * patterns are scanned against — so a `lead-labels` fire always retains the
 * text that produced its `leadLabelHits`, rather than only the pattern's name.
 * This cap is a size backstop on top of that word bound, not a second
 * truncation policy: 150 words of ordinary prose runs ~900-1000 chars, so it
 * binds only on unusually long tokens (a pasted URL, a base64 blob) and the
 * record stays bounded regardless of what the report contains.
 *
 * **The cap bounds the retained TEXT, before the marker.** When truncation
 * fires the stored string is `EXCERPT_MAX_CHARS + EXCERPT_TRUNCATION_MARKER.length`
 * — the marker is a visible signal that text was cut, deliberately outside the
 * budget it reports on rather than eating into it. A consumer needing a hard
 * ceiling on the stored value should use that sum (PR #2568 R1).
 */
export const EXCERPT_MAX_CHARS = 1200;

/** Appended when the lead exceeds `EXCERPT_MAX_CHARS`, so truncation is visible in the record. */
export const EXCERPT_TRUNCATION_MARKER = "...";

/**
 * Word-count floor for the lead-labels leg (mt#3336, ask#6448 disposition).
 * The leg exists to catch REPORTS whose lead is written in audit-trail
 * vocabulary — but with no floor it also flagged a 56-word one-liner for
 * containing "SC#5" (2026-07-29T11:38:59Z record), which is not a wall of
 * text under any reading. Grounded against the calibration log: the false
 * positive sat at 56 words; every real lead-labels fire was a full report
 * (278 and 328 words). 100 — half the Tier-1 budget — separates the observed
 * populations with margin on both sides.
 */
export const LEAD_LABELS_MIN_WORDS = 100;

/**
 * Skill-internal label patterns the contract bars from the lead
 * (communication-contract.mdc: "no skill-internal labels (gate letters (l),
 * premise-audit labels (iii), criterion-table IDs)"). Conservative by
 * design — calibration mode measures the FP rate before any graduation.
 */
export const SKILL_LABEL_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  // "gate (l)", "criterion (h)", "gate criterion (n)" — audit-battery refs.
  // PR #2036 R1: accepts the parenthesized form, an unclosed "gate (l", and
  // the bare "gate l" — the trailing (?![a-z0-9]) token boundary keeps a
  // bare letter from matching the first letter of an ordinary word
  // ("gate lock" does NOT match).
  {
    name: "gate-letter",
    re: /\b(?:gate|criterion|criteria)\s+(?:criterion\s+)?(?:\([a-n]\)|\(?[a-n](?![a-z0-9]))/i,
  },
  // "(i)" … "(x)" premise-audit-style parenthesized roman numerals. PR #2036
  // R1: extended past (iv) so longer label sequences still register. The
  // trailing boundary keeps "(i.e." and similar from matching.
  { name: "premise-label", re: /\((?:i{1,3}|iv|v|vi{1,3}|ix|x)\)(?:\s|$|[.,:;])/ },
  // "SC#3" success-criterion refs.
  { name: "sc-ref", re: /\bSC#\d+/ },
];

const DEEPLINK_RE = /minsky:\/\//g;
// "PR #12" and "PR#12" both count as named refs (PR #2036 R1 sweep).
const NAMED_REF_RE = /\bmt#\d+|\bPR\s*#\d+/g;

/** The first {@link LEAD_WINDOW_WORDS} words of a block, whitespace-normalized. */
function leadOf(text: string): string {
  return text.split(/\s+/).filter(Boolean).slice(0, LEAD_WINDOW_WORDS).join(" ");
}

/**
 * Cap a lead at {@link EXCERPT_MAX_CHARS}, appending the truncation marker.
 *
 * Extracted by mt#4637 so `excerpt` and `largestBlockExcerpt` cannot drift
 * apart: SC2 requires them EQUAL when the largest block is the final one, and
 * two inline copies would satisfy that by coincidence rather than by
 * construction.
 */
function truncateExcerpt(lead: string): string {
  return lead.length > EXCERPT_MAX_CHARS
    ? `${lead.slice(0, EXCERPT_MAX_CHARS)}${EXCERPT_TRUNCATION_MARKER}`
    : lead;
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

export interface WallOfTextMeasurement {
  /** true when either trigger fired. */
  matched: boolean;
  /** Which trigger(s) fired. */
  trigger: "over-budget" | "lead-labels" | "both" | "none";
  /** Word count of the final assistant text block. */
  wordCount: number;
  /** Line count of the final assistant text block. */
  lineCount: number;
  /**
   * Words in the LARGEST single assistant text block of the turn (mt#4531) —
   * the measurement the over-budget leg now keys on.
   *
   * `wordCount` above is the FINAL block, and the two differ exactly when the
   * wall is not the last thing said. That is the R7 shape: a turn carrying
   * 854 words across four blocks, 597 of them in the FIRST block and 110 in
   * the last, drew "This is way too much information. I cannot process all of
   * this" while measuring 110 here — under the 200-word budget, no fire.
   *
   * Never LESS than `wordCount` (the final block is one of the candidates),
   * so the over-budget leg strictly subsumes its old behaviour: measured over
   * 2574 replayed turns, 590 fired on the final block and 746 on the largest,
   * exactly 590 + 156 newly-firing.
   */
  largestBlockWords: number;
  /**
   * The LEAD of that largest block, capped exactly like {@link excerpt}
   * (mt#4637) — the text of the block the over-budget leg actually fired on.
   *
   * Equal to `excerpt` when the largest block IS the final one, which is the
   * common case and costs a duplicate rather than a second record. When they
   * differ, this is the only field in the record that describes what fired:
   * `excerpt`, `wordCount`, `lineCount`, `deeplinkCount` and `namedRefCount`
   * all describe the FINAL block, whatever fired.
   */
  largestBlockExcerpt: string;
  /** 0-based index of the largest block among the turn's blocks (mt#4637). */
  largestBlockIndex: number;
  /**
   * Words across EVERY assistant text block in the turn.
   *
   * Recorded, deliberately NOT triggered on. It was the other candidate metric
   * and the replay disqualified it: 977 newly-firing turns, **444 of them
   * heartbeat-shaped** (>=20 tool calls with no single block over the
   * threshold) — the shape `user-preferences.mdc §Progress heartbeats`
   * MANDATES. A metric that fires on a rule being obeyed is a false positive
   * by construction. Kept on the record so a future calibration pass can
   * re-examine that call against real data instead of re-deriving it.
   */
  totalWords: number;
  /** How many assistant lines in the turn carried non-empty text. */
  blockCount: number;
  /** Names of SKILL_LABEL_PATTERNS that hit inside the lead window. */
  leadLabelHits: string[];
  /** Count of entity deeplinks (minsky:// or web form) anywhere in the report. */
  deeplinkCount: number;
  /** Count of named-artifact refs (mt#N / PR #N) anywhere in the report. */
  namedRefCount: number;
  /**
   * The report's lead, with its TEXT capped at {@link EXCERPT_MAX_CHARS}
   * (mt#3576) — see that constant's note: a truncated value carries the marker
   * beyond the cap, so the stored maximum is cap + marker length.
   *
   * Byte-for-byte the string `leadLabelHits` was computed from, so a reviewer
   * classifying a `lead-labels` fire sees the text that matched rather than
   * only the pattern's name. It also lets a reviewer recognize a measurement
   * taken against the wrong transcript (the mt#3028 contamination class).
   *
   * **Corrected mt#4637 — this paragraph used to say `wordCount` answers the
   * `over-budget` leg on its own.** That was true until mt#4531 moved the leg
   * to `largestBlockWords`, and false afterwards: `wordCount` now answers
   * NEITHER leg for a turn whose wall is not its last block, and reading it as
   * the over-budget measurement is what inverted three calibration passes'
   * verdicts. Which field answers which leg, as shipped:
   *
   * - `over-budget` → {@link largestBlockWords}, with {@link largestBlockExcerpt}
   *   as its text.
   * - `lead-labels` → `wordCount` (its `LEAD_LABELS_MIN_WORDS` floor) and this
   *   field, both of which are about the FINAL block by design — the label rule
   *   is a claim about the report's lead (mt#3336 / ask#6448).
   */
  excerpt: string;
}

/**
 * The final assistant text, preferring the `Stop`-RECORDED value over
 * reconstructing it from the transcript (mt#3490, ADR-031).
 *
 * This module is the family's one text-only detector, so it is the one place
 * `last_assistant_message` can fully serve — which is exactly what hooks.md
 * recommends: "hooks that need the final assistant text of the current turn
 * should use `last_assistant_message` on Stop and SubagentStop instead of
 * reading the transcript." The recorder captured it at `Stop`; this reads it
 * back rather than re-deriving the same string from lines that may have lagged.
 *
 * `extractFinalAssistantText` is RETAINED as the fallback, not replaced —
 * ADR-031's degradation property requires that a turn with no recorded anchor
 * (an API-error turn, a first run after this shipped, a compacted transcript)
 * measures exactly as it does today.
 *
 * A recorded-but-EMPTY message falls back too: the recorder stores `""` when
 * the Stop event carried no text, and an empty measurement would suppress the
 * detector entirely rather than measure the turn.
 *
 * Pure by construction — the anchor arrives as an argument rather than being
 * read from the store here, so this is testable without patching anything
 * (ADR-036).
 */
export function resolveFinalAssistantText(
  turnLines: TranscriptLine[],
  recordedAnchor: { lastAssistantMessage: string } | undefined
): string {
  const recorded = recordedAnchor?.lastAssistantMessage;
  if (recorded && recorded.length > 0) return recorded;
  return extractFinalAssistantText(turnLines);
}

/**
 * The turn-end report is the LAST assistant line in the turn that carries
 * non-empty text — the message the principal actually reads as the report.
 * Reuses `extractAssistantText` per-line (it already handles the
 * tool_result-is-user-role hazard and string-vs-content-array shapes).
 */
export function extractFinalAssistantText(turnLines: TranscriptLine[]): string {
  for (let i = turnLines.length - 1; i >= 0; i--) {
    const line = turnLines[i];
    if (!line) continue;
    const text = extractAssistantText([line]);
    if (text.trim().length > 0) return text;
  }
  return "";
}

/**
 * The turn's principal-facing prose, block by block (mt#4531).
 *
 * `finalText` is the turn-end report — still what the LABEL leg is scanned
 * against, because the contract's label rule is about the report's LEAD, and
 * widening that leg is a separate false-positive question this task did not
 * measure. The block statistics feed the OVER-BUDGET leg, which is the one the
 * R7 incident showed measuring the wrong thing.
 */
export interface TurnProse {
  /** The final assistant text block — the turn-end report. */
  finalText: string;
  /** Words in the largest single assistant text block. */
  largestBlockWords: number;
  /**
   * The TEXT of that largest block (mt#4637).
   *
   * `largestBlockWords` alone reaches the calibration record as a bare number,
   * and every text-bearing field beside it is derived from `finalText`. When
   * the wall is not the last thing said — 39% of over-budget fires, measured
   * over the 685-record union corpus — a reviewer therefore reads one block
   * while a different one fired, and the recorded `wordCount` sits BELOW the
   * threshold on a correct fire. Three separate calibration passes drew the
   * wrong conclusion from that before this field existed.
   */
  largestBlockText: string;
  /**
   * Which candidate block that was, 0-based (mt#4637). Distinguishes "the wall
   * was the opening block" from "the wall was buried mid-turn" without making
   * a reviewer count.
   */
  largestBlockIndex: number;
  /** Words across every assistant text block. */
  totalWords: number;
  /** How many assistant lines carried non-empty text. */
  blockCount: number;
}

/**
 * Collect every assistant text block in the turn, plus the final one (mt#4531).
 *
 * **How this stands with ADR-031, which it deviates from.** That ADR classifies
 * this module as the family's one TEXT-ONLY detector and assigns its
 * sub-operation (2) to the `Stop`-recorded `last_assistant_message` — a field
 * that, per the vendor's own wording, "contains the text content of Claude's
 * final response." So it can supply the FINAL block and no other, and a
 * whole-turn measurement cannot come from it.
 *
 * The deviation is narrow and keeps both halves of the ADR's benefit:
 * `resolveFinalAssistantText` still PREFERS the recorded value for the final
 * block, so the lag-tolerance ADR-031 bought is intact and unchanged; the
 * earlier blocks come from the transcript window the module already receives,
 * which is the same source sub-operation (3) already reads for tool calls. What
 * changes is only the ADR's CLASSIFICATION — this module is no longer
 * text-only in the sense of needing nothing but that one field. The event
 * assignment (Stop anchor, `UserPromptSubmit` detect-and-inject) is untouched.
 *
 * Pure: both the lines and the resolved final text arrive as arguments.
 */
export function collectTurnProse(turnLines: TranscriptLine[], finalText: string): TurnProse {
  const blockTexts: string[] = [];
  for (const line of turnLines) {
    if (!line) continue;
    const text = extractAssistantText([line]);
    if (text.trim().length === 0) continue;
    blockTexts.push(text);
  }

  const countWords = (s: string) => s.split(/\s+/).filter(Boolean).length;
  const finalTrimmed = finalText.trim();

  // The ADR-031 lag case: `resolveFinalAssistantText` prefers the `Stop`-recorded
  // `last_assistant_message`, which can carry a final block the transcript has
  // not flushed yet. When it does, that block is an ADDITIONAL one — it is not
  // in `blockTexts` — so every statistic has to account for it, not just the
  // maximum.
  //
  // PR #3310 R1 (BLOCKING): the first cut folded the recorded block into
  // `largestBlockWords` via `Math.max` and then took `totalWords` /
  // `blockCount` from the transcript blocks alone, so a lagged turn undercounted
  // both — [50, 60] blocks with a recorded 500-word final reported 500 total and
  // 2 blocks instead of 610 and 3. The reminder and the calibration record both
  // carry those numbers, so both were wrong exactly when the lag preference this
  // module relies on was doing its job. Patching ONE field for the lag case and
  // leaving its two siblings on the un-lagged path is the whole defect; deriving
  // all three from one candidate list is what prevents it recurring.
  const lastTranscriptBlock = blockTexts[blockTexts.length - 1];
  const recordedBlockIsUnflushed =
    finalTrimmed.length > 0 && lastTranscriptBlock?.trim() !== finalTrimmed;

  // mt#4637: the TEXTS are carried alongside the counts rather than discarded,
  // so the block that fires can be recorded. Kept as one parallel list built in
  // the same place and the same order as `candidates`, for the reason PR #3310
  // R1 gives just above: deriving the statistics from one candidate list is
  // what stops a lagged turn getting some fields from one path and some from
  // another. An index into `candidates` is an index into `candidateTexts`.
  const candidateTexts = [...blockTexts];
  if (recordedBlockIsUnflushed) candidateTexts.push(finalText);
  const candidates = candidateTexts.map(countWords);
  // A turn with no assistant text at all and an empty recorded final: measure
  // zero rather than throwing on `Math.max()` of an empty list.
  if (candidates.length === 0) {
    candidates.push(0);
    candidateTexts.push("");
  }

  const largestBlockWords = Math.max(...candidates);
  const largestBlockIndex = candidates.indexOf(largestBlockWords);

  return {
    finalText,
    largestBlockWords,
    // `indexOf` on the max is always in range, but the index read is written to
    // survive `noUncheckedIndexedAccess` rather than asserted past.
    largestBlockText: candidateTexts[largestBlockIndex] ?? "",
    largestBlockIndex,
    totalWords: candidates.reduce((a, b) => a + b, 0),
    blockCount: candidates.length,
  };
}

/**
 * Measure a turn against the Tier-1 contract shape.
 *
 * Accepts a bare string for the single-block case — which is what every caller
 * measuring only a report has, and what the module did exclusively before
 * mt#4531. A string is treated as a one-block turn, so the returned
 * `largestBlockWords` equals `wordCount` and the verdict is byte-identical to
 * the pre-mt#4531 behaviour. That equivalence is what lets the widening ship
 * without re-deriving every existing expectation.
 */
export function measureWallOfText(input: string | TurnProse): WallOfTextMeasurement {
  const prose: TurnProse =
    typeof input === "string"
      ? (() => {
          const n = input.split(/\s+/).filter(Boolean).length;
          return {
            finalText: input,
            largestBlockWords: n,
            largestBlockText: input,
            largestBlockIndex: 0,
            totalWords: n,
            blockCount: 1,
          };
        })()
      : input;

  const finalText = prose.finalText;
  const words = finalText.split(/\s+/).filter(Boolean);
  const wordCount = words.length;
  const lineCount = finalText.split("\n").filter((l) => l.trim().length > 0).length;

  const lead = words.slice(0, LEAD_WINDOW_WORDS).join(" ");
  const leadLabelHits = SKILL_LABEL_PATTERNS.filter((p) => p.re.test(lead)).map((p) => p.name);

  // mt#5919: a Claude app chat writes entity web links where a terminal writes minsky://.
  const deeplinkCount =
    (finalText.match(DEEPLINK_RE) ?? []).length + findEntityWebLinks(finalText).length;
  const namedRefCount = (finalText.match(NAMED_REF_RE) ?? []).length;

  // mt#4531: the over-budget leg keys on the LARGEST block, not the final one.
  // The label leg keeps its `wordCount` floor deliberately — it is a claim
  // about the REPORT's lead, and both its threshold and its patterns were
  // calibrated against final-block text (mt#3336 / ask#6448).
  const overBudget = prose.largestBlockWords >= WORD_COUNT_THRESHOLD;
  const hasLeadLabels = leadLabelHits.length > 0 && wordCount >= LEAD_LABELS_MIN_WORDS;
  const matched = overBudget || hasLeadLabels;
  const trigger =
    overBudget && hasLeadLabels
      ? "both"
      : overBudget
        ? "over-budget"
        : hasLeadLabels
          ? "lead-labels"
          : "none";

  // mt#3576: the excerpt is `lead` itself, not a re-derived prefix — that
  // identity is what guarantees a lead-labels fire retains the text its
  // `leadLabelHits` were computed from, and it cannot drift as the window
  // constant changes.
  const excerpt = truncateExcerpt(lead);

  // mt#4637: the same lead-and-truncate shape, applied to the block that
  // actually fired the over-budget leg. Built through the SAME helper as
  // `excerpt`, so SC2's identity — when the largest block IS the final one the
  // two are equal — holds by construction rather than by two paths that happen
  // to agree today. `lead` itself is still computed once above and still feeds
  // `leadLabelHits`, which is the identity mt#3576 protects.
  const largestBlockExcerpt = truncateExcerpt(leadOf(prose.largestBlockText));

  return {
    matched,
    trigger,
    wordCount,
    lineCount,
    largestBlockWords: prose.largestBlockWords,
    largestBlockExcerpt,
    largestBlockIndex: prose.largestBlockIndex,
    totalWords: prose.totalWords,
    blockCount: prose.blockCount,
    leadLabelHits,
    deeplinkCount,
    namedRefCount,
    excerpt,
  };
}

// ---------------------------------------------------------------------------
// mt#3112 — depth-request override-awareness
// ---------------------------------------------------------------------------

/**
 * How many of the RECENT real user prompts (up to and including the one that
 * opened the measured turn) are scanned for an explicit depth request. Bounded
 * so a depth request many turns back does not stay "recent" forever — this is
 * a lookback over the immediate conversational stretch that plausibly caused
 * the just-measured over-budget report, not the whole session history.
 */
export const DEPTH_REQUEST_LOOKBACK_TURNS = 3;

/**
 * How many real user-prompt slots {@link recentUserPromptTexts} may scan
 * BACKWARD to collect its {@link DEPTH_REQUEST_LOOKBACK_TURNS} principal
 * prompts (mt#4109).
 *
 * **These two numbers answer different questions, and conflating them is the
 * defect this constant exists to fix.** `DEPTH_REQUEST_LOOKBACK_TURNS` is the
 * SEMANTIC window — how much of the principal's recent conversation may excuse
 * a long report. This is the SCAN budget — how much harness noise the walk may
 * step over on its way to those prompts. Until mt#4109 there was only the
 * first, and it was spent on both: `recentUserPromptTexts` took the last three
 * REAL prompts and filtered nothing, so a run of harness turns consumed the
 * entire semantic window.
 *
 * That was not a known tradeoff. This file's own
 * {@link QUESTION_ANSWER_LOOKBACK_TURNS} comment asserted the opposite — that
 * the depth gate's slots are "already principal-authored" — and
 * `docs/architecture/hooks/wall-of-text-detector.md` repeated it. Measured
 * across 2,914 turns: **714 depth windows (24.5%) contained no principal text
 * at all**, and 1,533 more were partly harness markup. Harness turns arrive in
 * RUNS (a `/model` invocation and its `Set model to …` echo are two consecutive
 * turns), so three slots fill easily.
 *
 * **Sized at 15 by measurement, not by symmetry with the constant above.**
 * Newly-suppressed turns by scan cap, over the same 2,914: cap 3 → 0 (a filter
 * with no scan budget only loses), 5 → 46, 8 → 76, 10 → 81, **15 → 87**,
 * 25 → 87. Fifteen is where the curve reaches the UNBOUNDED result, so the
 * bound costs nothing on the measured corpus and exists purely as a guard
 * against a pathological harness storm. Three turns lose a match at every cap,
 * including 15 — those are turns whose depth match came from harness text, so
 * losing them is the correction, not a regression.
 *
 * Raising this does NOT widen how far into real conversation the gate reaches:
 * that stays fixed at three principal prompts. Only the noise tolerance moves.
 */
export const DEPTH_REQUEST_SCAN_LIMIT = 15;

/**
 * Phrasings the principal uses to explicitly ask for MORE depth/detail than
 * the Tier-1 default — calibrated from the altitude-register override
 * vocabulary in communication-contract.mdc's rationale doc
 * (`docs/rules-rationale/communication-contract.md §Override`: "walk me
 * through everything", "show me the detail") plus the mt#3112 spec's third
 * named example ("give me the full breakdown"). Deliberately does NOT include
 * "background this" — that phrase moves the OTHER direction (toward less
 * detail, the executive register), so it is not a reason to suppress a
 * too-long-report reminder.
 *
 * **Deliberately narrow (PR #2228 R1 non-blocking).** Limited to exactly the
 * three phrasings named above rather than also matching adjacent variants
 * ("deep dive", "go into detail", "be exhaustive", bare "give me details").
 * This is a v1 calibration-informed choice, not an oversight: an
 * OVER-suppression false negative here (the reminder fires when it
 * shouldn't) recreates the exact operator-friction incident this flip
 * responds to; an under-suppression false positive (a phrase we should have
 * matched doesn't) is the SAFER failure — the reminder still fires and the
 * calibration log's `suppressedByDepthRequest: false` on that record is
 * itself the signal a future calibration pass uses to justify widening this
 * list, per the mt#2263 detector ladder's evidence-before-expansion
 * discipline. `show-the-detail` intentionally accepts the SINGULAR "detail"
 * (not just "details") because that is the literal wording of the
 * rationale-doc example ("show me the detail") this pattern is calibrated
 * from, not an idiomatic slip.
 */
export const DEPTH_REQUEST_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  // "walk me through everything" / "walk me through it all" / "... the whole thing/story/process"
  {
    name: "walk-me-through",
    re: /\bwalk me through (?:everything|it all|the whole (?:thing|story|process))\b/i,
  },
  // "show me the detail(s)" / "show me all the detail(s)" / "show me the full/complete detail(s)"
  {
    name: "show-the-detail",
    re: /\bshow me (?:all )?(?:the )?(?:full |complete )?detail(?:s)?\b/i,
  },
  // "give me the full breakdown" / "give me a complete breakdown" / "want/need the full breakdown"
  {
    name: "full-breakdown",
    re: /\b(?:give me|want|need)\s+(?:the |a )?(?:full|complete)\s+breakdown\b/i,
  },
  // mt#3336 (ask#6448 disposition) — evidence-based widening, via exactly the
  // signal the narrowness note above reserves for it: the 2026-07-29T09:32:54Z
  // record (728 words, suppressedByDepthRequest: false) was classified a false
  // positive — the operator had explicitly asked for an expansive report in
  // phrasing outside the v1 trio. Additions stay imperative-shaped (an
  // explicit request for MORE depth), preserving the over- vs
  // under-suppression asymmetry the v1 note documents.
  {
    name: "deep-dive",
    re: /\b(?:do|take|give me|want|need)\s+a\s+deep\s+dive\b|\bdeep-?dive into\b/i,
  },
  { name: "go-into-detail", re: /\bgo into (?:more |full |great )?detail\b/i },
  {
    name: "be-expansive",
    re: /\bbe (?:expansive|exhaustive|thorough|comprehensive|detailed|verbose)\b/i,
  },
  { name: "in-full-detail", re: /\bin (?:full|complete|great) detail\b/i },
  // mt#4031 — evidence-based widening via the same signal the narrowness note
  // above reserves for it, and the first one able to cite the PROMPT rather
  // than infer it: mt#4048's `precedingPrompt` capture. Two over-budget records
  // (2026-08-12T20:37:21.742Z, 523 words; 2026-08-12T20:38:13.955Z, 373 words)
  // carry `suppressedByDepthRequest: false` beside a captured prompt opening
  // `help me understand ...`, and `precedingPromptStatus: "captured"` on both
  // rules OUT a lookback miss — the prompt was resolved and simply matched
  // nothing. It matched nothing in the sibling gate either: neither prompt
  // carries a question mark, so `detectSubstantiveQuestion` returns false at
  // its `QUESTION_MARK_RE` guard before the word-count floor is reached. An
  // imperative request for an explanation belongs on THIS path by that split.
  //
  // Deliberately matches the measured phrase and nothing adjacent — not
  // "explain ...", not "i don't understand ...", neither of which appears in
  // the evidence. Widening to the plausible neighborhood rather than to what
  // the records name is how this list would become the arms race ADR-024
  // §Context describes.
  { name: "help-me-understand", re: /\bhelp me understand\b/i },
  // mt#4969 — evidence-based widening from the 2026-09-04 calibration window
  // (`head -120` of the mt#4748 state-dir log: 75 injected / 45 suppressed),
  // via the same signal the narrowness note above reserves for it. Three
  // injected over-budget records carry `suppressedByDepthRequest: false`
  // beside a captured, UNTRUNCATED prompt that asks in so many words for more
  // than the Tier-1 default:
  //   - 2026-08-31T22:03:42.843Z (367w) and 2026-08-31T22:41:16.646Z (368w):
  //     "... lets dive deeper into the community discourse around this ..."
  //   - 2026-09-02T20:59:40.022Z (489w):
  //     "tell me more about their concept of an \"exit handoff\" ..."
  // The existing `deep-dive` entry misses the first two on BOTH alternatives:
  // "lets dive deeper into" is neither "a deep dive" nor "deep-?dive into".
  //
  // **`lets-dive-deeper` requires the hortative lead, and that requirement is
  // the entry's whole design — not an accident of wording.** The obvious
  // pattern, a bare /\bdive deeper into\b/, matches a FOURTH injected record
  // in the same window (2026-09-02T20:07:35.858Z, 407w) whose 960-character
  // prompt reaches "... or if we want to dive deeper into the claude code
  // binary itself, disassembling it ..." only around offset 830. There the
  // phrase names one of two candidate research TARGETS inside a hypothetical
  // ("if we want to"), not a request for a longer ANSWER — the same class as
  // the "Go ahead and review everything Opus did" fires that mt#4969's
  // re-measurement classifies as TRUE positives. Measured per-record over the
  // window: bare form -> 4 newly-suppressed, hortative form -> 3. mt#4969's
  // AT1 pins the count at EXACTLY 3, so the bare form FAILS the acceptance
  // test rather than passing it.
  //
  // Both entries stay imperative-shaped and reach no further than the records
  // name — no bare "deeper", no bare "tell me" — preserving the over- vs
  // under-suppression asymmetry the v1 narrowness note documents: a phrase we
  // should have matched but did not still fires the reminder, and logs the
  // `suppressedByDepthRequest: false` record a later pass would widen on.
  // The apostrophe alternation covers "let's" as well as the measured bare
  // "lets"; ’ is the curly form macOS substitutes. Same phrase, same act
  // — punctuation, not an adjacent phrasing.
  { name: "lets-dive-deeper", re: /\blet(?:'|’)?s\s+dive\s+deeper\b/i },
  // PR #3699 R1 BLOCKING — anchored to an imperative position rather than
  // matched anywhere in the prompt. A bare /\btell me more\b/i also matches
  // "don't tell me more" and "please do not tell me more", which are requests
  // for LESS: it would suppress the reminder exactly when the principal asked
  // for brevity, inverting the entry's intent and violating this task's SC5.
  //
  // Anchoring is used in preference to the negative-lookbehind form the review
  // suggested, because enumerating negators is its own arms race — "never",
  // "no need to", "rather than", "instead of" would each need adding, and the
  // list would be wrong until the next one showed up. Requiring the phrase to
  // BEGIN a line or a sentence is immune to all of them by construction: any
  // negation of "tell me more" necessarily precedes it in the same sentence,
  // which is what breaks the anchor. `m` is set so a request opening a later
  // paragraph of a multi-line prompt still counts.
  //
  // Cost, accepted knowingly: a mid-sentence request ("ok, tell me more about
  // X") no longer matches. That is the under-suppression direction the v1
  // narrowness note calls the SAFER failure — the reminder still fires, and
  // the record it logs is the evidence a later pass would widen on.
  { name: "tell-me-more", re: /(?:^|[.!?]\s+)(?:please\s+)?tell me more\b/im },
];

/** Text content of a single user-role transcript line (string or text-block-array content). */
function extractUserPromptText(line: TranscriptLine): string {
  const content = line.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content as Array<Record<string, unknown>>) {
      if (
        block &&
        typeof block === "object" &&
        block["type"] === "text" &&
        typeof block["text"] === "string"
      ) {
        parts.push(block["text"] as string);
      }
    }
    return parts.join("\n");
  }
  return "";
}

/**
 * The transcript-line INDEX of the real user prompt that opened the
 * just-measured turn — the SAME boundary `extractLastAssistantTurn` slices
 * from. Delegates to the shared {@link resolveCompletedTurn} resolver
 * (mt#3280) rather than recomputing `promptIndices[length - 2]`, which is
 * correct only when the prompt that fired the hook has already been written
 * to the transcript; at `UserPromptSubmit` it usually has not, and the
 * recomputed index then pointed at the opening prompt of the turn BEFORE the
 * measured one.
 *
 * Returns `undefined` when no turn can be resolved, mirroring
 * `silent-stretch-detector.ts`'s `findTurnBoundaryTimestamps` (PR #2228 R1
 * BLOCKING): fails CLOSED rather than defaulting to an arbitrary index (a
 * bare `?? 0` fallback previously here could point at a transcript line that
 * is not actually the measured turn's opening prompt). A caller that gets
 * `undefined` back must treat the fire as unsuppressed — NOT default to
 * index 0 — since there is no reliable anchor to check.
 */
export function findOpeningPromptIndex(lines: TranscriptLine[]): number | undefined {
  return resolveCompletedTurn(lines).openingPromptIndex;
}

/**
 * Text of the last `lookback` PRINCIPAL user prompts at or before
 * `throughIndex` (inclusive) — the lookback window for the depth-request
 * override. Callers pass {@link findOpeningPromptIndex}'s result as
 * `throughIndex` so the window never reaches into the CURRENT prompt (which
 * arrives after the report being measured and so cannot have caused it).
 *
 * **PRINCIPAL, not merely REAL, since mt#4109.** `isRealUserPrompt` admits any
 * user-role line carrying text, which includes harness-generated turns the
 * principal never typed — a slash-command echo, a local command's captured
 * stdout, a background-task notification. This walk skips every
 * {@link isNonPrincipalTurnOpener} hit, bounded by
 * {@link DEPTH_REQUEST_SCAN_LIMIT} real slots, and returns oldest-first so
 * {@link detectDepthRequest} scans them in conversational order.
 *
 * Before mt#4109 it took the last `lookback` real prompts unfiltered, which
 * made the depth gate the ONLY consumer of this transcript that read harness
 * output as the principal's words: {@link resolveQuestionAnswerCheck} has
 * skipped them via {@link findRecentPrincipalPromptIndex} since mt#3972. That
 * asymmetry is what mt#4109 measured — 24.5% of windows were entirely harness
 * markup — and it went unexamined because the sibling constant's own comment
 * asserted this window could not contain them.
 *
 * Fails OPEN in the sense that matters here: when the scan finds no principal
 * prompt within its bound, it returns an empty array and
 * {@link detectDepthRequest} reports no match, so the fire is UNSUPPRESSED —
 * matching {@link resolveDepthCheck}'s documented fail-closed posture rather
 * than excusing a report on the strength of text nobody wrote.
 */
export function recentUserPromptTexts(
  lines: TranscriptLine[],
  throughIndex: number,
  lookback: number = DEPTH_REQUEST_LOOKBACK_TURNS,
  scanLimit: number = DEPTH_REQUEST_SCAN_LIMIT
): string[] {
  const promptIndices = findRealPromptIndices(lines).filter((i) => i <= throughIndex);
  const collected: string[] = [];
  let scanned = 0;
  for (let i = promptIndices.length - 1; i >= 0; i--) {
    if (scanned >= scanLimit || collected.length >= lookback) break;
    scanned++;
    const text = extractUserPromptText(lines[promptIndices[i] as number] as TranscriptLine);
    if (text.length === 0) continue;
    if (isNonPrincipalTurnOpener(text)) continue;
    collected.push(text);
  }
  return collected.reverse();
}

export interface DepthRequestResult {
  /** true iff any of `userTexts` matched a DEPTH_REQUEST_PATTERNS entry. */
  matched: boolean;
  /** Name of the first matching pattern, for calibration/debugging. */
  matchedPattern?: string;
}

/**
 * Negators that turn a depth-request phrase into a request for LESS when they
 * sit immediately before it (mt#5052): "dont walk me through everything",
 * "please do not go into more detail", "no need to explain it in full detail".
 *
 * ONE guard at the {@link detectDepthRequest} seam rather than eight edited
 * regexes, for the drift reason mt#4070 tracks — and rather than anchoring each
 * entry to an imperative position the way `tell-me-more` is, because the corpus
 * says anchoring would break the gate: 9 of the 13 live `help-me-understand`
 * suppressions in the 2026-08-30 → 09-11 window are mid-sentence ("…and also,
 * help me understand…", "proceed, but first help me understand…"), and the
 * anchored form misses 4 of 6 live prompt shapes. That is the over-firing
 * direction the v1 narrowness note above calls the operator-friction incident.
 *
 * The window is deliberately TIGHT — the negator must end within three tokens
 * of the phrase, inside the same clause — so a negation elsewhere in the
 * sentence does not defeat a genuine request: "I'm not sure I follow — help me
 * understand …" still matches (the dash is a clause boundary; "not" governs
 * "sure", not the request). A wider window would re-open the suppression
 * defect from the other side, and at 0 corpus occurrences of the negated form
 * (measured at planning) neither error direction has evidence behind it, so
 * the guard stays narrow and grows only on a calibration record that names the
 * negator it missed — the same evidence-before-expansion discipline the list
 * itself is held to.
 *
 * Bounded by construction: `{0,3}` tokens between the negator and the phrase.
 * Three rather than a filler whitelist because the spec's own table needs it —
 * "no need to explain it in full detail" has a verb phrase, not filler, between
 * the negator and the entry. `’` is the curly apostrophe macOS substitutes
 * into "don’t".
 *
 * **A negator followed by `only` / `just` / `merely` / `simply` is not a
 * negation of the request** (PR #3727 R1): "not only walk me through
 * everything …" and "don't just give me the full breakdown …" ask for the
 * phrase AND MORE — the scope of "not" is the limiter, not the request. The
 * negative lookahead excludes exactly that construction; nothing else about
 * the window changes.
 */
export const DEPTH_REQUEST_NEGATOR_RE =
  /\b(?:don['’]?t|do not|no need to|never|not|rather than|instead of|without)(?!\s+(?:only|just|merely|simply)\b)(?:\s+\S+){0,3}\s*$/i;

/**
 * Clause boundaries the negation guard does not look across. Punctuation that
 * ends a clause — including a SPACED ASCII hyphen or double hyphen used as a
 * dash ("I'm not sure - help me understand", "… -- help me understand"; PR
 * #3727 R1), but not the hyphen inside "deep-dive" or "re-run", which has no
 * whitespace around it — and the contrastive "but": "don't summarize, but walk
 * me through the failure" asks for depth in its second clause. "and" is NOT a
 * boundary: "don't skim and walk me through everything" negates both verbs.
 */
const DEPTH_REQUEST_CLAUSE_BOUNDARY_RE = /[,;:.!?()—–\n]|\s-{1,3}(?=\s)|\bbut\b/gi;

/**
 * True iff the depth-request phrase starting at `index` in `text` is negated —
 * a {@link DEPTH_REQUEST_NEGATOR_RE} negator ends within three tokens before it
 * in the same clause. Exported so the guard is testable on its own.
 */
export function isNegatedDepthRequest(text: string, index: number): boolean {
  // `index` is where a matched phrase's first ASCII letter sits (the caller
  // finds it with `/[a-z]/i`), so the cut can never fall inside a surrogate
  // pair — the code unit at `index` is a BMP letter by construction.
  // eslint-disable-next-line custom/no-unsafe-string-truncation
  const before = text.slice(0, index);
  let clauseStart = 0;
  for (const m of before.matchAll(DEPTH_REQUEST_CLAUSE_BOUNDARY_RE)) {
    clauseStart = m.index + m[0].length;
  }
  return DEPTH_REQUEST_NEGATOR_RE.test(before.slice(clauseStart));
}

/**
 * Scan recent user-prompt texts for an explicit depth request.
 *
 * Every occurrence of every entry is checked, not just the first (mt#5052): a
 * prompt that negates the phrase once and then asks for it — "don't walk me
 * through everything, but walk me through the whole process of X" — is a
 * request for depth, and only the un-negated occurrence should count.
 */
export function detectDepthRequest(userTexts: string[]): DepthRequestResult {
  for (const text of userTexts) {
    for (const p of DEPTH_REQUEST_PATTERNS) {
      const re = new RegExp(p.re.source, p.re.flags.includes("g") ? p.re.flags : `${p.re.flags}g`);
      for (const m of text.matchAll(re)) {
        // An anchored entry (`tell-me-more`) matches the leading boundary too;
        // the phrase itself starts where the first letter does. Every entry
        // today matches an ASCII-lettered phrase; the `-1` fallback keeps a
        // future entry that does not from producing a negative index (PR
        // #3727 R1).
        const letterOffset = m[0].search(/[a-z]/i);
        const phraseIndex = m.index + (letterOffset === -1 ? 0 : letterOffset);
        if (!isNegatedDepthRequest(text, phraseIndex)) {
          return { matched: true, matchedPattern: p.name };
        }
      }
    }
  }
  return { matched: false };
}

/**
 * Single entry point composing {@link findOpeningPromptIndex} +
 * {@link recentUserPromptTexts} + {@link detectDepthRequest} — the exact
 * three-step sequence `run()` and `main()` both need. Centralizing it here
 * (rather than duplicating the sequence at each call site, per PR #2228 R1
 * BLOCKING) is itself part of the anchoring-robustness fix: there is now
 * exactly one place that can get the fail-closed behavior wrong. Returns
 * `{ matched: false }` — i.e. treats the fire as unsuppressed — when
 * `findOpeningPromptIndex` cannot anchor (fewer than 2 real prompts), rather
 * than guessing at an index.
 */
export function resolveDepthCheck(lines: TranscriptLine[]): DepthRequestResult {
  const openingPromptIdx = findOpeningPromptIndex(lines);
  if (openingPromptIdx === undefined) return { matched: false };
  return detectDepthRequest(recentUserPromptTexts(lines, openingPromptIdx));
}

// ---------------------------------------------------------------------------
// mt#3718 — question-answer override widening
// ---------------------------------------------------------------------------

/**
 * Word-count floor for {@link detectSubstantiveQuestion} — a bare "ok?" or
 * "?" is not a substantive question soliciting depth, it's a throwaway
 * confirmation. Mirrors {@link LEAD_LABELS_MIN_WORDS}'s role: a floor that
 * separates the population this gate is calibrated on (multi-clause
 * research/status questions) from noise that happens to contain "?".
 */
export const QUESTION_MIN_WORDS = 3;

export interface QuestionAnswerResult {
  /** true iff the opening prompt reads as a substantive question. */
  matched: boolean;
  /**
   * The principal prompt this verdict was reached on, when one was resolvable
   * (mt#4048). Present whether or not `matched` — the NOT-matched case is
   * exactly what a calibration review needs to inspect, since that is the
   * override declining to suppress.
   *
   * Absent means no prompt could be resolved, which is a different fact from
   * an empty prompt and must stay distinguishable from it on the record.
   */
  promptText?: string;
}

/** The CJK/full-width question mark (U+FF1F) — see `QUESTION_MARK_RE` below. */
const FULL_WIDTH_QUESTION_MARK = "？";

/**
 * Matches either question-mark form this detector recognizes: ASCII `?` or
 * the full-width `？` (U+FF1F, PR #2651 R1 nit). Broader i18n punctuation —
 * other scripts' question indicators, CJK word segmentation for the
 * word-count floor below, RTL text — is deliberately OUT OF SCOPE: this
 * detector is calibration-first and English-centric (its patterns, its
 * measured corpus, its threshold all are), and the two confirmed ask#6891 FP
 * shapes were both plain ASCII English interrogatives. Recognizing U+FF1F is
 * the cheapest fix for the ASCII-only nit without expanding that scope.
 */
const QUESTION_MARK_RE = new RegExp(`[?${FULL_WIDTH_QUESTION_MARK}]`);

/**
 * A prompt counts as a "substantive question" when it is non-empty, contains
 * at least one question mark (`QUESTION_MARK_RE`), and clears
 * {@link QUESTION_MIN_WORDS}. Deliberately simple (no NLP, no LLM — same
 * calibration-first posture as `DEPTH_REQUEST_PATTERNS`): the ask#6891 FP
 * shapes were both plain interrogatives ("Is this a known, reported Bun
 * bug...?", a three-question Telegram reply), not edge cases needing finer
 * classification.
 */
export function detectSubstantiveQuestion(text: string): QuestionAnswerResult {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { matched: false };
  if (!QUESTION_MARK_RE.test(trimmed)) return { matched: false };
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  if (wordCount < QUESTION_MIN_WORDS) return { matched: false };
  return { matched: true };
}

// ---------------------------------------------------------------------------
// mt#3972 — lookback widened past non-principal turn openers
// ---------------------------------------------------------------------------

/**
 * Prefixes that mark an otherwise-"real" user-role transcript line
 * (`isRealUserPrompt` in transcript.ts returns true — it carries text, not a
 * `tool_result`) as harness-injected content the PRINCIPAL did not type,
 * rather than an actual operator prompt.
 *
 * Mirrors (in hand-rolled, prefix-only form) the tag inventory in
 * `packages/shared/src/harness-markup.ts` — NOT imported, because
 * `.minsky/hooks/` is dependency-free by SPEC.md invariant (no imports from
 * `src/` or `packages/`), so this list is deliberately duplicated rather
 * than shared:
 *
 *   - `<task-notification` — background-task completion notices (mt#3396):
 *     the harness emits one of these as a WHOLE `user` turn when a
 *     background task finishes. Confirmed against the live 2026-08-11
 *     calibration incident's own transcript (session `25a27bdb`): the turn
 *     opener immediately before both the 17:21:47Z and 19:16:53Z fires was
 *     exactly a `<task-notification>` block with no other content.
 *   - `<system-reminder` — harness reminder blocks. Every Minsky hook that
 *     injects `additionalContext` wraps it in this tag (memory-search.ts,
 *     skill-staleness-detector.ts, substrate-bypass-detector.ts, ...), so a
 *     hook's injected nudge or continuation — the spec's "hook-continuation
 *     message" case — is delivered the same way and is caught by the same
 *     check.
 *   - `[SYSTEM NOTIFICATION` — the plain-text preamble the current harness
 *     wire format prepends ahead of a `<task-notification>` block (observed
 *     directly in this file's own implementation session).
 *
 * **Reconciled against the full inventory (mt#4109).** The three tags above
 * were the whole list until 2026-08-25, and the nine added alongside them are
 * every remaining member of `HARNESS_MARKUP_TAGS` — the command-wrapper group,
 * the local-command group, and the bash-mode group. The omission was drift,
 * not judgment: measured across 2,914 turns, 343 were opened by one of the
 * MISSING tags, and the three most common (`<local-command-stdout`,
 * `<command-name`, `<bash-stdout`) account for all 16 harness-anchored records
 * in the calibration log. Sync this list when `harness-markup.ts` gains a tag;
 * `wall-of-text-detector.test.ts` pins the current set so a silent drop fails.
 *
 * Two DELIBERATE divergences from the inventory, both load-bearing:
 *
 *   - `[SYSTEM NOTIFICATION` is here and NOT in the inventory — it is a
 *     plain-text preamble, not a tag, so it has no place in a tag list.
 *   - `local-command-stderr` is in NEITHER, and must stay out.
 *     `harness-markup.ts` says so in its own words: "A `local-command-stderr`
 *     tag does NOT exist in the corpus; do not add one on symmetry grounds
 *     without observing it first." An earlier revision of mt#4109's SC1 asked
 *     for exactly that; the ask was withdrawn on reading the inventory.
 *
 * **`<bash-input` is here for a different reason than its neighbours, and the
 * difference matters if you ever re-check this list.** Every other entry is
 * content the principal did not author. `<bash-input` carries the operator's
 * OWN typed command (`harness-markup.ts`: "`bash-input` is role `user` and
 * carries the operator's typed command") — so it is principal-authored, and it
 * is skipped anyway because it is not a PROMPT. Running a shell command does
 * not supersede the question the principal asked two turns earlier, and it
 * never requests depth or asks anything. The inventory answers "is this
 * operator prose, for display?"; this list answers "did the principal solicit
 * this length?" — `<bash-input` is the one tag where those diverge.
 *
 * Checked as a PREFIX of the trimmed text, matching how these tags open a
 * block when they constitute the whole turn — the only shape
 * `isRealUserPrompt` lets through as "real" in the first place.
 */
const NON_PRINCIPAL_OPENER_PREFIXES: readonly string[] = [
  // COMMAND_WRAPPER_TAGS — a slash-command or skill invocation echo.
  "<command-name",
  "<command-message",
  "<command-args",
  "<skill-format",
  // LOCAL_COMMAND_TAGS — a local command's captured output, plus the
  // model-directed caveat the harness attaches to it.
  "<local-command-stdout",
  "<local-command-caveat",
  // BASH_MODE_TAGS — what the harness records for a `!`-prefixed command.
  "<bash-input",
  "<bash-stdout",
  "<bash-stderr",
  // SYSTEM_REMINDER_TAGS / TASK_NOTIFICATION_TAGS.
  "<system-reminder",
  "<task-notification",
  // NOT in the inventory, deliberately — see the doc comment above.
  "[SYSTEM NOTIFICATION",
];

/** True iff `text` opens with one of {@link NON_PRINCIPAL_OPENER_PREFIXES}. */
export function isNonPrincipalTurnOpener(text: string): boolean {
  const trimmed = text.trim();
  return NON_PRINCIPAL_OPENER_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/**
 * How many REAL user-prompt slots (at or before the opening prompt of the
 * measured turn, the same population {@link recentUserPromptTexts} draws
 * from) {@link findRecentPrincipalPromptIndex} scans backward through to find
 * the most recent PRINCIPAL one.
 *
 * **Explicit and bounded, per the spec's SC1 — this is the guard against
 * reopening the FP risk that motivated the original single-prompt anchor.**
 * An unbounded lookback would excuse ANY long report in a question-heavy
 * session merely because a question appears SOMEWHERE earlier in the
 * transcript, regardless of whether it has anything to do with the report
 * being measured — exactly the risk `resolveQuestionAnswerCheck`'s original
 * mt#3718 doc comment cited as the reason to anchor narrowly in the first
 * place. Bounding by REAL-PROMPT COUNT (not injected-turn count) keeps the
 * window's actual reach small in the common case — reaching several
 * non-principal openers back costs only ONE unit of "real" window, since a
 * `<task-notification>`/`<system-reminder>` turn's own opener is itself one
 * of the counted slots — while still covering the shape this task exists to
 * fix: the live 2026-08-11 incident (session `25a27bdb`) shows bursts of
 * several consecutive `<task-notification>` openers (parallel background
 * subagents finishing near-simultaneously) between the principal's real
 * question and the report answering it.
 *
 * **This is a SCAN budget, not a lookback** — the name predates the
 * distinction and is kept for contract stability. It is larger than
 * {@link DEPTH_REQUEST_LOOKBACK_TURNS}'s 3 because that one is a SEMANTIC
 * window over principal prompts, while this counts real slots stepped over.
 * This gate looks for exactly ONE principal prompt and stops at the first it
 * finds, so raising this can NEVER make it reach an older prompt than the most
 * recent principal one — it only makes it more likely to find that prompt
 * through intervening harness turns. There is therefore no over-suppression
 * risk on this axis, which is why it is sized generously.
 *
 * **Raised 5 → 15 by measurement (mt#4109, PR #3329 R1).** The reviewer caught
 * that the depth gate got a scan budget while its sibling kept the conflated
 * one, and the sibling's population is the larger of the two. Measured over
 * 2,926 turns with the widened prefix list in place: **395 anchors resolved to
 * `undefined` — the 5 slots held nothing but harness markup** — and the gate
 * failed closed on every one. Rescued anchors by budget: 5 → 0, 8 → 165,
 * 10 → 207, **15 → 248**, 25 → 258; newly question-suppressed turns: 0 / 54 /
 * 73 / **98** / 108. Set to 15 to match {@link DEPTH_REQUEST_SCAN_LIMIT}, so
 * both gates tolerate the same amount of harness noise and there is one number
 * to reason about rather than two.
 *
 * Retains the precedent of this file's OWN sibling
 * `RETRO_INVOCATION_LOOKBACK_TURNS` (retrospective-trigger-scanner.ts) for
 * "a bounded recent-turns window is on the order of a handful, not a
 * multi-turn conversation stretch" in the sense that matters: the PRINCIPAL
 * reach is still one prompt.
 *
 * **Correction (mt#4109).** This comment used to end "...that
 * `DEPTH_REQUEST_LOOKBACK_TURNS` never has to (every slot it counts is
 * already principal-authored)", and `docs/architecture/hooks/` repeated it.
 * That parenthetical was FALSE, and stated the situation backwards: this gate
 * is the one that SKIPS injected turns (via
 * {@link findRecentPrincipalPromptIndex}); the depth gate filtered nothing at
 * all, so its every slot could be — and 24.5% of the time entirely was —
 * harness markup. The claim was a load-bearing assertion about a SIBLING code
 * path, made in a comment about this one, where no test could reach it; it is
 * why six calibration windows read the depth gate's misses as a vocabulary
 * problem and never checked its input. The depth gate now has its own scan
 * budget ({@link DEPTH_REQUEST_SCAN_LIMIT}), so the two constants are
 * genuinely parallel and this sentence is true as rewritten.
 */
export const QUESTION_ANSWER_LOOKBACK_TURNS = 15;

/**
 * Index of the most recent PRINCIPAL real user prompt at or before
 * `throughIndex`, scanning back at most `lookback` real-prompt slots (the
 * same list {@link recentUserPromptTexts} draws from) and skipping any
 * {@link isNonPrincipalTurnOpener} hit. Returns `undefined` — fail CLOSED,
 * i.e. the caller must treat the fire as unsuppressed — when no principal
 * prompt is found within the bounded window, mirroring
 * {@link findOpeningPromptIndex}'s and {@link resolveDepthCheck}'s posture.
 */
export function findRecentPrincipalPromptIndex(
  lines: TranscriptLine[],
  throughIndex: number,
  lookback: number = QUESTION_ANSWER_LOOKBACK_TURNS
): number | undefined {
  const promptIndices = findRealPromptIndices(lines).filter((i) => i <= throughIndex);
  const recent = promptIndices.slice(-lookback);
  for (let i = recent.length - 1; i >= 0; i--) {
    const idx = recent[i] as number;
    const line = lines[idx];
    if (!line) continue;
    if (!isNonPrincipalTurnOpener(extractUserPromptText(line))) return idx;
  }
  return undefined;
}

/**
 * mt#3718's original anchor was the single OPENING prompt of the measured
 * turn ONLY (via {@link findOpeningPromptIndex}) — deliberately narrower than
 * {@link resolveDepthCheck}'s multi-turn `DEPTH_REQUEST_LOOKBACK_TURNS`
 * lookback: the ask#6891 disposition's shape was "the turn directly answers
 * the question that opened it," not "a question was asked at some point in
 * the recent conversation."
 *
 * mt#3972 widens that anchor ONE step: the opening prompt is not always
 * PRINCIPAL-authored. A `<task-notification>` (background-task completion
 * notice, mt#3396) or a `<system-reminder>` block (a hook's injected
 * nudge/continuation, e.g. memory-search.ts) is a "real" user prompt for
 * TURN-BOUNDARY purposes (`isRealUserPrompt` in transcript.ts correctly
 * counts it — it carries text, not a `tool_result`) but not for "who asked
 * the question this report is answering." {@link isNonPrincipalTurnOpener} names exactly
 * these harness-injected shapes; {@link findRecentPrincipalPromptIndex} skips
 * past them to the most recent PRINCIPAL prompt, bounded by
 * {@link QUESTION_ANSWER_LOOKBACK_TURNS} so this does not regress into the
 * unbounded-lookback FP risk the narrow anchor above was built to avoid — a
 * question found past another REAL PRINCIPAL turn (not injected content)
 * still does not suppress, only non-principal openers are skipped.
 *
 * Fails CLOSED (treats the fire as unsuppressed) when no opening-prompt
 * index can be resolved, OR when no principal prompt is found within the
 * bounded window, matching `resolveDepthCheck`'s fail-closed posture.
 */
export function resolveQuestionAnswerCheck(lines: TranscriptLine[]): QuestionAnswerResult {
  const openingPromptIdx = findOpeningPromptIndex(lines);
  if (openingPromptIdx === undefined) return { matched: false };
  const principalPromptIdx = findRecentPrincipalPromptIndex(lines, openingPromptIdx);
  if (principalPromptIdx === undefined) return { matched: false };
  const line = lines[principalPromptIdx];
  if (!line) return { matched: false };
  const promptText = extractUserPromptText(line);
  return { ...detectSubstantiveQuestion(promptText), promptText };
}

// ---------------------------------------------------------------------------
// mt#3028 fix (1) — scope turn extraction to the PARENT transcript alone
//
// RETIRED by mt#3293. This file's `resolveTurnLines` was the original fix: it
// re-parsed the parent candidate alone whenever `ctx.transcriptLines` carried more
// than one transcript, so a subagent's own final report could never be measured as
// this conversation's turn-end report. mt#3003 generalized it into
// `transcript.ts`'s `resolveParentTranscriptLines`; mt#3293 hoisted that call into
// the dispatcher, so `ctx.transcriptLines` now arrives parent-only for every guard.
// Calling a resolver here would re-read and re-parse the parent transcript to
// produce the array already in hand. The guarantee is unchanged — it just lives at
// the seam that owns it, and is covered by `dispatcher.test.ts`.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// mt#3028 fix (2) — dedupe: an unchanged report logs at most once per session
// ---------------------------------------------------------------------------

/**
 * Stable content hash for dedupe keying — not a security digest. Truncated
 * to 16 hex chars (64 bits): dedupe only ever compares hashes WITHIN one
 * session's own recent history (see `MAX_DEDUPE_READ_BYTES` below, which
 * bounds that history to a few hundred records at most), so the collision
 * space is tiny relative to a 64-bit digest — an accidental collision here
 * would require two DIFFERENT reports for the same session, within the same
 * bounded window, sharing a hash purely by chance (PR #2165 R1 non-blocking).
 */
export const hashText = hashJudgedText;

/**
 * Bounds how much of the calibration log the dedupe check reads, regardless
 * of how large the file grows over time (PR #2165 R1 BLOCKING #2 — the log
 * has no rotation, so an unbounded read would grow with it). Re-exported
 * from the shared `transcript.ts` default (mt#3003) under this file's
 * existing name, for callers/tests that reference it here.
 */
export const MAX_DEDUPE_READ_BYTES = DEFAULT_MAX_DEDUPE_READ_BYTES;

/**
 * True iff `sessionId` has a calibration record in `logText` (the raw JSONL
 * file contents, or a bounded TAIL of it — see `readCalibrationLogText`)
 * carrying exactly `hash` under the `textHash` field. Scans EVERY record for
 * this session, not just the most recent one (PR #2165 R1 BLOCKING #1 — a
 * prior version compared only against the last record, so an A -> B -> A
 * sequence re-logged the second A even though it was a repeat within the
 * same short window). Delegates to the shared `transcript.ts`
 * `sessionHasLoggedKey` (mt#3003), pinning the key field to `"textHash"` so
 * this file's existing callers/tests keep their two-arg-plus-hash call
 * shape.
 */
export function sessionHasLoggedHash(
  logText: string | undefined,
  sessionId: string | undefined,
  hash: string
): boolean {
  return sessionHasLoggedKey(logText, sessionId, "textHash", hash);
}

/**
 * mt#3112 (PR #2228 R1 BLOCKING) — dedupe check extended to ALSO require the
 * suppression dimension to match, not just `textHash`. Plain `textHash`-only
 * matching (the function above) treats two occurrences of BYTE-IDENTICAL
 * report text as "the same turn re-measured" and skips logging the second —
 * correct for the mt#3028 case this was built for (the SAME turn observed
 * twice, e.g. via re-parse/contamination, where the recent-user-prompt
 * window is necessarily identical too). It is WRONG for a report that
 * coincidentally repeats verbatim from a genuinely DIFFERENT turn with a
 * DIFFERENT depth-request context — that record would silently vanish,
 * along with the very `suppressedByDepthRequest` variance this override
 * exists to make reviewable. Requiring both `textHash` AND
 * `suppressedByDepthRequest` to match before treating a record as "already
 * logged" fixes this: a coincidental text repeat under a NEW suppression
 * state is no longer swallowed.
 *
 * A record predating mt#3112 (no `suppressedByDepthRequest` field — every
 * fire before this task was, by construction, never suppressed) is treated
 * as `suppressed: false` for this comparison, matching its actual observed
 * behavior; this keeps mt#3028/PR #2165's original dedupe tests
 * (hand-built log fixtures with a bare `textHash` field) passing unchanged.
 *
 * **mt#3718 R1 fix (PR #2651 reviewer round 1) — reason-SET-aware, not just
 * suppressed-or-not.** The mt#3718 initial cut collapsed both suppression
 * gates (depth-request override, question-answer override) into a single
 * `suppressed: boolean` before comparing — so a record suppressed by the
 * depth-request gate and a LATER record for the same text suppressed by the
 * DIFFERENT question-answer gate compared equal (`true === true`) and the
 * second was wrongly dropped as an unchanged duplicate, losing the very
 * per-gate visibility `suppressionReasons` exists to provide. Before mt#3718
 * there was only one gate, so this case could not occur; adding a second
 * gate made the boolean lossy. The comparison now takes the full
 * `suppressionReasons` SET (order-independent) via
 * {@link recordSuppressionReasons} / {@link sameSuppressionReasons} below,
 * which prefers the shared `suppressionReasons` array (mt#3207) when present
 * and falls back to the legacy `suppressedByDepthRequest` boolean — implying
 * exactly `[SUPPRESSION_DEPTH_REQUEST]`, since that was the only gate that
 * existed — for pre-mt#3207 records.
 */
export function sessionHasLoggedTextAndSuppression(
  logText: string | undefined,
  sessionId: string | undefined,
  textHash: string,
  suppressionReasons: readonly string[]
): boolean {
  if (!logText || !sessionId) return false;
  for (const raw of logText.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (rec["session_id"] !== sessionId || rec["textHash"] !== textHash) continue;
    if (sameSuppressionReasons(recordSuppressionReasons(rec), suppressionReasons)) return true;
  }
  return false;
}

/**
 * mt#3718 R1: per-record suppression REASON SET, generalized across every
 * suppression gate. Prefers the shared `suppressionReasons` array (mt#3207)
 * — present on every record written by this detector since that task — and
 * falls back to the legacy `suppressedByDepthRequest` boolean only for
 * records written before mt#3207 introduced the shared field (implying
 * exactly `[SUPPRESSION_DEPTH_REQUEST]`, the only gate that existed then).
 */
function recordSuppressionReasons(rec: Record<string, unknown>): string[] {
  const reasons = rec["suppressionReasons"];
  if (Array.isArray(reasons)) {
    return reasons.filter((r): r is string => typeof r === "string");
  }
  return rec["suppressedByDepthRequest"] === true ? [SUPPRESSION_DEPTH_REQUEST] : [];
}

/**
 * Order-independent equality of two suppression-reason sets. Order
 * independence matters because a legacy-fallback set and a freshly-computed
 * set are each constructed by different code paths that need not agree on
 * ordering, even though `buildSuppressionReasons` happens to be consistent.
 */
function sameSuppressionReasons(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((v, i) => v === sortedB[i]);
}

/**
 * Real on-disk read of (at most) the last `MAX_DEDUPE_READ_BYTES` of the
 * calibration log, resolved against the repo root (never throws). Bounded
 * per-invocation cost regardless of total log size (PR #2165 R1 BLOCKING #2).
 * Exported (rather than module-private) so the bounded-tail behavior itself
 * has direct test coverage against a real temp file, not just the pure
 * `sessionHasLoggedHash` string-parsing logic downstream of it. Delegates to
 * the shared `transcript.ts` `readLogTailText` (mt#3003) for the actual
 * bounded-read implementation.
 */
export function readCalibrationLogText(cwd: string): string | undefined {
  // mt#4752: resolve through the same helper the WRITER uses. Reader and writer
  // previously derived the path independently, so a change to one could silently
  // stop the dedupe read from finding what the writer had just appended.
  //
  // BEHAVIOUR CHANGE, deliberate and shared with every writer migrated in this
  // change: the old `findRepoRoot(cwd)` is now the LOWEST tier
  // (`projectDir ?? CLAUDE_PROJECT_DIR ?? fallbackCwd ?? process.cwd()`), so
  // `CLAUDE_PROJECT_DIR` outranks the raw cwd where it did not before. Reader
  // and writer move together, which is what keeps the dedupe correct — the
  // hazard would be migrating one and not the other.
  const logPath = calibrationLogPath(CALIBRATION_LOG_NAME, { fallbackCwd: cwd });
  return readLogTailText(logPath, MAX_DEDUPE_READ_BYTES);
}

// ---------------------------------------------------------------------------
// Calibration logging (standalone CLI path only — dispatcher path uses D4
// `logCalibrationRecord` via the registry's `calibrationLog` wiring)
// ---------------------------------------------------------------------------

function appendCalibrationRecord(cwd: string, record: Record<string, unknown>): void {
  // mt#4752: the shared helper derives the path from the stream NAME, so the
  // filename cannot drift from the convention the .gitignore globs encode.
  // `cwd` is the guard's raw input cwd — a FALLBACK, never an authoritative
  // root (see `calibrationLogPath`'s docblock for why the two ranks differ).
  logCalibrationRecord(CALIBRATION_LOG_NAME, record, { fallbackCwd: cwd });
}

/**
 * Canonical suppression-REASON-SET construction — the single source of
 * truth for both the calibration record's `suppressionReasons` field AND
 * the dedupe key `run()`/`main()` pass to `sessionHasLoggedTextAndSuppression`
 * (mt#3718 R1 fix, PR #2651). Before this fix the two call sites separately
 * derived a COLLAPSED boolean (`depthCheck.matched || questionCheck.matched`)
 * for the dedupe key, discarding which gate(s) actually fired; two records
 * with the same `textHash` but suppressed by DIFFERENT gates (depth-request
 * on one turn, question-answer on a later turn) then compared equal on that
 * boolean and the later record was wrongly dropped as a duplicate, losing
 * per-gate calibration visibility. Routing both the record and the dedupe
 * key through this one function makes that class of drift structurally
 * impossible: there is exactly one place that decides what "the reasons"
 * are for a given (depthCheck, questionCheck) pair.
 */
function buildSuppressionReasons(
  suppressedByDepthRequest: boolean,
  suppressedByQuestionAnswer: boolean
): string[] {
  // A fire can only ever be suppressed by one of these gates in practice
  // today (question-answer only applies to the pure over-budget trigger,
  // where the depth-request lookback could independently also match), so
  // this stays a plain concatenation rather than a mutually-exclusive
  // branch — both reasons are recorded if both ever fire together.
  return [
    ...(suppressedByDepthRequest ? [SUPPRESSION_DEPTH_REQUEST] : []),
    ...(suppressedByQuestionAnswer ? [SUPPRESSION_QUESTION_ANSWER] : []),
  ];
}

function buildCalibrationRecord(
  input: ClaudeHookInput,
  m: WallOfTextMeasurement,
  textHash: string,
  suppressedByDepthRequest: boolean,
  questionCheck: QuestionAnswerResult
): Record<string, unknown> {
  const suppressedByQuestionAnswer = questionCheck.matched;
  // mt#4048: the prompt the override judged. Three states, kept distinct
  // because collapsing them is what made this unmeasurable:
  //   captured   — a prompt was resolved; its text is on the record
  //   unresolved — the check ran and found no principal prompt
  //   not-checked— the check never ran (it only guards the over-budget leg)
  const promptResolved = questionCheck.promptText !== undefined;
  const precedingPromptStatus =
    measurementIsOverBudget(m) === false
      ? "not-checked"
      : promptResolved
        ? "captured"
        : "unresolved";
  return {
    timestamp: new Date().toISOString(),
    session_id: input.session_id,
    wordCount: m.wordCount,
    lineCount: m.lineCount,
    // mt#4531: the whole-turn measurements. `wordCount` above stays the FINAL
    // block so every record ever written keeps meaning the same thing; these
    // three are additive, and records predating this change simply lack them
    // (the sweep treats new fields as optional, as it did for `excerpt`).
    // `totalWords` is recorded but NOT triggered on — see its field doc for the
    // heartbeat-shape measurement that disqualified it as a trigger.
    largestBlockWords: m.largestBlockWords,
    // mt#4637: the TEXT of the block `largestBlockWords` counted. Without it
    // the number is unfalsifiable from the record — every other text field
    // describes the FINAL block, so a reviewer reading a 36-word `excerpt`
    // beside `trigger: over-budget` sees an apparent contradiction rather than
    // a correct fire on a block the record does not carry.
    largestBlockExcerpt: m.largestBlockExcerpt,
    largestBlockIndex: m.largestBlockIndex,
    totalWords: m.totalWords,
    blockCount: m.blockCount,
    trigger: m.trigger,
    leadLabelHits: m.leadLabelHits,
    deeplinkCount: m.deeplinkCount,
    namedRefCount: m.namedRefCount,
    // mt#3576: the measured lead, capped. `wordCount` settles the over-budget
    // leg by itself, but nothing in the record settled the lead-labels leg —
    // `leadLabelHits` names the pattern, never the text — and nothing let a
    // reviewer spot a measurement taken against the wrong transcript. The 186
    // records written before this change carry no `excerpt`; the sweep treats
    // it as optional so they keep parsing.
    excerpt: m.excerpt,
    // mt#3028: dedupe key (fix (2)) — any prior record for this session_id
    // (within the bounded lookback) carrying the same hash means an
    // unchanged report is being re-measured, not a genuinely new turn.
    textHash,
    // mt#3112: true when a recent user prompt matched DEPTH_REQUEST_PATTERNS
    // — additionalContext was withheld for this fire even though it matched,
    // so this field is what lets a future calibration pass measure the
    // override's OWN accuracy (recorded on every fire, live or suppressed).
    suppressedByDepthRequest,
    // mt#3718: true when the opening prompt of the measured turn read as a
    // substantive question (see `resolveQuestionAnswerCheck`) — mirrors
    // `suppressedByDepthRequest`'s role for the SECOND suppression gate, so
    // the override's own accuracy is separately reviewable from the first.
    suppressedByQuestionAnswer,
    // mt#3207: the SHARED suppression contract (ADR-028 §D4, generalized by
    // mt#3197). The two detector-specific booleans above are detail that
    // `isSuppressedRecord` cannot see; this field is what the sweep reads
    // to keep a suppressed fire out of the injected count. Empty (not absent)
    // when the fire was injected — absent means "does not record the outcome".
    // mt#3718 R1: built via `buildSuppressionReasons` — the same function
    // `run()`/`main()` call to derive the dedupe key, so the two can never
    // drift apart (see that function's doc comment).
    suppressionReasons: buildSuppressionReasons(
      suppressedByDepthRequest,
      suppressedByQuestionAnswer
    ),
    // mt#4048: the preceding principal prompt, so the question-answer
    // override's misses are measurable instead of inferred (mt#4031). ELIDED
    // per `judged-input-capture.ts` — "Capture from that copy, never from the
    // raw turn text" — which means it is NOT byte-identical to what
    // `detectSubstantiveQuestion` judged; that mismatch is accepted here
    // because the alternative is storing raw operator input. See the task's
    // planning audit.
    precedingPromptStatus,
    ...(questionCheck.promptText !== undefined
      ? { precedingPrompt: captureArtifact(elideBlocksAndQuotes(questionCheck.promptText)) }
      : {}),
  };
}

/** Whether the question-answer override was even consulted for this fire. */
function measurementIsOverBudget(m: WallOfTextMeasurement): boolean {
  return m.trigger === "over-budget";
}

// ---------------------------------------------------------------------------
// Dispatcher-compatible pure function (ADR-028 D1/D2)
// ---------------------------------------------------------------------------

/** Injectable overrides for `run()` — tests substitute in-memory fakes for both real-IO seams (`custom/no-real-fs-in-tests`). */
export interface RunDeps {
  /** Defaults to the real `readCalibrationLogText`. Used by the dedupe check. */
  readCalibrationLogTextFn?: (cwd: string) => string | undefined;
}

/**
 * Guard-dispatcher entry point. Consumes `ctx.transcriptLines` (D6) directly:
 * as of mt#3293 the dispatcher resolves that field to the PARENT transcript
 * alone, so a dispatched subagent's own final report is never measured as this
 * session's turn-end report — the guarantee this file's `resolveTurnLines`
 * (mt#3028 fix (1)) used to provide for itself. Before logging, checks the dedupe hash
 * (mt#3028 fix (2)) so an unchanged report already logged for this session
 * is not re-logged. The `calibration` field is always returned on a match
 * (forwarded to `logCalibrationRecord` per this guard's
 * `calibrationLog: "wall-of-text"` registration); `additionalContext` (LIVE
 * since mt#3112) is ALSO returned, UNLESS the depth-request override
 * (mt#3112 — `detectDepthRequest` over the recent real user prompts) found
 * the principal recently asked for exactly this depth, in which case the
 * fire still logs (with `suppressedByDepthRequest: true`) but injects
 * nothing.
 */
export function run(
  input: ClaudeHookInput,
  ctx: DispatchContext,
  deps: RunDeps = {}
): GuardOutcome | null {
  const overrideVal = process.env[OVERRIDE_ENV_VAR];
  const isOverride = isTruthyEnvValue(overrideVal);
  if (isOverride) {
    return {
      auditLines: [
        `[wall-of-text-detector] OVERRIDE: ack=${overrideVal} session=${input.session_id ?? "unknown"} ts=${new Date().toISOString()}\n`,
      ],
    };
  }

  if (!input.transcript_path) return null;
  const readCalibrationLogTextFn = deps.readCalibrationLogTextFn ?? readCalibrationLogText;

  // `ctx.transcriptLines` is PARENT-ONLY by construction as of mt#3293 — the dispatcher
  // resolves it through `resolveParentTranscriptLines` for every guard, so `resolveTurnLines`
  // (this file's mt#3028 fix, hoisted to the shared helper by mt#3003) would now re-read and
  // re-parse the parent transcript to arrive at the array already in hand.
  const lines = ctx.transcriptLines;
  if (lines.length === 0) return null;

  let turnLines: TranscriptLine[];
  try {
    turnLines = extractLastAssistantTurn(lines, ctx.recordedAnchor);
  } catch {
    return null;
  }
  if (turnLines.length === 0) return null;

  let measurement: WallOfTextMeasurement;
  let finalText: string;
  try {
    finalText = resolveFinalAssistantText(turnLines, ctx.recordedAnchor);
    if (finalText.length === 0) return null;
    // mt#4531: measure the whole turn's prose, not only the final block.
    measurement = measureWallOfText(collectTurnProse(turnLines, finalText));
  } catch (err) {
    process.stderr.write(
      `[wall-of-text-detector] Measurement error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    return null;
  }

  if (!measurement.matched) return null;

  // mt#3112: depth-request override-awareness, computed BEFORE the dedupe
  // check (PR #2228 R1 BLOCKING) — the dedupe key below needs the
  // suppression verdict to key on, so it must be known first.
  // `resolveDepthCheck` fails CLOSED (treats the fire as unsuppressed) when
  // fewer than 2 real prompts anchor the measured turn.
  const depthCheck = resolveDepthCheck(lines);
  // mt#3718: the question-answer override only ever excuses the pure
  // OVER-BUDGET leg — label-leading is never excused by a preceding
  // question (spec SC3). Computed here, also before the dedupe check, for
  // the same reason as `depthCheck`.
  const questionCheck =
    measurement.trigger === "over-budget" ? resolveQuestionAnswerCheck(lines) : { matched: false };
  const suppressed = depthCheck.matched || questionCheck.matched;
  // mt#3718 R1 fix: the dedupe key is the full REASON SET, not the collapsed
  // `suppressed` boolean above (which is still used for the injection gate
  // below, where "was this suppressed at all" is the only question) — see
  // `buildSuppressionReasons`'s doc comment for why the collapsed boolean
  // was wrong here specifically.
  const suppressionReasons = buildSuppressionReasons(depthCheck.matched, questionCheck.matched);

  const textHash = hashText(finalText);
  if (
    sessionHasLoggedTextAndSuppression(
      readCalibrationLogTextFn(input.cwd),
      input.session_id,
      textHash,
      suppressionReasons
    )
  ) {
    // mt#3028 fix (2), extended by mt#3112 and mt#3718: a record for this
    // session already carries this exact measured text AND the same
    // suppression reason SET (within the bounded lookback window) — an
    // unchanged report already logged; skip re-logging. A textHash match
    // with a DIFFERENT reason set is treated as new — see
    // `sessionHasLoggedTextAndSuppression`'s doc comment.
    return null;
  }

  const outcome: GuardOutcome = {
    calibration: buildCalibrationRecord(
      input,
      measurement,
      textHash,
      depthCheck.matched,
      questionCheck
    ),
  };

  if (INJECTION_ENABLED && !suppressed) {
    outcome.additionalContext = buildInjectionReminder(measurement);
  }

  return outcome;
}

/**
 * The injected reminder (mt#4531 SC2).
 *
 * **It must name what was actually MEASURED.** The pre-mt#4531 text said "the
 * prior turn's final report ran N words" — true of the final block, and
 * satisfiable by shrinking the tail alone. In the R7 incident that is exactly
 * what happened: a 346-word fire landed in the next turn's context, the next
 * turn's final block came back at 110 words, and total turn prose rose from 655
 * to 854. The reminder was COMPLIED WITH while the harm grew. A reminder that
 * names a quantity the agent can reduce without reducing what the principal
 * reads is not a weak reminder, it is the wrong one.
 *
 * So when the wall is NOT the final block, say where it is and how big it was.
 */
function buildInjectionReminder(m: WallOfTextMeasurement): string {
  // Kept tight on purpose: this guard's declared `denialMessageSizeChars` is
  // 400 (registry.ts), and a detector whose whole subject is output volume is
  // the last one that should answer a breach by raising its own ceiling.
  const wallIsElsewhere = m.largestBlockWords > m.wordCount;
  const sizing = wallIsElsewhere
    ? `The prior turn ran ${m.totalWords} words across ${m.blockCount} messages — largest ` +
      `${m.largestBlockWords}, closing ${m.wordCount}. The budget covers the whole turn, so ` +
      `trimming only the last message does not meet it.`
    : `The prior turn's final report ran ${m.wordCount} words.`;

  return [
    "[wall-of-text-detector] Turn shape violation (mt#2870, mt#4531).",
    "",
    sizing,
    ...(m.leadLabelHits.length > 0
      ? ["", `Its lead also carried skill-internal labels (${m.leadLabelHits.join(", ")}).`]
      : []),
    "",
    // A POINTER, not a restatement. `communication-contract.mdc` is
    // always-loaded, so quoting its three parts back cost ~125 chars to tell
    // the reader something already in their context — which is the
    // "re-narrating the substrate" anti-pattern the contract itself names,
    // committed by the detector that enforces it. The chars bought the SIZING
    // sentence instead, which is the part the reader does not already have.
    "Contract: communication-contract.mdc §The Tier-1 turn-report contract.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Standalone CLI entrypoint
// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
  const capInfo = readHostCap("wall-of-text-detector.ts", undefined, {
    events: ["UserPromptSubmit"],
  });
  if (capInfo.warning) {
    process.stderr.write(`[wall-of-text-detector] ${capInfo.warning}\n`);
  }
  const budgets = deriveBudgets(capInfo.hostCapSec);
  const overallDeadline = Date.now() + budgets.overallBudgetMs;

  const overrideVal = process.env[OVERRIDE_ENV_VAR];
  const isOverride = isTruthyEnvValue(overrideVal);

  let input: ClaudeHookInput;
  try {
    input = await readInput<ClaudeHookInput>();
  } catch {
    process.exit(0);
  }

  if (isOverride) {
    const ts = new Date().toISOString();
    process.stdout.write(
      `[wall-of-text-detector] OVERRIDE: ack=${overrideVal} session=${input.session_id ?? "unknown"} ts=${ts}\n`
    );
    process.exit(0);
  }

  const transcriptPath = input.transcript_path;
  if (!transcriptPath) {
    process.exit(0);
  }

  if (Date.now() >= overallDeadline) {
    process.stderr.write(
      `[wall-of-text-detector] budget exhausted before transcript read — skipping\n`
    );
    process.exit(0);
  }

  // PR #2175 R1 (class-not-instance): mirrors run()'s (resolveTurnLines's)
  // cross-transcript-contamination guard — the standalone CLI path had the
  // identical pre-existing gap the reviewer flagged for silent-stretch's
  // main(); fixing it here too keeps both detectors' CLI/dispatcher paths
  // consistent instead of leaving one asymmetrically patched.
  const lines = resolveParentTranscriptLinesForPath(transcriptPath, input.agent_id);
  if (lines.length === 0) {
    process.exit(0);
  }

  let turnLines: TranscriptLine[];
  try {
    turnLines = extractLastAssistantTurn(lines);
  } catch {
    process.exit(0);
  }

  if (turnLines.length === 0) {
    process.exit(0);
  }

  let measurement: WallOfTextMeasurement;
  let finalText = "";
  try {
    finalText = extractFinalAssistantText(turnLines);
    if (finalText.length === 0) {
      process.exit(0);
    }
    // mt#4531: same whole-turn measurement as run(). Kept in lockstep
    // deliberately — the CLI and dispatcher paths diverging is the
    // asymmetry PR #2175 R1 flagged on the transcript-resolution half.
    measurement = measureWallOfText(collectTurnProse(turnLines, finalText));
  } catch (err) {
    console.error(`[wall-of-text-detector] Measurement error: ${getLoggableErrorSummary(err)}`);
    process.exit(0);
  }

  if (!measurement.matched) {
    process.exit(0);
  }

  // mt#3112: depth-request override-awareness (see run()'s equivalent check).
  // Computed BEFORE the dedupe check — the dedupe key needs the suppression
  // verdict to key on (PR #2228 R1 BLOCKING).
  const depthCheck = resolveDepthCheck(lines);
  // mt#3718: the question-answer override only ever excuses the pure
  // OVER-BUDGET leg (see run()'s equivalent check).
  const questionCheck =
    measurement.trigger === "over-budget" ? resolveQuestionAnswerCheck(lines) : { matched: false };
  const suppressed = depthCheck.matched || questionCheck.matched;
  // mt#3718 R1 fix: dedupe key is the full reason SET (see run()'s
  // equivalent — `buildSuppressionReasons`'s doc comment explains why the
  // collapsed `suppressed` boolean above is wrong for this comparison).
  const suppressionReasons = buildSuppressionReasons(depthCheck.matched, questionCheck.matched);

  const textHash = hashText(finalText);
  if (Date.now() < overallDeadline) {
    // mt#3028 fix (2), extended by mt#3112 and mt#3718: skip re-logging an
    // unchanged report + suppression reason set already recorded for this
    // session (see the header comment + run()'s equivalent check).
    const alreadyLogged = sessionHasLoggedTextAndSuppression(
      readCalibrationLogText(input.cwd),
      input.session_id,
      textHash,
      suppressionReasons
    );
    if (!alreadyLogged) {
      appendCalibrationRecord(
        input.cwd,
        buildCalibrationRecord(input, measurement, textHash, depthCheck.matched, questionCheck)
      );
    }
  }

  if (!INJECTION_ENABLED || suppressed) {
    process.exit(0);
  }

  const reminder = buildInjectionReminder(measurement);
  const output: HookOutput = {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: reminder,
    },
  };
  process.stdout.write(JSON.stringify(output));
  process.exit(0);
}

// Entrypoint guard: only run main() when this file is invoked as a script —
// the dispatcher's dynamic `import("./wall-of-text-detector")` must NOT
// trigger it (mt#2835 convention; see auto-session-title.ts).
if (import.meta.main) {
  await main();
}
