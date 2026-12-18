# wall-of-text-detector

**Event:** `UserPromptSubmit` (guard-dispatcher, `GUARD_REGISTRY`)
**Origin:** communication-altitude RFC Phase 3, enforcement half — over-signaling side
**Mode:** calibration-first (ADR-024 detector ladder) — log-only, `INJECTION_ENABLED = false`
**Log:** `.minsky/wall-of-text-calibration.jsonl` (registered in `CALIBRATION_LOG_REGISTRY`)
**Override:** `MINSKY_SKIP_WALL_OF_TEXT=1` (plus the shared `MINSKY_HOOK_OVERRIDE` channel)
**Fail posture:** open — transcript/read/measurement errors return null (silent allow)

## What it measures

The OVER-signaling sibling of `silent-stretch-detector`: where that guard flags a
turn that said too little, this one flags a turn-end report that said too much, or in the
wrong shape. At each prompt boundary it measures the just-completed turn against the Tier-1
turn-report contract (`communication-contract.mdc`).

**Which block it measures depends on the leg.** The `over-budget` leg measures the
turn's LARGEST assistant text block — a 597-word opening block behind a
110-word close is missed entirely by a final-block-only measurement. The `lead-labels` leg
measures the FINAL block, deliberately: that rule is a claim about the report's lead. Reading
`wordCount` as the over-budget measurement is an error — it inverts a calibration pass's verdict
unless the record carries the firing block's text.

| Signal                                      | Definition                                                                                                                                                          | Trigger                                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `largestBlockWords`                         | size of the LARGEST text block in the turn                                                                                                                          | **this is the over-budget trigger** — fires at >= 2x the contract's ~200-word budget         |
| `largestBlockExcerpt` / `largestBlockIndex` | the lead of that block, and where it sat in the turn                                                                                                                | logged, not a trigger — the evidence for classifying an over-budget fire                     |
| `wordCount` / `lineCount`                   | size of the FINAL text block                                                                                                                                        | logged; the `lead-labels` leg's word floor only — **not** the over-budget trigger            |
| `leadLabelHits`                             | skill-internal label patterns — gate/criterion letters (`gate (l)`), parenthesized roman-numeral premise labels (`(iii)`), `SC#N` refs — inside the first 150 words | fires on any hit (the contract allows labels only in a trailing audit block, never the lead) |
| `deeplinkCount` / `namedRefCount`           | `minsky://` links vs named refs (`mt#N`, `PR #N`)                                                                                                                   | logged, not a trigger — the pointer-presence signal for later calibration review             |

All signals are deterministic (regex + counting; no LLM). Thresholds are pinned to the
contract's verbatim "hard budget: readable in under 30 seconds (~200 words)"; the 2x
multiplier separates clear violations from legitimately expanded reports (severity pierces
the register by design — calibration data will show how often that happens).

## Record shape

```json
{
  "timestamp": "…",
  "session_id": "…",
  "wordCount": 41,
  "lineCount": 3,
  "largestBlockWords": 912,
  "largestBlockExcerpt": "…",
  "largestBlockIndex": 0,
  "totalWords": 953,
  "blockCount": 4,
  "trigger": "both | over-budget | lead-labels",
  "leadLabelHits": ["gate-letter"],
  "deeplinkCount": 0,
  "namedRefCount": 7,
  "textHash": "…",
  "suppressedByDepthRequest": false,
  "suppressedByQuestionAnswer": false,
  "suppressionReasons": []
}
```

`textHash` and the COMBINED suppression verdict (either gate below) are the dedupe key's two
dimensions: an unchanged report is re-logged only when its suppression state changed.

`suppressionReasons` is the SHARED contract every calibration record carries —
`["depth-request-override"]` when the depth-request override withheld the reminder,
`["question-answer-override"]` when the question-answer override did (see below), `[]`
when the fire was injected. It duplicates `suppressedByDepthRequest` /
`suppressedByQuestionAnswer`'s verdicts on purpose: `isSuppressedRecord` in the sweep reads only
`suppressionReasons`, so the detector-specific booleans alone would leave the overrides' real-world
fire rates invisible to the review cadence. An ABSENT field is not the same as `[]`: records
written before the field existed carry none and count as injected.

**Question-answer override.** A SECOND, independent suppression gate alongside the
depth-request override: when the most recent PRINCIPAL prompt at or before the opening prompt of
the measured turn reads as a substantive question (`detectSubstantiveQuestion` — non-empty,
contains `?`, at least `QUESTION_MIN_WORDS` words), a report answering it is suppressed but still
logged (`suppressedByQuestionAnswer: true`, `suppressionReasons: ["question-answer-override"]`).
Two differences from the depth-request override: (1) it is bounded to
`QUESTION_ANSWER_LOOKBACK_TURNS` real-prompt slots (`resolveQuestionAnswerCheck` /
`findRecentPrincipalPromptIndex`), narrower than the depth-request override's own lookback and
NOT a scan of every prompt in the window — it stops at the first PRINCIPAL prompt found, so a
genuine principal turn that isn't a question still blocks it from reaching an older one; (2) it
applies ONLY to the pure `over-budget` trigger — a label-led report (`lead-labels` or `both`) is
never excused by a preceding question. The gate was approved by a calibration review ("Approve:
keep 1, file tunes for 2 and 3").

**Lookback past non-principal turn openers.** Anchoring on the turn's single opening prompt
directly would fail often, because that opener is frequently a harness-injected
`<task-notification>` (background-task completion notice) or `<system-reminder>` block rather
than the principal's own text — under-covering the extremely common background-heavy-session
shape where the principal asks a question, one or more injected turns land before the agent's
answer, and the answering turn's OPENING prompt is the injected content, not the question.
`isNonPrincipalTurnOpener` names the harness-injected prefixes;
`findRecentPrincipalPromptIndex` walks backward through the real-prompt list, skipping those, to
the most recent PRINCIPAL prompt, bounded by `QUESTION_ANSWER_LOOKBACK_TURNS` (15 — see below).
Fails CLOSED (unsuppressed) when no principal prompt is found within the bound.

**The prefix list is reconciled with the harness-markup inventory, and the depth gate gets the
same treatment.**

`NON_PRINCIPAL_OPENER_PREFIXES` carries all eleven tags in
`packages/shared/src/harness-markup.ts`, which its own comment names as the inventory it mirrors,
plus the non-tag `[SYSTEM NOTIFICATION` preamble. Measured over 2,914 turns: 343 were opened by one
of the nine tags beyond `<task-notification`, `<system-reminder` and `[SYSTEM NOTIFICATION`.

The depth-request gate consults that list too: `recentUserPromptTexts` does not take the last
three REAL prompts unfiltered, because 714 depth windows (24.5%) consisted entirely of harness
markup and 1,533 more partly, since harness turns arrive in runs. The depth gate skips the same
openers, with its own scan budget (`DEPTH_REQUEST_SCAN_LIMIT`, 15) separate from its semantic
window (`DEPTH_REQUEST_LOOKBACK_TURNS`, 3). The two constants are genuinely parallel: each gate
scans real slots to reach principal prompts, and each bounds that scan.

**The question-answer gate's budget matches the depth gate's.** `QUESTION_ANSWER_LOOKBACK_TURNS`
is 15, matching `DEPTH_REQUEST_SCAN_LIMIT`. At 5, a run of five or more harness turns left
`findRecentPrincipalPromptIndex` with nothing but markup in reach, and it failed closed:
measured with the widened prefix list in place, **395 of 2,926 turns had a starved anchor**. At
15, 248 of those anchors resolve and 98 turns are newly question-suppressed.

Raising it carries no over-suppression risk, and the reason is structural rather than empirical:
this gate returns the FIRST principal prompt scanning backward and stops there, so a bigger budget
can never reach an OLDER prompt than the most recent principal one. It only makes that prompt
findable through more intervening noise. (The depth gate's budget needs a measured ceiling
because it collects THREE prompts, so reach and noise-tolerance interact there; here they do not.)

Diversity axis for the calibration-review cadence machinery: distinct `session_id` values
(like silent-stretch — there is no matched-phrase concept).

## Graduation

Injection (the reminder text in `buildInjectionReminder`) activates only by flipping
`INJECTION_ENABLED` after a `/calibration-review` pass on the accumulated log shows an
acceptable false-positive rate — per the ADR-024 detector ladder. Until then the guard is
measurement only.

## Origin

The failure mode: a planning output that leads with a multi-part premise audit and a long
criterion table is more information than the principal can act on. The discipline-layer rule is
`user-preferences.mdc §Plain-language first` plus the Tier-1 contract; this detector is the
measurement layer for that discipline, exactly as `silent-stretch-detector` is for the heartbeat
rule.
