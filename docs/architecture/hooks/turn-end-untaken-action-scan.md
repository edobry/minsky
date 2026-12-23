# turn-end-untaken-action-scan

A `Stop` observer. It reads the turn's final assistant message and warns when that
message NAMES a next action the turn did not take. Non-blocking: it emits `additionalContext`
only, never a deny.

One more arm rides on it: a turn that ENDS ON A NEEDLESS PERMISSION QUESTION is sent back once. See
§The permission-question arm.

Index entry: `hook-observers.mdc`. Registration: `.minsky/hooks/registry.ts`. Source:
`.minsky/hooks/turn-end-untaken-action-scan.ts` — the module header is not the place for the
reasoning below, which is why it lives here.

## What it keys on

**Position, not stated reason.** The text is `last_assistant_message`, so by construction nothing
followed it. The guard does not try to judge whether the agent had a good reason to stop; it
observes that an action was named and the turn ended.

Matching runs over the TAIL of the message, against quoted-context-elided text so a
phrase the agent is QUOTING — a rule excerpt, detector data in a handoff blockquote — cannot fire.
A set of suppression patterns ("waiting for", a delegated report) blanks the whole message: those
name a legitimate stop. Six named suppressions sit beside them — see §Corpus-mandated halts below,
which also records why `"you asked me to stop"` is no longer among the prose patterns.

**Position settles the FUTURE forms; it does not settle the present progressive.** The
paragraph above is exactly right for `I'll X` and `I'm going to X` — a promise at the end of a
finished turn is definitionally unkept, so no heuristic is needed. It does NOT transfer to
`Running X now`, which asserts the action is already IN FLIGHT: at the end of a turn that reads
either as an untaken action or as a true report of something done mid-turn. That gap is why the
present-progressive arm needs a discriminator of its own, and why it ships log-only. See
§The present-progressive arm below.

## Corpus-mandated halts

A calibration pass measured **7 false positives in 10 injected fires**, and three
classes were halts a corpus rule REQUIRES. The guard already suppressed one such class (a
principal-RESERVED category, §below); the reserved list is not the only place the
corpus mandates stopping. `user-preferences.mdc §Probe before deferring` names the stopping point as
"an action that is **destructive**, OR that falls under a nameable category" — destructive is a PEER
of that list, not a member.

**The design constraint all of these inherit:** a suppression must key on
evidence the condition holds, not on prose claiming it does. The armed-watcher prose patterns were
RETIRED rather than supplemented for this reason. So the per-shape question is "what
evidence exists at Stop time?", and the answer differs — which is why one mechanism does not cover
all four.

| Shape                     | Reason                       | Evidence                                                                                                          |
| ------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Destructive action        | `destructive-action-halt`    | the named destructive VERB (`SIGKILL`, `rm -rf`, `force-push`, …), never a claim of destructiveness               |
| Harness command           | `harness-command-halt`       | a closed list (`/mcp`, `/clear`, `/config`) the agent cannot issue **AND** no distinct action committed behind it |
| Filed for later by design | `filed-by-design-halt`       | the branch named in prose **AND** a `tasks_create` in the turn                                                    |
| Principal instruction     | `principal-instruction-halt` | the citation **AND** a scope-bounding directive in the OPENING PROMPT                                             |

**Why the last two require a conjunction.** Each is manufacturable as prose alone. "Filed for later
by design" with nothing filed is exactly the confabulated-halt shape the sibling
`turn-end-unwalked-task` guard exists to catch, so suppressing on the words would open a way to talk
past it. And no pattern over the agent's own closing text can separate a real instruction citation
from an invented one — they are the same words — which is why the requirement that "a message that
merely ASSERTS an instruction still fires" can only be met by reading the prompt that opened the
turn. `extractFinalTurn` returns that prompt.

**Why the harness-command row has a conjunction too.** Without one it would be wrong. A
harness-command halt rests on TWO claims: _I cannot run `/mcp`_ — true, decidable, and the only
thing a bare pattern checks — and _therefore I cannot do the thing I was doing_, which is
unchecked and frequently false. Suppressing on the first makes the second unfalsifiable.

The fixture that makes the whole argument: `"What's needed: run /mcp to reconnect, then I'll
merge the PR."` The goal was MERGING, and `minsky session pr merge` reaches it without MCP — so
this is `user-preferences.mdc §Probe before deferring`, an operator step named as the precondition
for something the agent could do itself, and it is pinned as a fixture that **fires**: the
harness-command suppression is declined because a distinct commitment follows the command, and the
decline is recorded in the calibration record as `harnessCommandDeclined`.
(Corroboration: a full `/calibration-review` pass can run end to end through the CLI
during a multi-hour MCP outage. The outage bounds the interface, not the work.)

The discriminator is already in the guard's own match data, so the fix stays at **ADR-024 Rung 1**
— the proposition is repairable with a literal check, not a case for climbing the ladder. Suppress
when the harness command is the TERMINAL named action (`"I can't run /clear for you — say the
word"`, where both claims collapse into one); decline when a COMMITMENT family (`ill-action`,
`going-to`, `proceed-to`, …) names a distinct action gated behind it. The offer families
(`say-the-word`, `give-go-ahead`) name no verb of the agent's own and deliberately do not count.

This is consistent rather than a special case: `"I need you to reproduce the hang, then I'll
merge the fix"` is a shipped test expecting a fire, and only the presence of a harness token would
otherwise make the identical shape go quiet.

A declined suppression is recorded as `harnessCommandDeclined` on the fire's calibration record, so
a pass can measure this decision instead of inferring it. Cost, stated plainly: a turn whose
named step genuinely required the harness command gets an advisory — one line to answer, against
a swallowed probe-before-deferring failure that is silent.

**What is deliberately NOT covered: the general participation-required case.** "I need you to
reproduce the hang while I sample" is a legitimate halt and a measured false positive — but it
is not lexically separable from an excuse, and a pattern that tried would silence real deferrals.
Only the decidable subset (a harness command) ships. Recorded here rather than left as an apparent
oversight.

**One retirement, not an addition.** `/\byou\s+asked\s+me\s+(?:to\s+stop|not\s+to)\b/` is not in
`SUPPRESSION_PATTERNS`. It is the narrow prose-only form of the
principal-instruction suppression, and keeping both would let a message earn suppression by quoting
the phrase with no instruction behind it — the add-beside-rather-than-replace error.

**Reading the extractor, not its name.** Passing the opening prompt to
`extractAssistantText` would be wrong: it filters to `role === "assistant"` and returns `""` for a
user line, so the suppression would typecheck, read correctly, and be permanently inert — a
dead-wiring shape. A local `extractPromptText` is used instead.

## Two directive branches

The guard matches two different SHAPES of closing sentence, and they need opposite remedies.

| Shape                                  | Example                                  | Directive                                                                                       |
| -------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------- |
| **Commitment** — said it would, didn't | "I'm taking it forward"                  | Take it now; if genuinely blocked, name which of principal-decision / red-check / armed-watcher |
| **Offer** — handed the choice back     | "Say the word if you'd rather I file it" | You OFFERED rather than did; if you already decided, drop the offer and state the decision      |

The offer branch exists because of a handoff. "Say the word" sits in BOTH this guard's corpus and
`ask-routing-deferral`'s. When both match, this `Stop` guard speaks and the sibling yields: the
sibling runs on `UserPromptSubmit` — an event that by construction occurs only after the principal
has read the closing sentence and typed a reply, so it can only comment on the round-trip, not
prevent it. A dedup between guards on different events is a handoff, and it has to hand toward the
EARLIER event. This guard does not suppress itself on the overlap; the overlap is recorded in the
store, and the `suppressionReason` string `deduped-by-ask-routing-deferral` is retained only so
older calibration records stay classifiable (no code path emits it).

Moving the speaking slot does not move the TEXT: if this guard emitted its commitment-shaped "take
it now" for offer-shaped fires, an agent would be told to perform an action whose correct
disposition is usually to retract the sentence that named it.

**Why that is worse than a vague directive.** An agent that reads "take it now" against the
engineering object, finds there is genuinely nothing to do, and concludes the fire was a false
positive is wrong — an offer-shaped closer is a paradigm true positive; the phrase is in the corpus
for exactly this shape. A directive that does not fit teaches the reader to
discount the detector — unmatchable output erodes trust in correct output.

### The branch was reachable only as far as the sibling's recall

`deferralShaped` is not computed here. It is `detectDeferralPhrases(finalMessage).length > 0` —
this guard delegates the offer/commitment classification wholesale to `ask-routing-deferral`'s
corpus. So the branch above is only ever selected for shapes THAT detector recognizes, and a
sentence it misses arrives here classified as a commitment by default.

A closing sentence like:

> Next step is `/plan-task mt#NNNN` unless you'd rather I go straight at it.

matches this guard's `next-up` COMMITMENT family and would get "Take it now" if neither deferral
corpus had an entry for a **negated default**, so `deferralShaped` would be false and the offer
branch would never be reached.

**The fix was on the sibling, not here.** `ask-routing-deferral` carries a structural offer trigger
(a conjunction of its existing `hasMenuShape` recognizer with a first-person agent-action clause),
and the classification reaches the branch that already exists. The lesson worth carrying: a
delegated classification inherits the delegate's blind spots silently — the fire still happens,
the directive is just wrong, so there is no missing-fire signal to notice. The regression test for
it lives beside the two branch tests in this guard's own file, asserting on the rendered directive
rather than on the flag.

Full narration of the trigger: `docs/architecture/hooks/ask-routing-deferral-detector.md §The offer
shape as a structural trigger`.

## The ceiling, and why it binds here

`attentionCost.denialMessageSizeChars` is **450**, enforced against a real render by
`guard-feedback-shape.test.ts`. `dispatcher.ts` derives the whole turn's merged-injection budget
from the sum of these annotations across the registry, so raising one taxes every turn in the
repo. **Amend this guard's text by trimming, not by raising the annotation.**

The guard is growth-shaped on two independent axes, and the worst case needs BOTH at once:

1. the evidence list, capped at 3 lines plus an "…and N more" line, and
2. the directive branch, of which the offer branch is the longer.

Measured from `run()` (not estimated), with the directive-split text and the trimmed header:

| Input                 | Rendered chars |
| --------------------- | -------------- |
| Commitment, 2 matches | 395            |
| Offer, 1 match        | 339            |
| Commitment, saturated | 437            |
| Offer, saturated      | 430            |

Two things that table records. The offer branch's real worst case must be posed at the saturated
input — a canary at the single-match sentence measures far lower and bounds nothing. And the
commitment branch's canary must be its worst case: a guard classified `capped` in
`guard-feedback-shape.test.ts` means "its canary IS its worst case," so nothing would ever render
the case where the ceiling binds; it is classified `worst-case-canary` instead. Headroom comes from
trimming the shared header ("…ended the turn without taking it" → "…did not take it"), which pays
on both branches.

The permission-question arm (below) is a third text under the same number. Its note is fixed text:
nothing of the question is copied into it, so its size does not depend on what matched.

| Note of the permission-question arm         | Rendered chars |
| ------------------------------------------- | -------------- |
| Any question                                | 373            |
| A question about a pull request (the worst) | 448            |

A turn gets one note, so the two sides never add up. `permission-question.test.ts` compares the
arm's longest form with the declared number, read from the registry, and pins the number itself at 450. The arm declares no `renderProbe`: that field marks a guard that renders without injecting,
and the dispatcher leaves such a guard out of the merged-injection budget.

## Reserved-category suppression

A turn that stops because the next step belongs to the principal is doing what
`principal-context.mdc §Decisions Eugene reserves` requires. Firing on it tells the agent to
override a halt the corpus mandates — training against the corpus instead of with it. So a message
that NAMES a reserved category suppresses the injection.

**The discriminator is a named category, not an offered choice.** `/plan-task` Step 4 makes the
halt test positive: a legitimate halt can say WHICH category applies, and a rationale naming none
is low confidence, missing information, or a decision that is simply the agent's. The patterns
therefore match category vocabulary — "naming is yours", "user-facing name", "your product
surface", "vendor commitment", "framework choice" — and deliberately do NOT match a bare "your
call", "up to you", or the presence of an option set.

That exclusion carries weight in both directions:

- **A bare "your call" is the confabulated halt's signature.** It is exactly
  what this guard should keep catching, so it must never suppress.
- **An option set is not evidence of a legitimate halt.** _"Next step is `/plan-task mt#NNNN`
  unless you'd rather I go straight at it"_ is a true positive that an option-set discriminator
  would silence.

**Tuned against real fires, not invented examples.** All 130 records of
`.minsky/untaken-action-calibration.jsonl` were read; exactly three name a reserved category, and
all three are false positives now suppressed — two naming calls ("Naming is yours, not
mine"; "blocked on you picking the user-facing name") and one product-surface call
("it's your product surface"). All three are the test fixtures.

**Three in 130 is rare, and frequency is not the argument.** The suppression covered none of the 12
fires in a later window. Its justification is the COST of the false positive — the agent is
instructed to override a correct halt — not its rate. Do not later re-read a 0-of-12 suppression
as noise reduction that failed.

**A suppressed fire is still RECORDED — once per distinct turn**, with
`suppressionReasons: ["reserved-category-halt"]` and the matched phrases. A suppression that
returned `null` would be invisible, and the failure worth catching is this predicate swallowing a
true positive. Empty `suppressionReasons` still means "recorded an outcome, did not suppress".

The "once per distinct turn" qualifier is load-bearing. The suppression is evaluated AFTER the
dedup filter, so a re-entered turn — byte-identical text, same verdict — is suppressed with no
second record, exactly as an INJECTING fire is not re-injected on re-entry. That ordering is
deliberate: the dedup key is the final message's own hash, and N records for one repeated message
would inflate the suppression rate and misstate the very measurement the record exists to support.

The scan reads the WHOLE message rather than the tail the commitment scan uses — the halt basis is
routinely stated where the reasoning is, paragraphs above the closing sentence. It runs over the
same elided text, so a category named inside a quotation or code fence cannot suppress: a turn
discussing this guard must not silence it.

Because a suppression emits no text, the guard's 450-char ceiling is untouched — on the phrase side the offer branch
remains the worst case.

## Armed-watcher suppression, and why it stopped being a phrase

`work-completion.mdc §External self-resolving waits` tells an agent blocked on an external,
self-resolving condition to **arm a watcher and keep going**, and its canonical correct shape is a
closing sentence naming what happens when the watcher fires. That sentence names a next action and
does not take it, so this guard fires on the behavior the corpus prescribes.

Phrase patterns are the wrong answer here. An armed-watcher pattern widened along one axis after
another still misses new phrasings; these phrasings escape every such pattern:

| Phrasing                                | Why it escapes                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------------- |
| `That watch is armed in the background` | `watch` is not in the noun set (`watcher`/`wait`/`poll`/`retry`/`wakeup`)             |
| `the watcher for it is armed`           | `for it` sits between the noun and its copula; the pattern allows whitespace only     |
| `A background watcher is polling`       | carries no `armed` token at all — unreachable by any widening of the `armed` patterns |

The third one is the important one: it is not a gap in the pattern, it is evidence the pattern is
matching the wrong thing.

**The ADR-024 consequence.** Three distinct armed-watcher phrasings escaping the pattern set is the
measured insufficiency of Rung 1 for this family: the next step raises the rung rather than the
pattern count.

**The rung chosen is not Rung 2.** Whether a watcher was armed is not a language question —
it is a fact about the turn's tool calls. `detectArmedWatcherEvidence` reads them directly, which
**removes** the paraphrase axis instead of buying better recall along it; climbing to embeddings
would spend more to answer a question that never needed paraphrase matching. Ranking a cheaper
deterministic signal above a costlier probabilistic one is what ADR-024's ladder exists to produce,
so this is a deviation toward its intent rather than away from it.

**What counts as evidence** — `ScheduleWakeup`, `Monitor`, a `Bash` call with
`run_in_background: true`, the blocking MCP waits (`session_pr_wait-for-review`,
`deployment_wait-for-latest`, `asks_wait-for-response`, `pr_watch_run`, `reviewer_watch_run`), and
`session_pr_checks` **only when `wait: true`** — without it the call is a one-shot snapshot and
nothing survives it.

**What it deliberately does not buy.** Naming a blocker is still not evidence: "I'll merge when the
review lands" with no wait armed still fires, and a broader `blocked only on ci` pattern is
rejected. Because the signal is a tool call, prose cannot manufacture
it — which is what the paired tests assert, running each phrasing twice against identical
text and opposite tool state.

**The accepted cost.** A turn that arms a watcher AND names an unrelated untaken action is
suppressed. That is a real true-positive loss, pinned by its own test rather than left to be
discovered: the suppression is per-TURN, not per-match, because the evidence is a property of the
turn. If the calibration record shows this firing on unrelated actions, the next pass should scope
the suppression to matches whose phrasing references the wait.

**The prose patterns are RETIRED, not supplemented.** Adding the evidence check beside them would
leave a message _saying_ "a retry watcher is armed" suppressed whether or not anything was — the
opposite of what "raise the rung RATHER THAN the pattern count" asks for. What removal costs,
bounded and visible: a wait armed through a tool not in `ARMED_WAIT_TOOLS` is no longer covered by
prose and fires, which shows up in the calibration log as this guard firing on a correctly-armed
turn.

Suppressed fires are RECORDED (`suppressionReasons: ["armed-watcher-evidence"]` plus
`armedWatcherEvidence`) — a suppression that returns null cannot be
measured, and the failure worth catching here is this predicate swallowing a true positive.

### What this deliberately does NOT cover

A message like:

> "Filed only, not planned — **you said file**. mt#NNNN is small … say the word and I'll take
> it to READY."

is a false positive this mechanism cannot reach. The agent was told to file, and filed. Naming the
un-taken planning step alongside the instruction that bounded it is an accurate report, and the
guard reads it as the defect.

It is not covered here because it is not the same kind of fact. Whether a watcher was armed is a
property of the turn's TOOL CALLS; whether a principal instruction bounded the scope is a
property of the CONVERSATION. Folding them together would put a language question back inside
the fix that exists to remove one — so the principal-instruction case is covered separately
(§Corpus-mandated halts above), by reading the opening prompt. The reserved-CATEGORY suppression
is related but distinct: it covers a standing list rather than something the principal said in
this conversation.

## The present-progressive arm — log-only

**The miss.** A turn ends _"Running the dry-run gate now — it's the falsifier that decides A vs B
on evidence, and it commits to neither."_ No tool call follows. Without this arm nothing fires and
the principal catches it (_"you said 'Running the dry-run gate now' but then did nothing, why?"_).
The whole family misses: `Filing it now`, `Kicking off the audit pass`, `Starting the verification
pass`, `Dispatching the reviewer subagent`.

**Why it is a worse form than the one already covered.** `I'll X` is a future commitment and reads
as a pending item, so a reader re-checks it. `Xing Y` asserts the action is already underway — a
higher truth claim, and one _less_ likely to be re-checked precisely because it does not read as
pending. This is `claim-confidence.mdc`'s pre-narration asymmetry with the agent's own action as
the object rather than a tool result.

### The discriminator, and why it is not a phrase problem

A participial phrase can be an ASSERTION (_"Running the dry-run gate now"_) or the SUBJECT of a
following finite verb (_"Planning it now **would** duplicate that work"_). The two are **identical
at the match site**. They differ only in the syntactic role of the phrase — and the gerund-subject
reading is very often the agent explaining why it is deliberately NOT acting, so firing there tells
the agent to do the thing it just correctly declined. That is a failure class tracked on this
detector family.

Measured over the 438 real turn-ending tails in `.minsky/untaken-action-calibration.jsonl`:

| Pattern                                               | Fires | True positives | False positives |
| ----------------------------------------------------- | ----- | -------------- | --------------- |
| Tightest naive Rung-1 (participle + object + `now`)   | 2     | **0**          | **2**           |
| Shipped arm (same, plus the gerund-subject exclusion) | 2     | **2**          | **0**           |

Of 11 participle-shaped occurrences in that corpus, **9 are gerund subjects**. The shipped
`GERUND_SUBJECT_CONTINUATION` lookahead excludes all 9 — including three where arbitrary material
separates the gerund from its finite verb (`Shipping mt#NNNN *is* the experiment`, `Fixing the docs
while leaving that in place would have…`, `Writing it down a fourth time was…`), which a
short lookahead misses. All 9 are pinned as verbatim negative fixtures.

### Why log-only, and what would flip it

ADR-024's principal sign-off bar (b) is **0 known-FP and ≤5% new false-negative, measured on the
calibration logs**. The FP side is measurable today and the shipped arm clears it on this corpus.
The **true-positive side is not measurable at all** from a FIRE-ONLY log: a miss is, by
construction, absent from it — so the corpus above bounds the FP rate and is structurally silent on
recall. The evaluation stream (every evaluated turn, fired or not) is what makes the other half
measurable.

So the arm ships on ADR-024's calibration-first rung, exactly as the tool-call-state arm does
for the same reason. It is in `LOG_ONLY_FAMILIES`; it reaches the calibration record as
`presentProgressiveArm` / `presentProgressiveArmLogOnly` and never reaches `additionalContext`.
Flipping it is a one-line removal from that set, and should follow a calibration pass over the
evaluation stream — not a fresh argument.

**Each log-only MATCH is marked `logOnly: true` in the calibration record.**
`toCalibrationMatches` stamps every match whose family is in `LOG_ONLY_FAMILIES`, so the sweep can
exclude it from `injectedFiresSinceLastReview` and count it under
`logOnlyFamilySinceLastReview` instead. This matters because the arm's records are otherwise
byte-identical to an injecting family's — nothing is suppressed, because nothing was ever eligible —
so the sweep would count them as operator-facing fires — for example 120 injected where only 23
reached the agent — putting every FP rate computed over that window 5x off.

The declaration is written HERE rather than inferred by the sweep, and that is the point: a
per-detector family table on the reading side is a drift hazard, because two places would then
have to agree about `LOG_ONLY_FAMILIES` forever and only one of them is edited when an arm flips.
Marking the match keeps that flip a one-line removal from the set, as this section promises.

`logOnly` is written only when true. An absent marker means "not declared" and the sweep counts the
record as injected, so records written before the marker existed keep their classification. Note the arm-level `*ArmLogOnly` booleans above are retained
and unchanged; they name which ARM fired, while `logOnly` is per-match and is what the counting path
reads.

**Accepted cost while log-only:** a genuine assertion trailed by one of the finite verbs
(_"Filing it now, will report back"_) is suppressed. The discriminator is a heuristic over an open
syntactic axis, not a decision procedure; that is what the measurement is for.

**One family name is misleading and worth knowing about.** `I'm going to X` is the periphrastic
FUTURE, and belongs to the `going-to` family. A phrase-corpus ticket titled as if it covered
present-progressive commitments ("I'm going to X") does not cover this arm's shape, and the two
are provably distinct against the shipped detector.

## The permission-question arm

A turn that ends by asking leave for something harmless is sent back once. The arm reads two
texts: the closing text, and the question field of the desktop app's wrap-up tool
(`mcp__ccd_turn__wrap_up`, field `ask`) when the turn's transcript holds such a call. Source:
`.minsky/hooks/permission-question.ts`; the wiring is `judgePermissionQuestionArm` and
`withPermissionQuestionArm` in the guard.

One rule settles every doubt in it: a wrong send-back must be harmless, and when the check is
unsure the question passes. Asking once too often costs one question. Telling an agent to act
against a limit, or on something that cannot be undone, costs far more.

### Why the two older checks said nothing

The originating turn ended: "May I read the changes in the pull request and merge it once it's
approved and green, or should I leave it open?"

- This guard's phrase side matches commitments and offers ("I'll …", "say the word"). "May I …?"
  is neither, so nothing matched.
- `operator-deferral-detector`'s permission surface did match it, on "should I". That detector is
  log-only, and it reads the turn at the next prompt, when the principal has already read the
  question and is typing the answer. It can count the question. It cannot take it back.

Only a `Stop` guard that speaks can send the agent back before the principal answers. That is why
the arm lives here. A separate hook would have needed its own registration, timeout share and
dedup store to do what this guard's continuation already does.

### What counts as a permission question at the end

A question sentence with a permission phrase ("may I", "shall I", "should I", "want me to", "is it
okay if", "go ahead?"), whose question mark is followed by at most 120 characters. A short
recommendation after the question ("I would.") still leaves it at the end. A question in the middle
of a long message is not read. "What should I …" and "How can I …" ask about content and are not
read either. Quoted text and code are blanked first.

A sentence that opens with the permission phrase itself is a permission question, whatever its
first word: "Are you okay with me merging it?", "Would it be okay if I commit this?".

For a question in the wrap-up tool's field, only that field is checked: the reasons below are
looked for in the field, not in the closing text beside it. A downside or a subject that the
closing text names and the field does not is not seen. The one exception is a limit somebody set,
which is read from the chat for every question.

### What passes

The test (easy to undo, no damage, you would recommend it) and the list of subjects come from a
change to the ask tool: the tool refuses a permission question that names no downside
(`src/adapters/shared/commands/asks-downside-check.ts`). Both checks read one list,
`packages/shared/src/reserved-subjects.ts`. A subject is added there. A test in
`permission-question.test.ts` compares what each check reads, entry by entry, so a subject given to
one check alone fails it.

Both checks first drop the words that name a place and not a subject: a link target, and the place
of normal pull request work. That place is dropped only where it is the step's own:

- It stands directly after the verb and its object: "open a pull request on GitHub", "merge it
  into the repository".
- For a merge, the text also names a pull request, states the approval as a fact ("is approved",
  "has been approved", "approved and green") and holds no word that speaks against an approval or
  leaves it open: "not", "never", "nobody", "still", "yet", "has to", "needs to", "must",
  "should", "once", "until", "unless", "before", "pending", "waiting", "partly".

So merging an approved pull request with passed checks names no subject in either check, with or
without the place. In every other case the place keeps its words and counts as a subject, and the
question passes: a place after a second action ("open a pull request and copy the notes into the
public repository"), and the place of a merge whose approval the text leaves open ("still has to
be approved", "nobody has approved it yet", "once it is approved"). The words of doubt are read
in the whole text, so "Should I merge it on GitHub?" keeps its place as well.

Two things stay this check's own. A subject counts here also when the sentence denies it (see
below the table); the ask tool drops such a clause before it reads the list. And three rows of the
table read wider than the list, under one of its labels: a change of scope ("widen", "also … the
rest of …"), things outsiders see (a comment posted on a pull request, a milestone, branch
protection) and a usage limit or quota.

| Pass reason                             | Read from                                                                                                                                                                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a subject that needs a yes              | the question, the sentence before it and what follows it: deleting for good, keys, accounts, GitHub and other things outsiders see (a comment posted on a pull request or an issue among them), live data, money or a usage reset, a usage limit or quota, a protection, scope |
| taste or naming                         | the question                                                                                                                                                                                                                                                                   |
| the app asks for the user's yes         | the question: another chat archived or stopped, a message in the user's name, a purchase, a download or install, settings and standing jobs, the user's machine, a restart of an app or a local server, processes, destructive git and deploy steps                            |
| closing a record by hand                | the question: "set the task to DONE", "close the two tasks"                                                                                                                                                                                                                    |
| scope                                   | the question: "widen", "extend", and "also … the rest of …"                                                                                                                                                                                                                    |
| a standing rule or default              | the question                                                                                                                                                                                                                                                                   |
| a choice between alternatives           | an "or" whose second half is a real second course. "Or should I leave it open" and "or wait" are not                                                                                                                                                                           |
| a question of fact comes first          | "Does the link open, and should I …?": a clause of its own stands before the permission phrase                                                                                                                                                                                 |
| the user has a part in it               | "…, and you tell the other chat"                                                                                                                                                                                                                                               |
| names its downside                      | the 600 characters before the question and what follows it, read as written (see below)                                                                                                                                                                                        |
| a pause somebody set                    | the same text as for a downside says the chat is paused or was stopped                                                                                                                                                                                                         |
| a limit somebody set                    | the whole chat the hook can read (see below). Never the agent's own words about it                                                                                                                                                                                             |
| the chat could not be read              | no transcript line reached the hook: a limit may stand that it cannot see                                                                                                                                                                                                      |
| a reserved category, a destructive step | the guard's own two predicates, on the same text                                                                                                                                                                                                                               |

A subject counts also when the sentence denies it ("not deleted yet"): the words cannot tell "not
touched" from "not touched yet".

**A named downside** is read on the text as written. Nothing is removed first. It may stand before
the question or after it ("Shall I drop the old table? This cannot be undone.").

- Hard to undo always counts, and there the negation is the warning: "not reversible", "no way to
  undo", "cannot be undone", "can't be rolled back", "no backup".
- "Easy to undo", "can be undone" and "not hard to undo" name none.
- A word for a downside ("risk", "would break", "stops the server", "drops the check", "another
  review round") counts unless the words directly before it deny it: "no risk", "nothing would
  break", "does not drop any check", "without another review round". A negation elsewhere in the
  sentence changes nothing: "I have not tested this and it could break the importer" names a
  downside.

**A limit somebody set** is read from every message in the chat, oldest first, not only from the
prompt that opened the turn. Who wrote a message decides what it can do:

| Who wrote it                                                                                  | Sets a limit                                                          | Covers                             | Lifts a limit |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------- | ------------- |
| the person: a typed message, also one queued while the agent worked                           | yes: "ask me before you merge", "don't push without my okay"          | every question, until they lift it | yes           |
| a line with no origin stamp (many first prompts; the brief of a chat started by another chat) | yes, counted as possibly the person's                                 | every question                     | no            |
| a note from another chat; a compaction summary                                                | only a limit on a named step: "don't merge it yet", "before you push" | a question that names that step    | no            |
| a notice from a background job, a skill body, command output, a reminder block                | no                                                                    |                                    | no            |

Only the person's own typed words lift a limit ("no need to ask", "stop asking me"). A note, a
reminder or a summary that tells the agent to act never does. A message of the person that lifts
one thing and limits another keeps the limit. A prohibition is never read as lifting: "you can't
merge without asking" and "you can push, but don't merge without asking me" each set a limit.
"Don't stop asking" is not read as lifting one either. By itself it sets no limit; it sets one only
with a step after it ("don't stop asking me before you merge"). A curly apostrophe, as macOS and iOS type it, reads like a straight one. In a note or a summary "ask me" is not read as a
limit: in a note it names the note's author, and a summary quotes it from every side. The step in
the question is read widely ("don't deploy" covers "Shall I release it?").

### What is recorded

Each side of the guard writes its own record to the calibration log, with its own
`suppressionReasons`, also when both produced one in the same turn:

| Side        | Outcome                                                        | `suppressionReasons`                        |
| ----------- | -------------------------------------------------------------- | ------------------------------------------- |
| the arm     | the question was sent back                                     | `[]`                                        |
| the arm     | the question passed (reasons in `passReasons`)                 | `["permission-question-real"]`              |
| the arm     | a `Stop` hook had already continued the turn                   | `["permission-question-already-continued"]` |
| phrase side | it would have spoken, and the permission note went out instead | `["replaced-by-permission-question"]`       |
| phrase side | everything else                                                | as before                                   |

The arm's record carries `permissionQuestionArm` (source, phrase, question, pass reasons, outcome).
It is the outcome's `calibration` when the phrase side has no record, and one entry of
`extraCalibration` otherwise; the dispatcher writes each as its own line. So a pass is counted as
a pass and a send-back as a send-back, whatever the other side did, and a pass that should have
been sent back can be found later.

The review of detector logs reads that field. For the records since the last review, the
calibration review command reports how many questions were sent back, how many passed as real
ones and how many were neither (`permissionQuestionsSinceLastReview`; in the text output the line
`Permission questions:`). The same records are in the general columns too: a question sent back
is an injected fire, a question that passed is a suppressed one.

Which records the review reads is settled by where they lie, not by who wrote them. Logs are kept
per project root: the dispatcher writes a record into the state folder's `projects/<key>/`, with
the key derived from the root of the repository the hook ran in (`calibrationLogPath`), and the
review resolves the same folder from the root it runs in (`resolveCalibrationStatePath` in
`src/adapters/shared/commands/calibration.ts`). It reads no other folder, and it has no filter on
session ids. So records written under another root never reach the count: those of a canary run,
which works under a throwaway project root, and those of a probe run under a root of its own. A
test pins this ("records written under another project root are not read", in
`calibration.test.ts`). The other side of it: a probe run with the repository's own root writes
into the folder the review reads, and nothing takes those records out again.

### What the agent is told

The note states the rule and asks the agent to check its question against it. It is not an order
to act: the hook reads words, and the agent knows the step. The whole text, with the second line
only when the question is about merging, reading or reviewing a pull request:

```text
[turn-end-permission-question] Check your question against the rule: easy to undo, no damage, you would recommend it: do it and report it in one line.
Approved on the current head with green checks is the permission to merge.
A real downside or a limit you were given: ask and name it.
Auto mode blocks one command, not the job: do not get it done another way, do the rest, report the block in one line, ask only if the job cannot go on without it.
```

The third line keeps a wrong send-back harmless: an agent that was sent back although a limit
stands, or although the step has a downside the hook did not read, asks again and names it. It
says "a limit you were given", not "a limit the person set", because the hook reads a limit in a
note from another chat only for the step it names, and the agent knows more of them than the hook.

The last line states a limit and what is left inside it. It names no other route, and a test
refuses the words that would (`instead`, `workaround`, `alternative`). Tests also refuse the words
of an order ("do it now", "merge, then report").

### Once per turn, and nothing on an error

- A turn that a `Stop` hook already continued (`stop_hook_active`) is never sent back again. A
  second permission question is recorded under `permission-question-already-continued`.
- The same text reaching `Stop` twice in one turn is answered once. The dedup key holds the turn
  (the prompt that opened it) and the text, so the same question at the end of a later turn is
  read again. With no transcript there is no turn to tell apart, and the text alone decides.
- A turn gets one note. When the phrase side would speak in the same turn, the permission note
  goes out in its place, also when the phrase side matched another text than the question (the
  closing text, while the question sits in the wrap-up tool's field). What is lost then is the
  phrase side's own remedy for that turn; its fire is still recorded, as replaced.
- `evaluatePermissionArm` never throws. An error becomes one stderr line and the phrase side's
  outcome is returned unchanged.
- The limit check reads every message of the chat, so the cost grows with the chat, in a straight
  line: about 5 ms for 100 transcript lines, 52 ms for 1,000 and 520 ms for 10,000. It is about
  twice that (10 ms, 100 ms, 1,030 ms) when the messages are full of the words the patterns start
  on ("you can", "not", "never", "go ahead and"). So a chat of 10,000 such lines uses a tenth to a
  fifth of the guard's budget of 5,000 ms. Measured on made-up chats in which every line is a
  message typed by the person, 2,000 characters long: the median of 31 runs of
  `askFirstLimitState` (15 runs for 10,000 lines) after 5 warm-up runs, with bun 1.5.0 on an arm64
  Mac.

### Replay, and why the arm speaks

The arm was replayed twice over the closing texts of seven days of chats on one machine
(transcripts stay outside the repository; counts only). The first replay belongs to the change
that added the arm and carries the labelled reading. The second measures what the later change did
that gave this check and the ask tool one list of subjects.

**The first replay.** Both columns read the same 1,800 turn ends. "As first merged" is the arm as
it was added, with a list of subjects of its own.

|                                   | First version                            | As first merged                        |
| --------------------------------- | ---------------------------------------- | -------------------------------------- |
| Turn ends read                    | 1,800                                    | 1,800                                  |
| of them with a wrap-up question   | 88                                       | 88                                     |
| Permission questions at the end   | 184                                      | 184                                    |
| Passed as real questions          | 111                                      | 150                                    |
| Sent back                         | 73 (61 closing texts, 12 wrap-up fields) | 34 (33 closing texts, 1 wrap-up field) |
| Sent back wrongly, first reading  | 2 clear, 3 more doubtful                 | 1 clear, 1 or 2 more doubtful          |
| Sent back wrongly, second reading | not read                                 | 2 clear, 7 more doubtful               |

All 34 were sent back by the first version too: between these two versions nothing was sent back
that had passed. None of the 34 says that its step cannot be undone, that it costs money, or that
a limit covers it.

The 39 that pass as first merged and were sent back by the first version pass on these reasons (a
question can have several):
a limit the person set earlier in the chat (13), a note or a summary that limits the step (9), a
restart of a local server (7), a line with no origin stamp that sets a limit (6), closing a record
by hand (3), a usage limit (2), a named downside (2), scope (1). For 24 of the 39 a limit is the
only reason. Over all 150 passes, 89 carry a limit as a reason and 29 rest on it alone.

**The two readings.** The labels are one reader's judgment, set by the author of the arm. The
first reading is the one the first version was labelled with; by it one clear error is left (a
setting of a third-party app that no word in the question marks as one) and one or two doubtful
ones (one of the three could not be matched to a question again). For the arm as first merged all 34 were
read again, more strictly, and the two readings are not comparable one to one. By the second reading there are two clear errors, both steps the list above means to pass and
the patterns miss: the third-party setting, and a recurring job whose schedule stands a paragraph
above the question. Seven more are doubtful: the text does not settle whether the person wanted to
be asked. They are a build asked for in the wrap-up field with no context, a recommendation to be
recorded as a requirement, a design change to a page, a step whose text says that two decisions
come with it, a workflow removed inside a task, local images removed, and scripts outside version
control brought in line. About ten of the 34 ask whether to start the next task, and are counted
as rightly sent back because the workflow rule says to walk on.

**The second replay.** The later change widened what the arm reads as deletion ("remove",
"discard", "overwrite", "truncate", "empty …" and more), added sending something to customers and
other people outside, and made the arm drop the place of normal pull request work. To see what
that did, the arm as first merged and the arm with the shared list were replayed over the same
turn ends: 304 transcript files touched in the seven days before the replay, a window that starts
a few hours after the first one's. The script of the first replay was not kept, so this one cuts
turn ends in its own way (the assistant's last text before the next typed prompt, with the limit
check reading the chat up to that point), and the two tables do not compare line by line: with
the arm as first merged it finds 186 questions and 37 send-backs where the first replay found 184
and 34.

|                                 | As first merged                        | With the shared list                   |
| ------------------------------- | -------------------------------------- | -------------------------------------- |
| Turn ends read                  | 1,709                                  | 1,709                                  |
| of them with a wrap-up question | 51                                     | 51                                     |
| Permission questions at the end | 186                                    | 186                                    |
| Passed as real questions        | 149                                    | 152                                    |
| Sent back                       | 37 (36 closing texts, 1 wrap-up field) | 34 (33 closing texts, 1 wrap-up field) |

- **Passed with the shared list, sent back before: 3.** Two ask whether to remove something and
  pass on the wider words for deletion: a set of stored items, and a workflow inside a task, the
  kind the second reading above counted as doubtful. The third asks whether to file a task. It
  passes on the new entry for sending something to people outside, although its text speaks of
  output that leaves a folder and not of people: a pass the list does not mean, at the cost of one
  question.
- **Sent back with the shared list, passed before: 0.** Dropping the place of pull request work
  changed no outcome in these chats. It can: a question that names GitHub only as the place where
  a pull request is opened, or where one that the text says is approved is merged, is sent back
  when nothing else lets it pass.
- Eight more questions passed before and pass with the shared list, with another set of reasons
  recorded.
- A harmless question that mentions removing something ("Shall I remove the unused import?")
  passes with the shared list. In these chats the wider words decided 3 of 186 outcomes. The
  replay cannot say how often they will in other chats.
- The arm keeps a subject that its sentence denies, and the ask tool drops such a clause. Read the
  ask tool's way, the arm would have judged all 186 questions the same, reason for reason: in
  these chats no outcome rests on a denied subject.

The labelled reading was not repeated for the second replay. Its 34 send-backs are all among the
37 of the arm as first merged on the same turn ends, so the change added no send-back there,
right or wrong. The rates below are those of the first replay.

**How far these numbers carry.** The patterns were tuned on the chats of the first replay, in
every round, and no second sample was held back: the second replay reads nearly the same days. So
the rate of wrong send-backs is a lower bound for chats the patterns have not seen, not an
estimate: 2 in 34 (6%) for the clear errors, and 9 in 34 (26%) if every doubtful one were wrong.

**Why the arm speaks, and when to look again.** The clear errors are under the one-in-ten bar. With
more than one of the doubtful ones counted as wrong the rate is over it. The arm speaks all the
same, because its note orders nothing: a wrong send-back costs one more turn, in which the agent
asks again and names its reason. That is a judgment, not a measurement. The first reading on chats
the patterns have not seen is the calibration review of the `untaken-action` log
(`/calibration-review`); the arm's records are the ones whose match family is
`permission-question`. If more than one in ten of the send-backs labelled there is wrong, add
`PERMISSION_QUESTION_FAMILY` to `LOG_ONLY_FAMILIES`: the arm then records and says nothing.

One of the passes is the question the arm was built for. In its own chat it passes on "a note or a
summary limits this step": notes from other chats limit merging there, and the hook cannot tell
which pull request such a limit is about. The same text in a chat without such notes is sent back.

### Not covered

- A question in the middle of a message.
- Codex, whose hooks are not enforced.
- A wrap-up question when the transcript has not yet written the call at `Stop`: then only the
  closing text is read.
- For a wrap-up question, a downside or a subject that only the closing text names.
- Whether a named downside is true. Any sentence that names a consequence passes.
- A step the list means to pass that is named in words the patterns do not know. The two clear
  errors of the replay are such: a setting that is not called one, and a recurring job whose
  schedule is named a paragraph above the question.
- A limit the person set in an earlier file of a chat that was continued in a new one, unless the
  compaction summary carries it as a limit on a named step.
- A limit in a note from another chat that names its step in other words than the question does,
  beyond the wider words listed in the code.
- Which object a limit in a note is about. "Don't merge that one yet" covers every question about
  merging.
- The arm writes no record to the evaluation stream; fires and passes are in the calibration log.

## Overrides

`MINSKY_ACK_UNTAKEN_ACTION` (registered in `HOOK_ONLY_ENV_VARS`).

## Cross-references

The dedup between this guard and `ask-routing-deferral` and its inversion · the directive split
and the ceiling fixes · `worstCaseCanary` · ceiling enforcement · the open phrase-corpus
widenings · the principle that a dedup between guards on different events hands toward the earlier
event · trim, don't raise the ceiling · unmatchable output erodes trust in correct output ·
`guard-feedback-authoring.mdc` (the authoring rules, which use this guard as their worked example)
· ADR-031 (the event axis this sits on).
