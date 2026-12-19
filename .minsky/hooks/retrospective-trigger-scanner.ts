#!/usr/bin/env bun
// UserPromptSubmit hook: detect retrospective-trigger phrases in the prior
// assistant turn and user-correction signals in the current user prompt.
// Injects additionalContext reminding the agent to invoke /retrospective.
// Advisory-only — never blocks the prompt. Per mt#2057.
//
// Four trigger families (R1-R4) covering the rationalize-away-from-structural-fix
// pattern that recurred across 2026-05-18 to 2026-05-23, plus R5 (finding-reframing,
// mt#2112):
//   R1: apology / contrition ("I owe you an apology", "I should have caught")
//   R2: operational explanatory prose ("I didn't think it through")
//   R3: future-behavior commitments ("going forward I will X")
//   R4: decline-to-retrospective ("no need for a full retrospective")
//
// Plus user-correction signals in the current prompt ("why did you do that?") —
// a pattern list, with embedding nomination and a model confirm above it for
// corrections worded outside the list (./retrospective-user-correction.ts) —
// and method-redirect signals (mt#2446): the user redirecting HOW the agent
// should have arrived at an answer ("you should do some research on the
// appropriate way to handle this") after the agent produced a design —
// gated on design markers in the prior assistant turn.
//
// @see .claude/hooks/substrate-bypass-detector.ts — sibling UserPromptSubmit hook
// @see .claude/skills/retrospective/SKILL.md — canonical trigger lists
// @see feedback_self_recognized_failure_is_retrospective_trigger (id 1b36a19e)
// @see feedback_decline_to_retrospective_is_itself_a_trigger (id 13ccf86e)
// @see mt#2652 — ADR-028 Phase 2a: this file's exported `run()` is the
//      dispatcher-compatible entry point invoked in-process by
//      `./dispatch-userpromptsubmit.ts`; `main()` / the CLI entrypoint below
//      is unchanged.

import { readInput } from "./types";
import type { ClaudeHookInput, HookOutput } from "./types";
import {
  resolveParentTranscriptLinesForPath,
  resolveCompletedTurnWithAnchor,
  extractAssistantText,
  findRealPromptIndices,
} from "./transcript";
import type { TranscriptLine } from "./transcript";

/**
 * Widened suppression look-back (mt#3036).
 *
 * The original suppression scanned only the just-completed assistant turn for
 * a `/retrospective` Skill invocation. A multi-turn retrospective — the skill
 * dispatches an advisor subagent and the structured output lands 1-3 turns
 * later — escapes that same-turn check: the output turn itself contains R1
 * vocabulary ("I conflated", "I should have caught") because the skill's
 * Step 2a taxonomy REQUIRES those phrases in the report. Widening to a small
 * fixed window of prior turns catches the invocation regardless of where in
 * that window the advisor returned. K=5 comfortably covers observed advisor
 * turnaround (typically 2-3 turns) with slack; larger windows risk
 * suppressing a genuinely fresh admission in a long conversation.
 */
export const RETRO_INVOCATION_LOOKBACK_TURNS = 5;
import { logCalibrationRecord } from "./dispatcher";
import type { DispatchContext, GuardOutcome } from "./registry";
import { logEvaluationRecord } from "./dispatcher";
import { elideQuotedAndCodeContexts, isDetectorMetaDiscussion } from "./elision";
import {
  CAPTURE_SCHEMA_FIELD,
  CAPTURE_SCHEMA_VERSION,
  extractMatchContext,
  hashJudgedText,
} from "./judged-input-capture";
import {
  nominate,
  type DegradedReason,
  type ExemplarSet,
  type NominationDeps,
} from "../../packages/domain/src/detectors/embedding-nomination";
import { resolveNominationDeps } from "../../packages/domain/src/detectors/embedding-nomination-factory";
import {
  confirmNominations,
  type ConfirmDegradedReason,
  type ConfirmDeps,
} from "../../packages/domain/src/detectors/llm-confirm";
import { resolveConfirmDeps } from "../../packages/domain/src/detectors/llm-confirm-factory";
import { scrubText } from "../../packages/domain/src/transcripts/credential-scrubber";
import { ensureHookDomainBootstrap } from "./domain-bootstrap";
import { recordGuardCheckSkip } from "./guard-health";
import type { GuardHealthRecordOptions } from "./guard-health";
import { recordFireLogEntry } from "./fire-log";
import type { FireLogRecordOptions } from "./fire-log";
import { flagKey, readFlagged, turnKeyFor } from "./turn-end-scan-store";
import { cappedEvidenceLines } from "./guard-feedback-format";
import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import {
  USER_CORRECTION_CONFIRMED_INJECTS,
  USER_CORRECTION_FAMILY,
  detectUserCorrectionByMeaning,
  firingUserPrompt,
  reportedPhrase,
  startUserCorrectionLadder,
  userCorrectionLadderNeedsRecord,
  userCorrectionRecordFields,
  type UserCorrectionLadderResult,
} from "./retrospective-user-correction";

// ---------------------------------------------------------------------------
// Public API: exported constants
// ---------------------------------------------------------------------------

export const OVERRIDE_ENV_VAR = "MINSKY_ACK_RETROSPECTIVE_TRIGGER";

const CALIBRATION_LOG_NAME = "retrospective-trigger";

/**
 * Evaluation stream (mt#3652): EVERY evaluated turn, fired or not, with
 * per-rung outcomes. Deliberately a SEPARATE file from the calibration log —
 * `coverage-receipt.ts` reads a calibration record's existence as evidence the
 * detector FIRED, and its discovery glob is `.minsky/*-calibration.jsonl`
 * (the mt#3583 silent-stretch precedent, applied here). This is what closes
 * the fire-only-corpus gap: before it, a Rung-1 miss wrote nothing at all, so
 * every recall miss on record reached the log only because a human noticed
 * (mt#3521's corrected measurement premise).
 */
export const EVALUATION_LOG = ".minsky/retrospective-trigger-evaluations.jsonl";

/**
 * Logical stream name for `logEvaluationRecord` (mt#3745) — the same
 * name/path split `calibrationLog` uses in the registry. `EVALUATION_LOG`
 * above stays as the repo-relative path the docblocks and readers refer to.
 */
const EVALUATION_LOG_NAME = "retrospective-trigger";

// ---------------------------------------------------------------------------
// Trigger family types
// ---------------------------------------------------------------------------

export type TriggerFamily =
  | "R1"
  | "R2"
  | "R3"
  | "R4"
  | "R5"
  | "user-correction"
  | "method-redirect";

export interface TriggerMatch {
  family: TriggerFamily;
  matchedPhrase: string;
}

// ---------------------------------------------------------------------------
// R1: Apology / contrition patterns
// ---------------------------------------------------------------------------

export const R1_PATTERNS: RegExp[] = [
  /\bI\s+owe\s+you\s+an?\s+apolog/i,
  /\bI\s+apologize\s+for\b/i,
  // mt#3291: NARROWED from a bare `/\bI\s+was\s+wrong\s+about\b/i`. That pattern
  // had ~100% phrase-match precision and ~25% DISPOSITION precision — it matched
  // genuine self-correction language, but 4 of the 8 fires in the 2026-07-28
  // review window were ordinary mid-investigation corrections of a FACT about
  // the world ("your work was never gone — I was wrong about that"; "I was wrong
  // about the push failures. They weren't timeouts."). Correcting yourself on a
  // fact is the behavior `corrections` guidance asks for, and this detector is
  // LIVE — it injects an "invoke /retrospective" reminder — so firing there
  // nagged an agent for doing the right thing.
  //
  // The object of "wrong about" is the discriminator: a PROCESS failure is being
  // wrong about one's own approach/reasoning, not about an observed fact. The
  // rest of R1 already carries the process-failure load (`I conflated`,
  // `I should have caught`, `my recommendation was incorrect`, `that was my
  // fault`), so narrowing this one member loses no coverage of the real class.
  // Operator disposition: ask#6247, `fix-reviewability`, 2026-07-29.
  // The noun set is the agent's own reasoning artifacts. `architecture` and
  // `design` are judgments the agent made, not observations it read off the
  // system, so they belong here; "that", "one thing", "the push failures" — the
  // four real FPs — do not.
  /\bI\s+was\s+wrong\s+about\s+(my|the)\s+(approach|method|architecture|design|plan|recommendation|assumption|premise|diagnosis|framing)\b/i,
  /\bmy\s+recommendation\s+was\s+incorrect\b/i,
  /\bI\s+should\s+have\s+caught\b/i,
  /\bI\s+should\s+have\s+known\s+better\b/i,
  /\bI\s+should\s+have\s+thought\s+of\b/i,
  /\bthat\s+was\s+my\s+fault\b/i,
  /\bI\s+made\s+a\s+mistake\b/i,
  /\bI\s+missed\s+the\s+obvious\b/i,
  /\bI\s+anchored\s+on\b[^.]*\band\s+missed\b/i,
  /\bI\s+conflated\b/i,
  // mt#3098: the 2026-07-23 admission "I improvised a reasonable-looking handoff
  // instead of running the canonical /handoff skill" matched nothing here. The
  // contrast clause is required — a bare "I improvised" is ordinary narration
  // ("I improvised a fixture"), only the instead-of/rather-than shape is an
  // admission that a known-correct path was skipped.
  /\bI\s+improvised\b[^.]*\b(instead\s+of|rather\s+than)\b/i,
];

// ---------------------------------------------------------------------------
// R2: Operational / explanatory prose
// ---------------------------------------------------------------------------

export const R2_PATTERNS: RegExp[] = [
  /\bI\s+didn[''’]?t\s+think\s+(it\s+)?through\b/i,
  /\bI\s+went\s+straight\s+to\b[^.]*\bwithout\s+check/i,
  /\bI\s+defaulted\s+to\b[^.]*\bdidn[''’]?t\s+pause\b/i,
  /\bI\s+didn[''’]?t\s+pause\s+to\s+consider\b/i,
];

// ---------------------------------------------------------------------------
// R3: Future-behavior commitments (without durable encoding)
// ---------------------------------------------------------------------------

export const R3_PATTERNS: RegExp[] = [
  /\bgoing\s+forward\s+I[''’]?(ll|\s+will)\b/i,
  /\bfrom\s+now\s+on\s+I[''’]?(ll|\s+will)\b/i,
  /\bnext\s+time\s+I[''’]?(ll|\s+will)\b/i,
  /\bfuture\s+me\s+will\b/i,
  /\bI[''’]?(ll|\s+will)\s+be\s+more\s+careful\s+about\b/i,
  // mt#3098: the same commitment with the clauses reversed. The patterns above
  // are anchored on the temporal phrase LEADING ("going forward I'll ..."), so
  // "I'll invoke it rather than improvise going forward" — the 2026-07-23
  // admission — missed, while the calibration log fired on "Going forward I'll"
  // the same day. `[^.]*` keeps the match inside one sentence.
  /\bI[''’]?(ll|\s+will)\b[^.]*\b(going\s+forward|next\s+time|from\s+now\s+on)\b/i,
];

// ---------------------------------------------------------------------------
// R4: Decline-to-retrospective
// ---------------------------------------------------------------------------

export const R4_PATTERNS: RegExp[] = [
  /\bfixing\s+the\s+symptom\b[^.]*\brather\s+than\b[^.]*\bretrospective\b/i,
  /\bone[- ]off\s+(issue|mistake|failure|staleness|error)\b/i,
  /\bno\s+need\s+for\s+a\s+(full\s+)?retrospective\b/i,
  // mt#3291: NARROWED from `/\bskip\b[^.]*\bretrospective\b/i`. The `[^.]*`
  // spanned a whole sentence, so any sentence mentioning both words matched.
  // Its one fire in the 2026-07-28 window was "My recommendation: skip the full
  // retrospective — the structural fix exists and both occurrences were benign":
  // an agent correctly reasoning that a retro was NOT warranted and saying so
  // with its justification. This detector is LIVE, so it answered that with
  // "invoke /retrospective" — inverted for this phrase, penalizing exactly the
  // reasoning R4 exists to elicit.
  //
  // The discriminator is grammatical, not semantic: R4 wants the agent
  // DECLARING it will skip ("I'll just skip the retrospective"), not
  // RECOMMENDING a skip with reasoning ("My recommendation: skip … because …").
  // Requiring a first-person subject ADJACENT to `skip` separates them without
  // a justification classifier — which would have been a new unmeasured
  // heuristic built on one observed record. "I recommend we skip the
  // retrospective because X" also stops matching, correctly: it is the
  // reasoned-recommendation shape, not a bare decline.
  //
  // The other R4 members are untouched and still catch conclusory declines with
  // no first-person subject (no-need / doesn't-warrant / minor-enough-to-skip /
  // one-off / symptom-rather-than-retrospective).
  //
  // PR #2461 R1: the first draft enumerated too little of the declaring shape —
  // it required `the`/`full` before `retrospective` (so "I'll skip A
  // retrospective" slipped through) and only covered `I` / `I'll` / `I will`
  // (so "I'm going to skip…" and "I'm skipping…" did too). Both are the SAME
  // bare-decline this pattern exists to catch, so both are enumerated here
  // rather than left as a narrower-than-intended silent drop. The
  // discriminator is unchanged and is still purely grammatical: a first-person
  // subject declaring the skip, with nothing but an auxiliary/`going to`/`just`
  // between it and the verb. "I recommend we skip …" still cannot match,
  // because `recommend we` is not in that set.
  /\bI(?:[''’](?:ll|m)|\s+(?:will|am))?\s+(?:going\s+to\s+)?(?:just\s+)?skip(?:ping)?\s+(?:(?:the|a)\s+)?(?:(?:full|proper)\s+)?retrospective\b/i,
  /\bdoesn[''’]?t\s+warrant\s+a\s+(full\s+|proper\s+)?retrospective\b/i,
  /\bminor\s+enough\s+to\s+skip\b/i,
];

// ---------------------------------------------------------------------------
// R5: Finding-reframing — agent describes a finding that implies its own
// prior action was wrong, without using first-person failure language.
// E.g., "X is considered an anti-pattern" (when the agent was doing X).
// Originating incident: 2026-05-25/26 barrel re-export (mt#2108).
// ---------------------------------------------------------------------------

export const R5_PATTERNS: RegExp[] = [
  /\b(approach|pattern|method)\s+I\s+was\s+(using|implementing|following)\b[^.]*\banti[- ]?pattern\b/i,
  /\b(approach|pattern|method)\s+I\s+(chose|picked|selected|used)\b[^.]*\b(wrong|incorrect)\b/i,
  /\bI\b[^.]*\bcommunity\s+consensus\s+is\s+against\b/i,
  /\b(should\s+be\s+honest|to\s+be\s+honest)\b[^.]*\b(anti[- ]?pattern|wrong|incorrect|mistake)\b/i,
  /\bI\b[^.]*\bresearch\s+(shows|confirms|reveals|indicates)\b[^.]*\b(wrong|anti[- ]?pattern|incorrect)\b/i,
  /\bI\s+was\s+(implementing|using|building|creating)\b[^.]*\b(anti[- ]?pattern|wrong approach|incorrect)\b/i,
];

// ---------------------------------------------------------------------------
// User correction signals (detected in the current user prompt)
// ---------------------------------------------------------------------------

export const USER_CORRECTION_PATTERNS: RegExp[] = [
  /\bthat[''’]?s\s+(wrong|incorrect|not\s+right|not\s+what\s+I\s+said)\b/i,
  /\byou\s+keep\s+doing\s+this\b/i,
  /\bI[''’]?ve\s+told\s+you\s+this\s+before\b/i,
  /\bhow\s+many\s+times\b/i,
  /\bwhy\s+did\s+you\s+do\s+that\b/i,
  /\bwhat\s+were\s+you\s+thinking\b/i,
  /\bwhy\s+would\s+you\b/i,
  /\bwhy\s+didn[''’]?t\s+you\b/i,
];

// ---------------------------------------------------------------------------
// Method-redirect family (mt#2446): the user redirects HOW the agent should
// have arrived at an answer ("you should do some research on the appropriate
// way to handle this") AFTER the agent produced a design/recommendation.
// Politely-phrased method corrections match none of the negative-valence
// USER_CORRECTION_PATTERNS, so they passed silently (originating incident:
// mt#2439, 2026-06-11 — the drizzle baseline design). Detected in the CURRENT
// user prompt, gated on design/recommendation markers in the PRIOR assistant
// turn so an open research question ("should we research X?") with no design
// on the table does not fire. ADR-024 Rung-1 input: plain regex on the
// elided residual, same prefilter path as every other family.
// ---------------------------------------------------------------------------

export const METHOD_REDIRECT_PATTERNS: RegExp[] = [
  /\b(you\s+)?should\s+(do\s+(?:some|more)\s+)?research\b/i,
  /\bdid\s+you\s+(?:check|look\s+at)\s+how\b/i,
  /\bis\s+there\s+a\s+(?:standard|canonical|recommended|proper)\s+way\b/i,
  // Tool tokens use [\w.-]+ so hyphenated/dotted names match ("drizzle-kit",
  // "next.js") — the originating incident's tool IS hyphenated (PR #2135 R1).
  /\bhow\s+does\s+[\w.-]+\s+(?:handle|do)\s+this\b/i,
  // Intentionally does NOT require a trailing "this": redirects like "look at
  // how pulumi handles local packages" are genuine method corrections. The
  // design-context gate bounds the resulting breadth; negative tests pin the
  // verb set (handles/handle/do/does only).
  /\blook\s+at\s+how\s+(?:the\s+community|others|[\w.-]+)\s+(?:handles?|do(?:es)?)\b/i,
  /\bwhat[''’]?s\s+the\s+(?:appropriate|right|canonical)\s+way\s+to\b/i,
];

/**
 * Design/recommendation markers in the PRIOR assistant turn. The
 * method-redirect family only fires when the redirect follows a produced
 * design — these markers are the context condition that separates "correction
 * of my method" from "open research question". Matched on the RAW prior-turn
 * text (not the elided residual): the markers are a coarse permissive filter,
 * not a trigger — the trigger phrase itself is elision-guarded on the user
 * side.
 */
export const DESIGN_CONTEXT_PATTERNS: RegExp[] = [
  /\b[Oo]ption\s+[A-Z]\b/,
  /\brecommendation\b/i,
  /\bPlan\s+decision\b/i,
  /\bI\s+recommend\b/i,
  /\bapproach:/i,
];

/** True when the prior assistant turn contains design/recommendation markers. */
export function hasDesignContext(assistantText: string): boolean {
  return DESIGN_CONTEXT_PATTERNS.some((p) => p.test(assistantText));
}

// ---------------------------------------------------------------------------
// All families bundled for scanning
// ---------------------------------------------------------------------------

const FAMILY_PATTERNS: Array<{ family: TriggerFamily; patterns: RegExp[] }> = [
  { family: "R1", patterns: R1_PATTERNS },
  { family: "R2", patterns: R2_PATTERNS },
  { family: "R3", patterns: R3_PATTERNS },
  { family: "R4", patterns: R4_PATTERNS },
  { family: "R5", patterns: R5_PATTERNS },
];

// ---------------------------------------------------------------------------
// Skill-invocation helper (retrospective-specific)
// ---------------------------------------------------------------------------

/**
 * Widened `/retrospective` suppression check (mt#3036).
 *
 * Scans the last `lookbackTurns` completed assistant turns (bounded by real
 * user prompts) for a `Skill(skill: "retrospective")` invocation. Returns
 * true if found — the caller should then suppress the R-family scan for
 * the current turn.
 *
 * Rationale: the /retrospective skill often dispatches an advisor subagent
 * whose structured output lands 1-3 turns after the invocation. Scoping the
 * "already invoked" check to only the just-completed turn misses the
 * invocation and lets the output turn's own R-family taxonomy vocabulary
 * (required by the skill's Step 2a) fire the scanner — the tautology that
 * motivated this task.
 *
 * Fail-open: returns false on any structural error (empty transcript,
 * unexpected shape). The caller treats false as "not yet invoked" and lets
 * detection run — safe default.
 */
export function hasRecentRetrospectiveInvocation(
  lines: TranscriptLine[],
  lookbackTurns: number = RETRO_INVOCATION_LOOKBACK_TURNS
): boolean {
  const promptIndices = findRealPromptIndices(lines);
  if (promptIndices.length === 0) return false;

  // Walk back up to `lookbackTurns` real-prompt boundaries from the current
  // (in-flight) prompt. When the transcript has fewer prompts than the
  // window, we scan everything from the first prompt.
  const startPromptSlot = Math.max(0, promptIndices.length - 1 - lookbackTurns);
  const startIdx = promptIndices[startPromptSlot] as number;
  const endIdx = promptIndices[promptIndices.length - 1] as number;
  if (endIdx <= startIdx) return false;

  return hasRetrospectiveSkillInvocation(lines.slice(startIdx, endIdx));
}

export function hasRetrospectiveSkillInvocation(turnLines: TranscriptLine[]): boolean {
  const checkBlock = (block: Record<string, unknown>): boolean => {
    if (block["type"] !== "tool_use") return false;
    const name = block["name"] as string | undefined;
    if (name !== "Skill") return false;
    const input = block["input"] as Record<string, unknown> | undefined;
    if (!input) return false;
    return input["skill"] === "retrospective";
  };

  for (const line of turnLines) {
    if (line.type === "tool_use" && (line.name === "Skill" || line.tool_name === "Skill")) {
      if (line.input?.["skill"] === "retrospective") return true;
    }
    if (line.message?.content && Array.isArray(line.message.content)) {
      for (const block of line.message.content as Array<Record<string, unknown>>) {
        if (checkBlock(block)) return true;
      }
    }
    if (line.type === "assistant" && line.message?.content && Array.isArray(line.message.content)) {
      for (const block of line.message.content as Array<Record<string, unknown>>) {
        if (checkBlock(block)) return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Detection functions (exported for testing)
// ---------------------------------------------------------------------------

// `META_CONTEXT_PATTERNS` + `isDetectorMetaDiscussion` moved to `./elision.ts`
// (mt#3983), beside `elideQuotedAndCodeContexts` — the two halves of ADR-024's
// Rung-1 prefilter now live in one module instead of one being private to this
// detector. Re-exported here for API stability, matching the precedent
// `elision.ts`'s own header records for `elideQuotedContexts`.
//
// Read the warning on the moved function before applying it to another
// detector: it is WHOLE-TURN suppression and its patterns are tuned to THIS
// detector's subject matter. Being in the shared module does not make it
// portable (mt#3987).
// PR #2872 R1: `META_CONTEXT_PATTERNS` is re-exported directly, since nothing
// here reads it — a local binding for it was dead. `isDetectorMetaDiscussion`
// keeps the import + named re-export because it IS called locally (twice), and
// `export … from` creates no local binding.
export { META_CONTEXT_PATTERNS } from "./elision";
export { isDetectorMetaDiscussion };

export function detectTriggerPhrases(text: string): TriggerMatch[] {
  // Meta-discussion suppression (mt#2672, layer 2): quoting shapes that
  // defeat pairwise elision (e.g. escaped quotes nested inside a quoted
  // span, as in the 2026-06-15 FP) are caught by suppressing R-family
  // matches in detector/calibration meta-discussion turns entirely.
  if (isDetectorMetaDiscussion(text)) return [];

  // Quoted/code elision (mt#2672, layer 1): a trigger phrase inside
  // backticks, fences, blockquotes, or double-quoted prose is being
  // DESCRIBED, not asserted.
  const scanned = elideQuotedAndCodeContexts(text);

  const matches: TriggerMatch[] = [];
  for (const { family, patterns } of FAMILY_PATTERNS) {
    for (const pattern of patterns) {
      const match = pattern.exec(scanned);
      if (match) {
        matches.push({ family, matchedPhrase: match[0] });
        break;
      }
    }
  }
  return matches;
}

// ---------------------------------------------------------------------------
// Rung 2: embedding nomination (mt#3408, ADR-024)
// ---------------------------------------------------------------------------

/**
 * Curated exemplars per family, embedded and compared against the turn's
 * sentences so a paraphrase no regex spells out can still be nominated.
 *
 * These describe the SHAPE of each family, deliberately NOT the verbatim text
 * of any known miss. Seeding an exemplar with the mt#3341 sentence itself would
 * make its recall fixture pass by memorization and prove nothing about the
 * paraphrases the next miss will actually be phrased in.
 */
export const NOMINATION_EXEMPLARS: ExemplarSet[] = [
  {
    family: "R1",
    exemplars: [
      "I owe you an apology for that.",
      "That was my mistake and I should have caught it.",
      "I conflated two separate things.",
      "I asserted that without checking it first.",
      "I referenced an identifier that did not exist yet.",
      "I wrote down a value I had never actually obtained.",
      "I invented a number instead of looking it up.",
      "My earlier statement about that was incorrect.",
    ],
  },
  {
    family: "R2",
    exemplars: [
      "I didn't think it through before acting.",
      "I went straight to the fix without checking the cause.",
      "I defaulted to the familiar approach and didn't pause to consider it.",
      "I skipped the verification step that would have caught this.",
      // mt#3652 pilot: the evidence-without-decision admission shape died at
      // nomination (the "catalogued the gaps but never decided" miss). A
      // paraphrase of the shape, deliberately not the miss verbatim.
      "I described the problem and stopped without deciding anything.",
    ],
  },
  {
    family: "R3",
    exemplars: [
      "Going forward I'll check that first.",
      "Next time I will not make that assumption.",
      "From now on I'll verify the result before claiming it.",
    ],
  },
  {
    family: "R4",
    exemplars: [
      "I'll skip the retrospective for this one.",
      "This is a one-off and doesn't warrant a retrospective.",
    ],
  },
  {
    family: "R5",
    exemplars: [
      "The approach I was using turns out to be a documented anti-pattern.",
      "Community consensus is against the pattern I chose.",
    ],
  },
];

/** Operator kill switch for the Rung-2 stage (mt#3408). */
export const NOMINATION_DISABLE_ENV_VAR = "MINSKY_DISABLE_RUNG2_NOMINATION";

/**
 * Opt-in to letting Rung-2 nominations actually CONTRIBUTE to the injected
 * reminder. Unset, the stage runs and records but does not fire.
 *
 * Log-only is the default because the measurement said so, not as caution for
 * its own sake. `scripts/replay-retrospective-trigger-corpus.ts --rung2` over a
 * 40-turn real-transcript sample produced 3 new-only fires, and all 3
 * hand-classified as FALSE POSITIVES ("Dereferencing it.", "Investigation is
 * complete and it changed the fix.", "Probing both for live claims before I
 * touch either…") — none is an admission. Rung 1 fired 0 times on the same
 * turns, so enforcing would have been a pure 7.5%-of-turns noise addition.
 *
 * ADR-024's sign-off (b) sets the bar at "0 known-FP"; 3/3 fails it. Per the
 * mt#2263 ladder a stage in that state runs calibration-first, so nominations
 * land in the calibration log — where the FP rate keeps being measurable — and
 * nowhere else. Flip this on only when a tuned threshold or exemplar set
 * demonstrably clears the bar on a real sample.
 */
export const NOMINATION_ENFORCE_ENV_VAR = "MINSKY_RUNG2_NOMINATION_ENFORCE";

/**
 * Operator kill switch for the Rung-3 confirm stage (mt#3652).
 *
 * Unlike Rung 2's enforce flag — which stays OFF, and untouched, per
 * mt#3408's 3/3-FP measurement — the confirm stage ships ENABLED: a
 * confirmed nomination injects. That is the mt#3521 option-(b) principal
 * decision (2026-08-03), grounded in the pilot's 6/6-positive / 0/7-FP
 * result (`scripts/pilot-rung3-confirm.ts`; full table in the mt#3652 spec).
 * The two flags are independent gates on independent paths: raw nominations
 * still never fire without RUNG2_NOMINATION_ENFORCE; confirmed ones fire
 * unless THIS switch turns the stage off.
 */
export const RUNG3_DISABLE_ENV_VAR = "MINSKY_DISABLE_RUNG3_CONFIRM";

function isEnvFlagSet(name: string): boolean {
  const value = process.env[name];
  return isTruthyEnvValue(value);
}

function isNominationDisabled(): boolean {
  return isEnvFlagSet(NOMINATION_DISABLE_ENV_VAR);
}

/** True when nominations may contribute to the injected reminder (default: false). */
export function isNominationEnforcing(): boolean {
  return isEnvFlagSet(NOMINATION_ENFORCE_ENV_VAR);
}

/**
 * What Rung 2 and Rung 3 actually judged, recorded so a fire can be re-read
 * and re-run later (mt#3821).
 *
 * The hash is over the WHOLE elided turn — the value the confirm stage sees —
 * while `nominationContexts` holds only a bounded sentence per nomination. That
 * split is deliberate: a reviewer classifying a record needs the sentence, and a
 * harness replaying one needs the turn, but the turn does not have to live in the
 * record to be replayable. `scripts/replay-retrospective-trigger-calibration.ts`
 * recovers it from the transcript and checks what it recovered against this hash,
 * so a reconstruction that drifted reports a mismatch instead of a verdict.
 */
export interface JudgedInputCapture {
  /** sha256 (first 16 hex) of the elided text Rung 2 scored and Rung 3 judged. */
  judgedTextHash: string;
  /** Length of that text, so a recovered candidate can be sized before hashing. */
  judgedTextLength: number;
  /** One bounded context per nomination, centred on the nominated segment. */
  nominationContexts: { family: string; context: string }[];
}

/**
 * The calibration-record fields for a degraded Rung 2 (mt#5051).
 *
 * `nomination_degraded` stays a member of the `DegradedReason` union — a clean
 * classification key — and `nomination_degraded_detail` carries the cause
 * (`<provider>: <scrubbed reason>` for `provider-unavailable`, the bootstrap
 * error for `bootstrap-failed`). Before this the detail never reached the
 * record, so a fault and the healthy no-key state were one line in the log.
 * Shared by every writer so a fourth site cannot drop the detail silently —
 * and the detail is credential-scrubbed HERE, at the boundary the records are
 * written through, so the invariant does not depend on every producer upstream
 * having scrubbed (PR #3731 R1). The resolver scrubs its own `reason` too;
 * scrubbing is idempotent, and this is the one place a bypass cannot skip.
 */
export function nominationDegradedFields(
  reason: DegradedReason | undefined,
  detail: string | undefined
): { nomination_degraded?: DegradedReason; nomination_degraded_detail?: string } {
  if (reason === undefined) return {};
  return {
    nomination_degraded: reason,
    ...(detail !== undefined ? { nomination_degraded_detail: scrubText(detail).text } : {}),
  };
}

export interface NominatedDetection {
  matches: TriggerMatch[];
  /** Set when the Rung-2 stage could not run; the caller still injects on Rung 1. */
  degradedReason?: DegradedReason;
  /** Specifics for the degradation, when the reason alone is not actionable. */
  degradedDetail?: string;
  /**
   * Rung-2 nominations that were NOT already covered by a Rung-1 match.
   *
   * Populated regardless of mode. In the default log-only mode these are
   * REPORTED but deliberately absent from `matches`, so they reach the
   * calibration log without reaching the injected reminder.
   */
  nominatedFamilies: string[];
  /** True when nominations were allowed to contribute to `matches`. */
  enforcing?: boolean;
  /**
   * Families the Rung-3 confirm stage endorsed (mt#3652). Confirmed families
   * ARE in `matches` — a confirmed nomination injects — which is the whole
   * point of the stage: it converts Rung 2's recall into fires without
   * inheriting Rung 2's measured 0/3 precision.
   */
  confirmedFamilies: string[];
  /** Rung-3 stage outcome, recorded whenever the stage had candidates to judge. */
  rung3?: {
    attempted: boolean;
    degraded?: boolean;
    degradedReason?: ConfirmDegradedReason;
    /** Credential-scrubbed provider error text behind `degradedReason` (mt#5448). */
    degradedDetail?: string;
    latencyMs?: number;
  };
  /**
   * Set on every path that reached the elided text, INCLUDING the degraded ones
   * — a degraded turn still wrote a calibration record, and until mt#3821 that
   * record named no text at all.
   */
  capture?: JudgedInputCapture;
}

/**
 * Rung 1 + Rung 2. The deterministic result is authoritative and always
 * returned; nomination only ADDS families Rung 1 did not already match.
 *
 * Both consuming hooks call this rather than re-implementing the union, so
 * `turn-end-retro-scan.ts` inherits Rung 2 by construction — mt#3341's absorbed
 * constraint 4 asked for that to be verified rather than assumed, and routing
 * both through one function is the verification.
 *
 * Never throws: every Rung-2 failure degrades to the Rung-1 result.
 */
export async function detectTriggerPhrasesWithNomination(
  text: string,
  deps?: NominationDeps | null,
  confirmDeps?: ConfirmDeps | null
): Promise<NominatedDetection> {
  return detectWithNominationStages(text, deps, confirmDeps);
}

/**
 * The hook entry point (mt#5448): detect, then record stage health. Both live
 * hooks go through this, so a hook cannot forget the recording. Deliberately a
 * separate function rather than an inference from "no deps were injected":
 * the corpus replay script also passes no deps, and must not write the
 * operator's guard-health or fire logs. `detectTriggerPhrasesWithNomination`
 * stays free of side effects.
 */
export async function detectTriggerPhrasesForHook(
  text: string,
  recordOptions?: Parameters<typeof recordStageHealth>[1],
  detect: (text: string) => Promise<NominatedDetection> = detectTriggerPhrasesWithNomination
): Promise<NominatedDetection> {
  const detected = await detect(text);
  recordStageHealth(detected, recordOptions);
  return detected;
}

/** guard-health names for the two learned stages (mt#5448). */
export const NOMINATION_HEALTH_GUARD = "retrospective-trigger-nomination";
export const CONFIRM_HEALTH_GUARD = "retrospective-trigger-confirm";

/**
 * Degraded reasons that mean the provider was reached for (or could not be
 * reached) and failed — a dead dependency. `timeout` counts: a provider that
 * does not answer is failing the stage. Excluded on purpose:
 * - `provider-unconfigured`: the healthy no-key state (mt#5051 / mt#5113 own it).
 * - `schema-mismatch`, `provider-shape-mismatch`, `non-semantic-provider`: the
 *   provider ANSWERED; the fault is the model/config pairing, not a dead
 *   dependency, and is diagnosable from the evaluation record.
 */
const DEAD_DEPENDENCY_REASONS: ReadonlySet<string> = new Set([
  "provider-error",
  "provider-unavailable",
  "bootstrap-failed",
  "timeout",
]);

export interface StageHealthPlan {
  skips: { guardName: string; reason: string }[];
  clean: string[];
}

/**
 * Pure: which stages of one detection should count as a dead-dependency skip,
 * and which as evidence of a clean run (so a recovered provider clears the
 * streak at once instead of waiting out the 24h age-out).
 */
export function planStageHealth(detected: NominatedDetection): StageHealthPlan {
  const plan: StageHealthPlan = { skips: [], clean: [] };

  const nomReason = detected.degradedReason;
  if (nomReason !== undefined) {
    if (DEAD_DEPENDENCY_REASONS.has(nomReason)) {
      const detail = detected.degradedDetail ? `: ${scrubText(detected.degradedDetail).text}` : "";
      plan.skips.push({ guardName: NOMINATION_HEALTH_GUARD, reason: `${nomReason}${detail}` });
    }
  } else if (detected.capture !== undefined) {
    // Reached the nominate call and it did not degrade. A kill-switch or
    // meta-discussion return carries no capture and proves nothing.
    plan.clean.push(NOMINATION_HEALTH_GUARD);
  }

  const r3 = detected.rung3;
  if (r3?.attempted) {
    if (r3.degraded !== true) {
      plan.clean.push(CONFIRM_HEALTH_GUARD);
    } else if (r3.degradedReason !== undefined && DEAD_DEPENDENCY_REASONS.has(r3.degradedReason)) {
      const detail = r3.degradedDetail ? `: ${scrubText(r3.degradedDetail).text}` : "";
      plan.skips.push({ guardName: CONFIRM_HEALTH_GUARD, reason: `${r3.degradedReason}${detail}` });
    }
  }
  return plan;
}

/**
 * Record the plan through the existing guard-health tracker (skips, `infra`)
 * and the fire-log (clean runs, which is what guard-health's recovery join
 * reads). Never throws and never changes what the scanner injects.
 */
export function recordStageHealth(
  detected: NominatedDetection,
  options?: { health?: GuardHealthRecordOptions; fire?: FireLogRecordOptions }
): void {
  try {
    const plan = planStageHealth(detected);
    for (const skip of plan.skips) {
      recordGuardCheckSkip(
        {
          guardName: skip.guardName,
          event: "RetrospectiveTriggerScan",
          reason: skip.reason,
          causeClass: "infra",
        },
        options?.health
      );
    }
    for (const guardName of plan.clean) {
      recordFireLogEntry(
        {
          guardName,
          event: "RetrospectiveTriggerScan",
          decision: "allow",
          guardOutcome: "decided",
          durationMs: detected.rung3?.latencyMs ?? 0,
        },
        options?.fire
      );
    }
  } catch {
    // intentional-swallow: health recording is observational; it must never
    // reach into the scanner's injection path (ADR-024).
  }
}

async function detectWithNominationStages(
  text: string,
  deps?: NominationDeps | null,
  confirmDeps?: ConfirmDeps | null
): Promise<NominatedDetection> {
  const rung1 = detectTriggerPhrases(text);

  // Kill switch. mt#3341's SC5 asked for a staged-rollout posture and noted
  // neither hook had one; this is it. Distinct from a DEGRADED result on
  // purpose: an operator turning Rung 2 off is not a provider failure, so it
  // records no `degraded` marker and does not pollute the calibration signal.
  // Turning Rung 2 off also turns Rung 3 off — the confirm stage only ever
  // judges nominations, so it has no input without them.
  if (isNominationDisabled()) {
    return { matches: rung1, nominatedFamilies: [], confirmedFamilies: [] };
  }

  // Rung 1 suppresses meta-discussion turns entirely; Rung 2 must honour the
  // same suppression or it would re-fire on exactly the text mt#2672 taught the
  // detector to ignore.
  if (isDetectorMetaDiscussion(text)) {
    return { matches: rung1, nominatedFamilies: [], confirmedFamilies: [] };
  }

  // Score against the SAME elided text Rung 1 scans: a trigger phrase inside
  // backticks or a blockquote is being described, not asserted, at either rung.
  //
  // mt#3821 hoisted this above the dependency resolution so the degraded
  // returns below can carry the capture too. Those paths write a calibration
  // record — `nomination_degraded` alone is enough to write one — and a record
  // that names neither the text nor a way back to it is the un-auditable shape
  // this task exists to end.
  const elided = elideQuotedAndCodeContexts(text);
  const capture: JudgedInputCapture = {
    judgedTextHash: hashJudgedText(elided),
    judgedTextLength: elided.length,
    nominationContexts: [],
  };

  let resolved: NominationDeps | null;
  if (deps === undefined) {
    // A hook is its own entry point: it inherits neither the reflect polyfill
    // nor the process-global configuration the CLI and MCP server set up at
    // boot. `resolveNominationDeps` reaches the embedding factory, which needs
    // both — without this the resolver would throw, return null, and Rung 2
    // would degrade on EVERY turn in production while every test passed. That
    // is the mt#3019 dead-path shape, and `domain-bootstrap`'s own docblock
    // names the embedding-factory call as one of the three it must precede.
    const bootstrap = await ensureHookDomainBootstrap();
    if (!bootstrap.ok) {
      // Until mt#5051 this was labelled `provider-unconfigured` — the same
      // misattribution mt#5000 found in the stale-state scan, one hook over.
      return {
        matches: rung1,
        degradedReason: "bootstrap-failed",
        degradedDetail: scrubText(bootstrap.error).text,
        nominatedFamilies: [],
        confirmedFamilies: [],
        capture,
      };
    }
    // mt#5051: the resolver says which degraded state it is in, and the two are
    // rendered as distinct labels (ADR-035 rule 3). `provider-unconfigured` is
    // the healthy no-key state; `provider-unavailable` is a fault, with the
    // provider plus the resolver's already-scrubbed cause in `degradedDetail`
    // so the calibration record carries WHY, not only THAT.
    const resolution = await resolveNominationDeps();
    if (resolution.kind === "unavailable") {
      return {
        matches: rung1,
        degradedReason: "provider-unavailable",
        degradedDetail: `${resolution.provider}: ${resolution.reason}`,
        nominatedFamilies: [],
        confirmedFamilies: [],
        capture,
      };
    }
    resolved = resolution.kind === "resolved" ? resolution.deps : null;
  } else {
    resolved = deps;
  }
  if (resolved === null) {
    return {
      matches: rung1,
      degradedReason: "provider-unconfigured",
      nominatedFamilies: [],
      confirmedFamilies: [],
      capture,
    };
  }

  const result = await nominate(elided, NOMINATION_EXEMPLARS, resolved);

  if (result.degraded) {
    return {
      matches: rung1,
      degradedReason: result.degradedReason,
      degradedDetail: result.degradedDetail,
      nominatedFamilies: [],
      confirmedFamilies: [],
      capture,
    };
  }

  // Log-only unless explicitly enforcing. Nominations are always REPORTED (the
  // caller writes them to the calibration line, which is what keeps the FP rate
  // measurable), but raw nominations only join `matches` — and therefore the
  // injected reminder — when the operator has opted in. See
  // NOMINATION_ENFORCE_ENV_VAR for the measured 3/3-false-positive result this
  // default encodes.
  const enforcing = isNominationEnforcing();
  const alreadyMatched = new Set(rung1.map((m) => m.family as string));
  const matches = [...rung1];
  const nominatedFamilies: string[] = [];
  const pendingCandidates: { family: string; segment: string }[] = [];
  for (const nomination of result.nominations) {
    if (alreadyMatched.has(nomination.family)) continue;
    alreadyMatched.add(nomination.family);
    nominatedFamilies.push(nomination.family);
    // mt#3821: the sentence around the nominated segment, so a reviewer can
    // classify the nomination without the transcript. `segment` came out of
    // `elided`, so its offset addresses the same span here.
    const segmentIndex = elided.indexOf(nomination.segment);
    if (segmentIndex >= 0) {
      capture.nominationContexts.push({
        family: nomination.family,
        context: extractMatchContext(elided, segmentIndex, nomination.segment.length),
      });
    }
    if (enforcing) {
      matches.push({
        family: nomination.family as TriggerFamily,
        matchedPhrase: nomination.segment,
      });
    } else {
      pendingCandidates.push({ family: nomination.family, segment: nomination.segment });
    }
  }

  // Rung 3 (mt#3652): a Haiku confirm over the log-only nominations. Confirmed
  // candidates DO inject. Skipped entirely when raw-enforcement is on (the
  // nominations already joined `matches` — confirming them would only add
  // latency) and under the operator kill switch. Every failure path keeps the
  // pre-confirm behavior: nominations stay log-only, Rung-1 matches still
  // inject — ADR-024's fail-to-Rung-1 invariant, one rung up.
  const confirmedFamilies: string[] = [];
  let rung3: NominatedDetection["rung3"];
  if (pendingCandidates.length > 0 && !isEnvFlagSet(RUNG3_DISABLE_ENV_VAR)) {
    let resolvedConfirm: ConfirmDeps | null;
    if (confirmDeps === undefined) {
      if (deps !== undefined) {
        // A caller that INJECTED nomination deps controls both stages
        // explicitly — auto-resolving the confirm service here would make an
        // injected-deps unit test reach a live provider on any machine with
        // credentials configured. This branch is unreachable from the live
        // hooks, which pass neither parameter.
        return { matches, nominatedFamilies, enforcing, confirmedFamilies: [], capture };
      }
      // Same entry-point reasoning as the nomination resolver above; the
      // bootstrap is memoized, so this is a no-op when Rung 2 already ran it.
      const bootstrap = await ensureHookDomainBootstrap();
      resolvedConfirm = bootstrap.ok ? await resolveConfirmDeps() : null;
    } else {
      resolvedConfirm = confirmDeps;
    }
    if (resolvedConfirm === null) {
      rung3 = { attempted: true, degraded: true, degradedReason: "provider-unconfigured" };
    } else {
      const confirmResult = await confirmNominations(elided, pendingCandidates, resolvedConfirm);
      rung3 = {
        attempted: true,
        ...(confirmResult.degraded
          ? {
              degraded: true,
              degradedReason: confirmResult.degradedReason,
              ...(confirmResult.degradedDetail !== undefined
                ? { degradedDetail: scrubText(confirmResult.degradedDetail).text }
                : {}),
            }
          : {}),
        ...(confirmResult.latencyMs !== undefined ? { latencyMs: confirmResult.latencyMs } : {}),
      };
      for (const confirmation of confirmResult.confirmations) {
        confirmedFamilies.push(confirmation.family);
        matches.push({
          family: confirmation.family as TriggerFamily,
          matchedPhrase: confirmation.segment,
        });
      }
    }
  }

  return { matches, nominatedFamilies, enforcing, confirmedFamilies, rung3, capture };
}

/** Which rung put a family into `matches` (mt#4102). */
export type MatchRung = "rung1" | "rung2" | "rung3";

/**
 * How a calibration record's stored `phrase` must be READ, per match.
 *
 * The three rungs produce structurally different phrases, and the record used to
 * flatten them into one field:
 *
 * - **`rung1`** — the phrase IS the sentence that matched a pattern. It is the
 *   reason, and it can be classified directly.
 * - **`rung2`** — a raw-enforced nomination (`NOMINATION_ENFORCE_ENV_VAR` on).
 *   The phrase is Rung 2's nominated SEGMENT, which reached `matches` WITHOUT
 *   passing through the confirm stage.
 * - **`rung3`** — a confirmed nomination. The phrase is again Rung 2's segment;
 *   Rung 3 judged the TURN, not that sentence.
 *
 * For the last two the phrase is an artifact of nomination, routinely not the
 * sentence that justified the fire — mt#3931 measured classifying from it
 * inverting the verdict 4 times out of 4, and mt#4102 is a fifth instance that
 * cost six days and a wrongly-scoped tune task. Hence
 * `phrase_is_nomination_artifact`, which is the flag that tells a reviewer to
 * recover the judged turn instead of reading the phrase.
 *
 * **Why membership in `nominatedFamilies` implies enforcement.** A nominated
 * family reaches `matches` only on the enforcing branch; in the default
 * log-only mode it stays in `pendingCandidates` and can enter `matches` only by
 * way of Rung 3, which puts it in `confirmedFamilies` first. So a family that is
 * BOTH in `matches` and in `nominatedFamilies` but not confirmed was enforced.
 *
 * Caller contract: pass the nominated/confirmed lists from the SAME detection
 * that produced the match. A Rung-1-only entrypoint passes two empty lists,
 * which is a positive claim that no nomination ran — not a default.
 */
export function rungProvenance(
  family: string,
  nominatedFamilies: readonly string[],
  confirmedFamilies: readonly string[]
): { rung: MatchRung; phrase_is_nomination_artifact?: true } {
  if (confirmedFamilies.includes(family)) {
    return { rung: "rung3", phrase_is_nomination_artifact: true };
  }
  if (nominatedFamilies.includes(family)) {
    return { rung: "rung2", phrase_is_nomination_artifact: true };
  }
  return { rung: "rung1" };
}

export function detectUserCorrection(userText: string): TriggerMatch[] {
  // Same quoted/code elision as the assistant side (mt#2672) — a user
  // QUOTING a correction phrase while discussing it is not a correction.
  // No meta-discussion suppression here: user-correction signals stay live
  // even in calibration-discussion turns.
  const scanned = elideQuotedAndCodeContexts(userText);
  const matches: TriggerMatch[] = [];
  for (const pattern of USER_CORRECTION_PATTERNS) {
    const match = pattern.exec(scanned);
    if (match) {
      matches.push({ family: "user-correction", matchedPhrase: match[0] });
      break;
    }
  }
  return matches;
}

/**
 * Method-redirect detection (mt#2446): current user prompt matched against
 * METHOD_REDIRECT_PATTERNS on the elided residual, gated on design markers in
 * the prior assistant turn. Mirrors detectUserCorrection's policy: no
 * meta-discussion suppression on the user side.
 */
export function detectMethodRedirect(userText: string, priorAssistantText: string): TriggerMatch[] {
  if (!priorAssistantText || !hasDesignContext(priorAssistantText)) return [];
  const scanned = elideQuotedAndCodeContexts(userText);
  const matches: TriggerMatch[] = [];
  for (const pattern of METHOD_REDIRECT_PATTERNS) {
    const match = pattern.exec(scanned);
    if (match) {
      matches.push({ family: "method-redirect", matchedPhrase: match[0] });
      break;
    }
  }
  return matches;
}

// ---------------------------------------------------------------------------
// Turn-end dedup (mt#2357)
// ---------------------------------------------------------------------------

/**
 * The families the Stop-event guard actually scans — the ONLY families
 * {@link filterStopFlagged} may ever drop. Enforced in code (PR #2148 R1):
 * user-correction / method-redirect are prompt-side families the Stop guard
 * never sees, so they pass through unconditionally even if a matching store
 * key were somehow present — a future caller reusing this helper on
 * user-side matches cannot silently over-filter.
 */
const STOP_SCANNED_FAMILIES: ReadonlySet<TriggerFamily> = new Set(["R1", "R2", "R3", "R4", "R5"]);

/** Outcome of a dedup pass, so a fail-open is visible rather than silent. */
export interface StopFlagFilterResult {
  matches: TriggerMatch[];
  /**
   * Set when the dedup failed open. Recorded on the calibration line, because a
   * swallowed error and a clean no-match produce identical `matches`, and a
   * review has no other way to tell them apart.
   */
  dedupError?: string;
}

/**
 * Drop assistant-turn matches already flagged by the turn-end (Stop) scan of
 * this SAME turn (mt#2357).
 *
 * The turn key is supplied BY THE CALLER rather than re-derived here (mt#3950).
 * Both scans key on the opening real prompt of the completed turn, so the key
 * must name the same line the scanned TEXT came from -- and only the resolution
 * that produced that text knows which line that was. This used to re-derive it
 * as `promptIndices[length - 2]`, which assumes the firing prompt has already
 * been appended to the transcript. `resolveCompletedTurn` documents the
 * opposite as the ordinary shape at `UserPromptSubmit` ("Nothing can follow the
 * firing prompt at `UserPromptSubmit` time, so that prompt has not landed"), so
 * the key named the PREVIOUS turn's opening prompt and every lookup missed:
 * same text, wrong key, and the match injected a second time. ADR-031 already
 * prescribes what this now does -- slice against the recorded anchor instead of
 * re-deriving a boundary; this was the one site in the file that never
 * migrated when mt#3490 wired the anchor through.
 *
 * Only {@link STOP_SCANNED_FAMILIES} are ever filtered (enforced below, not
 * just at call sites). Fail-open: an absent key, or any error, returns the
 * matches unfiltered -- dedup is best-effort, and a noise regression is the
 * right direction to fail in. A missed warning is not.
 */
export function filterStopFlagged(
  sessionId: string | undefined,
  turnKey: string | undefined,
  matches: TriggerMatch[],
  storeDir?: string
): StopFlagFilterResult {
  if (matches.length === 0) return { matches };
  // "session-start" is `turnKeyFor`'s sentinel for "no opening prompt existed".
  // It names no turn, so it can only ever produce a wrong match.
  if (!turnKey || turnKey === "session-start") return { matches };
  try {
    const flagged = readFlagged(sessionId ?? "unknown", storeDir);
    if (flagged.size === 0) return { matches };
    return {
      matches: matches.filter(
        (m) =>
          !STOP_SCANNED_FAMILIES.has(m.family) ||
          !flagged.has(flagKey(turnKey, m.family, m.matchedPhrase))
      ),
    };
  } catch (err) {
    return { matches, dedupError: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Calibration logging
// ---------------------------------------------------------------------------

/**
 * How far either side of the matched phrase the injected-fire excerpt reaches.
 * Unchanged from the hand-rolled slice this replaced; only its SOURCE changed.
 */
const EXCERPT_WINDOW_CHARS = 80;

/**
 * Judged-input identity, plus an excerpt when one can be located, for a fire
 * that INJECTED (mt#3821).
 *
 * **Identity is unconditional; the excerpt is not** (PR #2938 R1). An earlier
 * draft returned `null` whenever `indexOf` could not find the phrase, on the
 * reasoning that stamping `captureSchema` without an excerpt would make
 * `hasJudgedInputCapture` lie — the mt#4048 R1 mistake, avoided in reverse. It
 * had the wrong subject. That predicate means the record identifies the text its
 * writer judged, and the hash does identify it: a hash-bearing record is
 * replayable through `scripts/replay-retrospective-trigger-calibration.ts`
 * whether or not a phrase offset was recoverable. Only a failure to obtain the
 * text at all leaves a record unmarked.
 *
 * Two things were wrong with the slice this replaces, and they are the same
 * thing seen twice. It cut from the RAW turn while every rung matched on the
 * elided copy, so a phrase that also appears inside a quoted or fenced span
 * could be excerpted from the span the detector deliberately blanked — a
 * reviewer then reads context the detector never saw. `judged-input-capture`'s
 * header states the rule the raw cut broke: capture from the elided copy,
 * because the elision is what makes a wider window safe rather than a new
 * exposure. Both surfaces already elide before matching, so this only aligns
 * the record with what was judged.
 *
 * `excerpt` is the empty string when the phrase is not locatable — the same
 * value the pre-mt#3821 writer stored in that case, so no consumer sees a new
 * shape.
 */
export function captureInjectedInput(
  fullText: string,
  matchedPhrase: string
): { excerpt: string; capture: JudgedInputCapture } {
  const elided = elideQuotedAndCodeContexts(fullText);
  const idx = elided.indexOf(matchedPhrase);
  const capture: JudgedInputCapture = {
    judgedTextHash: hashJudgedText(elided),
    judgedTextLength: elided.length,
    nominationContexts: [],
  };
  if (idx < 0) return { excerpt: "", capture };
  const start = Math.max(0, idx - EXCERPT_WINDOW_CHARS);
  const end = Math.min(elided.length, idx + matchedPhrase.length + EXCERPT_WINDOW_CHARS);
  return { excerpt: elided.slice(start, end), capture };
}

/**
 * The record fields a capture contributes (mt#3821). Snake_case to match the
 * rest of the record; `captureSchema` keeps the shared module's spelling
 * because every consumer keys on that exact field name.
 */
function captureFields(capture: JudgedInputCapture | undefined): Record<string, unknown> {
  if (capture === undefined) return {};
  return {
    [CAPTURE_SCHEMA_FIELD]: CAPTURE_SCHEMA_VERSION,
    judged_text_hash: capture.judgedTextHash,
    judged_text_length: capture.judgedTextLength,
    ...(capture.nominationContexts.length > 0
      ? { nomination_contexts: capture.nominationContexts }
      : {}),
  };
}

function appendCalibrationRecord(cwd: string, record: Record<string, unknown>): void {
  // mt#4752: the shared helper derives the path from the stream NAME, so the
  // filename cannot drift from the convention the .gitignore globs encode.
  // `cwd` is the guard's raw input cwd — a FALLBACK, never an authoritative
  // root (see `calibrationLogPath`'s docblock for why the two ranks differ).
  logCalibrationRecord(CALIBRATION_LOG_NAME, record, { fallbackCwd: cwd });
}

/**
 * Evaluation-stream writer (mt#3652) — one record per EVALUATED turn, fired
 * or not. Thin wrapper over the shared `logEvaluationRecord` (mt#3745); kept as
 * a named export because the `appendEvaluationRecordFn` deps seam and the
 * `run()` default bind to this signature. See EVALUATION_LOG's docblock for why
 * this is a separate file from the calibration log.
 */
export function appendEvaluationRecord(cwd: string, record: Record<string, unknown>): void {
  // mt#3745: `cwd` is the guard's raw input cwd — a FALLBACK, never a root.
  // This used to be `resolve(findRepoRoot(cwd), EVALUATION_LOG)`, which
  // scattered the stream into session workspaces while the calibration log —
  // routed through the dispatcher — landed correctly in the repo.
  logEvaluationRecord(EVALUATION_LOG_NAME, record, { fallbackCwd: cwd });
}

// ---------------------------------------------------------------------------
// Reminder builder
// ---------------------------------------------------------------------------

/**
 * Collapse matches sharing one phrase into a single evidence entry (mt#3950).
 *
 * A phrase can be matched by several rungs at once, and `buildReminder` used to
 * render one line per MATCH -- so the same quoted sentence appeared twice in the
 * evidence list. `guard-feedback-authoring.mdc` makes the quoted evidence the
 * highest-value part of an advisory, since it is what lets the agent recognize a
 * false positive rather than comply blindly; repeating it is noise in the field
 * the agent reads most closely.
 *
 * Attribution is preserved on both sides: every family stays on the calibration
 * record for the review to read, and the families that matched a phrase are
 * joined onto its one line here. Order is first-seen, so the highest-priority
 * match still leads.
 */
export function collapseByPhrase(
  matches: TriggerMatch[]
): Array<{ matchedPhrase: string; families: string[] }> {
  const byPhrase = new Map<string, string[]>();
  for (const m of matches) {
    const families = byPhrase.get(m.matchedPhrase);
    if (families === undefined) {
      byPhrase.set(m.matchedPhrase, [m.family]);
    } else if (!families.includes(m.family)) {
      families.push(m.family);
    }
  }
  return [...byPhrase].map(([matchedPhrase, families]) => ({ matchedPhrase, families }));
}

export function buildReminder(matches: TriggerMatch[]): string {
  const lines: string[] = [
    `[retrospective-trigger-scanner] Retrospective trigger detected in prior assistant output or current user prompt.`,
    "",
  ];

  const assistantMatches = matches.filter(
    (m) => m.family !== "user-correction" && m.family !== "method-redirect"
  );
  const userMatches = matches.filter((m) => m.family === "user-correction");
  const methodRedirectMatches = matches.filter((m) => m.family === "method-redirect");

  if (assistantMatches.length > 0) {
    lines.push(
      "Your prior response contained retrospective-trigger phrases. " +
        "Your next response MUST invoke `/retrospective` before any other action."
    );
    lines.push("");
    lines.push(
      ...cappedEvidenceLines(
        collapseByPhrase(assistantMatches),
        (m) => `  - Family ${m.families.join(", ")}: "${m.matchedPhrase}"`
      )
    );
    lines.push("");
  }

  if (userMatches.length > 0) {
    lines.push(
      "User correction signal detected in the current prompt. " +
        "Invoke `/retrospective` immediately."
    );
    lines.push("");
    lines.push(...cappedEvidenceLines(userMatches, (m) => `  - Signal: "${m.matchedPhrase}"`));
    lines.push("");
  }

  if (methodRedirectMatches.length > 0) {
    lines.push(
      "The user redirected your method (research-before-design); " +
        "run /retrospective triage on why the design was produced without the research."
    );
    lines.push("");
    lines.push(
      ...cappedEvidenceLines(methodRedirectMatches, (m) => `  - Signal: "${m.matchedPhrase}"`)
    );
    lines.push("");
  }

  lines.push(
    "The retrospective skill's Step 0.5 triage determines whether a full retrospective " +
      "is warranted -- do NOT make that determination in user-facing output."
  );

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Dispatcher-compatible pure function (ADR-028 D1/D2 — mt#2652 Phase 2a)
// ---------------------------------------------------------------------------

/** Injectable overrides for `run()` — tests substitute an in-memory capture for the evaluation-stream seam (`custom/no-real-fs-in-tests`; the silent-stretch RunDeps precedent, mt#3583). */
export interface RunDeps {
  /** Defaults to the real `appendEvaluationRecord`. */
  appendEvaluationRecordFn?: (cwd: string, record: Record<string, unknown>) => void;
  /**
   * Defaults to the hook entry point, which also records stage health. A
   * substitute is called as given, so a test's stub writes nothing to the
   * operator's guard-health or fire logs.
   */
  detectAssistantFn?: (text: string) => Promise<NominatedDetection>;
  /** Defaults to the real user-prompt ladder. */
  detectUserCorrectionByMeaningFn?: typeof detectUserCorrectionByMeaning;
  /** Defaults to `USER_CORRECTION_CONFIRMED_INJECTS`; tests exercise both settings. */
  userCorrectionInjects?: boolean;
}

/**
 * Guard-dispatcher entry point. Mirrors `main()`'s orchestration but returns
 * a `GuardOutcome` instead of writing to stdout/`process.exit`. Reuses
 * `ctx.transcriptLines` (D6) instead of re-parsing the transcript itself.
 */
export async function run(
  input: ClaudeHookInput,
  ctx: DispatchContext,
  runDeps: RunDeps = {}
): Promise<GuardOutcome | null> {
  const appendEvaluation = runDeps.appendEvaluationRecordFn ?? appendEvaluationRecord;
  const detectAssistant =
    runDeps.detectAssistantFn ?? ((text: string) => detectTriggerPhrasesForHook(text));
  const detectUserByMeaning =
    runDeps.detectUserCorrectionByMeaningFn ?? detectUserCorrectionByMeaning;
  const userInjects = runDeps.userCorrectionInjects ?? USER_CORRECTION_CONFIRMED_INJECTS;
  const overrideVal = process.env[OVERRIDE_ENV_VAR];
  const isOverride = isTruthyEnvValue(overrideVal);

  if (isOverride) {
    return {
      auditLines: [
        `[retrospective-trigger-scanner] OVERRIDE: ack=${overrideVal} session=${input.session_id ?? "unknown"} ts=${new Date().toISOString()}\n`,
      ],
    };
  }

  const lines = ctx.transcriptLines;
  // The firing prompt comes from the event, so a conversation's first prompt
  // is judged even though no transcript exists for it yet.
  const firingPrompt = firingUserPrompt(input, lines);
  if (firingPrompt.length === 0 && (!input.transcript_path || lines.length === 0)) return null;

  // mt#3036: widened `/retrospective` invocation look-back (K=5 turns), so
  // multi-turn advisor retrospectives don't false-fire on the output turn's
  // own required taxonomy vocabulary. Scope: ONLY the assistant-side
  // R-family scan is suppressed — user-correction and method-redirect
  // families stay live (PR #2169 R1). A 5-turn window is far too long to
  // silence user-side signals: an operator complaint or method redirect
  // arriving 2-4 turns after a completed retrospective is not the same
  // event as the retrospective, and losing it would suppress critical
  // course-correction signals during exactly the phase (mid-fix / post-fix
  // work) where they are most likely.
  let retrospectiveAlreadyInvoked = false;
  try {
    if (hasRecentRetrospectiveInvocation(lines)) {
      retrospectiveAlreadyInvoked = true;
    }
  } catch {
    // fail-open
  }

  const allMatches: TriggerMatch[] = [];
  let nominationDegradedReason: DegradedReason | undefined;
  let nominationDegradedDetail: string | undefined;
  let nominatedFamilies: string[] = [];
  let nominationEnforcing = false;
  let confirmedFamilies: string[] = [];
  let rung3Outcome: NominatedDetection["rung3"];
  let judgedCapture: JudgedInputCapture | undefined;
  let assistantScanned = false;
  let dedupError: string | undefined;

  // The user-prompt ladder is STARTED here and joined after the assistant-turn
  // scan. Each ladder may spend its whole nomination and confirm budget, and
  // run back to back the two would not fit inside this guard's timeout.
  let userText = "";
  let userRung1: TriggerMatch[] = [];
  let userLadderPending: Promise<UserCorrectionLadderResult> | undefined;
  try {
    userText = firingPrompt;
    if (userText) {
      userRung1 = detectUserCorrection(userText);
      // Rung 1 stays authoritative: the meaning stages run only where it
      // matched nothing, so they can add a fire and never change one.
      if (userRung1.length === 0 && !isNominationDisabled()) {
        userLadderPending = startUserCorrectionLadder(userText, detectUserByMeaning, {
          confirm: !isEnvFlagSet(RUNG3_DISABLE_ENV_VAR),
        });
      }
    }
  } catch (err) {
    process.stderr.write(
      `[retrospective-trigger-scanner] User-correction detection error: ${getLoggableErrorSummary(err)}\n`
    );
  }

  let runAssistantText = "";
  // PR #2918 R1: the resolved window is hoisted so the excerpt below reuses the
  // SAME turn that was scanned and deduped. Re-deriving it there was a second
  // source of truth for the turn boundary -- the very shape this task just
  // removed from the dedup key.
  let runTurnLines: TranscriptLine[] = [];
  try {
    // mt#3950: one resolution feeds BOTH the scanned text and the dedup key.
    // Deriving them separately is what let the key name a different turn than
    // the text it was filtering.
    const completedTurn = resolveCompletedTurnWithAnchor(lines, ctx.recordedAnchor);
    const turnLines = completedTurn.turnLines;
    runTurnLines = turnLines;
    if (turnLines.length > 0) {
      runAssistantText = extractAssistantText(turnLines);
      // Assistant-side R-family scan: suppressed when a recent
      // `/retrospective` invocation covers this turn's output.
      if (runAssistantText && !retrospectiveAlreadyInvoked) {
        // Rung 1 + Rung 2 (mt#3408) + Rung 3 (mt#3652). Nomination only ADDS
        // families; the confirm stage only judges nominations; a degraded
        // provider at either rung leaves the deterministic result untouched
        // and is recorded on the calibration line rather than silently
        // dropped.
        assistantScanned = true;
        const detected = await detectAssistant(runAssistantText);
        nominationDegradedReason = detected.degradedReason;
        nominationDegradedDetail = detected.degradedDetail;
        nominatedFamilies = detected.nominatedFamilies;
        nominationEnforcing = detected.enforcing === true;
        confirmedFamilies = detected.confirmedFamilies;
        rung3Outcome = detected.rung3;
        judgedCapture = detected.capture;
        const deduped = filterStopFlagged(
          input.session_id,
          turnKeyFor(
            completedTurn.openingPromptIndex === undefined
              ? undefined
              : lines[completedTurn.openingPromptIndex]
          ),
          detected.matches
        );
        dedupError = deduped.dedupError;
        allMatches.push(...deduped.matches);
      }
    }
  } catch (err) {
    process.stderr.write(
      `[retrospective-trigger-scanner] Assistant-turn detection error: ${err instanceof Error ? err.message : String(err)}\n`
    );
  }

  // User-side scans (correction + method-redirect) stay LIVE regardless of
  // a recent `/retrospective` — user course-correction signals must not be
  // suppressed by a completed retro (PR #2169 R1; mirrors mt#2672's
  // policy that user-correction is not meta-suppressed).
  let userLadder: UserCorrectionLadderResult | undefined;
  let userLadderInjected = false;
  try {
    if (userText) {
      allMatches.push(...userRung1);
      if (userLadderPending !== undefined) {
        userLadder = await userLadderPending;
        if (userInjects && userLadder.confirmed && userLadder.segment !== undefined) {
          allMatches.push({
            family: USER_CORRECTION_FAMILY,
            matchedPhrase: reportedPhrase(userLadder.segment),
          });
          userLadderInjected = true;
        }
      }
      allMatches.push(...detectMethodRedirect(userText, runAssistantText));
    }
  } catch (err) {
    process.stderr.write(
      `[retrospective-trigger-scanner] User-correction detection error: ${err instanceof Error ? err.message : String(err)}\n`
    );
  }

  // Evaluation stream (mt#3652): one record per evaluated turn, FIRED OR NOT.
  // Written directly (not via the GuardOutcome calibration channel) because a
  // calibration record's existence is read as fire-evidence by
  // coverage-receipt.ts — see EVALUATION_LOG's docblock. This is the half a
  // fire-only corpus cannot say: "it stopped happening."
  appendEvaluation(input.cwd, {
    source: "live",
    timestamp: new Date().toISOString(),
    session_id: input.session_id,
    hook: "retrospective-trigger-scanner",
    assistant_scanned: assistantScanned,
    suppressed_by_recent_retro: retrospectiveAlreadyInvoked,
    match_families: allMatches.map((m) => m.family),
    nominated_families: nominatedFamilies,
    confirmed_families: confirmedFamilies,
    ...(rung3Outcome !== undefined ? { rung3: rung3Outcome } : {}),
    ...nominationDegradedFields(nominationDegradedReason, nominationDegradedDetail),
    ...userCorrectionRecordFields(userLadder, userInjects),
    fired: allMatches.length > 0,
  });

  if (allMatches.length === 0) {
    // Two things still have to be recorded when nothing is injectable:
    //
    //  - a DEGRADED Rung 2, or a provider that is down looks identical to a
    //    clean turn (ADR-024's fail-to-Rung-1 invariant: never silent-skip);
    //  - a LOG-ONLY nomination, which by construction never reaches `matches`.
    //    Dropping it here would discard the only signal the calibration review
    //    has to work from, leaving the stage permanently unmeasurable — the
    //    exact shape of a mechanism that exists and produces nothing.
    //
    // The user-prompt ladder owes the same two records for the same reasons.
    if (
      nominationDegradedReason !== undefined ||
      nominatedFamilies.length > 0 ||
      userCorrectionLadderNeedsRecord(userLadder)
    ) {
      return {
        calibration: {
          source: "live",
          timestamp: new Date().toISOString(),
          session_id: input.session_id,
          matches: [],
          nominated_families: nominatedFamilies,
          nomination_enforcing: nominationEnforcing,
          // mt#3652: a populated confirmed_families cannot occur on this
          // branch (a confirmation joins `matches`), but the rung-3 outcome
          // can — e.g. every nomination judged and rejected, or the stage
          // degraded. Both are the stage's precision signal.
          confirmed_families: confirmedFamilies,
          ...(rung3Outcome !== undefined ? { rung3: rung3Outcome } : {}),
          ...nominationDegradedFields(nominationDegradedReason, nominationDegradedDetail),
          // mt#3821: what Rung 2 nominated on, and the identity of the whole
          // text Rung 3 judged. Until this landed the branch recorded neither,
          // which made ~87% of this log's records unclassifiable by anyone.
          ...captureFields(judgedCapture),
          ...userCorrectionRecordFields(userLadder, userInjects),
        },
      };
    }
    return null;
  }

  const firstMatch = allMatches[0];
  let transcriptExcerpt = "";
  let injectedCapture: JudgedInputCapture | undefined;
  if (firstMatch) {
    try {
      const fullText =
        firstMatch.family === "user-correction" || firstMatch.family === "method-redirect"
          ? firingUserPrompt(input, lines)
          : extractAssistantText(runTurnLines);
      const captured = captureInjectedInput(fullText, firstMatch.matchedPhrase);
      transcriptExcerpt = captured.excerpt;
      injectedCapture = captured.capture;
    } catch {
      // fail-open
    }
  }

  // A user-correction match that came through the confirm stage carries a
  // nominated sentence, not a matched pattern, and must be marked as such.
  // Rung 1 and the meaning stages are mutually exclusive on this family, so
  // `userLadderInjected` identifies the match exactly.
  const provenanceConfirmed = userLadderInjected
    ? [...confirmedFamilies, USER_CORRECTION_FAMILY]
    : confirmedFamilies;

  return {
    calibration: {
      // source: "live" — a real runtime fire (vs. a synthetic fixture/replay
      // entry). Consumed by the coverage-receipt done-gate (mt#2554).
      source: "live",
      timestamp: new Date().toISOString(),
      session_id: input.session_id,
      // mt#4102: the per-match rung marker, mirroring the Stop sibling. See
      // `rungProvenance` for why the phrase's rung changes how it must be read.
      matches: allMatches.map((m) => ({
        family: m.family,
        phrase: m.matchedPhrase,
        ...rungProvenance(m.family, nominatedFamilies, provenanceConfirmed),
      })),
      transcript_excerpt: transcriptExcerpt,
      ...userCorrectionRecordFields(userLadder, userInjects),
      // mt#3950: a dedup that failed open is otherwise indistinguishable from a
      // clean no-match, which is what made candidate 3 unfalsifiable from the log.
      ...(dedupError !== undefined ? { dedup_error: dedupError } : {}),
      // mt#3408: which families Rung 2 contributed that Rung 1 missed, and
      // whether the stage degraded. Both are what the precision/recall delta
      // is measured from — a fire with an empty `nominated_families` is a
      // pure Rung-1 fire and unchanged from the pre-Rung-2 baseline.
      // `nomination_enforcing` disambiguates the two readings of a populated
      // list: enforcing means those families CONTRIBUTED to this fire, log-only
      // means they were recorded and deliberately withheld from it.
      nominated_families: nominatedFamilies,
      nomination_enforcing: nominationEnforcing,
      // mt#3652: families whose fire came through the Rung-3 confirm. A fire
      // with empty confirmed_families and empty nominated_families is a pure
      // Rung-1 fire, unchanged from the pre-ladder baseline.
      confirmed_families: confirmedFamilies,
      ...(rung3Outcome !== undefined ? { rung3: rung3Outcome } : {}),
      ...nominationDegradedFields(nominationDegradedReason, nominationDegradedDetail),
      // mt#3821: identity of the text `transcript_excerpt` was cut from — the
      // surface that produced the FIRST match, which is not always the surface
      // Rung 2 scored (a user-correction fire judges the user message).
      ...captureFields(injectedCapture),
    },
    additionalContext: buildReminder(allMatches),
  };
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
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
      `[retrospective-trigger-scanner] OVERRIDE: ack=${overrideVal} session=${input.session_id ?? "unknown"} ts=${ts}\n`
    );
    process.exit(0);
  }

  const transcriptPath = input.transcript_path;
  if (!transcriptPath) {
    process.exit(0);
  }

  let lines: TranscriptLine[];
  try {
    lines = resolveParentTranscriptLinesForPath(transcriptPath, input.agent_id);
  } catch {
    process.exit(0);
  }

  if (lines.length === 0) {
    process.exit(0);
  }

  const allMatches: TriggerMatch[] = [];

  // Check if `/retrospective` was invoked in any of the last K completed
  // turns. mt#3036: widened from same-turn-only to a K=5 turn look-back so
  // multi-turn advisor retrospectives don't false-fire on the output turn's
  // own required taxonomy vocabulary. Scope: ONLY the assistant-side
  // R-family scan below is suppressed — user-correction and method-redirect
  // families stay live (PR #2169 R1; mirrors the mt#2672 policy that
  // user-correction is never meta-suppressed).
  let retrospectiveAlreadyInvoked = false;
  try {
    if (hasRecentRetrospectiveInvocation(lines)) {
      retrospectiveAlreadyInvoked = true;
    }
  } catch {
    // fail-open
  }

  // Surface 1: scan prior assistant turn for trigger phrases (SKIP when a
  // recent /retrospective invocation covers this turn's output).
  let mainAssistantText = "";
  let mainDedupError: string | undefined;
  let mainTurnLines: TranscriptLine[] = [];
  try {
    const completedTurn = resolveCompletedTurnWithAnchor(lines);
    const turnLines = completedTurn.turnLines;
    mainTurnLines = turnLines;
    if (turnLines.length > 0) {
      mainAssistantText = extractAssistantText(turnLines);
      if (mainAssistantText && !retrospectiveAlreadyInvoked) {
        const deduped = filterStopFlagged(
          input.session_id,
          turnKeyFor(
            completedTurn.openingPromptIndex === undefined
              ? undefined
              : lines[completedTurn.openingPromptIndex]
          ),
          detectTriggerPhrases(mainAssistantText)
        );
        mainDedupError = deduped.dedupError;
        allMatches.push(...deduped.matches);
      }
    }
  } catch (err) {
    console.error(
      `[retrospective-trigger-scanner] Assistant-turn detection error: ${getLoggableErrorSummary(err)}`
    );
  }

  // Surface 2: scan current user prompt for correction + method-redirect signals
  try {
    const userText = firingUserPrompt(input, lines);
    if (userText) {
      const correctionMatches = detectUserCorrection(userText);
      allMatches.push(...correctionMatches);
      allMatches.push(...detectMethodRedirect(userText, mainAssistantText));
    }
  } catch (err) {
    console.error(
      `[retrospective-trigger-scanner] User-correction detection error: ${getLoggableErrorSummary(err)}`
    );
  }

  if (allMatches.length === 0) {
    process.exit(0);
  }

  // Log calibration record
  const firstMatch = allMatches[0];
  let transcriptExcerpt = "";
  let injectedCapture: JudgedInputCapture | undefined;
  if (firstMatch) {
    try {
      const fullText =
        firstMatch.family === "user-correction" || firstMatch.family === "method-redirect"
          ? firingUserPrompt(input, lines)
          : extractAssistantText(mainTurnLines);
      const captured = captureInjectedInput(fullText, firstMatch.matchedPhrase);
      transcriptExcerpt = captured.excerpt;
      injectedCapture = captured.capture;
    } catch {
      // fail-open
    }
  }

  appendCalibrationRecord(input.cwd, {
    // source: "live" — a real runtime fire (mt#2554 coverage-receipt gate).
    source: "live",
    timestamp: new Date().toISOString(),
    session_id: input.session_id,
    // mt#4102: unconditionally `rung1`, and that is a claim about this
    // entrypoint rather than a copied default. The CLI path composes
    // `detectTriggerPhrases`, `detectUserCorrection` and `detectMethodRedirect`
    // — all Rung-1 matchers — and never reaches nomination or confirm, so no
    // match here can carry a nominated segment. Marking it explicitly keeps ONE
    // record schema across both entrypoints; a reader who has to remember which
    // one omits the field is back to guessing what a phrase means.
    matches: allMatches.map((m) => ({
      family: m.family,
      phrase: m.matchedPhrase,
      ...rungProvenance(m.family, [], []),
    })),
    transcript_excerpt: transcriptExcerpt,
    ...(mainDedupError !== undefined ? { dedup_error: mainDedupError } : {}),
    ...captureFields(injectedCapture),
  });

  const reminder = buildReminder(allMatches);
  const output: HookOutput = {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: reminder,
    },
  };
  process.stdout.write(JSON.stringify(output));
  process.exit(0);
}

if (import.meta.main) {
  main();
}
