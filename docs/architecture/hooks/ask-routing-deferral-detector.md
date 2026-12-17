# Ask-Routing Deferral Detector (calibration)

> Extracted from `.minsky/rules/hook-files.mdc` — full narration, cross-references, and worked
> examples for this hook/guard. The compiled rule corpus carries only a terse index entry; this
> file is the durable detail.

A `UserPromptSubmit` hook that scans the prior assistant turn for **decision
deferrals routed to the principal via chat prose** instead of through the Ask
substrate. It logs every match to a JSONL file, and `INJECTION_ENABLED` is
`true`, so an unsuppressed match injects a reminder. Review the false-positive rate via the
`calibration-review` skill. Same calibration-first rollout pattern as the causal-premise detector
and retrospective-trigger scanner.

**Dispatcher note.** The hook runs inside the single `dispatch-userpromptsubmit.ts` process, so a
module-level `main()` in any sibling guard that is not gated on `import.meta.main` kills the whole
process (all 15 UserPromptSubmit guards, this one included) before any guard's output is written.
Turning `INJECTION_ENABLED` on does not make the detector live unless every guard in that
process is gated.

**Hook file:** `.claude/hooks/ask-routing-deferral-detector.ts`

**Two sub-classes:**

- **PRINCIPAL-RESERVED** — phrases handing a decision to the principal in prose
  ("needs your call", "that decision is his", "you decide", "reserved for
  Eugene", "waiting on your decision", "surface to you"). The fix the reminder
  names: package per `humility.mdc §Escalation packaging` and file via
  `mcp__minsky__asks_create` (kind `direction.decide`) — or cite an existing
  open ask id.
- **DEFERRAL-MENU** — option-menus / "do nothing" recommendations / hand-back
  shapes ("what's your call?", "say the word", "stop here" as a recommendation,
  "want me to X or Y?"). The fix: route through `/classify-before-deferring`
  FIRST (Class A → run the lookup now; Class B → apply the standing default;
  only Class C → asks_create). NOT unconditionally an ask.

**Suppression:** INJECTS only when the same assistant turn contains **no**
`mcp__minsky__asks_create` tool_use (the agent already routed the decision).
Quoted/code/blockquote contexts are elided before scanning (offset-preserving),
so a phrase the agent is DESCRIBING — e.g. documenting this detector — does not
fire.

The suppressed case still RECORDS. Detection runs first and the gate is applied
second; if the gate returned before detection ran, a deferral phrase in a turn that
also routed an ask would produce no record at all — indistinguishable from a clean
turn, and the gate would look costless to the calibration sweep.

**Calibration JSONL:** `.minsky/ask-routing-deferral-calibration.jsonl` — each
record carries `timestamp`, `session_id`, `injection_enabled`, `matches[]`
(`{class, phrase}`), and `suppressionReasons[]` — empty when the reminder was
injected, `["asks-create-this-turn"]` when the gate withheld it.

**Why this exists (escalation-packaging family):** a decision buried in closeout prose is easy to
miss and cannot be answered from the message alone. The failure modes it guards against: option
labels (A/B/C) with the decision buried; `AskUserQuestion` used instead of `asks_create`; a
`/plan-task` closeout that hands a rail-axis question over by pointer; an end-of-session summary
that restates the same question with no ask filed; and a post-closeout register-shift sub-class.
Unprompted compliance at the behavioral-checklist tier did not hold, which drove the hook-tier
escalation.

**Override mechanism:** Set `MINSKY_ACK_ASK_ROUTING_DEFERRAL=1` (or `true` /
`yes`) to suppress detection and emit an audit line to stdout (non-JSON per
sibling-hook convention).

**Env-var registration:** `MINSKY_ACK_ASK_ROUTING_DEFERRAL` is registered in
`HOOK_ONLY_ENV_VARS` at
`packages/domain/src/configuration/sources/environment.ts` per the
`custom/no-unregistered-minsky-env-var` ESLint rule. The override
env-var name's source of truth lives in the hook file as the exported constant
`OVERRIDE_ENV_VAR`.

**Skill-step tier (paired with this hook):** `/plan-task` Step 4 closeout and
`/handoff` Step 5 both carry an "ask-or-cite-ask" requirement — a principal-gated
dependency/next-step must be filed (or an existing ask cited), not referenced by
pointer. The hook is the always-on detector; the skill-steps are the in-chain
enforcement at the two closeout surfaces where the failure recurs.

**Fail-open posture:** any error reading the transcript or running detection
exits 0. The hook never blocks the user prompt.

## The offer shape as a structural trigger

The `deferral-menu` sub-class above is an enumerated phrase corpus. It is
interrogative or imperative throughout — "what's your call?", "say the word",
"want me to X or Y?" — and a **negated default** matches none of it:

> Next step is `/plan-task mt#NNNN` unless you'd rather I go straight at it.

That sentence hands the continue/redirect decision over exactly as squarely as
asking would, so the detector must catch it. The Stop sibling
(`turn-end-untaken-action-scan`) has an offer branch for precisely this sentence, but its
`deferralShaped` flag is derived from `detectDeferralPhrases`; if that has nothing to say, the
sentence is classified on the sibling's COMMITMENT branch instead and the agent is told to "take
it now".

**The recognizer.** `hasMenuShape` tests for `?`, a disjunction,
`unless`, and `if you'd rather` — offer STRUCTURE rather than an enumerated
phrase. It is also a confirming GATE for the single `PAUSE_STOP_SELF_REPORT` pattern, and it is
the source of the structural trigger.

### The conjunction, and why one is required

`hasMenuShape` cannot be used unguarded, and the reason is measurable rather
than cautious. It returns **true** for:

> The migration ran cleanly unless a row was locked, in which case it retried.

— a factual qualifier with no offer in it and no actor at all. So the trigger is
a conjunction of two constituents on the SAME line:

1. **A menu shape** — `hasMenuShape`.
2. **An agent-action clause** — `namesAgentAction`: a first-person modal
   (`I'll`, `I can`, `I would`), a bare verb governed by a preference token
   (`you'd rather I go`), or its object form (`want me to file it`).

Every agent-action form is **non-past by construction**, which is what separates
an offer from a report: _"I fixed it unless a row was locked"_ names a
first-person action and offers nothing.

### The conjunction is necessary and not sufficient

The two constituents above are both required, but co-locating them on
one line is satisfied constantly by ordinary prose, because BOTH halves have a
weak form.

- Two of the four menu legs supply only **grammar**. `offer-shape:or` is
  `/\b\w+\s+or\s+\w+/i` and `offer-shape:question` is `/\?/` — English uses a
  disjunction and a question mark for caveats, negations and technical
  description all the time. The other two, `unless` and `if you'd rather`, NAME
  the reader's alternative and cannot occur without offering one.
- Two of the four agent-action legs supply only a **bare first-person modal**
  (`I'll`, `I can`). That is the shape of an offer AND the shape of a capability
  or intent report, and nothing inside the clause separates them. The other two
  are governed by the reader's preference (`you'd rather I go`, `want me to file
it`) and therefore ARE offers.

So the trigger requires the relation, not merely the co-occurrence: **a bare
clause needs an explicit-offer leg; a governed clause may use any leg.**

    Caveat I'll state plainly … I haven't read their docs or run the checks.   → silent (bare + grammatical)
    I can test the real prompt path with a stub rather than a spy.             → silent (bare + grammatical)
    I'll stop here unless you want more                                        → FIRES (bare + explicit-offer)
    Want me to file those, or a subset?                                        → FIRES (governed + any)

**Subject-auxiliary inversion upgrades a bare clause.** English inverts only to
ask, and asking about one's own action offers it — _"should I stop doing X?"_ is
a decision handed over. The upgrade runs only after a base pattern has already
matched, so it can preserve a fire but never create one.

`namesAgentAction` returns the same boolean as a direct scan of the clause would. Its body
computes a tier, so the load-bearing invariant is that the tier computation returns null under
exactly the condition a direct scan would, and the inversion check cannot affect null-ness
because it runs only once a bare matcher has already passed. A test enforces the half that could
regress.

**`hasMenuShape` itself is deliberately NOT narrowed.** It is also the
suppression gate for the pause/stop patterns, where a narrower menu shape
suppresses less and therefore fires MORE — the opposite direction of error. The
strength distinction is consumed only by `findOfferShape`.

**Measured on the live log** (`bun scripts/replay-offer-shape.ts`), over the 28
of 38 offer-shape records whose captured 240-char window reproduces a fire at
all: `offer-shape:or` 15 → 0, `offer-shape:question` 7 → 5, `unless` 2 → 2,
`if-you-rather` 4 → 4. Both silenced `question` records are the vantage-point
case that `principal-context.mdc §What Eugene can see` prescribes and were
classified false. No record classified as a true positive was silenced.

The remaining 10 records reproduce no fire under EITHER matcher because the
captured context is truncated; they are reported separately rather than credited
to the change. Reading a record's existence as its before-state is a measurement
error the replay script's own docblock records.

### Polarity is checked, not assumed

Tense is not the only axis on which the shape lies. A first-person action clause
reads identically whether the agent is offering to act or saying it will **not**
— _"I can take it"_ and _"I can't reproduce it"_ differ by two characters, and
`\b` sits between `can` and `'t`, so the modal leg matches both. Every such
sentence also satisfies `hasMenuShape` through a bare `unless`, so without a
polarity check the conjunction fires on all of them, into a live-injecting guard.

`namesAgentAction` therefore rejects three forms, each measured against the live
matcher:

| Form                                   | Example                                                                |
| -------------------------------------- | ---------------------------------------------------------------------- |
| A contraction directly after the match | _"I can't reproduce it unless you give me the log."_                   |
| An explicit `not` directly after it    | _"I would not rerun it unless the logs show errors."_                  |
| A governing negator just before it     | _"There is no need for me to rerun this unless the logs show errors."_ |

The lead window is bounded to a few words because the negation has to GOVERN the
clause — a `not` two sentences back does not. This mirrors
`operator-deferral-detector`'s `NEGATION_LEAD_PATTERN`; it is declared locally
rather than imported because that module imports THIS one, so sharing it would
close an import cycle.

`for` is **not** in the object-form alternation for a related reason: _"for me
to"_ is the DESCRIPTIVE form, not an offer. _"It would be unusual for me to
change that"_ proposes nothing, and _"there is no need for me to rerun this"_ is
its negation. Every other member takes `me` as a direct object of a volition
verb, which `for` does not.

The contraction and explicit-`not` cases came from scanning for the same class as the
object-form leg; all six are pinned as regression cases, each
asserted alongside `hasMenuShape` so a future change cannot make them pass by
breaking the menu leg instead.

This is deliberately **not** another entry in the phrase corpus. ADR-024 §Context
names serial regex-family additions as the arms race it exists to end. Both
constituents already live in this file; what was missing was the relation
between them, which is why the structural trigger is a wiring of existing pieces rather
than a corpus addition. The Rung-2 escalation ADR-024 would otherwise assign is unwarranted for
a match the code can already make.

### What it reports, and why not the sentence

The trigger reports a stable label — `offer-shape:unless`,
`offer-shape:if-you-rather`, `offer-shape:or`, `offer-shape:question` — never the
matched text. The sweep's diversity axis keys on `matches[].phrase`, and the
disjunction leg's own match (`"mt3799 or I"`) is near-unique per turn; reporting
it would make every record distinct and stall the count that decides when this
log gets reviewed. The sentence is still recoverable from `context`, which is
what a calibration reviewer classifies from.

### Ordering: additive by construction

The structural trigger runs only when the literal corpus produced nothing for
this class. A turn that already matches a literal pattern keeps that pattern's
phrase, so no pre-existing record changes shape — _"I'll stop here unless you
want more"_ satisfies both and still reports `I'll stop here`.

### A commitment governing the leg is an override, not an offer

`findOfferShape` suppresses a leg that a first-person commitment already governs —
_"I'll take mt#NNNN next unless you'd rather I clear mt#MMMM first."_ Nothing is
deferred there. The agent states what it is doing and appends a cheap veto, which
is the shape `decision-defaults.mdc §Take direct action` and `humility.mdc §Stakes
filter` both PRESCRIBE: a deferral makes the principal's answer a **precondition**,
while this makes it an **override** they may decline to use at no cost. Both
deferral detectors fire hardest on that shape unless it is suppressed.

`commitmentGovernsLeg` composes two positional tests: a first-person commitment
preceding the menu leg inside the same sentence, and a governed offer (`want me
to`) preceding the leg, which EXEMPTS it — unless that governed clause is itself
commitment-governed. **The second test was found by a negative control, not
designed.** Without it, _"Want me to take it, or I'll start on mt#NNNN?"_ — a
genuine offer that commits in its second clause — would be suppressed. Applied naively,
the false class comes back: in _"I'll take that next unless you'd rather I clear
mt#NNNN or mt#MMMM first"_ the governed clause sits INSIDE the `unless`, so it is
the alternative being **vetoed** rather than an offer being **made**.

**The carve-out is the DIRECTION of the committed action, not its grammar.**
_"I'll stop here unless you want more"_ is a genuine offer, pinned
by a test. Identical grammar to the override case, opposite meaning: silence that lets a chosen
default PROCEED hands nothing over, while silence that STOPS the work hands the decision
to the principal. `HALTING_COMMITMENT` encodes that direction. Keying on commitment alone would
overturn that shipped, tested decision.

`operator-deferral-detector`'s Surface C imports this same function, so both
detectors take the suppression from ONE implementation rather than a duplicated
predicate that could drift.

### Known miss: a comma before `or`

`hasMenuShape`'s disjunction leg needs a bare space before `or`, so
_"Next step is mt#NNNN, or I can go straight at it."_ is not recognized. This is
**recorded rather than closed**, and pinned by a test so it stays a decision
rather than a belief. Closing it means widening `hasMenuShape` — which is also
the pause/stop suppression gate, where a wider menu shape suppresses LESS and
fires MORE. That is the false-positive direction on a live-injecting guard, and
it needs its own evidence rather than riding along with a recall change.

### Interaction with the open tunes on this file

The **revisability offer** ("I decided, I acted, and you can reverse it") can carry the offer
shape without any literal phrase — _"I went with the second one unless you'd rather I switch."_
The sibling surface suppresses that sentence (`operator-deferral-detector`'s
`SETTLED_DECISION_PATTERNS`); this detector suppresses it through its own settled-decision
discriminator, described under "A revisability offer following a settled decision is
suppressed" below. The `principal-reserved` family is separate and does not interact.

## The rendered phrase is capped, and the ceiling depends on it

`buildReminder` renders one evidence line per class, interpolating
`matchedPhrase` — which is `m[0]`, the regex's **whole matched span**, not a
fixed literal. Two patterns bound their span only by the next sentence
terminator: the `want me to … or …?` menu shape and the
`before locking in … decision is yours` principal shape, both via an unbounded
`[^.?]*`. So without a cap the rendered advisory grows 1:1 with whatever the agent
wrote: a 1484-char run-on sentence carrying both classes renders **2350** chars against a
declared ceiling of **600**.

That makes `attentionCost.denialMessageSizeChars` un-declarable in principle — an
unbounded axis has no finite worst case to pose, so no `worstCaseCanary` could
make the number a ceiling. `MAX_RENDERED_PHRASE_CHARS` (120) is the fix;
with it the same input renders a flat 1022 at any length.

**The cap is applied at RENDER time, deliberately not in
`detectDeferralPhrases`.** `matches[].phrase` is sensitive: the sweep's diversity axis keys on
it, and making records more distinct stalls the count that decides when this log gets reviewed.
Truncating at match time would do exactly that. The log keeps the full span; only the advisory
is bounded.

**Why the directive prose is not trimmed instead.**
`guard-feedback-authoring.mdc` prefers trimming to raising, and the phrase cap
IS a trim — but it cannot reach the fixed body. With both classes matching and
zero-length phrases the render is already **879** chars, so no cap brings this
guard under 600. The two directive paragraphs are its entire payload, each
naming the specific remedy to run (`asks_create` /
`/classify-before-deferring`). So the annotation is set to the
posed worst case (**1121**) and `MERGED_CONTEXT_BUDGET_CHARS` is derived from it (6627); a prose
trim remains an option if budget pressure justifies it.

## A sentence citing a filed ask is suppressed

The guard fires on prose that defers a decision to the principal instead of routing it. Its sharpest
false positive is the inversion of that: a closing message that NAMES an ask already filed, by
`ask#N` or a `minsky://ask/<uuid>` deeplink. The decision is IN the substrate — the message is
reporting its state, which is what `communication-contract.mdc` requires at turn end — and the
remedy the guard emits ("file an ask") is already done. The cost of a detector's false positive
applies at full strength: the fire lands on the compliant behaviour, so the reader most likely to
see it is the one who did the right thing.

Across independent calibration windows, the share of `principal-reserved` matches that were this
false positive was **2 of 2**, **2 of 3**, and **1 of 10** injected (the last window is the only
one measured after the structural trigger widened, so the three are not summable into one rate).

`SUPPRESSION_CITES_FILED_ASK` drops such a match. Three properties worth knowing before changing it:

**It is per-MATCH and per-SENTENCE, not per-turn.** The filter reads the sentence containing the
matched phrase, extracted from `DeferralMatch.context`. That narrowing is load-bearing:
`extractMatchContext` runs with `leadSentences: 1` and walks backward across
`leadSentences + 1` boundaries, so the context deliberately carries the sentence BEFORE the match.
Testing the whole context suppresses a genuine deferral sitting beside a reported ask —

> Still yours: [ask#N](…), whether the detector starts speaking. Want me to file the follow-up
> task, or should I leave it?

— where the second sentence is real. Sentence granularity fires on it; context granularity does not.

**The id is matched, never verified to exist.** Verifying would put a substrate lookup inside a
`UserPromptSubmit` hook — latency every turn, and a DB outage would silently flip the guard back to
firing on compliant behaviour, the exact inversion this suppression ends. What match-only concedes:
a fabricated `ask#9999` suppresses a real deferral, which costs the fabricator alone, since this
guard injects to the agent that wrote the sentence.

**Only an all-suppressed turn records a reason.** A reason string gates injection entirely, so
recording one on a PARTIAL suppression would silence the genuine deferrals that survived. This
matches the `deduped-by-untaken-action-stop` convention beside it. `matches` itself is never
filtered, so the calibration record still carries every detection — the detect-first
discipline.

**Cross-references:**

- The offer-shape trigger (the structural-trigger section above) is part of the operator-deferral
  family's recurrence history
- Memory "escalation-packaging family" — names this hook as the live structural target
- Memory "post-closeout register-shift sub-class" — the deferral-menu phrase class
- `.claude/skills/classify-before-deferring/SKILL.md` — the substrate the
  deferral-menu reminder routes through
- `.claude/hooks/causal-premise-detector.ts` / `retrospective-trigger-scanner.ts`
  — sibling calibration-first UserPromptSubmit detectors
- A future consolidation of the regex-scanner family into a unified
  (possibly embedding-based) matcher; the process/scaffold layer is already shared (each
  detector's own regex matcher remains separate — only the
  process/override/calibration scaffolding is unified)
- The ESLint rule + `HOOK_ONLY_ENV_VARS` (env-var registration contract)
- This guard's process dispatch runs on the ADR-028 guard dispatcher; detection logic and the
  `INJECTION_ENABLED` gate are independent of it — see
  "Guard-Dispatcher Framework (ADR-028)" in `.minsky/rules/hook-files.mdc`.

## A revisability offer following a settled decision is suppressed

The `deferral-menu` family matches "say the word" / "want me to" wherever they appear and cannot
tell a **deferral** ("I have not decided; you choose") from a **revisability offer** ("I
decided, I acted, and you can reverse it"). The second is not a deferral at all — it is the
behaviour `humility.mdc §Stakes filter` prescribes, in those words: _"if the wrong answer costs a
30-second edit, decide it, take a reasonable default, and say what you picked."_ Saying what you
picked is what produces the matched phrase.

That inversion is the same one the filed-ask suppression closes for the `principal-reserved`
class, and it is worse than ordinary noise: it pushes toward silent decisions (drop the
revisability offer) or genuine deferral (ask first), both worse than the behaviour being
penalised. A detector whose correct output sits beside this kind of fire loses credibility for
the fires that are real.

**Measured across four independent calibration windows**: 3 of 11 injected, 3 of 14, 2 of 10, and
the single `offer-shape` fire left standing on the sibling `operator-deferral` surface once the
English-conjunction class was silenced.

### The discriminator, and the scope it runs at

`SETTLED_DECISION_PATTERNS` matches a completed or in-progress FIRST-PERSON action of the agent's
own, tested against `DeferralMatch.context` — the matched sentence **plus one lead sentence** — and
scoped to the `deferral-menu` class at the call site.

Three choices carry their own cost, so each is stated rather than assumed:

- **Why `context`, not `sentence`.** Too narrow misses the measured shape where the decision sits in
  the preceding sentence (_"I filed mt#NNNN as tracking … Say the word if you want it built now."_).
  Too wide — the whole turn — suppresses a genuine deferral that merely shares a turn with an
  unrelated decision, and a long turn almost always contains one. `context` is also the window a
  calibration reviewer classifies from, so the suppression is tested at the scope the class was
  MEASURED at rather than one chosen afterwards.
- **Why `deferral-menu` only.** A settled decision does not make _"rotating that token is your
  call"_ any less the principal's. The detector's subject is CHANNEL, not judgment, and that
  sentence is in the regression floor as a fire that must survive.
- **Why not shared with the sibling's array of the same name.** `operator-deferral-detector`'s
  `SETTLED_DECISION_PATTERNS` is tuned to a different corpus (resourcing reasons — `with fresh
context`, `this turn has run long`), so a lift would be a merge rather than a move, and the two
  corpora belong merged only with both in hand. The two arrays agree on the LINE, recorded in the
  sibling's docblock: _a completed or firmly-stated decision of the agent's own is not a decision
  being handed over; a proposed next step is._ The offer-shape trigger owns the second half;
  this suppression owns the first.

### The residual is measured, not implicit

The first-person patterns reach **3 of the 6** recorded contexts. The three they do not reach carry
no first-person SUBJECT at all:

- _"…the reasoning and the alternative are both recorded in mt#NNNN."_ — a PASSIVE marker. A subject-less
  `recorded in` pattern would reach this one but contradicts the first-person contract and buys a
  failure: a neutral status line (_"Meeting notes recorded in mt#NNNN."_) would silence a genuine
  deferral following it. Left out rather than tightened: `I recorded` is already covered, so nothing
  first-person is lost.
- _"Say the word if you want a handoff doc for picking this up later."_ — an additive offer nobody
  is waiting on.
- _"…that's a different kind of work; say the word if you'd rather do that instead."_ — where the
  decision-taken marker is the ABSENCE of a change in course.

What those three share with the other three is that **nothing is blocked pending the answer**;
whether that property is mechanically detectable is open. All three are pinned by tests that assert
they STILL FIRE, so a later change that reaches them is visible rather than silent — if one starts
passing, that is a result to record, not a test to delete.

Per ADR-024 sign-off (b), the sufficiency bar is _"0 known-FP AND ≤5% new false-negative"_, so this
is a measured Rung-1 result with a named residual rather than a claim of sufficiency. Per the ladder,
that residual is the evidence gate for any later climb — and Rung-3 cost is a principal decision
gated behind measured insufficiency.

`scripts/replay-settled-decision.ts` is the measurement, and it exits non-zero if the regression
floor breaks.

### Rung 2 — the climb that residual gated

The residual above is "the evidence gate for any later climb." That gate was
met, and Rung 2 is the climb.

**What forced it.** Successive calibration windows each measured a
DIFFERENT grammatical rendering of the same behaviour still firing, and each proposed adding another
pattern family:

| rendering                        | example                                                                            |
| -------------------------------- | ---------------------------------------------------------------------------------- |
| participial lead                 | _"Picking X over Y … cheap to reverse if you'd rather I start elsewhere."_         |
| conditional mood                 | _"I'd go with the backfill … if you'd rather stop the bleeding first."_            |
| default-plus-escape continuation | _"I'll keep going on the backlog diagnosis unless you'd rather I stop."_           |
| present progressive              | _"…so I'm proceeding rather than stopping to ask — say the word if you'd rather…"_ |
| participial lead, again          | _"Proceeding on the revised shape — say so if … you'd rather I switch."_           |

ADR-024 §Context names that trajectory: _"Each miss has historically been answered by adding another
regex family (R1 → R5) — an arms race."_ It assigns the recall/paraphrase axis to **Rung 2 —
embedding recall-widening, "only if paraphrase misses recur."** A further widening would be the
mechanism the ADR exists to prevent, so the response is a climb rather than a tune (a principal
decision).

**Rung 1 is RETAINED, not replaced.** `SETTLED_DECISION_PATTERNS` runs first; Rung
2 is consulted only over what Rung 1 left. That ordering does two things: the patterns are free and
deterministic, so anything they catch never costs a provider round-trip; and the first-person-subject
contract holds **by construction**, because nothing removed from the array can
return through a function that does not touch it.

**The suppressor inversion, and why ADR-024's invariant already covers it.** Every other shipped
Rung-2 consumer nominates to widen recall of a TRIGGER. This one widens recall of a SUPPRESSOR, so
"fail to Rung 1 and still inject" lands on the safe side without adaptation: a degraded nomination
suppresses nothing, and the false positive returns rather than a genuine deferral being silenced.
The degraded reason is recorded on the calibration record as `rung2DegradedReason`, which is what
separates "Rung 2 found nothing" from "Rung 2 never ran" — the same empty verdict otherwise.

**The threshold is measured on THIS corpus, not inherited.** `DEFAULT_SIMILARITY_THRESHOLD` (0.455)
comes from the retrospective-trigger exemplar band, and it under-scores ground-truth
fixtures on a second corpus already. `bun scripts/replay-settled-decision.ts --rung2` scores every
AT1 and AT2 case with `threshold: 0` and reports the raw distribution:

- AT2 ceiling (highest-scoring GENUINE deferral): **0.4387**
- AT1 floor among what a floor-safe threshold reaches: **0.5901**
- `SETTLED_DECISION_RUNG2_THRESHOLD` = **0.5144**, the band's midpoint (~0.076 margin either way,
  against ~0.006 of run-to-run embedding jitter)

**The gate is the FLOOR, not coverage.** Four AT1 cases score below the AT2 ceiling and are NOT
reached: the passive marker the first-person contract refuses (0.3072), two additive offers (0.3374,
0.3250), and a subject-less past participle one word from a neutral status line (0.4141). Lowering
the threshold to reach them would cross the floor and silence a real deferral. Three of the four
are part of the documented residual above — Rung 2 does not make them worse, and does not
pretend to reach them.

**Ships opt-in, off by default** (`MINSKY_ARD_RUNG2_NOMINATION`, category `tunable`), matching
the precedent set by the sibling families: the mechanism is in, the threshold is measured, and a
human flips it on after reading the calibration record. The sibling `operator-deferral-detector`'s
own Rung-2 climb is not implemented yet, because ADR-024 gates rung climbs per detector on that
detector's own evidence, and its array feeds a different surface (`isPermissionAskSuppressed`)
with a different regression floor.
