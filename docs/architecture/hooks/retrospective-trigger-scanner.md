# Retrospective-Trigger Scanner

> Full narration, cross-references, and worked examples for this hook/guard, which the compiled
> rule corpus (`.minsky/rules/hook-files.mdc`) carries only as a terse index entry. This file is
> the durable detail.

A `UserPromptSubmit` hook that scans the prior assistant turn for
retrospective-trigger phrases (R1–R4 families) and the current user prompt
for user-correction signals, injecting `additionalContext` reminding the
agent to invoke `/retrospective`. This is the structural escalation
of the retrospective skill's trigger-phrase family: memory-tier and corpus-tier enforcement
proved insufficient across four recurrences (R1–R4).

**Hook file:** `.claude/hooks/retrospective-trigger-scanner.ts`

**Four trigger families (hardcoded as exported regex constants):**

- **R1 (apology/contrition):** "I owe you an apology", "I should have
  caught", "I was wrong about", "I made a mistake", "I conflated", etc.
- **R2 (operational/explanatory prose):** "I didn't think it through",
  "I went straight to X without checking", etc.
- **R3 (future-behavior commitments):** "going forward I will", "from
  now on I'll", "next time I'll", "I'll be more careful about", etc.
- **R4 (decline-to-retrospective):** "fixing the symptom rather than
  running a retrospective", "one-off issue", "no need for a full
  retrospective", "skip the retrospective", etc.

**Plus user-correction signals** in the current user prompt: "why did
you do that?", "you keep doing this", "that's wrong", "how many times",
etc.

**Plus the method-redirect family:** the user redirecting HOW
the agent should have arrived at an answer — "you should do some
research on the appropriate way to handle this", "did you check how
<tool> does this?", "is there a standard way to do this?", "what's the
canonical way to X" — detected in the CURRENT user prompt, gated on
design/recommendation markers ("Option A", "recommendation", "Plan
decision", "I recommend", "approach:") in the PRIOR assistant turn.
A politely-phrased method redirect after a produced design is a
correction of the agent's _method_ (design-first instead of
research-first), not a neutral new instruction; the negative-valence
user-correction patterns structurally miss it. Without the
design-context condition, an open research question ("should we
research X?") would false-positive. Per ADR-024 this family is a
Rung-1 input: plain regex matched on the elided residual, same
prefilter path as every other family.

**False-positive suppression:** when ANY of the **last 5
completed assistant turns** contains a `Skill` tool call with `skill:
"retrospective"`, the **assistant-side R-family scan is suppressed** —
the agent is already inside a retrospective and the phrases are
legitimate output. The 5-turn window covers multi-turn advisor-based
retrospectives, where the Skill invocation lives in turn N and the
advisor's structured output — required by the skill to carry the
R-family taxonomy vocabulary ("I conflated", "I should have caught",
"Assumption Error") — lands 1-3 turns later. A same-turn-only
suppression would miss the invocation and let the output turn's own
taxonomy vocabulary fire the scanner (a tautology).
**User-side scans (user-correction, method-redirect) remain LIVE**
across the whole 5-turn window — an operator complaint
or method redirect arriving mid- or post-retrospective is not the same
event as the retrospective and must fire; user-correction is never meta-suppressed.

**Defense-in-depth — retro output shape META markers:** structural
headings distinctive to `/retrospective`'s Step 2a output —
`## Retrospective:`, `### Agent error (cognitive)`, `### Recurrence
check`, `### Recurrence-after-DONE`, `**Correction noted**:` — are
treated as detector-meta context and suppress R-family matching
whole-turn. This catches the same
tautology when the invocation itself isn't in the visible transcript
window (e.g., a retrospective's structured output cited or re-surfaced
in a new conversation). Generic RCA / design-doc headings like
`### Root cause` and `### Failure mode:` are deliberately NOT in the
META set — they appear in ordinary specs, ADRs, and
incident memos, and suppressing R-family scanning on that content
would silence real admissions. User-correction and method-redirect
families are not meta-suppressed here either — a user correction
inside a retro-output-shaped turn still fires.

**On match:** the hook emits a `HookOutput` with `additionalContext`
naming each matched phrase, its R-family, and the required action: invoke
`/retrospective` before any other action. The retrospective skill's
Step 0.5 triage determines whether a full retrospective is warranted —
the hook only ensures the agent enters the triage, not that it runs a
full retrospective.

**Calibration logging:** every fire logs a JSONL record to
`.minsky/retrospective-trigger-calibration.jsonl` with timestamp,
session ID, and matched phrases. Review after 10 fires — if >2 are
false positives, tune the patterns.

**Override mechanism:** Set `MINSKY_ACK_RETROSPECTIVE_TRIGGER=1` (or
`true` / `yes`) in your environment to suppress the warning:

```bash
MINSKY_ACK_RETROSPECTIVE_TRIGGER=1 claude
```

The override emits an audit line to stdout naming the env-var value,
session ID, and ISO timestamp. Use only when a trigger phrase is
genuinely not a retrospective case (e.g., documenting trigger phrases
in a rule file, discussing the hook's own patterns).

**Env-var registration:** `MINSKY_ACK_RETROSPECTIVE_TRIGGER` is
registered in `HOOK_ONLY_ENV_VARS` at
`packages/domain/src/configuration/sources/environment.ts` per the
`custom/no-unregistered-minsky-env-var` ESLint rule.

**Failure modes it guards against:**

- **Apology without a retrospective (R1):** after a library survey, the agent writes "I owe you
  the apology" without invoking `/retrospective`.
- **Operational admission without a retrospective (R2):** the agent writes "I didn't think it
  through" without invoking `/retrospective`.
- **Unencoded future-behavior commitment (R3):** the agent writes "going forward I will" without
  encoding the commitment durably.
- **Declining the retrospective trigger (R4):** the agent writes "fixing the symptom rather than
  running another retrospective", explicitly declining the trigger.
- **Method redirect (not covered by the negative-valence patterns):** the agent produces a
  design from first principles, and the user redirects the method ("you should do some research
  on the appropriate way to handle this"); research then finds an established vendor-canonical
  pattern the design had reinvented. The redirect matches no negative-valence pattern, so no
  retrospective triage fires and the user must request the retro explicitly — a two-level miss
  that the method-redirect family closes.
- **Multi-turn tautology:** a full `/retrospective` dispatches an advisor subagent whose
  structured output — containing the required Step 2a taxonomy vocabulary ("I conflated",
  "Assumption Error") — lands 1-2 turns AFTER the Skill invocation. Same-turn-only suppression
  sees only the output turn (no `Skill` call in it) and fires the scanner on the retrospective's
  OWN required output vocabulary, demanding another retrospective for the one just completed. The
  last-5-turns invocation check plus the retro-output-shape META markers close this.

**Cross-references:**

- `feedback_self_recognized_failure_is_retrospective_trigger` — R1 family root memory (bridge; retires when this
  hook ships).
- `feedback_decline_to_retrospective_is_itself_a_trigger` — R4 memory (bridge; retires when this hook ships).
- `.claude/skills/retrospective/SKILL.md` §When to invoke — the
  canonical trigger list this hook mechanizes.
- `.claude/hooks/substrate-bypass-detector.ts` — sibling
  UserPromptSubmit hook with the same architecture.
- The `custom/no-unregistered-minsky-env-var` ESLint rule + `HOOK_ONLY_ENV_VARS` form the
  env-var registration contract.
- This guard's process-dispatch mechanism runs on the
  ADR-028 guard dispatcher (Phase 2a); detection logic is separate — see
  `docs/architecture/hooks/guard-dispatcher-framework.md` and
  `docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md`.
- The method-redirect user-correction family is design-context-gated user-prompt patterns;
  an ADR-024 Rung-1 input, with the coverage-receipt gate applying to its live fires.

## Ladder state

The full ADR-024 three-rung ladder is wired:

- **Rung 1 (regex)** — fires directly.
- **Rung 2 (embedding nomination)** — stays **LOG-ONLY**; `MINSKY_RUNG2_NOMINATION_ENFORCE` is
  untouched, because a measured 3-of-3 false-positive result on Rung-2 nominations still stands.
- **Rung 3 (Haiku confirm)** — judges Rung-2 nominations, and a CONFIRMED nomination injects.
  Pilot results: 6/6 positives, 0/7 false positives, including all three of the sentences that
  were false positives at Rung 2. The first live corpus fire was hand-classified a true positive
  (a prettier admission).

**Failure posture:** fails to Rung-1 on any confirm failure. The full 2000ms + 5000ms chain budget
is test-pinned against the 10s guard budget.

**Kill switch:** `MINSKY_DISABLE_RUNG3_CONFIRM`.

### The user-prompt surface

The user-correction family climbs the same rungs, over the current prompt instead of the prior
turn, and only where Rung 1 matched nothing:

- **Rung 1 (regex)** — `USER_CORRECTION_PATTERNS`, unchanged; fires directly.
- **Rung 2 (embedding nomination)** — the prompt's sentences against a set of correction-shaped
  exemplars, with its own floor, `USER_CORRECTION_SIMILARITY_THRESHOLD` (0.40).
- **Rung 3 (Haiku confirm)** — asked a different question from the assistant-turn stage: is the
  user disputing something the agent did, claimed or failed to do, as opposed to asking an
  ordinary question about a design choice. The two questions share the stage's mechanics and
  nothing else, so each has its own prompt (`ConfirmProfile` in
  `packages/domain/src/detectors/llm-confirm.ts`).

The code is `.minsky/hooks/retrospective-user-correction.ts`; the scanner calls it.

**A confirmed nomination is RECORDED, not injected** — `USER_CORRECTION_CONFIRMED_INJECTS` is
`false`. Measured 2026-12-19 over 323 distinct prompts from the operator's 60 newest transcripts:
Rung 1 matched 4; the stages nominated 19 of the other 319 and confirmed 9, with a mean confirm
latency of 935 ms and no degraded calls. Hand-classified, 7 of the 9 are corrections the pattern
list had missed ("i asked you a question"; "you gotta stop asking me for permission for every
single command") and 2 are not clearly corrections: a question about why a hook had not fired,
and "What are you doing now? What should you do now?", which reads either way. ADR-024's bar for a
stage that injects is zero known false positives, and 2 of 9 does not meet it. The sample is also
the one the exemplars, the floor and the confirm prompt were adjusted against, so it could not
have licensed injection even at 9 of 9. The constant turns on when confirmed nominations recorded
by the live hook hand-classify clean.

Of the 10 nominations the confirm stage rejected, one is arguably a correction it turned away
("Anyway, my instructions supersede what a tool says."); the rest are requests, neutral questions
and one stray harness sentence.

**Only the principal's words are judged.** A recorded user message also carries reminder blocks,
subagent reports, skill bodies, and sentences the app writes itself: the canned resume after an
error, usage-limit notes, the frame around a message sent mid-turn. `principalAuthoredText`
(`packages/domain/src/transcripts/principal-authored-text.ts`) removes those before either stage
runs. Before it existed, 28 of 30 nominations in a 200-prompt sample sat inside such text, and both
confirmed fires were a Stop hook's own advisory. It is a hand-kept list of observed shapes, not a
parser; the confirm stage is the backstop for a shape it does not know. Rung 1 does not apply this filter and reads the whole recorded message, as it
always has.

**Which prompt is judged.** The one on the hook event (`prompt`), for Rung 1 and the stages
alike. The transcript is not a source for it: it is written asynchronously and usually does not
hold the submitted prompt when the hook fires, so its last user message is the previous prompt.
Reading that judged the wrong prompt one turn late, and judged nothing on a conversation's first
prompt. With no prompt on the event, the transcript's last user message is used only when the
transcript itself shows the submitted prompt landed (nothing follows it); otherwise nothing is
judged.

**Timing.** The user-prompt stages start before the assistant-turn scan and are joined after it,
so the two ladders' budgets overlap instead of adding up inside the guard's 10s timeout.

**Records.** When the stages ran, the evaluation record and any calibration record carry
`user_`-prefixed fields: `user_nominated`, `user_confirmed`, `user_nomination_enforcing`,
`user_nomination_score`, `user_nomination_context`, `user_judged_text_hash` /
`user_judged_text_length`, `user_rung3`, and `user_nomination_degraded` (with `_detail`) when the
nomination stage could not run. A NOMINATED prompt also carries `user_judged_text_excerpt` and
`user_judged_text_truncated`: the text the confirm stage was shown, cut where that stage cuts it
(6,000 characters) and passed through the transcript credential scrubber. The nominated sentence
alone cannot be hand-classified when the sentences around it decide whether it is a correction.
A prompt that was not nominated stores no text. Absent fields mean the stages did not run — Rung 1 matched, or the
nomination kill switch is set — and `user_nominated: false` means they ran and found nothing. A
nomination, confirmed or not, and a degraded stage each write a calibration record even though
nothing injects. `user_judged_text_hash` is over the filtered-then-elided prompt, not the raw
message.

**Kill switches** are the two the assistant-turn ladder already has.
`MINSKY_DISABLE_RUNG2_NOMINATION` turns both stages off on both surfaces;
`MINSKY_DISABLE_RUNG3_CONFIRM` leaves nomination running and recording.

**Cost per prompt**, measured on the same sample: one embedding call of about 850 characters
whenever Rung 1 did not match (608 of them are the exemplar set, re-sent each call), and one Haiku
call on 19 of 319 prompts (6%), carrying a 2,735-character system prompt and the prompt itself
(415 characters on average).

**Measuring it.** `bun scripts/replay-retrospective-trigger-corpus.ts --user-pilot` runs 16
labeled prompts, each also put to the confirm stage directly because the negatives score below the
floor and would otherwise never reach it. `--user-prompts` runs the stages over real prompts and
prints every nomination for hand-classification. Both call the live providers, and the second
sends the operator's own prompts to them, as the hook does. The replay reads prompts from
transcripts, where a prompt is recorded together with whatever the harness attached to it; the
live hook reads the event's prompt, which carries less of that.

Not handled yet: the legacy CLI `main()` entry point runs only Rung 1 on this surface; confirmed
nominations do not inject; and a dead provider on these stages is written to the evaluation
record but not to guard-health, which hears about the same providers only through the
assistant-turn stages.

### Evaluation stream

Also writes `.minsky/retrospective-trigger-evaluations.jsonl` — every evaluated turn, fired or
not. Separate file, since coverage-receipt reads calibration-record
existence as fire-evidence. It closes the gap where a Rung-1 miss would write nothing at all,
leaving recall misses discoverable only by a human noticing.

## The Stop↔prompt dedup keys on the resolver that produced the text

This scanner has a `Stop` sibling (`turn-end-retro-scan`), and the two must not both fire on one
turn. The dedup key is the **turn key from the SAME resolver that produced the scanned text**.

Re-deriving that key positionally — walking the transcript to find "the current turn" independently
of how the text was obtained — names the PREVIOUS turn whenever the two walks disagree about
boundaries, which they do on any tool-using turn (tool-result messages carry
`role: "user"`). The observed failure was 4 confirmed matches injected **twice**.

The rule generalizes past this guard: when a dedup key identifies a unit of text, derive it from
the same accessor that produced the text, never from a second walk over the same source.

## Judged-input capture and replay

Every record this scanner writes carries `captureSchema` plus `judged_text_hash` and
`judged_text_length` — the identity of the elided text the rungs actually judged. The log-only
branch (a Rung-2 nomination that Rung 3 rejected, or a degraded stage) additionally carries
`nomination_contexts`: one bounded sentence per nominated family, via the shared
`extractMatchContext`.

**Why the record does not hold the turn itself.** Storing the judged turn, capped at
`ARTIFACT_CAPTURE_MAX_CHARS`, was rejected because the turn already exists in the
transcript; what the record needs is a way to FIND it and to PROVE the thing found is the thing
judged. `scripts/replay-retrospective-trigger-calibration.ts` does the finding and checks its
result against the hash. The record stays small, and the calibration log does not become a
transcript mirror shipped into the `guard_events` corpus.

**Two capture surfaces, deliberately not merged.** A fire's `transcript_excerpt` is cut from the
surface that produced the FIRST match, which for a `user-correction` or `method-redirect` fire is
the user message rather than the assistant turn Rung 2 scored. So `judged_text_hash` on an
injected record describes the excerpt's surface, and `nomination_contexts` appears only on the
log-only branch, where the assistant turn is by construction the only surface.

**The excerpt is cut from the elided copy.** Every rung matches on
the elided residual, so a phrase that also occurs inside a fenced or quoted span would be
excerpted from the span the detector deliberately blanked if the cut were raw — a reviewer then
reads context the detector never saw. `judged-input-capture.ts`'s header states the rule.

### What a replay verdict means

`recovered-verified` (a turn elides to the recorded hash) is the only verdict that licenses using
the text as a replay input. `recovered-corroborated` means the turn contains the record's own
quoted text — weaker than a hash, far stronger than proximity in time. `recovered-unverified` is
proximity alone. Measured over four records: against
whole-turn candidates it picked the wrong turn 3 times of 4 (the reason prefixes exist, below);
with prefixes it picks a candidate containing the record's own phrase 4 times of 4 — better, and
still not proof, since 885 of the live log's 959 records quote nothing to check against. `hash-mismatch` and `unreplayable` are reported, never silently downgraded.

### Turn PREFIXES are candidates, and that is load-bearing

The scanner runs at `UserPromptSubmit`, so the firing prompt is not yet in the file the hook reads
(`transcript.ts:590-600`). A later reader therefore segments turns differently: in one measured
session the judged turn and the following one appear as ONE candidate ending four minutes past
the record. Whole-turn candidates alone resolved all four measured records to the wrong turn,
and would make a hash written by the live scanner fail to match its own transcript. Emitting the
cumulative prefix at each assistant line puts the exact judged text back in the candidate set.
