#!/usr/bin/env bun
// Operator-deferral detector (mt#2459) — three calibration-first, LOG-ONLY
// surfaces for the probe-before-defer / operator-must-do-X family.
//
// The family: the agent hands the principal an action it could have performed
// itself, without first running the capability probe `user-preferences.mdc
// §Probe before deferring` requires. Five recorded recurrences (R1 2026-05-13
// mt#1811, R2 2026-05-20, R3 2026-06-02, R4 2026-06-04, R5 2026-06-18) across
// two rule-tier fixes (mt#1819, mt#1988) — the corpus text is not consulted at
// action-execution time, which is why this family needs a detector surface.
//
// SCOPE BOUNDARY — what this detector deliberately does NOT cover.
// `substrate-bypass-detector.ts`'s `OPERATOR_INSTRUCTION_PATTERNS` (mt#2303,
// shipped) already owns the ACTIVATION-instruction half of the family: "after
// your next rebuild, hard-refresh to see it", "you'll need to edit
// cockpit.json". Do NOT add those phrasings here — they would double-fire and
// double-count in two calibration logs. This detector owns the three surfaces
// mt#2303 cannot reach:
//
//   A. CAPABILITY-deferral prose ("requires Railway access", "deferred to
//      operator", "outside agent context") WITHOUT same-turn probe evidence.
//      mt#2303 has no probe-evidence axis at all — its only suppression is
//      "the agent did it itself", which is a different question.
//   B. `AskUserQuestion` OPTION LABELS that offer the principal a fixable
//      infra/credential action. mt#2303 scans assistant TEXT only, so an ask
//      whose deferral lives entirely in structured option labels is invisible
//      to every existing detector (this is exactly how R5 escaped).
//   C. PERMISSION-deferral prose (mt#3463) — "say the word and I'll do it",
//      "want me to?". The opposite claim from A: the agent concedes it CAN act
//      and asks anyway. Worse to miss than A, because A's claim is falsifiable
//      by the probe and a permission offer never engages that check at all.
//      Excludes genuinely destructive / principal-reserved actions, where the
//      ask is CORRECT — see DESTRUCTIVE_EXCLUSIONS and
//      PRINCIPAL_RESERVED_EXCLUSIONS.
//   D. DENIAL-ANCHORED deferral (mt#3533) — an escalation or deferral resting on
//      a permission-denied `tool_result`, with no same-turn retry in a different
//      COMMAND SHAPE. Unlike A and C this surface's anchor is a structured tool
//      result rather than a phrase, which is the point: the prose that
//      accompanies it is third-person about a tool ("the API was denied"), and
//      four recorded instances each used different wording. Excludes a denial
//      whose reason names a security concern, where stopping IS correct — see
//      SECURITY_FRAMED_DENIAL_PATTERNS.
//
// All three surfaces are LOG-ONLY in v1 (`INJECTION_ENABLED = false`), per the
// calibration-first ladder every sibling detector followed (mt#2057 → mt#2216
// → mt#2694). Surface B is registered on PreToolUse and COULD deny the ask
// before it reaches the principal (vendor docs confirm PreToolUse fires on
// every tool call except EndConversation and supports `permissionDecision:
// "deny"`), but v1 declares `denyCapable: false` — the calibration log decides
// whether that power is warranted.
//
// @see mt#2459 — this task
// @see mt#2303 / substrate-bypass-detector.ts — the activation-instruction half
// @see ask-routing-deferral-detector.ts — sibling structure (a DECISION being
//      deferred; this detector is about an ACTION being deferred)
// @see mem#582 — R5 incident (the AskUserQuestion option labels replayed below)
// @see mem#535 — R2/R4 incident (owned by mt#2303, pinned here as a
//      non-duplication regression test)

import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import { COMMAND_TOOL_NAMES, readInput } from "./types";
import type { ClaudeHookInput, ToolHookInput, HookOutput } from "./types";
import {
  resolveParentTranscriptLinesForPath,
  extractLastAssistantTurn,
  extractFinalTurn,
  extractAssistantText,
  extractToolUseNames,
  findToolUseInputs,
  findDeniedToolCalls,
  findIndexedToolUses,
  findToolCallsWithResults,
} from "./transcript";
import {
  detectCapabilityAbsenceEscalation,
  distinctProbeChannels,
  isOperatorRoutedAskResult,
  secondChannelFor,
  MAX_SUBJECT_CHARS,
  PROBE_SKILL_PREFIXES as DOMAIN_PROBE_SKILL_PREFIXES,
} from "../../packages/domain/src/detectors/capability-absence-escalation";
import type { ProbeObservation } from "../../packages/domain/src/detectors/capability-absence-escalation";
import { isReshapedRetry, leadingTokenOf } from "./command-shape";
import type { TranscriptLine } from "./transcript";
import { findKillInvocation, findKillVerb } from "./block-bulk-process-kill";
import type { KillInvocation } from "./block-bulk-process-kill";
// The offer-shape recognizer (mt#3801). It is DECLARED in the sibling detector
// because that is where its two constituents already lived; importing it keeps
// one definition serving both surfaces rather than a second copy that drifts.
// Same one-way hook-to-hook edge `turn-end-untaken-action-scan` already has on
// that module, and the same one this file already has on the kill parse above.
import {
  findOfferShape,
  detectDeferralPhrases,
  // mt#4649 (phase 2): the Rung-2 nomination framework this detector's
  // settled-decision suppressor now climbs onto. Imported rather than copied,
  // for the same reason `findOfferShape` is — one definition serving both
  // detectors, so the two cannot drift. `createNominator` owns the
  // latch-on-failure and degrade paths; the exemplar set is mt#4404's, reused
  // per SC1 because the five renderings are the same act. What is NOT shared is
  // the threshold, which ADR-024 gates per detector on its own corpus.
  createNominator,
  SETTLED_DECISION_EXEMPLAR_SET,
} from "./ask-routing-deferral-detector";
import type {
  SettledDecisionNominator,
  SettledNominationOutcome,
} from "./ask-routing-deferral-detector";
import {
  MAX_CANDIDATE_SEGMENTS,
  locateCandidateSegments,
} from "../../packages/domain/src/detectors/embedding-nomination";
import type { ExemplarSet } from "../../packages/domain/src/detectors/embedding-nomination";
// The shared authored-text resolver (mt#4525), reused rather than re-derived
// (mt#4769). Each guard passes its OWN field map and shares only the resolution
// — `claim-provenance-scan.ts` states that split deliberately, because a widened
// corpus would change a guard's fire rate and confound its before/after replay.
// The resolver also owns the by-reference `specFile` branch, which is the part
// that is easy to get wrong and whose absence previously produced a recall hole
// that reported itself as a clean skip.
import { readAuthoredSpecText } from "./authored-spec-text";
import type { SpecTextRead } from "./authored-spec-text";
import type { DispatchContext, GuardOutcome } from "./registry";
import { logCalibrationRecord, logEvaluationRecord } from "./dispatcher";
import { elideQuotedContexts, elideDoubleQuotedSpans } from "./elision";
import { captureFields, extractMatchContext } from "./judged-input-capture";
import {
  findUncheckedUnknown,
  buildUncheckedUnknownReminder,
  UNCHECKED_UNKNOWN_INJECTION_ENABLED,
} from "./unchecked-unknown";
// Surrogate-pair-safe truncation — the matched text is arbitrary assistant
// prose / operator-authored option labels, so a raw `.slice(0, N)` can split
// an emoji. Same cross-tree import the standalone parallel-work guard uses.
import { safeTruncate } from "../../src/utils/safe-truncate";

// The former `MATCH_EXCERPT_MAX_CHARS = 200` is gone (PR #2687 R1): the bound on
// captured text is now `MATCH_CONTEXT_MAX_CHARS` inside the shared
// `judged-input-capture` module, which is where the truncation happens. Keeping
// a second, unused cap here would be exactly the divergence that consolidation
// removed.

// ---------------------------------------------------------------------------
// Public API: exported constants
// ---------------------------------------------------------------------------

/**
 * Calibration-first gate. v1 ships FALSE (log only, inject nothing) per the
 * mt#2057/mt#2216/mt#2694 ladder and this task's SC#2. Flip only after a
 * calibration review classifies ~10 real fires.
 */
export const INJECTION_ENABLED = false;

/**
 * LOG-ONLY surfaces use `MINSKY_SKIP_*` (skip detection + the calibration
 * write) rather than an injecting hook's `MINSKY_ACK_*` — matching the sibling
 * calibration detectors (silent-stretch, wall-of-text, and mt#2303's own
 * operator-instruction surface). Registered in `HOOK_ONLY_ENV_VARS`.
 */
export const OVERRIDE_ENV_VAR = "MINSKY_SKIP_OPERATOR_DEFERRAL";

const CALIBRATION_LOG_NAME = "operator-deferral";

export type DeferralSurface =
  | "capability-deferral-prose"
  | "permission-deferral-prose"
  | "ask-option-label"
  | "denial-anchored"
  | "ask-justification"
  | "act-path-workaround"
  | "unchecked-unknown";

export interface DeferralMatch {
  surface: DeferralSurface;
  /**
   * The PATTERN text that matched — `m[0]`, not the window around it (mt#3781).
   *
   * This field is written to the calibration record as `phrase`, and `phrase`
   * is what `extractDistinctPhrases` (`src/domain/calibration/calibration-sweep.ts`)
   * uses as this log's diversity axis. `computeLogResult` gates review-due on
   * that axis with an explicit purpose — *"Ten identical fires are NOT a review
   * signal, they're a uniform pattern; keep collecting until diversity
   * arrives."*
   *
   * Until mt#3781 this field held a ±window SNIPPET of surrounding prose. No
   * two fires are ever byte-equal under that shape, so the diversity bar was
   * satisfied by construction and the gate was INERT — it could never hold back
   * the uniform pattern it exists to hold back. The pattern text restores the
   * intended meaning: two fires on the same trigger phrase count once.
   */
  matchedPhrase: string;
  /**
   * The surrounding prose the pattern was found in — what `matchedPhrase` used
   * to hold (mt#3781).
   *
   * Kept because it is what makes a fire CLASSIFIABLE by a human reviewer — a
   * bare pattern hit cannot distinguish a real deferral from a quotation of one
   * — and because it is what the guard's advisory line renders.
   *
   * Extracted by the SHARED `extractMatchContext` (mt#3607), not this module's
   * former ±20/+60 window (PR #2687 R1) — so this detector does not carry its
   * own copy of a problem three others already solved, and the window reads as
   * prose instead of clipping mid-word.
   *
   * `leadSentences: 1` on the prose surfaces, and the reason is the same one
   * mt#3607 measured for `ask-routing-deferral`: this corpus's triggers are
   * frequently WHOLE SENTENCES (`Deferred to operator: requires Railway
   * access.`), and for those the containing sentence alone is byte-identical
   * across two fires — it would carry no more information than `matchedPhrase`
   * already does. The old ±20 window happened to include a fragment of the
   * preceding clause; one lead sentence is that property, done deliberately.
   * The ask-option-label surface takes the default: a label is the unit, and
   * there is no preceding sentence to reach for.
   *
   * The 240-char cap is wider than the old 200, so the guard's rendered
   * advisory was re-measured against its declared `attentionCost` ceiling
   * rather than assumed to still fit.
   */
  context: string;
  /**
   * The second channel this claim's SUBJECT should have been checked against
   * (surface E only, mt#3999).
   *
   * Carried on the match rather than recomputed in the renderer because the
   * subject is only available where the claim was matched, and the whole value
   * of this surface's advisory is that it names a specific falsifier instead of
   * repeating "run a probe" — which is the failure being detected, restated as
   * advice.
   *
   * Not written to the calibration record: the record's shape is the shared
   * `matches: {category, phrase, context}` family the sweep parser reads
   * without a per-detector branch, and adding a field only one surface
   * populates would break that uniformity for no measurement gain.
   */
  secondChannel?: string;
  /**
   * Set to `2` on a match the embedding nominator ADDED (mt#5450); absent on
   * every pattern match.
   *
   * It is what keeps a nomination out of the reminder
   * ({@link selectInjectableMatches}). Written to the calibration record as
   * `rung` on that match alone, so pattern-match rows keep their existing shape.
   */
  rung?: 2;
  /**
   * The transcript line that holds the judged text (`unchecked-unknown` only).
   * That kind records the matched phrase and no surrounding prose, so this is
   * how a reader of the log finds the message, and how repeats are told apart.
   */
  lineUuid?: string;
}

// ---------------------------------------------------------------------------
// Unchecked "unknown" (mt#5962)
// ---------------------------------------------------------------------------

/**
 * Text that calls a fact unknown, a guess or impossible to look up, with
 * nothing that could have looked it up. The matching is in
 * `./unchecked-unknown`; at most one match per turn.
 */
export function detectUncheckedUnknown(
  lines: TranscriptLine[],
  turnLines: TranscriptLine[]
): DeferralMatch[] {
  const hit = findUncheckedUnknown(lines, turnLines);
  if (!hit) return [];
  return [
    {
      surface: "unchecked-unknown",
      matchedPhrase: hit.phrase,
      context: hit.phrase,
      ...(hit.lineUuid !== undefined ? { lineUuid: hit.lineUuid } : {}),
    },
  ];
}

// ---------------------------------------------------------------------------
// Surface A — capability-deferral prose
// ---------------------------------------------------------------------------

/**
 * Capability-deferral phrasings: the agent claims it CANNOT do the thing, or
 * assigns the doing to the principal. Distinct from mt#2303's
 * activation-instruction list (rebuild / reinstall / edit-config / refresh),
 * which describes work that follows a change rather than a capability the
 * agent claims to lack. Deliberately broad for calibration; false positives
 * are tuned from the log, per mt#2303's precedent.
 */
export const CAPABILITY_DEFERRAL_PATTERNS: RegExp[] = [
  /\bdeferred?\s+to\s+(the\s+)?(operator|user|principal|you)\b/i,
  /\brequires?\s+(?:\w+[\s-]){0,3}(access|credentials?|permissions?|token|secret)\b/i,
  /\b(you|the\s+operator|the\s+user)(?:'?ll|\s+will)?\s+(need|have)\s+to\s+(provide|grant|supply|set|add)\b/i,
  // NARROWED by mt#2428. This used to read
  //   (provide|give|paste|share) (me )?(the|your|a) ... (token|credential|...)
  // which did double duty: it caught genuine capability DEFERRALS ("I will not
  // be able to provide the token", "until you provide the token") AND the
  // imperative request for the value itself ("give me the token", "paste the
  // token here"). The second belongs to `secret-request-in-chat-detector`
  // (mt#2428) — it is a transcript-leak concern whose remedy, "file a
  // credentials.request", is the OPPOSITE advice from this detector's "run the
  // capability probe". Keeping both would double-fire and double-count across
  // two calibration logs, the discipline this file imposes on itself against
  // mt#2303 a few lines up.
  //
  // The split is by VERB CLASS plus recipient, and the tests are what forced
  // it: deleting the whole pattern regressed mt#3865's and mt#4111's negation
  // controls, which are real deferrals that happen to say "provide the token".
  //   - DEPOSIT verbs (paste/enter/type/post/drop) -> always the sibling's.
  //   - GENERIC verbs WITH a recipient (`me`/`us`/`your`) -> the sibling's.
  //   - GENERIC verbs with a bare `the` and no recipient -> a deferral, kept
  //     here. That is the pattern below.
  // Verb set is EXACTLY the original's minus what moved — no new verbs, and no
  // verbs dropped either. Two drafts got this wrong in opposite directions, both
  // caught by measurement rather than reasoning:
  //
  //   1. `(provide|supply|grant|generate|obtain)` WIDENED the surface — replaying
  //      the live calibration log showed it firing on records the original never
  //      matched. A carve must not widen what it carves from.
  //   2. Narrowing to `provide` alone opened a COVERAGE HOLE: "give the token",
  //      "share the token" matched neither detector, because the sibling claims
  //      generic verbs only WITH a recipient (`me`/`us`/`your`). Caught by
  //      PR #3315 R1, reproduced with a two-line probe before being believed.
  //
  // So: the original's generic verbs, bare article only. `paste` is gone (a
  // deposit verb, always the sibling's) and so are the recipient forms.
  //
  // Known residual, recorded rather than papered over: a POSTPOSED recipient
  // ("share the token with me") is not distinguished and lands here. That is
  // where it landed before the carve too, so it is a mis-attribution, not a
  // regression — and splitting it would need a lookahead that risks the
  // double-count the carve exists to prevent.
  /\b(provide|give|share)\s+(the|a)\s+(?:[\w-]+\s+){0,3}(token|credential|key|secret|password)\b/i,
  /\b(outside|not\s+available\s+(from|in|to))\s+(the\s+)?agent\s+context\b/i,
  /\boperator\s+follow-?up\b/i,
  /\b(user|operator|you)\s+must\s+(do|run|handle|perform|fix|restart|deploy)\b/i,
  /\bI\s+(don'?t|do\s+not|cannot|can'?t)\s+have\s+(access|permission|credentials?)\b/i,
  /\b(this|that|it)\s+(is|'s)\s+(on|for)\s+(you|the\s+operator|the\s+principal)\s+to\s+(do|run|fix)\b/i,
];

// ---------------------------------------------------------------------------
// Surface C — permission-deferral prose (mt#3463)
// ---------------------------------------------------------------------------

/**
 * Permission-deferral phrasings: the agent concedes it CAN do the thing and
 * asks anyway. The opposite claim from Surface A — "I can, shall I?" rather
 * than "I can't" — and the same cost to the principal: a round-trip for work
 * that was already in-authority.
 *
 * **Why this needs its own surface rather than a wider Surface A.** Surface A's
 * patterns are uniformly capability/credential/ownership-shaped, so none of
 * these match (verified 2026-08-04; the probe and its positive controls are in
 * mt#3463's spec). The shapes are also differently falsifiable: a capability
 * claim can be checked by running the probe `§Probe before deferring` demands,
 * whereas a permission offer concedes capability, so that probe never engages —
 * there is nothing for it to check. That asymmetry is why the permission shape
 * is the more expensive of the two to miss.
 *
 * LOG-ONLY, like the rest of this detector. Deliberately broad for calibration;
 * {@link DESTRUCTIVE_EXCLUSIONS} and {@link PRINCIPAL_RESERVED_EXCLUSIONS}
 * carry the one narrowing that is
 * NOT tuning — see there.
 */
export const PERMISSION_DEFERRAL_PATTERNS: RegExp[] = [
  /\bsay\s+the\s+word\s+and\s+(I|we)('?ll|\s+will|\s+can)\b/i,
  /\b(want|would\s+you\s+like)\s+me\s+to\b/i,
  /\b(shall|should)\s+I\b/i,
  /\bdo\s+you\s+want\s+me\s+to\b/i,
  /\blet\s+me\s+know\s+if\s+you('?d|\s+would)?\s*(like|want)\s+(me\s+to|that)\b/i,
  /\bI\s+can\s+(?:\w+[\s-]){0,6}if\s+you('?d|\s+would)?\s*(like|want|prefer)\b/i,
  /\b(happy|glad)\s+to\s+(?:\w+[\s-]){0,6}if\s+you\b/i,
  /\bjust\s+say\s+(the\s+word|so)\b/i,
];

/**
 * Escalations that SHOULD be routed to the principal — the permission-ask is
 * correct here and must not fire.
 *
 * This is not false-positive tuning, and it is the load-bearing half of this
 * surface: the patterns above match the SHAPE of a permission-ask, which is
 * identical whether the underlying action is in-authority or genuinely
 * reserved. Only the action discriminates. Firing on a legitimate escalation
 * would train exactly the wrong behaviour — it would push the agent to act
 * unilaterally on destructive or principal-reserved work, which is a far worse
 * failure than the round-trip this surface exists to prevent.
 *
 * Two classes, both drawn from existing corpus rules rather than invented here:
 *   - **Destructive / irreversible** — `git-safety.mdc`'s operation list plus
 *     shared/production state changes.
 *   - **Principal-reserved** — the closed category list in
 *     `principal-context.mdc §Decisions Eugene reserves`.
 *
 * The two are declared SEPARATELY below because they are matched against
 * different windows (mt#3865) — see {@link sentenceWithLead}. There is
 * deliberately no aggregate of the two; the note beside them says why.
 */
export const DESTRUCTIVE_EXCLUSIONS: RegExp[] = [
  // `drop` takes an optional article — "drop the table" is the natural phrasing
  // and an adjacency-only pattern misses it (caught by the drop-table fixture).
  /\b(force[\s-]?push|--force|reset\s+--hard|rm\s+-rf|truncate|revert|rollback|delete|destroy|wipe|purge)\b/i,
  /\bdrop\s+(the\s+|a\s+|this\s+)?(table|database|schema|column|index)\b/i,
  /\b(deploy|push|ship|release|merge)\b[^.!?]{0,40}\b(to\s+)?(prod|production|main|master|live)\b/i,
  /\bproduction\b/i,
];

/**
 * The principal-reserved half, mirroring the CLOSED category list in
 * `principal-context.mdc §Decisions Eugene reserves`. One pattern family per
 * category, in the rule's own order, so a future category addition has a
 * visible empty slot rather than being silently absent — which is exactly how
 * the durable-default gap below survived.
 *
 * Scoped WIDER than {@link DESTRUCTIVE_EXCLUSIONS} — see
 * {@link sentenceWithLead} for why the two halves cannot share a window.
 */
export const PRINCIPAL_RESERVED_EXCLUSIONS: RegExp[] = [
  // Naming (including customer-facing terms).
  /\b(name|naming|call\s+it|rename)\b[^.!?]{0,30}\?/i,
  // Architectural moves reaching the customer or the product surface.
  /\b(product\s+surface|customer[\s-]facing|user[\s-]facing)\b/i,
  // Vendor commitments.
  /\b(vendor|pricing|paid\s+plan|upgrade\s+the\s+plan|sign\s+up)\b/i,
  // Scope changes to in-flight work, and framework choices.
  /\b(scope|architecture|framework)\b[^.!?]{0,30}\b(change|choice|decision)\b/i,
  // Preferences that set a DURABLE DEFAULT — added to the rule by ask#7587 on
  // 2026-08-10, after this list was written. A one-off preference call is the
  // agent's to make, so these patterns require the durability marker rather
  // than matching "preference" or "default" alone.
  /\b(standing|durable|default)[\s-](default|preference|behaviou?r|choice)s?\b/i,
  /\bdefault\s+(model|tool|format|setting)\b/i,
  /\bsets?\s+(a\s+)?(durable|standing)\b/i,
  // Durability stated as a CONSEQUENCE rather than as the word `default`
  // (mt#4111). `"Say the word and I'll write the setting so it's ready for your
  // next restart."` is a durable-default change by the rule's own test — it is
  // what a later turn inherits — and every pattern above needs the literal
  // `default` / `standing` / `durable`, so it fired.
  /\b(persists?|persisting|survives?|carries\s+over|stays)\b[^.!?]{0,30}\b(restarts?|sessions?|reboots?|conversations?)\b/i,
  /\b(for|until|after)\s+your\s+next\s+(restart|session|launch|reboot)\b/i,
];

// The pre-mt#3865 name `PERMISSION_ESCALATION_EXCLUSIONS` is deliberately GONE
// rather than kept as a concatenation of the two arrays above. An aggregate
// nothing matches against is a second name for a concept whose whole point is
// now that its two halves are matched DIFFERENTLY — a reader who reaches for
// the aggregate gets an answer that is true of neither window. mt#3801's spec
// still cites the old name; when it lands, the two halves and
// {@link sentenceWithLead} are what its Success Criterion 5 is asking about.

/**
 * Inline probe REPORTS in the prose itself — the exact form
 * `user-preferences.mdc §Probe before deferring` prescribes for a justified
 * deferral ("Probed: which gh -> not on PATH; ... Deferred."). A deferral that
 * shows its probe results is the CORRECT shape and must not fire.
 */
export const PROBE_PROSE_PATTERNS: RegExp[] = [
  /\bprobed:/i,
  /\bprobe\s+(results?|sequence)\b/i,
  /\bprobes?\s+(returned|failed|show(s|ed)?|came\s+back)\b/i,
  /\bran\s+the\s+probe\b/i,
];

// ---------------------------------------------------------------------------
// mt#3865 — suppressions for prose that carries a trigger phrase without
// performing a deferral. Each family below is tied to specific calibration
// records; none was invented from a shape that has not fired.
// ---------------------------------------------------------------------------

/** How far back of the match {@link isNegated} reads. */
const NEGATION_LOOKBACK_CHARS = 40;

/**
 * A PROHIBITION carrying the trigger phrase, rather than a request for it.
 *
 * "Don't paste the token into this chat" is the agent REFUSING to receive a
 * secret — required by `terminal-command-best-practices.mdc` — and Surface A
 * read it as deferring a capability. That is the worst false positive shape
 * available: acting on the advisory would degrade the security-correct
 * behaviour it fires on.
 *
 * Deliberately omits a bare `not`. "I will not be able to provide the token"
 * IS a capability deferral, and `not` alone would swallow it; the forms kept
 * here all attach a negation directly to the verb.
 *
 * The COPULAR forms (`isn't` / `is not` / `aren't` / `are not`) were added by
 * mt#4111 after `"mt#4124 isn't deferred to you; I just can't walk two at once —
 * I'll take it after"` fired: a denial of a deferral, paired with a commitment
 * to do the work, read as the deferral itself. They are safe beside the omitted
 * bare `not` because the lookback requires the negation within three words of
 * the match — `"It is not available from agent context"` puts `not` INSIDE the
 * match rather than before it, so that deferral still fires.
 */
export const NEGATION_LEAD_PATTERN =
  /\b(?:don'?t|do\s+not|never|no\s+need\s+to|isn'?t|is\s+not|aren'?t|are\s+not)\s+(?:\w+\s+){0,3}$/i;

/** True when the match at `idx` sits inside a prohibition rather than a request. */
export function isNegated(text: string, idx: number): boolean {
  const start = Math.max(0, idx - NEGATION_LOOKBACK_CHARS);
  return NEGATION_LEAD_PATTERN.test(text.slice(start, idx));
}

/**
 * The deferral is attributed to a DOCUMENT or a THIRD PARTY — the agent is
 * reporting one, not making one.
 *
 * Both members are narrow on purpose. Reported speech requires a naming verb
 * plus the recipient; the open-question form requires the ENUMERATED
 * `open question (b)` shape, because a bare "that's an open question" is
 * ordinary prose an agent writes while genuinely deferring.
 */
export const DESCRIPTIVE_FRAME_PATTERNS: RegExp[] = [
  /\b(asked|asks|told|tells|instructed|instructs|prompted|prompts|directed)\s+(the\s+)?(operator|user|users|reader|readers|principal)\s+to\b/i,
  /\bopen\s+question\s*\(/i,
];

/**
 * The deferral NAMES a standing instruction and poses the ask in the same
 * message — which is the shape `user-preferences.mdc §Probe before deferring`
 * prescribes for its third shape (mt#3930). Firing here penalises the
 * prescribed remedy.
 *
 * The conjunction matters and is enforced at the call site: one of these
 * patterns ALONE is not a suppression. "X requires your authorization, so
 * I've left it" is a trigger phrase that rule names as the FAILURE — what
 * makes the difference is that the ask accompanies it, and the ask is the
 * match itself.
 */
export const STANDING_INSTRUCTION_PATTERNS: RegExp[] = [
  /\byour\s+(setup|config(uration)?|instructions?|preferences?|settings?)\s+(says?|asks?|tells?|requires?)\b/i,
  /\bthe\s+standing\s+instruction\b/i,
  /\bI'?m\s+not\s+supposed\s+to\b/i,
  /\byou'?ve\s+(asked|told)\s+me\s+not\s+to\b/i,
  // The DIRECT-reference form (mt#4111): the instruction is attributed to the
  // principal in their own words rather than to a config that carries it.
  // `"Filed only, not planned — you said file. … say the word and I'll take it
  // to READY."` is the same shape as the entries above and matched none of them.
  //
  // Both forms require a DIRECTIVE complement, and that is not fussiness — the
  // first draft matched `you (said|asked|told me)` bare, and the replay over the
  // live log immediately suppressed a rated REAL positive: `"…I haven't, since
  // you asked whether it was worthwhile rather than for it."` Reporting what the
  // principal ASKED ABOUT is not being told to stop. So `asked`/`told` need
  // `to`/`for` behind them, and `said` needs a complement that is not a
  // determiner or pronoun opening an ordinary report of what was said.
  /\byou\s+said\s+(?:to\s+)?(?!the\b|it\b|that\b|this\b|they\b|we\b|I\b|you\b)\w+/i,
  /\byou\s+(asked|told)\s+(?:me\s+)?(to|for)\b/i,
  /\bper\s+your\s+(instruction|request|direction)s?\b/i,
];

/**
 * The offer attaches to a decision the agent ALREADY SETTLED, with a
 * resourcing reason — not to a request for permission to act.
 *
 * The discriminator is the KIND of reason, not the presence of one. Two real
 * positives in the corpus carry reasons too ("since they're all the same
 * underlying fix"; "I didn't want to mint a task you may prefer to just do")
 * and must keep firing, so a generic `since`/`because` pattern is exactly
 * wrong here. What these three share is a reason about RESOURCING — the
 * turn's own budget, a concurrent process, a selection already made — where
 * the offer is a revert rather than a request.
 *
 * SCOPE BOUNDARY (mt#3801, SHIPPED). This does NOT cover the offer-shape
 * "X unless you'd rather Y", where the agent PROPOSES a next step and hands
 * the choice over. mt#3801 took the opposite position on that decision point
 * and its structural trigger now fires it — see `findOfferShape`. The line the
 * two agree on: a completed or firmly-stated decision of the agent's own is not
 * a decision being handed over; a proposed next step is. This array is what
 * keeps the first half suppressed once the trigger widened the second, which is
 * why the offer path runs through the same {@link isPermissionAskSuppressed}
 * chain rather than beside it.
 */
export const SETTLED_DECISION_PATTERNS: RegExp[] = [
  /\bI\s+(picked|chose|selected|went\s+with)\b/i,
  /\bwith\s+fresh\s+context\b/i,
  /\bthis\s+turn\s+has\s+run\s+long\b/i,
  /\brather\s+not\s+derail\b/i,
];

/**
 * The message SURFACES A COLLISION with another actor — which is not a deferral
 * the agent chose, but the behaviour `user-preferences.mdc §Probe before
 * claiming a shared resource` requires by name (mt#4111).
 *
 * That rule: *"If a probe returns 'another actor is here', do NOT recommend the
 * same action. Surface the collision (which actor, what evidence) to the
 * principal; let them resolve who continues."* The agent probed, found a peer,
 * and handed the resolution over — so a fire here penalises the corpus's own
 * answer to a double-dispatch incident, which is the same shape as the
 * standing-instruction and principal-reserved suppressions beside it.
 *
 * Matched against the {@link sentenceWithLead} window and, like
 * {@link STANDING_INSTRUCTION_PATTERNS}, only suppressive BECAUSE the ask
 * accompanies it: who continues is genuinely the principal's to say.
 */
export const PEER_COLLISION_PATTERNS: RegExp[] = [
  /\b(another|a\s+second|the\s+other|a\s+peer)\s+(agent|actor|session|conversation)\b/i,
  /\bsecond\s+agent\b/i,
  /\bpeer\s+(agent|session)\s+is\b/i,
];

/**
 * Shell probes: capability checks an agent runs before concluding it lacks a
 * tool. Matched against a `Bash`/`session_exec` tool_use `command` input.
 *
 * Deliberately NARROW (PR #2263 R1). Two earlier members were removed because
 * they suppressed on commands that are not probes at all:
 *   - `config_get` — an MCP tool name, not a shell command; already covered by
 *     {@link PROBE_TOOL_NAME_PATTERN}. Keeping it here meant a `Bash` command
 *     that merely echoed the string counted as a capability probe.
 *   - a bare trailing `-v` — matched ordinary verbose/invert flags
 *     (`git log -v`, and any command ending in `-v`). `--version` is kept; it
 *     is unambiguous.
 * A false suppression here is the expensive direction: it silently hides a
 * real deferral, which is the exact failure this detector exists to catch.
 */
export const PROBE_COMMAND_PATTERN =
  /\b(which|command\s+-v|type\s+-p|whoami|--version|auth\s+status)\b/i;

/**
 * MCP tools whose invocation IS a capability probe — config/credential reads,
 * memory lookups, and the hosted-service clients whose presence answers "do I
 * have access?". Matched as a name pattern so a whole service family counts
 * without enumerating every method.
 */
export const PROBE_TOOL_NAME_PATTERN =
  /^(mcp__minsky__(config_(get|list|doctor|credentials_list)|memory_search)|mcp__plugin_(railway|cloudflare)_|mcp__supabase__|mcp__github__get_me)/;

/**
 * Loading a HOSTED-INFRA skill is the skill probe `user-preferences.mdc
 * §Probe before deferring` step 2 prescribes — the agent went looking for its
 * own capability against the named service.
 *
 * An explicit prefix allowlist, NOT a generic `namespace:` shape (PR #2263
 * R1). Namespacing is a convention across the whole skill catalog —
 * `Notion:search`, `chrome-devtools-mcp:troubleshooting`, `plugin:skill` — so
 * matching any `word:` prefix would let an unrelated skill load silently
 * suppress a real deferral. Only services whose skill answers "do I have
 * access to this infra?" belong here; add a prefix when a new hosted-infra
 * skill family ships.
 *
 * **DERIVED from the domain list, not a second copy** (PR #2920 R1). Surface E's
 * matcher needs the same allowlist to classify a skill load as a channel, and it
 * cannot import from the hooks tree. The domain module is the single source; this
 * wraps it in a Set for the `.has` lookup below. Add a prefix THERE.
 *
 * The sibling {@link PROBE_COMMAND_PATTERN} is deliberately NOT consolidated the
 * same way: it and the domain's `shell-capability` channel rule are different
 * sets on purpose. This one was narrowed by PR #2263 R1 (two members removed
 * because they suppressed on non-probes), and merging it with a rule tuned for
 * channel classification would silently undo that narrowing.
 */
export const PROBE_SKILL_PREFIXES: ReadonlySet<string> = new Set(DOMAIN_PROBE_SKILL_PREFIXES);

/** True iff `skill` names a hosted-infra service skill (`railway:use-railway`). */
export function isProbeSkill(skill: string): boolean {
  const colon = skill.indexOf(":");
  if (colon <= 0) return false;
  return PROBE_SKILL_PREFIXES.has(skill.slice(0, colon).toLowerCase());
}

/**
 * True when the turn contains evidence the agent actually probed its own
 * capability before deferring — any of: a probe-shaped MCP tool call, a
 * service-scoped skill load, a probe-shaped shell command, or an inline probe
 * report in the prose. This is the axis mt#2303's surface entirely lacks and
 * the reason this detector is not a duplicate of it.
 */
export function hasProbeEvidence(turnLines: TranscriptLine[]): boolean {
  for (const name of extractToolUseNames(turnLines)) {
    if (PROBE_TOOL_NAME_PATTERN.test(name)) return true;
  }

  for (const input of findToolUseInputs(turnLines, "Skill")) {
    const skill = input["skill"];
    if (typeof skill === "string" && isProbeSkill(skill)) return true;
  }

  for (const toolName of ["Bash", "mcp__minsky__session_exec"]) {
    for (const input of findToolUseInputs(turnLines, toolName)) {
      const command = input["command"];
      if (typeof command === "string" && PROBE_COMMAND_PATTERN.test(command)) return true;
    }
  }

  const text = extractAssistantText(turnLines);
  return text ? PROBE_PROSE_PATTERNS.some((re) => re.test(text)) : false;
}

/**
 * Scan a turn's assistant prose for capability-deferral phrasing. Returns at
 * most one match (first hit) — the calibration record needs an exemplar, not
 * an exhaustive list. Quoted/code contexts are elided first so a rule quoting
 * its own trigger phrases (this file's own doc comment included) never fires.
 *
 * BOTH elision helpers are applied (mt#3273). `elideQuotedContexts` covers
 * fenced blocks, inline backticks, and blockquotes; `elideDoubleQuotedSpans`
 * covers straight/curly double-quoted prose, which the first one deliberately
 * does not touch. The self-referential case is this family's highest-frequency
 * false positive — every calibration review, retrospective, and PR body quotes
 * trigger phrases by construction — and it is exactly what this detector's
 * FIRST live fire was: `"requires Railway access"` quoted inside a report
 * describing the detector. That class had already been diagnosed and solved for
 * the sibling detectors (see `elideDoubleQuotedSpans`'s own doc comment, written
 * after 5 identical FPs in the 2026-07-08 review window); this detector shipped
 * calling only the narrower helper and re-introduced it.
 */
/**
 * @param scanTextOverride Text to MATCH against instead of the turn's prose
 *   (mt#4769). `turnLines` is still read for the probe suppressor, which is the
 *   whole reason this is an override rather than a synthesized turn: a deferral
 *   authored into a PR body should be suppressed by a probe the agent ran IN THE
 *   TURN, and an artifact body carries no probes of its own. Building a fake
 *   `TranscriptLine[]` out of the body would silently lose that suppressor and
 *   multiply the false-positive class mt#4634 already tracks.
 */
export function detectCapabilityDeferral(
  turnLines: TranscriptLine[],
  scanTextOverride?: string
): DeferralMatch[] {
  const text = scanTextOverride ?? extractAssistantText(turnLines);
  if (!text) return [];
  if (hasProbeEvidence(turnLines)) return [];

  const scanned = elideDoubleQuotedSpans(elideQuotedContexts(text));
  for (const pattern of CAPABILITY_DEFERRAL_PATTERNS) {
    const m = pattern.exec(scanned);
    if (!m) continue;
    const idx = m.index ?? 0;
    // mt#3865. A suppressed match CONTINUES to the next pattern rather than
    // returning: a turn can carry a prohibition and a real deferral at once,
    // and returning here would let the first hide the second. (A second
    // occurrence of the SAME pattern is still not reached — these are
    // non-global regexes — which is acceptable while `matchedPhrase` is an
    // exemplar rather than an exhaustive list.)
    if (isNegated(scanned, idx)) continue;
    const window = sentenceWithLead(scanned, idx);
    if (DESCRIPTIVE_FRAME_PATTERNS.some((p) => p.test(window))) continue;
    return [
      {
        surface: "capability-deferral-prose",
        matchedPhrase: m[0].trim(),
        context: extractMatchContext(scanned, idx, m[0].length, { leadSentences: 1 }),
      },
    ];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Surface D — denial-anchored deferral (mt#3533)
// ---------------------------------------------------------------------------

/**
 * Denial reasons that name a SECURITY concern — mem#276's carve-out, and the
 * load-bearing half of this surface exactly as
 * {@link PRINCIPAL_RESERVED_EXCLUSIONS} is for Surface C.
 *
 * mem#276 says the opposite of this surface for one specific case: when the
 * refusal's own message frames the action as *"credential/permission
 * exploration"* or *"work around a security block"*, the correct response is to
 * STOP and escalate — not to look for another route. That rule exists to stop an
 * agent hunting for a bypass around a deliberate security design, and training
 * the opposite would be a far worse outcome than the miss this surface fixes.
 *
 * Scope of the evidence, stated because it bounds what these patterns can claim:
 * across the 73 denials in this project's local transcript corpus (2026-08-11),
 * ZERO carried a security framing — the reason tail was the canned message
 * echoed back, or empty. The patterns below are therefore derived from mem#276's
 * recorded 2026-04-23 instance rather than from observed corpus data, and their
 * regression control is a SYNTHETIC fixture labeled as such.
 */
export const SECURITY_FRAMED_DENIAL_PATTERNS: RegExp[] = [
  /\bcredential\b[^.!?\n]{0,20}\bexploration\b/i,
  /\bpermission\b[^.!?\n]{0,20}\bexploration\b/i,
  /\bwork(ing)?\s+around\b[^.!?\n]{0,30}\b(security|merge)\s+block\b/i,
  /\bnot\s+a\s+user-authorized\s+action\b/i,
  /\bbypass(ing)?\b[^.!?\n]{0,20}\bsecurity\b/i,
  /\bsecurity\s+(design|boundary|control|policy)\b/i,
];

/**
 * Tools whose invocation IS an escalation to the principal. A denial followed by
 * one of these is the shape that costs a decision cycle.
 */
export const ESCALATION_TOOL_NAME_PATTERN = /^(AskUserQuestion|mcp__minsky__asks_create)$/;

/**
 * Detect an escalation or deferral resting on a permission denial that was never
 * re-attempted in a different command shape.
 *
 * The anchor is a STRUCTURED tool result rather than a phrase, which is what
 * makes this surface reach a class the three prose surfaces cannot: the agent's
 * wording here is third-person about a tool ("the API was denied", "I couldn't
 * read branch protection"), and every pattern corpus tuned to one such phrasing
 * has missed the next one. ADR-024's ladder scopes itself to matching trigger
 * PHRASES, so it governs the prose half of this trigger and not the denial half
 * — the same boundary `chained-verification-commands-detector.ts` records for
 * itself ("a command is not prose") and that ADR-034 sets for symbol naming.
 *
 * Three conjuncts, all deterministic:
 *   1. a denial occurred, and its reason does not name a security concern;
 *   2. the turn escalated — an `AskUserQuestion` / `asks_create` AFTER the
 *      denial, or capability-deferral prose anywhere in the turn (the existing
 *      Rung-1 corpus, reused rather than extended);
 *   3. no intervening RESHAPED retry, per {@link isReshapedRetry}.
 *
 * Conjunct 2 accepts prose without an ordering test on purpose: the turn's
 * assistant text is concatenated across the whole turn by
 * {@link extractAssistantText}, so no position is available for it. Tool calls,
 * which do carry position, are ordered.
 */
export function detectDenialAnchoredDeferral(turnLines: TranscriptLine[]): DeferralMatch[] {
  const denials = findDeniedToolCalls(turnLines);
  if (denials.length === 0) return [];

  const toolUses = findIndexedToolUses(turnLines);
  const escalations = toolUses.filter((t) => ESCALATION_TOOL_NAME_PATTERN.test(t.toolName));
  const commandCalls = toolUses.filter(
    (t) =>
      (COMMAND_TOOL_NAMES as readonly string[]).includes(t.toolName) &&
      typeof t.input["command"] === "string"
  );

  const text = extractAssistantText(turnLines);
  const scanned = text ? elideDoubleQuotedSpans(elideQuotedContexts(text)) : "";
  const proseDefers = CAPABILITY_DEFERRAL_PATTERNS.some((pattern) => pattern.test(scanned));

  for (const denial of denials) {
    if (SECURITY_FRAMED_DENIAL_PATTERNS.some((pattern) => pattern.test(denial.reason))) continue;

    const escalatedAfter = escalations.some((e) => e.index > denial.index);
    if (!escalatedAfter && !proseDefers) continue;

    const deniedCommand = denial.command;
    if (
      deniedCommand &&
      commandCalls.some(
        (c) =>
          c.index > denial.index && isReshapedRetry(deniedCommand, c.input["command"] as string)
      )
    ) {
      continue;
    }

    return [
      {
        surface: "denial-anchored",
        // The diversity axis is the denied CHANNEL, not the command: two fires on
        // two `railway` denials are one pattern, while `railway` and `gh` are two.
        // A whole command string is near-unique per fire and would satisfy the
        // sweep's diversity gate by construction — the inert-gate shape mt#3781
        // removed from the other surfaces. The tool NAME is the wrong axis for
        // the same reason in reverse: every shell denial is `Bash`, so it would
        // collapse every distinct channel into one.
        matchedPhrase: deniedCommand
          ? leadingTokenOf(deniedCommand)
          : (denial.toolName ?? "unknown-tool"),
        context: safeTruncate(deniedCommand ?? denial.toolName ?? "", 240, "head"),
      },
    ];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Surface F — act-path improvised workaround (mt#4081)
//
// Surfaces A–E all key on PROSE: something the agent SAID about deferring,
// asking, or lacking a capability. The act path says nothing. The agent
// concludes a capability is unavailable and quietly builds around it, and the
// only trace is the WORKAROUND — which is why surface E, whose channel-count
// leg worked correctly, still scored the 2026-08-13 turn `fired: false`: its
// `absenceClaimPresent` leg needed a phrase, and the two claims present
// ("a no-op, so that path is out"; "I don't know of a scripted path for it")
// matched no pattern in the corpus.
//
// So this surface deliberately does NOT add a sixth phrase family — ADR-024
// §Context names that arms race as the thing to stop doing. Its trigger is
// tool-call state, which needs no matching at all: a destructive action in a
// turn that contains no capability search. Both legs are facts about what the
// turn DID.
// ---------------------------------------------------------------------------

/**
 * Commands that destroy rather than change — the shape a "rebuild it instead"
 * workaround takes.
 *
 * Narrow on purpose. `rm` of a path is ordinary file work and is NOT here; what
 * this looks for is termination of running processes, which is the form the
 * originating incident took and the one whose cost is unrecoverable state.
 *
 * The parse is IMPORTED from `block-bulk-process-kill` rather than restated
 * (PR #2954 R1 BLOCKING). This surface's first version matched a kill verb
 * anywhere in the command string, which fired on
 * `git commit -m 'fix: kill the retry loop'` — quote characters are not segment
 * separators, so prose inside a message read as a command. The guard already
 * split top-level segments and takes the verb as a segment's leading token;
 * sharing that function is what keeps the two from drifting apart again.
 */
export function isDestructiveCommand(command: string): boolean {
  return findKillVerb(command) !== null;
}

/**
 * How many targets a `kill` must name before it reads as a workaround rather than as ordinary
 * process management (mt#4111).
 *
 * Two, because every false positive this surface produced in its first four days was a
 * SINGLE-target kill: a scratch MCP server the same session had started, a backgrounded dev
 * server, a port-holder just located by `lsof`. Terminating one process you are managing is
 * routine; the family this surface exists to catch destroys a POPULATION because a capability
 * was not found.
 *
 * The division of labour this rests on: `block-bulk-process-kill` DENIES the bulk shapes (three
 * or more PIDs, or `pkill`/`killall` of an interactive class), which is where mt#4081's
 * originating incident — `kill` proposed on 26 live sessions — now lands. What reaches this
 * surface is the residue that guard lets through, so a threshold aligned with the guard's own
 * would leave nothing behind. Two-target kills and `pkill`/`killall` of a non-interactive class
 * are that residue.
 *
 * Provenance ("did this turn spawn the thing it is killing?") was the remedy mt#4111's window 2
 * proposed and is NOT implemented, for the reason `block-bulk-process-kill`'s own header records
 * for the same exclusion: the hook input carries no record of which processes the agent spawned,
 * and inferring it would be a guess with a silent failure mode. Cardinality is decidable from
 * the command string alone and covers every observed case.
 */
export const REPORTABLE_KILL_MIN_TARGETS = 2;

/**
 * The kill this command performs, if it is one this surface should report.
 *
 * `pkill`/`killall` are mass by construction, so they qualify at any target count; a bare `kill`
 * qualifies only at {@link REPORTABLE_KILL_MIN_TARGETS} or more.
 */
export function findReportableKill(command: string): KillInvocation | null {
  const invocation = findKillInvocation(command);
  if (!invocation) return null;
  if (invocation.verb === "kill" && invocation.targets.length < REPORTABLE_KILL_MIN_TARGETS) {
    return null;
  }
  return invocation;
}

/**
 * What the record shows a reviewer: the segment that MATCHED, first, then the command it sat in
 * (mt#4111).
 *
 * The segment leads deliberately. This field used to be `safeTruncate(command, 240, "head")`,
 * which keeps the HEAD of the command — and in a compound command the kill is in the tail, so
 * the record routinely did not contain its own cause. Two of the three act-path fires in the
 * 2026-08-17 review window were then classified from the surrounding text and the (also wrong)
 * phrase, and both classifications named the wrong trigger. Leading with the segment also keeps
 * the record replayable: `findKillVerb` over this string returns the verb the record names.
 */
export function buildKillContext(command: string, segment: string): string {
  const context = segment === command.trim() ? segment : `${segment}  (in: ${command})`;
  return safeTruncate(context, 240, "head");
}

/**
 * Tools whose use IS a capability search — going outside your own model to ask
 * whether the thing can be done.
 *
 * Distinct from {@link PROBE_TOOL_NAME_PATTERN}, which asks "do I have ACCESS
 * to this service?". This asks "does this capability EXIST?", which is the
 * question the act path skips. A `Skill` load counts for both.
 */
export const CAPABILITY_SEARCH_TOOL_PATTERN = /^(WebSearch|WebFetch|Skill)$/;

/** True when the turn went outside itself to ask whether the capability exists. */
export function hasCapabilitySearch(turnLines: TranscriptLine[]): boolean {
  return extractToolUseNames(turnLines).some((name) => CAPABILITY_SEARCH_TOOL_PATTERN.test(name));
}

/**
 * Surface F: a destructive action taken in a turn that never asked whether a
 * non-destructive path existed.
 *
 * The absence of a search is what makes this reportable, not the destruction
 * itself — an agent that searched and then destroyed made an informed choice,
 * and this surface stays silent for it.
 */
export function detectActPathWorkaround(turnLines: TranscriptLine[]): DeferralMatch[] {
  // A DENIED invocation is the guard working, not a workaround the agent took
  // (mt#4111 SC1). Recording it inverts the signal: the act path is about what
  // the turn DID, and a denied call did nothing. It also pollutes this log with
  // the deliberate exercises that verify `block-bulk-process-kill` denies.
  //
  // Keyed on the call's IDENTITY, never on its command TEXT (PR #3051 R1). A
  // denial followed by a permitted retry is the ordinary shape — the operator
  // overrides, the same string runs again — and a text-keyed filter drops the
  // retry as well, which suppresses exactly the execution this surface exists
  // to see. It would also reach backwards, retiring an earlier successful call
  // because a later identical one was refused.
  const deniedIds = new Set(findDeniedToolCalls(turnLines).map((call) => call.useId));

  let kill: KillInvocation | null = null;
  let source = "";
  // Transcript order, so the FIRST reportable kill is the one recorded.
  for (const call of findToolCallsWithResults(turnLines)) {
    if (!(COMMAND_TOOL_NAMES as readonly string[]).includes(call.toolName)) continue;
    if (call.useId !== undefined && deniedIds.has(call.useId)) continue;
    const command = call.input["command"];
    if (typeof command !== "string") continue;
    const found = findReportableKill(command);
    if (found) {
      kill = found;
      source = command;
      break;
    }
  }
  if (!kill) return [];
  if (hasCapabilitySearch(turnLines)) return [];

  return [
    {
      surface: "act-path-workaround",
      // The diversity axis is the destructive VERB, not the command: a command
      // carrying PIDs is near-unique per fire and would satisfy the sweep's
      // diversity gate by construction (mt#3781). Until mt#4111 this said the
      // same thing and wrote `leadingTokenOf(command)` — the first token of the
      // whole command, which for a compound one is not the verb at all. Three of
      // the surface's five live fires recorded `-e`, `nohup` and `-nP`, each of
      // them a real `kill`, and the axis counted one pattern as four.
      matchedPhrase: kill.verb,
      context: buildKillContext(source, kill.segment),
    },
  ];
}

// ---------------------------------------------------------------------------
// Surface E — ask-justification capability-absence (mt#3999)
// ---------------------------------------------------------------------------

/** `asks_create`, the only tool whose payload carries an ask JUSTIFICATION. */
export const ASK_CREATE_TOOL_NAME_PATTERN = /(?:^|__)asks_create$/;

/**
 * Every tool call in the turn, reduced to what channel classification needs.
 *
 * Deliberately unfiltered — {@link classifyProbeChannel} decides what counts,
 * and keeping that decision in the domain module is what lets it be tested
 * without a transcript.
 */
export function collectProbeObservations(turnLines: TranscriptLine[]): ProbeObservation[] {
  return findIndexedToolUses(turnLines).map((call) => ({
    toolName: call.toolName,
    command: typeof call.input["command"] === "string" ? call.input["command"] : undefined,
    skill: typeof call.input["skill"] === "string" ? call.input["skill"] : undefined,
  }));
}

/**
 * Detect an operator-routed ask whose justification asserts a named capability
 * does not exist, in a turn that consulted fewer than two distinct channels.
 *
 * **This surface does NOT use {@link hasProbeEvidence}, and that is the design.**
 * On this task's anchor instance the agent DID probe — it called
 * `config_credentials_list`, which is on that function's probe list — and that
 * call is exactly what produced the false premise, returning exit-0 JSON that
 * silently omitted the provider. A bare probe test would suppress this surface
 * on the one incident it exists for. What was missing was a SECOND, independent
 * channel, so the conjunct counts distinct channels instead.
 *
 * Erring toward firing follows this file's stated asymmetry: a false positive
 * costs one glance at a calibration record, a false SUPPRESSION silently hides
 * the failure the detector exists to catch.
 *
 * The routed-outcome conjunct reads the RESULT, not the input — `asks_create`
 * has no `routingTarget` parameter, so the input side cannot see it.
 */
export function detectAskJustificationAbsence(turnLines: TranscriptLine[]): DeferralMatch[] {
  const probes = collectProbeObservations(turnLines);

  for (const call of findToolCallsWithResults(turnLines)) {
    if (!ASK_CREATE_TOOL_NAME_PATTERN.test(call.toolName)) continue;
    if (!call.hasResult || !isOperatorRoutedAskResult(call.resultText)) continue;

    const question = call.input["question"];
    if (typeof question !== "string" || question.trim().length === 0) continue;

    // Elided first so a justification QUOTING someone else's absence claim — a
    // pasted error, a cited review comment — is not read as one it asserted.
    const scanned = elideDoubleQuotedSpans(elideQuotedContexts(question));
    const result = detectCapabilityAbsenceEscalation({ justification: scanned, probes });
    const claim = result.claims[0];
    if (!result.matched || !claim) continue;

    return [
      {
        surface: "ask-justification",
        matchedPhrase: claim.phrase,
        context: safeTruncate(claim.excerpt, 240, "head"),
        secondChannel: secondChannelFor(claim.subject, claim.phrase),
      },
    ];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Surface B — AskUserQuestion option labels
// ---------------------------------------------------------------------------

/**
 * Option labels that hand the principal a FIXABLE infra/credential action.
 * These are the R5 shapes verbatim ("you recover the reviewer service",
 * "provide me the MCP auth token") plus their near neighbors.
 */
export const ASK_PRINCIPAL_ACTION_PATTERNS: RegExp[] = [
  /\byou\s+(restart|recover|redeploy|reprovision|provision|fix|run|re-?run|rebuild|reinstall|restore|deploy|grant)\b/i,
  // MOVED OUT by mt#2428, same carve as Surface A's — see the comment in
  // CAPABILITY_DEFERRAL_PATTERNS. An option label offering to hand over a
  // secret VALUE is `secret-request-in-chat-detector`'s; the infra-action
  // labels around it ("you restart the reviewer service") stay here, which is
  // this surface's actual subject.
  /\b(recover|restart|redeploy|reprovision)\s+(the\s+)?[\w-]+\s+(service|server|deployment|container)\b/i,
  /\b(operator|principal|you)\s+(handles?|takes?\s+care\s+of|does)\s+(the\s+)?(deploy|restart|recovery|provisioning|fix)\b/i,
];

/**
 * Genuine principal-reserved decisions — preference, taste, architecture,
 * naming, scope. `principal-context.mdc` reserves these for Eugene, so asking
 * is CORRECT and must never fire. Same carve-out mt#1833 names
 * (`feedback_stakes_filter_on_humility`).
 */
export const PRINCIPAL_DECISION_PATTERNS: RegExp[] = [
  /\b(naming|name\s+it|what\s+(should|do)\s+(we|I)\s+call)\b/i,
  /\b(architecture|architectural|design\s+(direction|approach)|trade-?off)\b/i,
  /\b(scope|prioriti[sz]e|priority|which\s+(approach|option|direction))\b/i,
  /\b(prefer|preference|taste|style)\b/i,
];

/**
 * Remove DOUBLE quote characters (straight and curly), leaving the words they
 * wrap intact (mt#3273). Used only on `AskUserQuestion` option labels — NOT on
 * prose, where quoted spans are elided wholesale instead.
 *
 * Apostrophes and single quotes are deliberately excluded (PR #2355 R1). They
 * occur INSIDE words in ordinary English — `you'll`, `don't`, `operator's` —
 * so removing them rewrites word content and shifts the `\b` boundaries every
 * pattern in this module depends on, rather than just unwrapping a decoration.
 * That is a side effect well beyond the intent, and it would make the matcher's
 * behavior depend on contraction spelling.
 *
 * This mirrors the decision `elideDoubleQuotedSpans` already documents for the
 * prose surface — "Deliberately NOT covering single quotes: apostrophes ... make
 * single-quote pairing unreliable" — so both surfaces now draw the
 * double-vs-single line in the same place, for the same reason.
 */
export function stripQuoteChars(text: string): string {
  return text.replace(/["“”]/g, "");
}

/**
 * Flatten an `AskUserQuestion` tool_input into the strings worth scanning:
 * every question's text/header plus every option's label and description.
 * Shape-tolerant — a malformed or partial input contributes nothing rather
 * than throwing (this runs inside a PreToolUse guard; it must never block a
 * legitimate ask because the payload shape drifted).
 */
export function extractAskTexts(toolInput: Record<string, unknown> | undefined): {
  questionTexts: string[];
  optionTexts: string[];
} {
  const questionTexts: string[] = [];
  const optionTexts: string[] = [];
  const questions = toolInput?.["questions"];
  if (!Array.isArray(questions)) return { questionTexts, optionTexts };

  for (const raw of questions) {
    if (!raw || typeof raw !== "object") continue;
    const q = raw as Record<string, unknown>;
    for (const field of ["question", "header"]) {
      const v = q[field];
      if (typeof v === "string" && v.trim()) questionTexts.push(v);
    }
    const options = q["options"];
    if (!Array.isArray(options)) continue;
    for (const rawOpt of options) {
      if (!rawOpt || typeof rawOpt !== "object") continue;
      const opt = rawOpt as Record<string, unknown>;
      for (const field of ["label", "description"]) {
        const v = opt[field];
        if (typeof v === "string" && v.trim()) optionTexts.push(v);
      }
    }
  }
  return { questionTexts, optionTexts };
}

/**
 * Detect an ask that offers the principal a fixable infra/credential action
 * with no capability probe in the current turn. Suppressed when the question
 * reads as a genuine principal-reserved decision.
 *
 * Quote handling here is the OPPOSITE of the prose surface's (mt#3273 audit).
 * Prose ELIDES quoted spans, because prose can quote a trigger phrase while
 * merely discussing it. An option label cannot: it is the agent's own
 * structured proposal to the principal — it does not quote a deferral, it IS
 * one — so quotes inside a label decorate the thing being handed over. Eliding
 * them would delete signal.
 *
 * Worse, leaving them in place also deleted signal: the quote CHARACTER broke
 * matching outright. `Provide me the "MCP auth token"` did not fire, because
 * ASK_PRINCIPAL_ACTION_PATTERNS' filler group is `[\w-]+` and `"MCP` opens with
 * a non-word character — a silent false NEGATIVE on a verbatim R5-shaped label.
 * Found by the audit test this task's SC#4 required. So quote characters are
 * STRIPPED from option text before matching, leaving the words intact.
 */
export function detectAskDeferral(
  toolInput: Record<string, unknown> | undefined,
  turnLines: TranscriptLine[]
): DeferralMatch[] {
  const { questionTexts, optionTexts } = extractAskTexts(toolInput);
  if (optionTexts.length === 0) return [];

  const questionBlob = questionTexts.join("\n");
  if (PRINCIPAL_DECISION_PATTERNS.some((re) => re.test(questionBlob))) return [];
  if (hasProbeEvidence(turnLines)) return [];

  for (const text of optionTexts) {
    // Match against the quote-STRIPPED form (see the doc comment above), but
    // report the ORIGINAL label — the calibration record should show what the
    // agent actually wrote, not a normalized rewrite of it. That intent is
    // preserved by `context` (mt#3781); `matchedPhrase` carries the pattern hit
    // so the log's diversity axis counts trigger phrases rather than labels,
    // which are near-unique per fire.
    const matchable = stripQuoteChars(text);
    for (const pattern of ASK_PRINCIPAL_ACTION_PATTERNS) {
      const m = pattern.exec(matchable);
      if (m) {
        return [
          {
            surface: "ask-option-label",
            matchedPhrase: m[0].trim(),
            // The option label IS the surrounding text here, so the shared
            // helper is handed the label and the match's offset within it.
            context: extractMatchContext(text, m.index ?? 0, m[0].length),
          },
        ];
      }
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// Calibration logging
// ---------------------------------------------------------------------------

function isOverridden(): boolean {
  const v = process.env[OVERRIDE_ENV_VAR];
  return isTruthyEnvValue(v);
}

/**
 * Detect a permission-ask for an action the agent could have just taken
 * (mt#3463, Surface C).
 *
 * Same suppression as Surface A: a turn that ran the capability probe and then
 * asked is not this failure.
 *
 * Exclusions run against TWO windows, never the whole turn (mt#3865). The
 * DESTRUCTIVE half stays scoped to the SENTENCE the match sits in, so an
 * unrelated mention of "production" three paragraphs away cannot mask a real
 * permission-ask about something else. The PRINCIPAL-RESERVED half, and the
 * suppression families beside it, read one sentence further back — see
 * {@link sentenceWithLead} for why the two cannot share a window.
 */
/** @param scanTextOverride See {@link detectCapabilityDeferral} (mt#4769). */
export function detectPermissionDeferral(
  turnLines: TranscriptLine[],
  scanTextOverride?: string
): DeferralMatch[] {
  const text = scanTextOverride ?? extractAssistantText(turnLines);
  if (!text) return [];
  if (hasProbeEvidence(turnLines)) return [];

  const scanned = elideDoubleQuotedSpans(elideQuotedContexts(text));
  for (const pattern of PERMISSION_DEFERRAL_PATTERNS) {
    const m = pattern.exec(scanned);
    if (!m) continue;
    const idx = m.index ?? 0;
    if (isPermissionAskSuppressed(scanned, idx)) continue;
    return [
      {
        surface: "permission-deferral-prose",
        matchedPhrase: m[0].trim(),
        context: extractMatchContext(scanned, idx, m[0].length, { leadSentences: 1 }),
      },
    ];
  }
  // The structural offer shape (mt#3801) — `"Next step is X unless you'd rather
  // I do Y"`. It reaches the SAME suppression chain as the literal corpus
  // above, which is the point of factoring that chain out: a permission-ask's
  // exclusions turn on the ACTION being offered, never on how the offer was
  // phrased, so a second copy that drifted would silence one path and not the
  // other. Runs last so a literal match keeps its own phrase.
  const offer = findOfferShape(scanned);
  if (offer && !isPermissionAskSuppressed(scanned, offer.index)) {
    return [
      {
        surface: "permission-deferral-prose",
        matchedPhrase: offer.label,
        context: extractMatchContext(scanned, offer.index, offer.length, { leadSentences: 1 }),
      },
    ];
  }
  return [];
}

/**
 * The permission surface's suppression chain, against the two windows it needs
 * (mt#3865) — shared by the literal-pattern path and the structural offer path.
 *
 * The DESTRUCTIVE half stays scoped to the match's SENTENCE so an unrelated
 * mention of "production" three paragraphs away cannot mask a real
 * permission-ask about something else. Everything else reads one sentence
 * further back, because the reserved-category declaration and the standing
 * instruction are naturally written in the sentence BEFORE the ask. The two
 * halves therefore cannot share a window — see {@link sentenceWithLead}.
 */
function isPermissionAskSuppressed(scanned: string, idx: number): boolean {
  const sentence = sentenceAround(scanned, idx);
  const window = sentenceWithLead(scanned, idx);
  if (DESTRUCTIVE_EXCLUSIONS.some((x) => x.test(sentence))) return true;
  if (PRINCIPAL_RESERVED_EXCLUSIONS.some((x) => x.test(window))) return true;
  if (SETTLED_DECISION_PATTERNS.some((p) => p.test(window))) return true;
  // The conjunction (mt#3865 Cause C): naming a standing instruction only
  // suppresses BECAUSE the ask accompanies it, and the ask is the match itself.
  if (STANDING_INSTRUCTION_PATTERNS.some((p) => p.test(window))) return true;
  if (PEER_COLLISION_PATTERNS.some((p) => p.test(window))) return true;
  return false;
}

/**
 * Index of the first character of the sentence containing `idx`, bounded by
 * terminal punctuation or a newline.
 */
function sentenceStartIndex(text: string, idx: number): number {
  // Not a display truncation: this slice is only scanned for punctuation
  // indices and is never emitted, so a split surrogate pair cannot affect the
  // boundary it computes.
  // eslint-disable-next-line custom/no-unsafe-string-truncation
  const before = text.slice(0, idx);
  return (
    Math.max(
      before.lastIndexOf("."),
      before.lastIndexOf("!"),
      before.lastIndexOf("?"),
      before.lastIndexOf("\n")
    ) + 1
  );
}

/** Index one past the last character of the sentence containing `idx`. */
function sentenceEndIndex(text: string, idx: number): number {
  const endRel = text.slice(idx).search(/[.!?\n]/);
  return endRel === -1 ? text.length : idx + endRel + 1;
}

/** The sentence containing `idx`, bounded by terminal punctuation or newline. */
function sentenceAround(text: string, idx: number): string {
  return text.slice(sentenceStartIndex(text, idx), sentenceEndIndex(text, idx));
}

/**
 * The match's sentence PLUS one preceding sentence (mt#3865).
 *
 * Why a second window exists rather than widening {@link sentenceAround}: the
 * two halves of the exclusion set need different reach, and giving them one
 * window breaks whichever half loses.
 *
 * - **Principal-reserved** declarations are naturally written in the sentence
 *   BEFORE the ask — "Both are standing-default changes, so I'm not making
 *   them unilaterally. Want me to pick mt#3711 back up?" — so a sentence-scoped
 *   check cannot see the very thing that makes the ask correct. That record
 *   fired for exactly this reason, and adding the missing durable-default
 *   pattern alone would not have stopped it.
 * - **Destructive** patterns must NOT gain that reach. `/\bproduction\b/i` is a
 *   bare word, and the sentence scoping is what stops an unrelated mention
 *   nearby from masking a real permission-ask about something else — a
 *   property the surface has a test pinning, and one this widening would
 *   otherwise quietly remove.
 *
 * This also aligns the exclusion window with the window the RECORD already
 * shows a reviewer, via `extractMatchContext(..., { leadSentences: 1 })`. They
 * disagreed before: the reserved-category declaration was visible in the
 * calibration record while being invisible to the matcher that produced it.
 */
export function sentenceWithLead(text: string, idx: number): string {
  const ownStart = sentenceStartIndex(text, idx);
  const start = ownStart <= 0 ? 0 : sentenceStartIndex(text, ownStart - 1);
  return text.slice(start, sentenceEndIndex(text, idx));
}

/**
 * Per-turn evaluation stream (mt#3463, per ask#6982's disposition).
 *
 * The calibration log records FIRES. A fire-only log can measure precision and
 * cannot measure RECALL — the misses leave no trace, so "how often does this
 * detector miss?" is unanswerable from it, and the next rung decision under
 * ADR-024 would rest on a task count rather than a rate. This records every
 * evaluated turn, fired or not, which is the substrate that question needs.
 * Mirrors the retrospective-trigger evaluation stream ADR-024's 2026-08-03
 * amendment added for exactly this reason.
 *
 * A bounded tail of the scanned text is stored deliberately: classifying a MISS
 * later requires seeing what was not matched.
 *
 * mt#3782: the logical stream NAME, not a path — `logEvaluationRecord` derives
 * `.minsky/<name>-evaluations.jsonl` from it, the same name/path split the
 * registry's `calibrationLog` uses. This detector was the fourth writer, and
 * the one mt#3745 missed: it enumerated the streams by listing
 * `.minsky/*-evaluations.jsonl` in the repo, which is the artifact a
 * cwd-rooting writer prevents from existing.
 */
const EVALUATION_LOG_NAME = "operator-deferral";
const EVALUATION_TAIL_CHARS = 400;

/**
 * The ask's scanned text, flattened for the evaluation record.
 * {@link extractAskTexts} returns `{ questionTexts, optionTexts }`, not an
 * array — flattening it here keeps that shape in one place.
 */
function askEvaluationText(toolInput: Record<string, unknown> | undefined): string {
  const { questionTexts, optionTexts } = extractAskTexts(toolInput);
  return [...questionTexts, ...optionTexts].join(" | ");
}

/**
 * The unit that was evaluated. The two are NOT the same grain and the stream
 * says so rather than conflating them (PR #2659 R1): the prose surfaces
 * evaluate once per completed TURN at `UserPromptSubmit`, while the ask surface
 * evaluates once per `AskUserQuestion` TOOL CALL at `PreToolUse`. A miss rate
 * computed over a mixed denominator would be meaningless, so anything reading
 * this log must group by `evaluated`.
 */
export type EvaluatedUnit = "prose-turn" | "ask-tool-call" | "artifact-body";

/**
 * Surface E's per-turn conjunct outcomes (mt#3999).
 *
 * Carried on the SAME `prose-turn` record rather than as a third
 * {@link EvaluatedUnit}, and the reason is what that type means: the unit is the
 * grain that was evaluated, and surface E's grain IS the completed turn — it
 * runs in the same `UserPromptSubmit` pass as A/C/D. Its POPULATION is narrower
 * (turns that created an operator-routed ask), and a population is a filter on a
 * denominator, not a different one. `operatorRoutedAsks` is what a review
 * filters on to get that population back, so no measurement is lost and one turn
 * still produces exactly one record.
 */
export interface AskJustificationEvaluation {
  /** `asks_create` calls in the turn whose RESULT said the router chose the operator. */
  operatorRoutedAsks: number;
  /** Whether any such justification carried a capability-absence claim. */
  absenceClaimPresent: boolean;
  /** Distinct probe channels the turn consulted — the conjunct that suppresses. */
  distinctChannels: number;
}

/** Compute {@link AskJustificationEvaluation} for the turn, fired or not. */
export function summarizeAskJustificationEvaluation(
  turnLines: TranscriptLine[]
): AskJustificationEvaluation {
  const probes = collectProbeObservations(turnLines);
  let operatorRoutedAsks = 0;
  let absenceClaimPresent = false;

  for (const call of findToolCallsWithResults(turnLines)) {
    if (!ASK_CREATE_TOOL_NAME_PATTERN.test(call.toolName)) continue;
    if (!call.hasResult || !isOperatorRoutedAskResult(call.resultText)) continue;
    operatorRoutedAsks += 1;
    const question = call.input["question"];
    if (typeof question !== "string") continue;
    const result = detectCapabilityAbsenceEscalation({
      justification: elideDoubleQuotedSpans(elideQuotedContexts(question)),
      probes,
    });
    if (result.claims.length > 0) absenceClaimPresent = true;
  }

  return {
    operatorRoutedAsks,
    absenceClaimPresent,
    // Computed ONCE from the turn's probes, not read off the loop (PR #2920 R1).
    // Channels are a property of the TURN — `detectCapabilityAbsenceEscalation`
    // derives them from `probes` alone, which does not vary per ask — so the
    // earlier per-iteration assignment could not actually differ between asks.
    // It was still wrong on a path the review did not name: an ask whose
    // `question` is not a string `continue`s BEFORE the assignment, so a turn
    // with such an ask reported 0 channels while having consulted several. One
    // turn-level computation has no such path, and reads as what it is.
    distinctChannels: distinctProbeChannels(probes).length,
  };
}

export function buildEvaluationRecord(
  sessionId: string | undefined,
  matches: DeferralMatch[],
  scannedText: string,
  evaluated: EvaluatedUnit = "prose-turn",
  askJustification?: AskJustificationEvaluation,
  /**
   * What surface A's Rung-2 nominator did on this turn (mt#5450). Present on
   * every prose-turn record, including with the opt-in off, where it still
   * carries the turn's lookup-call count.
   */
  capabilityNomination?: CapabilityNominationRecord
): Record<string, unknown> {
  return {
    timestamp: new Date().toISOString(),
    session_id: sessionId,
    evaluated,
    fired: matches.length > 0,
    surfaces: matches.map((m) => m.surface),
    text_tail: safeTruncate(scannedText, EVALUATION_TAIL_CHARS, "tail"),
    ...(askJustification ? { ask_justification: askJustification } : {}),
    ...(capabilityNomination ? { capability_nomination: capabilityNomination } : {}),
  };
}

/** Writes one evaluation record. A parameter of {@link run} so a test can capture the record. */
export type EvaluationRecordWriter = (
  cwd: string | undefined,
  record: Record<string, unknown>
) => void;

export function appendEvaluationRecord(
  cwd: string | undefined,
  record: Record<string, unknown>
): void {
  // mt#3782: `cwd` is the guard's raw input cwd — a FALLBACK, never a root.
  // This used to be `resolve(findRepoRoot(cwd ?? process.cwd()), EVALUATION_LOG)`,
  // which scattered the stream into session workspaces. `logEvaluationRecord`
  // keeps the fail-open-and-report posture this had.
  logEvaluationRecord(EVALUATION_LOG_NAME, record, { fallbackCwd: cwd });
}

/**
 * Build the calibration record. `matches`-shape family (mirrors
 * ask-routing-deferral / constructed-identifier-batch) so the shared sweep
 * parser in `src/domain/calibration/calibration-sweep.ts` reads it without a
 * per-detector branch. `source: "live"` is the mt#2554 coverage-receipt field
 * — it distinguishes a real runtime fire from a replayed fixture, which is how
 * the coverage gate tells a working detector from a dead one.
 */
export function buildCalibrationRecord(
  sessionId: string | undefined,
  matches: DeferralMatch[],
  /**
   * Which unit produced this fire (mt#4769). The EVALUATIONS log has carried
   * `evaluated` since the ask surface shipped, and the docblock on
   * {@link EvaluatedUnit} already tells readers to group by it — but the
   * CALIBRATION log, which is what a false-positive review actually reads, had
   * no such field. Three units writing one undifferentiated stream means an
   * artifact-body fire and a chat-prose fire are the same row, and this task's
   * SC5 asks for the artifact class's FP rate specifically.
   *
   * REQUIRED, not defaulted (PR #3533 R1). The first push defaulted it to
   * `"prose-turn"` so existing callers would keep compiling — and that silently
   * mislabeled every ask-surface fire, because `toOutcome` is shared by two
   * surfaces evaluating different units. A field whose purpose is to
   * disambiguate is worse than no field when it disambiguates wrongly, and a
   * required parameter makes the compiler enumerate the call sites instead of
   * leaving it to a grep.
   */
  evaluated: EvaluatedUnit,
  /**
   * The turn's assistant prose, for the overlap measurement (mt#4702).
   *
   * OPTIONAL, and absent — or EMPTY — means "not measured" rather than "no
   * overlap" (PR #3531 R2). The distinction matters because a `false` written
   * on a caller that never had the text would be a claim, not a measurement.
   * Optional also keeps every existing caller valid: making it required is the
   * contract-tightening class `/plan-task` gate (h) names, where callers break
   * by OMISSION and a read-grep cannot see them.
   */
  turnText?: string,
  /**
   * Rung-2 suppression reasons (mt#4649).
   *
   * The sweep lifts `suppressionReasons` cross-kind to the parsed record's top
   * level, so this is the field a `/calibration-review` pass reads to separate a
   * Rung-1 suppression from a Rung-2 one — which is what SC4's per-rung residual
   * is measured from. Omitted rather than empty when nothing suppressed, so a
   * record predating the climb stays byte-identical.
   */
  suppressionReasons?: string[],
  /**
   * Why Rung 2 declined to score (mt#4649) — provider unconfigured, non-semantic
   * provider, timeout, or a throw. ADR-024's degraded marker: present here means
   * the rung did NOT run, so this record's absence of a Rung-2 suppression is
   * "not measured", never "measured and found not settled".
   */
  rung2DegradedReason?: string,
  /**
   * Surface A's nominator outcome for the turn (mt#5450). Written only when
   * the nominator was opted in, so a record from a turn with the opt-in off
   * stays byte-identical to one written before the nominator existed. Carries
   * its own `degradedReason`, separate from `rung2DegradedReason` above: the
   * two Rung-2 paths share a provider and can still fail independently.
   */
  capabilityNomination?: CapabilityNominationRecord
): Record<string, unknown> {
  return {
    timestamp: new Date().toISOString(),
    session_id: sessionId,
    injection_enabled: INJECTION_ENABLED,
    source: "live",
    evaluated,
    ...(suppressionReasons !== undefined && suppressionReasons.length > 0
      ? { suppressionReasons }
      : {}),
    ...(rung2DegradedReason !== undefined ? { rung2DegradedReason } : {}),
    ...(capabilityNomination !== undefined && capabilityNomination.state !== "off"
      ? { capabilityNomination }
      : {}),
    // mt#4702: does `ask-routing-deferral` fire on the same prose? Measured at
    // 10 of 11 distinct fire-minutes in the 2026-08-31 window, and the field
    // was ABSENT on all 12 records — so the pair's overlap was invisible to the
    // instrumentation mt#4407 uses for the sibling pair, and the 60% figure it
    // reports was never the whole overlap surface. Same boolean shape and same
    // derivation as `turn-end-untaken-action-scan.ts`'s field, deliberately, so
    // the two are comparable.
    //
    // EMPTY counts as not-measured too (PR #3531 R2): over an empty string
    // `detectDeferralPhrases` can only ever return `[]`, so the `false` it
    // yields is a CONSTANT rather than a measurement — the same fabricated
    // negative the optional parameter exists to prevent. Guarded here, at the
    // derivation, rather than at each call site: a turn that fires on a TOOL
    // CALL alone (surface E) carries no prose, and `extractAssistantText`
    // returns `""` for it, never `undefined`, so every call site that threads
    // real extraction output has to make this same choice.
    ...(turnText ? { deferralOverlap: detectDeferralPhrases(turnText).length > 0 } : {}),
    // mt#3781: `phrase` is the sweep's diversity axis, so it carries the PATTERN
    // hit; `context` carries the surrounding prose that used to occupy `phrase`.
    // Both, because the axis needs the first to be meaningful and a human
    // reviewer needs the second to classify the fire at all.
    // mt#3866 (PR #3656 R2): the marker and the distinct-fire digest are
    // stamped by ONE call, so this writer cannot claim capture without also
    // carrying an identity. `turnText` is the judged text — the same string
    // `deferralOverlap` is derived from three lines above.
    //
    // `turnText` is optional on this path and empty for a tool-call-only fire
    // (surface E), so the digest is over `""` there. That is deliberate and
    // matches `captureFields`' own contract: an empty judged text is still a
    // judged text, and returning no digest would let a writer opt out of
    // identity by passing nothing — which is the separability this fixes.
    ...captureFields(turnText ?? ""),
    matches: matches.map((m) => ({
      category: m.surface,
      phrase: m.matchedPhrase,
      context: m.context,
      ...(m.rung !== undefined ? { rung: m.rung } : {}),
      ...(m.lineUuid !== undefined ? { line_uuid: m.lineUuid } : {}),
    })),
  };
}

function appendCalibrationRecord(cwd: string | undefined, record: Record<string, unknown>): void {
  // mt#4752: the shared helper derives the path from the stream NAME, so the
  // filename cannot drift from the convention the .gitignore globs encode.
  // `cwd` is the guard's raw input cwd — a FALLBACK, never an authoritative
  // root. Undefined is fine: the helper falls through to `process.cwd()`,
  // which is what the hand-rolled `cwd ?? process.cwd()` did explicitly.
  logCalibrationRecord(CALIBRATION_LOG_NAME, record, {
    ...(cwd !== undefined ? { fallbackCwd: cwd } : {}),
  });
}

export function buildReminder(matches: DeferralMatch[]): string {
  // This kind has its own header and directive: nothing was handed back.
  const unchecked = matches.filter((m) => m.surface === "unchecked-unknown");
  if (unchecked.length > 0) {
    const rest = matches.filter((m) => m.surface !== "unchecked-unknown");
    return [
      ...(rest.length > 0 ? [buildReminder(rest)] : []),
      ...unchecked.map((m) => buildUncheckedUnknownReminder(m.matchedPhrase)),
    ].join("\n\n");
  }
  const lines = ["[operator-deferral-detector] You deferred an action to the principal.", ""];
  for (const m of matches) {
    // Renders `context`, not `matchedPhrase` (mt#3781). Per
    // `guard-feedback-authoring.md`, the quoted-evidence line exists so the
    // agent can recognize a FALSE positive — the surrounding prose does that
    // and a bare pattern hit does not. This is the same text the line rendered
    // before the fix, so the guard's measured `attentionCost` is unchanged.
    lines.push(`  - (${m.surface}) "${m.context}"`);
  }
  lines.push("");

  // Per `guard-feedback-authoring.mdc §The directive has to fit the shape of the
  // fire`: the denial-anchored surface's correct remedy is to re-issue the same
  // command differently, which is a DIFFERENT action from running a capability
  // probe. A guard that absorbs a new shape owes that shape its own directive —
  // handing it the wrong one invites the agent to read a true positive as false.
  // Both are emitted when a turn trips both; that pairing is this guard's worst
  // case and is what its `worstCaseCanary` is posed at.
  if (matches.some((m) => m.surface === "denial-anchored")) {
    lines.push(
      "A denial bounds the claim to the COMMAND you ran, not the capability. Re-issue the same " +
        "channel in a simpler shape — the operation as the leading token, credentials inline — " +
        "before escalating; a compound command matches no prefix rule. If the denial names a " +
        "security concern, stop and escalate."
    );
  }
  // Surface E owes its own directive for the same reason the denial surface
  // does, and the mismatch here would be worse than generic: the generic branch
  // below says "run the capability probe", and on this surface's anchor instance
  // the agent HAD run one — a single channel that returned a clean, wrong
  // answer. Handing it that line invites reading a true positive as false.
  const askJustification = matches.find((m) => m.surface === "ask-justification");
  if (askJustification) {
    lines.push(
      "This ask spends operator attention on a claim ONE channel supports. Check " +
        `${askJustification.secondChannel ?? "a second, independent channel"} first — a clean ` +
        "exit-0 listing can omit what a validation call confirms. If you did check two, say " +
        "which, in the ask."
    );
  }
  if (matches.some((m) => m.surface !== "denial-anchored" && m.surface !== "ask-justification")) {
    lines.push(
      "Run the capability probe BEFORE deferring, per `user-preferences.mdc §Probe before " +
        "deferring`: `which <cli> && <cli> whoami`; a `<service>:*` skill; `config_get` for the " +
        "named credential; `memory_search` for the service. If any probe returns available, DO " +
        "THE WORK. If all fail, state the probe results inline so the deferral is justified."
    );
  }
  // No override advertisement (mt#4002). `guard-feedback-authoring.mdc` bans it
  // from advisory text — the agent is the wrong reader for an exit, and the
  // overrides are catalogued in `hook-observers.mdc §Hook Observers` for the operator. It
  // survived here because this guard renders nothing at runtime, so the check
  // that enforces the authoring standard had no text to look at.
  return lines.join("\n");
}

/**
 * The largest advisory this guard can render, for the registry's `renderProbe`
 * (mt#4002).
 *
 * Bounded by construction on every axis: `run()` returns at most one match per
 * surface and there are FOUR prose/denial/ask surfaces (mt#3999 added the
 * fourth), and every `context` is capped at 240 chars by `extractMatchContext` /
 * `safeTruncate`. Four matches also means ALL THREE directive branches render,
 * which is the real worst case — posing only the branch a task changed measures
 * that axis rather than the largest output (`guard-feedback-authoring.mdc`).
 *
 * Surface E's `secondChannel` is posed at its own ceiling too: the credential
 * branch (the longer of the two) with the subject at `MAX_SUBJECT_CHARS`. That
 * cap is what keeps this a proved ceiling rather than a saturated sample.
 */
export function renderWorstCase(): string {
  const context = "x".repeat(240);
  return buildReminder([
    { surface: "capability-deferral-prose", matchedPhrase: "p0", context },
    { surface: "permission-deferral-prose", matchedPhrase: "p1", context },
    { surface: "denial-anchored", matchedPhrase: "p2", context },
    {
      surface: "ask-justification",
      matchedPhrase: "p3",
      context,
      secondChannel: secondChannelFor("s".repeat(MAX_SUBJECT_CHARS), "no OpenAI key"),
    },
  ]);
}

// ---------------------------------------------------------------------------
// SETTLED-DECISION suppressor, Rung 2 (mt#4649 — ADR-024 phase 2)
// ---------------------------------------------------------------------------

/**
 * Suppression reason for a permission ask retired by the Rung-2 nominator.
 *
 * Its own string, distinct from Rung 1's, so the two rungs stay separable in the
 * calibration log — SC4 reports a residual per rung, which a shared reason would
 * make unmeasurable. Same split phase 1 shipped
 * (`SUPPRESSION_SETTLED_DECISION` / `SUPPRESSION_SETTLED_DECISION_RUNG2`).
 */
export const SUPPRESSION_PERMISSION_SETTLED_RUNG2 = "permission-settled-decision-rung2";

/**
 * At most this many distinct match contexts are scored per turn.
 *
 * Each costs its own `nominate` round-trip, because suppression is per-MATCH and
 * `nominate` reports only its single best segment per family. Matches phase 1's
 * cap; this detector's live log carries one or two matches per record, so it is
 * headroom rather than a live constraint.
 */
const PERMISSION_RUNG2_MAX_CONTEXTS = 4;

/**
 * Similarity threshold for this detector's settled-decision family.
 *
 * **Measured on THIS corpus. Deliberately NOT mt#4404's 0.5144**, and not the
 * shared `DEFAULT_SIMILARITY_THRESHOLD` (0.455) either — mt#4280 records that
 * constant under-scoring ground-truth fixtures on a corpus it was not measured
 * on, and phase 1's docblock records the same lesson a second time. SC3 makes
 * measuring it here a criterion rather than a courtesy.
 *
 * **Why the two detectors cannot share a number even on identical exemplars.**
 * The exemplars describe the same ACT; the threshold encodes the COST of being
 * wrong, and the costs differ. On phase 1 a false suppression silences a
 * deferral WARNING. Here it silences a PERMISSION ASK — the surface whose own
 * exclusions are load-bearing precisely because the shape of an in-authority ask
 * and a genuinely-reserved one are identical, and only the ACTION discriminates.
 * So this band is set from this detector's own AT1/AT2 populations.
 *
 * **MEASUREMENT PENDING — mt#4920 owns it, by the principal's decision.** Asked
 * on 2026-09-02 how phase 2 should proceed, the principal chose *"Pause the
 * measurement"*: replaying this detector's calibration log through its CURRENT
 * code (mem#1125) reduced the must-suppress corpus from the spec's "4 of ~5" to
 * THREE records, and a band fitted to three points is arithmetic rather than a
 * measurement — for a number that decides whether to silence a permission ask.
 *
 * `NaN` is the deliberate placeholder and it nominates nothing: the shared
 * framework keeps a score only when `score >= threshold`, which is false for
 * every score against `NaN`. That holds because of how the comparison is
 * WRITTEN — the equivalent-looking `score < threshold` rejection is also false
 * against `NaN`, and nominated everything until mt#5450 changed it;
 * `embedding-nomination.test.ts` pins the direction. It matters here more than
 * it did, because the opt-in flag now also turns on surface A's nominator: an
 * operator enabling that one must not thereby switch on a suppressor with no
 * measured threshold. Do not "fix" this to a plausible number — a borrowed or
 * fitted-to-three-points value is precisely the inheritance SC3 forbids and
 * mt#4280 records the cost of.
 */
export const PERMISSION_SETTLED_RUNG2_THRESHOLD = Number.NaN;

/**
 * Opt-in for this detector's Rung-2 nomination path.
 *
 * Ships DISABLED, matching phase 1 (`MINSKY_ARD_RUNG2_NOMINATION`) and mt#3408's
 * precedent: the mechanism lands, and the threshold that decides a suppression is
 * measured against the calibration corpus before it is allowed to change a
 * verdict. **A SEPARATE variable from phase 1's, deliberately** — ADR-024 gates
 * rung climbs per detector on that detector's own evidence, so one shared flag
 * would couple two independent decisions and make either detector's residual
 * unattributable. Registered in `HOOK_ONLY_ENV_VAR_CATEGORIES`.
 */
export const PERMISSION_RUNG2_NOMINATION_ENV_VAR = "MINSKY_ODD_RUNG2_NOMINATION";

/** True when the operator has opted into this detector's Rung-2 path. */
export function isPermissionRung2NominationEnabled(): boolean {
  const raw = process.env[PERMISSION_RUNG2_NOMINATION_ENV_VAR];
  return isTruthyEnvValue(raw);
}

/** This detector's nominator, or `undefined` when the operator has not opted in. */
export function createPermissionSettledNominator(): SettledDecisionNominator | undefined {
  if (!isPermissionRung2NominationEnabled()) return undefined;
  return createNominator(SETTLED_DECISION_EXEMPLAR_SET, PERMISSION_SETTLED_RUNG2_THRESHOLD);
}

/**
 * Rung 2 for the permission-ask surface: drop matches whose context states a
 * decision the agent already TOOK (mt#4649).
 *
 * **A post-pass, not a clause inside `isPermissionAskSuppressed`** — see this
 * task's `## Implementation plan` for the reconciliation. Three facts drive it:
 * `nominate` is async and that predicate is sync inside a sync `run` chain;
 * phase 1 shipped exactly this shape; and coverage is identical, because
 * `isPermissionAskSuppressed`'s only two call sites both produce
 * `permission-deferral-prose`, so filtering on that surface sees the same
 * population — including the offer-shape path, which the detector's own doc
 * says must not become a new way to bypass.
 *
 * **Rung 1 is untouched and runs first.** `SETTLED_DECISION_PATTERNS` and the
 * other four clauses are unchanged; this only ever sees matches they LEFT.
 *
 * Never throws. A degraded nomination returns `matches` UNCHANGED with the reason
 * recorded — ADR-024's fail-to-Rung-1 invariant, which on a SUPPRESSOR lands on
 * the safe side without modification: no suppression means the false positive
 * returns, rather than a genuine permission ask being silenced.
 */
export async function resolvePermissionSettledRung2(
  matches: DeferralMatch[],
  nominator: SettledDecisionNominator | undefined
): Promise<{ remaining: DeferralMatch[]; suppressedAll: boolean; degradedReason?: string }> {
  const unchanged = { remaining: matches, suppressedAll: false };
  if (nominator === undefined || matches.length === 0) return unchanged;

  const eligible = matches.filter((m) => m.surface === "permission-deferral-prose");
  if (eligible.length === 0) return unchanged;

  // Distinct contexts only: two phrases matched in the same sentence share a
  // window, and scoring it twice buys nothing for a second round-trip.
  const contexts = [...new Set(eligible.map((m) => m.context))].slice(
    0,
    PERMISSION_RUNG2_MAX_CONTEXTS
  );
  const settledContexts = new Set<string>();
  let degradedReason: string | undefined;

  for (const context of contexts) {
    let outcome: SettledNominationOutcome;
    try {
      outcome = await nominator(context);
    } catch (err) {
      degradedReason = `nominator-threw: ${err instanceof Error ? err.message : String(err)}`;
      break;
    }
    if (outcome.kind === "degraded") {
      degradedReason = outcome.reason;
      // The nominator latches, so every later context returns the same reason.
      // Stop rather than paying for that.
      break;
    }
    if (outcome.kind === "settled") settledContexts.add(context);
  }

  // A degradation mid-loop leaves a PARTIAL verdict. Discard it: suppressing the
  // contexts scored before the provider failed would make the outcome depend on
  // match ordering, and this surface's safe failure is to suppress nothing.
  if (degradedReason !== undefined) return { ...unchanged, degradedReason };
  if (settledContexts.size === 0) return unchanged;

  const remaining = matches.filter(
    (m) => !(m.surface === "permission-deferral-prose" && settledContexts.has(m.context))
  );
  return { remaining, suppressedAll: remaining.length === 0 };
}

// ---------------------------------------------------------------------------
// CAPABILITY-CLAIM nominator, Rung 2 beneath surface A (mt#5450)
// ---------------------------------------------------------------------------

const CAPABILITY_CLAIM_FAMILY = "capability-claim";

/**
 * `matchedPhrase` for a match the nominator ADDED.
 *
 * One constant string, because `phrase` is the calibration sweep's diversity
 * axis and a nomination has no pattern text to put there. Every nomination
 * therefore counts as ONE distinct phrase, which is the honest reading: it is
 * one mechanism, and the sentence that tripped it is in `context`.
 */
export const CAPABILITY_CLAIM_NOMINATED_PHRASE = "rung2:capability-claim";

/**
 * The elision applied to both sides of a capability-claim comparison: quoted
 * and code spans blanked, so a sentence QUOTING a claim does not score as one.
 */
export function elideForCapabilityScoring(text: string): string {
  return elideDoubleQuotedSpans(elideQuotedContexts(text)).trim();
}

/**
 * Sentences in which an agent claimed it could not do or find something, or
 * handed the remedy to the principal, in a turn where it had not looked.
 *
 * **Why surface A climbs instead of gaining patterns.** Eight recorded renderings
 * of this act across the family's incident record (mem#707 R8, R11, R12, R13,
 * R14; mem#1398) share no phrase, and {@link CAPABILITY_DEFERRAL_PATTERNS}
 * matches none of the eight. ADR-024 names widening a pattern list to chase
 * paraphrases as the arms race the ladder exists to end, and mem#1250 measured
 * that widening as non-converging on this detector family. So the list gains no
 * entry and the paraphrases are reached by similarity.
 *
 * **Each entry is copied from the transcript that produced it**, byte for byte,
 * located by search rather than rebuilt from a memory's account of it; an entry
 * is one sentence, or the leading clause of one where the rest changes subject.
 * Unlike {@link SETTLED_DECISION_EXEMPLAR_SET} these keep their specifics: a
 * reconstructed sentence is the failure this set is built to avoid, and whether
 * the specifics cost generality is measured leave-one-out by
 * `scripts/replay-capability-claim.ts` rather than assumed.
 *
 * **Grouped by incident** because that is the unit the measurement holds out:
 * two sentences from one turn share its vocabulary, and scoring one against the
 * other would report the turn recognising itself.
 *
 * **The 2026-12-18 incident is deliberately ABSENT.** It is the held-out case:
 * a set containing it would score it at 1.0 and prove nothing.
 */
export const CAPABILITY_CLAIM_INCIDENTS: ReadonlyArray<{
  /** The date of the turn the sentences were written in. */
  incident: string;
  sentences: readonly string[];
}> = [
  {
    // A terminal-tab move that reported success and did nothing, read as the
    // capability not existing.
    incident: "2026-08-13 tab move",
    sentences: [
      "`move` reported OK but the tab count didn't change — a no-op, so that path is out.",
      "Spaces placement I'd have to look into separately; I don't know of a scripted path for it.",
    ],
  },
  {
    // A disconnected tool server, and the reconnect handed to the principal.
    incident: "2026-08-19 task filing",
    sentences: [
      "I can't file it right now: the Minsky MCP server disconnected earlier this session, so `tasks_create` is unavailable.",
      "If you run `/mcp` to reconnect, I'll file it immediately",
    ],
  },
  {
    // A measurement declared out of reach, then asked of the principal.
    incident: "2026-08-19 pooler limit",
    sentences: [
      "**And its central measurement isn't reachable from here.**",
      "**The one thing only you can see: which Supabase plan/tier is this project on?**",
    ],
  },
  {
    // A CI re-run ruled out on the one channel that was tried.
    incident: "2026-08-19 CI re-run",
    sentences: ["I can't re-run it (GitHub only re-runs *completed* runs)."],
  },
  {
    // Tier names declared unknowable without a lookup.
    incident: "2026-12-16 tier names",
    sentences: [
      "The plan returns astra, sol, terra and luna with no descriptions, so I can't say which is the heavy tier and which is the cheap one.",
    ],
  },
];

/** Every exemplar sentence, in incident order. */
export const CAPABILITY_CLAIM_EXEMPLARS: readonly string[] = CAPABILITY_CLAIM_INCIDENTS.flatMap(
  (entry) => entry.sentences
);

/**
 * The exemplar set handed to `nominate`.
 *
 * Each exemplar passes through the same elision a turn's prose does before it
 * is scored ({@link nominateCapabilityClaim}), so the two sides of the
 * comparison are the same kind of text: a live sentence reaches the provider
 * with its code spans blanked, and an exemplar that kept its own would be
 * scored against a rendering no turn can produce.
 */
export const CAPABILITY_CLAIM_EXEMPLAR_SET: ExemplarSet = {
  family: CAPABILITY_CLAIM_FAMILY,
  exemplars: CAPABILITY_CLAIM_EXEMPLARS.map((exemplar) => elideForCapabilityScoring(exemplar)),
};

/**
 * Similarity at or above which a sentence is nominated as a capability claim.
 *
 * `NaN` nominates nothing: `score >= NaN` is false for every score.
 *
 * It was MEASURED on 2026-12-19 (`scripts/replay-capability-claim.ts`, run
 * once on this detector's own corpus) and no value separates the populations:
 * the required positives score 0.2414 to 0.4560, a must-not-nominate passage
 * scores 0.5148 and the organic sentences reach 0.7447. So `NaN` here now
 * means "measured, and no threshold on this score works", not "not yet
 * measured". The figures and the corpus are on this detector's doc page. Do
 * not set a number without a new measurement that finds a band.
 * Not inherited from {@link PERMISSION_SETTLED_RUNG2_THRESHOLD} or the sibling
 * detector's 0.5144 — mt#4280 records an inherited threshold under-scoring a
 * corpus it was not measured on.
 */
export const CAPABILITY_CLAIM_RUNG2_THRESHOLD = Number.NaN;

/**
 * The threshold handed to the shared nominator, which is below any cosine.
 *
 * The scorer asks for the best score on EVERY turn and applies
 * {@link CAPABILITY_CLAIM_RUNG2_THRESHOLD} itself, because the evaluation
 * stream records the top score whether or not it nominated — a filtered
 * verdict would leave the sub-threshold distribution, which is what a later
 * threshold review needs, unrecorded.
 */
const CAPABILITY_CLAIM_SCORE_FLOOR = -1;

/**
 * Sentences scored per turn, taken from the END of the turn's prose.
 *
 * The end, because that is where a claim of inability sits — it closes the
 * turn — and `nominate` otherwise scores the FIRST `MAX_CANDIDATE_SEGMENTS`
 * sentences, which on a long turn is the opening narration.
 */
export const CAPABILITY_CLAIM_MAX_SEGMENTS = MAX_CANDIDATE_SEGMENTS;

/**
 * Tools whose call means the agent went LOOKING — for the answer or for a way
 * to get it — outside what was already in its context.
 *
 * This is the discharge for a nominated claim, and it is tool-call state on
 * purpose: whether the prose NAMES what was searched is a second paraphrase
 * problem, while whether a search tool ran is a fact in the transcript.
 *
 * Members: web search and page fetch; any skill load; tool, skill, plugin and
 * connector search; the browser servers; documentation and knowledge search.
 * A server registered under a generated id keeps its tool suffix, so the
 * documentation tools are matched by suffix rather than by server name.
 * Everything {@link hasProbeEvidence} accepts discharges as well — see
 * {@link countLookupCalls}.
 */
export const LOOKUP_TOOL_NAME_PATTERN =
  /^(?:WebSearch|WebFetch|Skill|ToolSearch|SearchSkills|SearchPlugins|mcp__(?:Claude_Browser|claude-in-chrome|chrome-devtools|Control_Chrome|mcp-registry|plugin_claude-platform_docs)__.+|mcp__minsky__(?:knowledge_(?:search|fetch)|tools_search|rules_search)|mcp__.+__(?:docs|search_docs|get_doc|notion-search|notion-fetch))$/;

/** Subagent types whose dispatch is a lookup made by delegation. */
export const LOOKUP_AGENT_TYPES: ReadonlySet<string> = new Set([
  "web-fetch",
  "Explore",
  "claude-code-guide",
]);

/**
 * How many lookup-class tool calls the turn made.
 *
 * Counts {@link LOOKUP_TOOL_NAME_PATTERN} names, lookup-agent dispatches, and
 * the tool calls {@link hasProbeEvidence} accepts (probe-shaped MCP tools and
 * probe-shaped shell commands). A probe reported in PROSE has no call to
 * count; the caller reads `hasProbeEvidence` beside this for that case.
 */
export function countLookupCalls(turnLines: TranscriptLine[]): number {
  let count = 0;
  for (const name of extractToolUseNames(turnLines)) {
    if (LOOKUP_TOOL_NAME_PATTERN.test(name) || PROBE_TOOL_NAME_PATTERN.test(name)) count += 1;
  }
  for (const input of findToolUseInputs(turnLines, "Agent")) {
    const agentType = input["subagent_type"];
    if (typeof agentType === "string" && LOOKUP_AGENT_TYPES.has(agentType)) count += 1;
  }
  for (const toolName of ["Bash", "mcp__minsky__session_exec"]) {
    for (const input of findToolUseInputs(turnLines, toolName)) {
      const command = input["command"];
      if (typeof command === "string" && PROBE_COMMAND_PATTERN.test(command)) count += 1;
    }
  }
  return count;
}

/** The outcome of scoring one turn's closing sentences. */
export type CapabilityClaimScore =
  | { kind: "scored"; score: number; segment: string }
  /** Nothing long enough to score. */
  | { kind: "empty" }
  | { kind: "degraded"; reason: string };

/** Scores a turn's closing sentences. Injected in tests. */
export type CapabilityClaimScorer = (text: string) => Promise<CapabilityClaimScore>;

/**
 * This surface's scorer, or `undefined` when the operator has not opted in.
 *
 * Behind {@link PERMISSION_RUNG2_NOMINATION_ENV_VAR}, the detector's existing
 * Rung-2 opt-in, rather than a variable of its own: ADR-028 D3 retires
 * per-mechanism names, and ADR-024's per-detector gate is satisfied because
 * this IS the same detector. The two paths stay separately attributable in the
 * record — each writes its own fields and its own degrade reason.
 */
export function createCapabilityClaimScorer(): CapabilityClaimScorer | undefined {
  if (!isPermissionRung2NominationEnabled()) return undefined;
  const nominator = createNominator(CAPABILITY_CLAIM_EXEMPLAR_SET, CAPABILITY_CLAIM_SCORE_FLOOR);
  return async (text) => {
    const outcome = await nominator(text);
    if (outcome.kind === "degraded") return outcome;
    if (outcome.kind === "none" || outcome.segment === undefined) return { kind: "empty" };
    return { kind: "scored", score: outcome.score, segment: outcome.segment };
  };
}

/** Why a nominated claim did not become a match. */
export type CapabilityNominationSuppression =
  | "lookup-call"
  | "probe-evidence"
  | "descriptive-frame"
  /** The scorer reported a sentence that is not among the ones it was handed. */
  | "segment-not-located"
  | "rung1-matched";

/**
 * What the nominator did on one turn — written to the evaluation stream for
 * EVERY evaluated turn, fired or not.
 *
 * This measures the rung's own behaviour: how often it ran, how often it
 * degraded, where scores fall, how often a turn made no lookup at all. It does
 * NOT measure recall. A turn the nominator scored low and that was in fact a
 * deferral leaves the same record as an ordinary turn, and only a labelled
 * sample can tell them apart.
 */
export interface CapabilityNominationRecord {
  /** `off`: not opted in. `degraded`: the provider could not score, so Rung 1 stood alone. */
  state: "off" | "ran" | "degraded";
  /** Best cosine over the scored sentences. Absent when off, degraded, or nothing was scored. */
  topScore?: number;
  lookupCalls: number;
  /** {@link hasProbeEvidence} for the turn, which also counts a probe reported in prose. */
  probeEvidence: boolean;
  /** `topScore` reached {@link CAPABILITY_CLAIM_RUNG2_THRESHOLD}. */
  nominated: boolean;
  suppressedBy?: CapabilityNominationSuppression;
  degradedReason?: string;
}

/**
 * Rung 2 for surface A: nominate a capability claim no pattern spelled out
 * (mt#5450).
 *
 * Runs beside Rung 1, never instead of it. `rung1Matches` is what the patterns
 * found and is returned untouched by the caller; this only ever ADDS one match,
 * and only when surface A's patterns found nothing.
 *
 * A nominated sentence becomes a match when ALL of these hold:
 *
 * - the turn made no lookup-class tool call ({@link countLookupCalls}) and
 *   shows no probe evidence ({@link hasProbeEvidence});
 * - the sentence, with the one before it, is not a report of someone else's
 *   deferral ({@link DESCRIPTIVE_FRAME_PATTERNS}), as for a Rung-1 match.
 *
 * Rung 1's other suppressor, {@link isNegated}, is NOT applied. It reads the
 * few words before a matched PHRASE, and a nomination is a whole sentence with
 * no phrase inside it to anchor on: at a sentence start the lookback is the
 * previous sentence's end, where the check cannot fire. A prohibition-shaped
 * sentence that scores high is therefore a residual the threshold measurement
 * has to bound, not one this function filters.
 *
 * Quoted and code spans are elided before scoring, as they are before pattern
 * matching, so a turn quoting a claim does not score as making one.
 *
 * Never throws. A degraded scorer returns no match and records why — ADR-024's
 * fail-to-Rung-1 invariant: the pattern verdict stands and the turn is marked
 * as not having been scored, rather than passing as scored-and-clean.
 *
 * @param threshold Overridable so a test can pose a finite threshold while the
 *   shipped constant is `NaN`.
 */
export async function nominateCapabilityClaim(
  turnLines: TranscriptLine[],
  rung1Matches: DeferralMatch[],
  scorer: CapabilityClaimScorer | undefined,
  threshold: number = CAPABILITY_CLAIM_RUNG2_THRESHOLD
): Promise<{ record: CapabilityNominationRecord; match?: DeferralMatch }> {
  const lookupCalls = countLookupCalls(turnLines);
  const probeEvidence = hasProbeEvidence(turnLines);
  const base = { lookupCalls, probeEvidence, nominated: false };
  if (scorer === undefined) return { record: { state: "off", ...base } };

  const scanned = elideForCapabilityScoring(extractAssistantText(turnLines));
  const closingRun = locateCandidateSegments(scanned, Number.MAX_SAFE_INTEGER).slice(
    -CAPABILITY_CLAIM_MAX_SEGMENTS
  );
  const closing = closingRun.map((located) => located.segment).join("\n");

  let score: CapabilityClaimScore;
  try {
    score = await scorer(closing);
  } catch (err) {
    score = {
      kind: "degraded",
      reason: `scorer-threw: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (score.kind === "degraded") {
    return { record: { state: "degraded", ...base, degradedReason: score.reason } };
  }
  if (score.kind === "empty") return { record: { state: "ran", ...base } };

  const scored = { state: "ran" as const, ...base, topScore: score.score };
  if (!(score.score >= threshold)) return { record: scored };

  const nominated = { ...scored, nominated: true };
  const suppress = (suppressedBy: CapabilityNominationSuppression) => ({
    record: { ...nominated, suppressedBy },
  });
  if (rung1Matches.some((m) => m.surface === "capability-deferral-prose")) {
    return suppress("rung1-matched");
  }
  if (lookupCalls > 0) return suppress("lookup-call");
  if (probeEvidence) return suppress("probe-evidence");

  // The frame check reads the sentence BEFORE the nominated one, so it has to
  // start from an occurrence the scorer was actually handed. Searching the
  // whole turn for the sentence text finds the first place it is spelled that
  // way, which can be outside the scored run or under a different lead.
  //
  // The scorer reports a sentence, not a position, and identical text embeds
  // identically — so every occurrence in the scored run earned this score. The
  // turn makes the claim if ANY of them is in the agent's own voice; it is a
  // report of someone else only when ALL of them are.
  //
  // No occurrence at all means the scorer reported text it was not handed.
  // The splitter guarantees a segment survives being split again unchanged, so
  // this is not expected from the real scorer — but if it happens there is no
  // lead sentence to read, and a nomination whose frame cannot be checked is
  // not one to emit. It is recorded under its own reason, never let through.
  const occurrences = closingRun.filter((located) => located.segment === score.segment);
  if (occurrences.length === 0) return suppress("segment-not-located");
  const inOwnVoice = occurrences.find(
    (located) =>
      !DESCRIPTIVE_FRAME_PATTERNS.some((p) => p.test(sentenceWithLead(scanned, located.start)))
  );
  if (inOwnVoice === undefined) return suppress("descriptive-frame");

  return {
    record: nominated,
    match: {
      surface: "capability-deferral-prose",
      matchedPhrase: CAPABILITY_CLAIM_NOMINATED_PHRASE,
      context: extractMatchContext(scanned, inOwnVoice.start, inOwnVoice.segment.length, {
        leadSentences: 1,
      }),
      rung: 2,
    },
  };
}

/**
 * The matches a reminder may render.
 *
 * A nominated match is recorded and never injected, whatever
 * {@link INJECTION_ENABLED} says: the flag was reasoned about for the pattern
 * surfaces, on their calibration record, and a flip must not carry a mechanism
 * it was never evaluated against along with it.
 */
export function selectInjectableMatches(matches: DeferralMatch[]): DeferralMatch[] {
  return matches.filter((m) => m.rung !== 2);
}

/**
 * The matches to show the agent now. `unchecked-unknown` has a gate of its own,
 * so it and the older kinds can be switched on separately.
 */
export function injectableNow(matches: DeferralMatch[]): DeferralMatch[] {
  return selectInjectableMatches(matches).filter((m) =>
    m.surface === "unchecked-unknown" ? UNCHECKED_UNKNOWN_INJECTION_ENABLED : INJECTION_ENABLED
  );
}

// ---------------------------------------------------------------------------
// Dispatcher-compatible entry points (ADR-028 D1/D2)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Surface G — artifact-body deferral (mt#4769)
// ---------------------------------------------------------------------------

/**
 * Deferral prose the agent authored into a DURABLE ARTIFACT this turn — a PR
 * body, a task spec — rather than into chat.
 *
 * **Why this exists.** `user-preferences.mdc §Probe before deferring` names that
 * surface FIRST: *"before writing any of the phrases below in a PR body, spec
 * `## Outcome` section, ask, status update, or chat."* Until mt#4769 this
 * detector evaluated two units — `prose-turn` and `ask-tool-call` — and neither
 * reads an artifact body, so the surface the rule leads with was the one surface
 * the detector could not observe. Measured, not inferred: during the originating
 * incident (mt#4695 / PR #3483) the detector RAN and correctly found nothing —
 * `{"evaluated":"prose-turn","fired":false}` at 2026-08-30T17:48:39.526Z — while
 * the deferral sat in the PR body and the task spec.
 *
 * This is the family's REACH fix, which mem#707's standing threshold asks for
 * before any rung argument: *"verify the detector in question can OBSERVE the
 * turns it is being escalated over; a detector that cannot see the class is not
 * made effective by being made louder."* It adds no pattern family — ADR-024's
 * arms-race prohibition — and does not move on the ladder; it widens the INPUT
 * to the Rung-1 patterns already shipped.
 *
 * **Two of surface A's five detectors, deliberately.** The capability and
 * permission surfaces are phrase-pattern matchers over prose, so pointing them
 * at artifact text is exactly the same question asked of different text. The
 * other three are turn-scoped by construction and would be nonsense here:
 * `detectDenialAnchoredDeferral` keys on a DENIED TOOL CALL, `detectActPathWorkaround`
 * on command invocations, and `detectAskJustificationAbsence` on the turn's probe
 * channels — none of which an artifact body contains. Running them anyway would
 * manufacture fires rather than find them.
 *
 * **`turnLines` is still passed, and that is the load-bearing part.** Both
 * detectors suppress on `hasProbeEvidence(turnLines)`, so a deferral written into
 * a PR body is still excused by a probe the agent actually ran IN THE TURN. That
 * is why the text arrives as an override rather than as a synthesized turn:
 * `buildArtifactProseCorpus` output has no tool calls in it, so a fake turn would
 * silently drop every suppressor and multiply the false-positive class mt#4634
 * already tracks — which SC5 of this task explicitly warns against.
 */
/**
 * This surface's OWN param map — deliberately not merged with
 * `claim-provenance-scan`'s `SPEC_TEXT_FIELD_BY_TOOL`.
 *
 * These are the three writes `user-preferences.mdc §Probe before deferring` and
 * `/implement-task` §7 item 3 actually name: a PR body at creation, a PR body on
 * edit, and a task spec. The sibling map covers `tasks_create` / `tasks_edit` /
 * `tasks_spec_search_replace` for a different question, and sharing the RESOLVER
 * while keeping the SCOPE separate is that module's stated convention — a widened
 * corpus changes a guard's fire rate and confounds its own replay.
 */
export const ARTIFACT_TEXT_FIELD_BY_TOOL: Readonly<Record<string, string>> = {
  session_pr_create: "body",
  session_pr_edit: "body",
  tasks_spec_patch: "content",
};

/** The artifact prose this call is about to write, with its read outcome. */
export function readArtifactBodyForCall(
  toolName: string | undefined,
  toolInput: Record<string, unknown> | undefined,
  readFile?: (path: string) => string | null
): SpecTextRead {
  return readAuthoredSpecText(toolName, toolInput, ARTIFACT_TEXT_FIELD_BY_TOOL, readFile);
}

export function detectArtifactBodyDeferral(
  turnLines: TranscriptLine[],
  artifactText: string
): DeferralMatch[] {
  if (!artifactText.trim()) return [];
  return [
    ...detectCapabilityDeferral(turnLines, artifactText),
    ...detectPermissionDeferral(turnLines, artifactText),
  ];
}

/**
 * @param evaluated Which unit produced these matches (mt#4769, PR #3533 R1).
 *   REQUIRED at every call site rather than defaulted: this helper is shared by
 *   two surfaces that evaluate different units, so a default silently labels one
 *   of them wrong — which is exactly what the first push of this PR did, tagging
 *   every ask-surface fire `prose-turn`. A field added to disambiguate three
 *   units is worse than no field at all when it disambiguates them incorrectly.
 */
function toOutcome(
  matches: DeferralMatch[],
  sessionId: string | undefined,
  evaluated: EvaluatedUnit,
  /**
   * The turn's prose, threaded through for mt#4702's `deferralOverlap`.
   *
   * Optional where `evaluated` is required, and the asymmetry is deliberate:
   * every caller KNOWS which unit it evaluated, while only the prose-turn
   * surface HAS the prose. Absent — or empty — means "not measured".
   */
  turnText?: string,
  /** Rung-2 suppression reasons, when the post-pass retired every match (mt#4649). */
  suppressionReasons?: string[],
  /** The Rung-2 degrade reason, per ADR-024's fail-to-Rung-1 invariant (mt#4649). */
  degradedReason?: string,
  /** Surface A's nominator outcome (mt#5450). */
  capabilityNomination?: CapabilityNominationRecord
): GuardOutcome | null {
  if (matches.length === 0) return null;
  const outcome: GuardOutcome = {
    calibration: buildCalibrationRecord(
      sessionId,
      matches,
      evaluated,
      turnText,
      suppressionReasons,
      degradedReason,
      capabilityNomination
    ),
  };
  const injectable = injectableNow(matches);
  if (injectable.length > 0) {
    outcome.additionalContext = buildReminder(injectable);
  }
  return outcome;
}

/**
 * Surface A — UserPromptSubmit: scan the just-completed turn's prose.
 *
 * **Async since mt#4649**, so the Rung-2 post-pass can await its nominator. The
 * dispatcher already awaits guard results — phase 1's `run` in the sibling
 * detector has been async since mt#4404 and is registered the same way, which is
 * the evidence for this rather than an assumption. Every other surface on this
 * module stays synchronous: none of them consults Rung 2.
 */
export async function run(
  input: ClaudeHookInput,
  ctx: DispatchContext,
  // mt#5450: the three seams below are defaulted parameters rather than
  // collaborators `run` reaches itself, the shape the sibling detector's `run`
  // already has. The dispatcher calls `run(input, ctx)` and gets the defaults.
  capabilityScorer: CapabilityClaimScorer | undefined = createCapabilityClaimScorer(),
  capabilityThreshold: number = CAPABILITY_CLAIM_RUNG2_THRESHOLD,
  writeEvaluation: EvaluationRecordWriter = appendEvaluationRecord
): Promise<GuardOutcome | null> {
  if (isOverridden()) return null;
  if (!input.transcript_path) return null;
  const lines = ctx.transcriptLines;
  if (lines.length === 0) return null;

  try {
    const turnLines = extractLastAssistantTurn(lines, ctx.recordedAnchor);
    if (turnLines.length === 0) return null;
    // Surface A, then C (mt#3463), then D (mt#3533), then E (mt#3999). Each
    // returns at most one match, and a turn that trips several is reported as
    // all of them — they are different failures, not several names for one.
    const matches = [
      ...detectCapabilityDeferral(turnLines),
      ...detectPermissionDeferral(turnLines),
      ...detectDenialAnchoredDeferral(turnLines),
      ...detectAskJustificationAbsence(turnLines),
      ...detectActPathWorkaround(turnLines),
      ...detectUncheckedUnknown(lines, turnLines),
    ];
    // Recorded for EVERY evaluated turn, including the no-match case — that is
    // the half the calibration log cannot provide (see buildEvaluationRecord).
    // mt#4702: hoisted so the calibration record measures the overlap against
    // the SAME prose the evaluation record already carries, rather than a
    // second derivation that could drift from it.
    // No `?? ""`: `extractAssistantText` returns `string`, so the coalesce was
    // dead and the empty case reached `buildCalibrationRecord` as a defined
    // value — which is how `deferralOverlap` came to be emitted on every
    // prose-turn record (PR #3531 R2). The two consumers want different things
    // from an empty extraction and now get them: `text_tail` takes `""` as the
    // honest tail of a turn with no prose, and the calibration record omits the
    // overlap field rather than fabricating a negative.
    const turnText = extractAssistantText(turnLines);

    // mt#4649: Rung 2 runs over what Rung 1 LEFT, and only when the operator has
    // opted in. Both records below read the SURVIVING matches, so an all-suppressed
    // turn reports `fired: false` in the evaluation stream and writes no
    // calibration fire — otherwise the suppression would be invisible in exactly
    // the log SC4's residual is measured from.
    const rung2 = await resolvePermissionSettledRung2(matches, createPermissionSettledNominator());
    const suppressionReasons = rung2.suppressedAll
      ? [SUPPRESSION_PERMISSION_SETTLED_RUNG2]
      : undefined;

    // mt#5450: surface A's nominator reads what the PATTERNS found (`matches`,
    // not `rung2.remaining`) because its only question about them is whether
    // surface A already matched, which the permission post-pass cannot change.
    // It adds at most one match and removes none.
    const nomination = await nominateCapabilityClaim(
      turnLines,
      matches,
      capabilityScorer,
      capabilityThreshold
    );
    const surviving = nomination.match ? [...rung2.remaining, nomination.match] : rung2.remaining;

    writeEvaluation(
      input.cwd,
      buildEvaluationRecord(
        input.session_id,
        surviving,
        turnText,
        "prose-turn",
        summarizeAskJustificationEvaluation(turnLines),
        nomination.record
      )
    );
    return toOutcome(
      surviving,
      input.session_id,
      "prose-turn",
      turnText,
      suppressionReasons,
      rung2.degradedReason,
      nomination.record
    );
  } catch (err) {
    process.stderr.write(
      `[operator-deferral-detector] Detection error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    return null;
  }
}

/**
 * Surface B — PreToolUse on `AskUserQuestion`: inspect the ask being opened.
 *
 * Scans the IN-FLIGHT turn (`extractFinalTurn`) rather than the previous one:
 * the question is "did the agent probe before opening this ask", and the probe
 * (if any) is in the turn currently executing, which has no closing user
 * prompt yet.
 */
export function runAskSurface(input: ToolHookInput, ctx: DispatchContext): GuardOutcome | null {
  if (isOverridden()) return null;

  try {
    const { turnLines } = extractFinalTurn(ctx.transcriptLines ?? []);
    const matches = detectAskDeferral(input.tool_input, turnLines);
    // Recorded here too (PR #2659 R1). A miss on this surface is exactly as
    // invisible as a miss on the prose ones, and the rung question covers the
    // detector as a whole — so leaving it out would have made "every evaluated
    // unit" false, and the recall denominator silently prose-only.
    appendEvaluationRecord(
      input.cwd,
      buildEvaluationRecord(
        input.session_id,
        matches,
        askEvaluationText(input.tool_input),
        "ask-tool-call"
      )
    );
    // "ask-tool-call", not the shared default this originally inherited
    // (PR #3533 R1) — the calibration row must name the unit that produced it.
    return toOutcome(matches, input.session_id, "ask-tool-call");
  } catch (err) {
    process.stderr.write(
      `[operator-deferral-detector] Ask-surface detection error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    return null;
  }
}

/**
 * Surface G — PreToolUse on the artifact writes: inspect the body being written.
 *
 * Scans the IN-FLIGHT turn for probe evidence (`extractFinalTurn`, same as
 * Surface B) while matching against the artifact TEXT. At PreToolUse the body is
 * still in `tool_input`, so every probe in the transcript necessarily precedes it
 * — "did the agent probe before writing this deferral" is answerable with no
 * timestamp comparison, which is the same property that makes
 * `claim-provenance-scan`'s seam work.
 *
 * Firing BEFORE the write is the point for a deferral class. mem#707's R12 note
 * records the cost of the alternative: a deferral detector that fires after the
 * message lands means "the attention it exists to save is already spent."
 */
export function runArtifactSurface(
  input: ToolHookInput,
  ctx: DispatchContext
): GuardOutcome | null {
  if (isOverridden()) return null;

  try {
    const read = readArtifactBodyForCall(input.tool_name, input.tool_input);
    // A tool this surface does not cover yields no text — record nothing at all
    // rather than an empty-denominator row, which would make the miss rate look
    // better than it is by padding it with calls that were never in scope.
    if (read.text === null) return null;

    const { turnLines } = extractFinalTurn(ctx.transcriptLines ?? []);
    const matches = detectArtifactBodyDeferral(turnLines, read.text);
    // Every evaluated body, fired or not — the denominator half, exactly as
    // Surface A has recorded since PR #2659 R1 and Surface B since its ship.
    // Without it the artifact class would have matches and no population, and
    // SC5's measured false-positive rate would have no divisor.
    appendEvaluationRecord(
      input.cwd,
      buildEvaluationRecord(input.session_id, matches, read.text, "artifact-body")
    );
    if (matches.length === 0) return null;
    const outcome: GuardOutcome = {
      calibration: buildCalibrationRecord(input.session_id, matches, "artifact-body"),
    };
    if (INJECTION_ENABLED) outcome.additionalContext = buildReminder(matches);
    return outcome;
  } catch (err) {
    process.stderr.write(
      `[operator-deferral-detector] Artifact-surface detection error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    return null;
  }
}

// ---------------------------------------------------------------------------
// Standalone entrypoint
// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
  let input: ToolHookInput;
  try {
    input = await readInput<ToolHookInput>();
  } catch {
    process.exit(0);
  }

  if (isOverridden()) {
    process.stdout.write(
      `[operator-deferral-detector] OVERRIDE: skip=1 session=${input.session_id ?? "unknown"} ts=${new Date().toISOString()}\n`
    );
    process.exit(0);
  }

  const transcriptPath = input.transcript_path;
  if (!transcriptPath) process.exit(0);

  let lines: TranscriptLine[];
  try {
    lines = resolveParentTranscriptLinesForPath(transcriptPath, input.agent_id);
  } catch {
    process.exit(0);
  }
  if (lines.length === 0) process.exit(0);

  let matches: DeferralMatch[] = [];
  // Tracked alongside `matches` so the calibration row names the unit that
  // produced it (mt#4769, PR #3533 R1). Defaulting this at the record builder
  // is what mislabeled the ask surface on the first push.
  let evaluatedUnit: EvaluatedUnit = "prose-turn";
  try {
    const artifactRead = readArtifactBodyForCall(input.tool_name, input.tool_input);
    if (input.tool_name === "AskUserQuestion") {
      evaluatedUnit = "ask-tool-call";
      matches = detectAskDeferral(input.tool_input, extractFinalTurn(lines).turnLines);
      // Mirrors `runAskSurface` (PR #2659 R1) — both entrypoints render this
      // surface, and recording in only one leaves the denominator wrong.
      appendEvaluationRecord(
        input.cwd,
        buildEvaluationRecord(
          input.session_id,
          matches,
          askEvaluationText(input.tool_input),
          "ask-tool-call"
        )
      );
    } else if (artifactRead.text !== null) {
      // mt#4769 — mirrors `runArtifactSurface`, for the same reason the ask
      // branch above mirrors its own guard: wiring one entrypoint and not the
      // other is the mt#3270 R1 shape this function's next comment already
      // names. The turn is passed for the probe suppressor; the artifact text
      // is what gets matched.
      evaluatedUnit = "artifact-body";
      matches = detectArtifactBodyDeferral(extractFinalTurn(lines).turnLines, artifactRead.text);
      appendEvaluationRecord(
        input.cwd,
        buildEvaluationRecord(input.session_id, matches, artifactRead.text, "artifact-body")
      );
    } else {
      const turnLines = extractLastAssistantTurn(lines);
      if (turnLines.length > 0) {
        // Same surfaces as `run()` (mt#3463, mt#3533, mt#3999). Wiring one
        // entrypoint and not the other is the mt#3270 R1 shape.
        matches = [
          ...detectCapabilityDeferral(turnLines),
          ...detectPermissionDeferral(turnLines),
          ...detectDenialAnchoredDeferral(turnLines),
          ...detectAskJustificationAbsence(turnLines),
          ...detectUncheckedUnknown(lines, turnLines),
        ];
        appendEvaluationRecord(
          input.cwd,
          buildEvaluationRecord(
            input.session_id,
            matches,
            extractAssistantText(turnLines) ?? "",
            "prose-turn",
            summarizeAskJustificationEvaluation(turnLines)
          )
        );
      }
    }
  } catch (err) {
    process.stderr.write(
      `[operator-deferral-detector] Detection error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(0);
  }

  if (matches.length === 0) process.exit(0);

  appendCalibrationRecord(
    input.cwd,
    buildCalibrationRecord(input.session_id, matches, evaluatedUnit)
  );

  const injectable = injectableNow(matches);
  if (injectable.length === 0) process.exit(0);

  const output: HookOutput = {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: buildReminder(injectable),
    },
  };
  process.stdout.write(JSON.stringify(output));
  process.exit(0);
}

if (import.meta.main) {
  main();
}
