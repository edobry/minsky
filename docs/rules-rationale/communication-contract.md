# Principal Communication Contract — extended rationale

> Extracted from `.minsky/rules/communication-contract.mdc` (corpus trim). The compiled
> rule corpus carries only the per-turn directive; this file holds the worked example, incident
> recurrence history, and full deferred-scope rationale. Nothing here changes agent behavior —
> the directive text in the rule is the complete behavioral contract.

## Altitude register — full shape table

| Register      | Turn-report shape                                                                                                                                                                                                                                                     | Before/after acting                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| **Receipts**  | Narrated checkpoints; verification evidence inline for consequential actions; intent stated before significant moves ("I intend to…"). Trivial successful steps still compress — the register sets audit depth for what matters, not a verbosity floor on everything. | Report-before-action for consequential moves.                               |
| **Standard**  | The Tier-1 BLUF contract: what happened / what you need to know / what's next, each 1–3 sentences, pointers for everything else.                                                                                                                                      | Mixed.                                                                      |
| **Executive** | Outcome + judgment calls + needed decisions only; routine success is one line; everything else by pointer.                                                                                                                                                            | Report-after-action ("I've done…"), with scheduled receipts-level sampling. |

## Default derivation — full mechanics

The harness already reports which model is running; no new infrastructure is needed. In this
repo's model vocabulary:

| Model / context                                 | Default register |
| ----------------------------------------------- | ---------------- |
| Fable/Opus-class, principal-facing conversation | **Executive**    |
| Sonnet-class working session                    | **Standard**     |
| Haiku-class or unproven context                 | **Receipts**     |

**Escalation-dispatch carve-out (dominates model tier).** An agent dispatched _because_ the
orchestrator is struggling — the escalate-to-Opus pattern, `subagent-routing.mdc §Escalation to
Opus` — reports at **receipts regardless of tier**. Escalation is a low-trust _situation_: the
stronger model was chosen because the situation demands more scrutiny, so the register must not
invert that by defaulting a struggling-context dispatch to executive merely because it happens to
run Opus. Dispatch context outranks model tier — the dispatcher sets the register explicitly in
the dispatch prompt (see `subagent-routing.mdc` for the consuming side of this contract).

**Temporary-mechanism budget.** Model tier is _asserted_ trust — fixed the moment a model is
picked — not _accrued_ trust (a track record). The accrued-trust successor (a track-record register input) is not built yet.
Escalation budget: **2 wrong-register incidents within 14 days** escalates the priority of building it (a
wrong-register incident = the principal manually re-registers a conversation because the default
hid something needed or buried the signal in noise).

## Override — full mechanics

Exactly two levels, in precedence order:

1. **Explicit principal instruction** — a one-line "walk me through everything" or "background
   this" re-registers the conversation and **persists for the rest of the conversation**. The
   per-message escape hatch ("show me the detail") always works without changing the standing
   register.
2. **Derived default** — the model-tier-plus-dispatch-context table above.

The three-level stack (instruction > persisted setting > default) is **explicitly deferred** — it
activates only once a persisted per-conversation/task register state ships, which is itself
deferred pending evidence that rule-tier alone is insufficient. Do not build that storage
speculatively.

**Task-record continuity.** Until persisted state ships, an override recorded in the task record
or a handoff note is honored by later conversations on the same task — check the task record /
handoff for a standing register override before defaulting. Skipping this check silently resets
every new conversation to the default and forces the principal to repeat the instruction.

## Executive scheduled sampling — full rationale

The executive register keeps active auditability even at maximum compression:

- **Every 5th turn-end report** renders one register lower (i.e., at standard) instead of
  executive.
- **Every task-closeout report carries the verification-evidence pointer set** (deeplinks to the
  gate report, test run, or live-verification output), regardless of sampling cadence.

This exists because agent silence is self-assessed — unlike a dark cockpit's instrument-verified
silence — so the executive register cannot rely purely on the agent's own judgment that nothing
warrants reporting.

## Worked example: the 2026-07-08 originating incident

Origin: the principal's multi-screen-report pushback this shape
derives from; ids below are illustrative. "**What happened:** Two PRs merged
([PR #1](minsky://changeset/1), [PR #2](minsky://changeset/2)); umbrella [mt#NNNN](minsky://task/mt%23NNNN) closed. **What you
need to know:** one judgment call — bypass-merged under a documented escape valve; no other
exceptions. **What's next:** nothing pending." A partial turn folds status into "what happened"
instead of a fourth heading.

## Decision artifacts lead with the decision — recurrence history

Stated surface-generally on purpose: the failure arises on every surface that obtains a decision —
chat reports, planning-gate output, RFCs — and a norm written per-surface leaves each new surface
uncovered until it fails there first. A new surface is covered by this clause the first time. Enforcement lives in the authoring skills
(`/draft-rfc` step 7, `/draft-adr` step 5, `engineering-writing §Decision artifacts lead with the
decision` — which otherwise silently overrides this rule, being the more specific writing advice).

## Scope — full rationale

This rule ships the Tier-1 turn-report contract, channel model, and (RFC Phase 2)
the altitude register's default-derivation, override, continuity, and severity mechanics. It
deliberately does **not** ship:

- **Persisted per-conversation/task register state** (a session-record field or a cockpit
  control — file only if rule-tier proves insufficient; see the rule's `§Altitude register`).
- **Trust-accrual register input** (successor to the model-tier proxy).
- **A Tier-2 digest** (RFC Phase 3, a separate deliverable that depends on the Tier-1 contract:
  ambient-cockpit push discipline with a pull-only-widget fallback). It has since shipped, as
  the pull-only `/digest` page in the cockpit.
- **A calibration-first enforcement detector** (wall-of-text/shape-violation, Phase 3, a separate
  deliverable that depends on the Tier-1 contract — per the ADR-024 ladder this rule is the cheapest-sufficient
  rung; the detector graduates only on calibration evidence).

## Severity transport binding (mt#3436)

### The incident

The reviewer bot's OpenAI credits are exhausted, so every review 429s on "no credits remaining" —
a remediation only the operator can perform (an OpenAI-billing top-up). The agent diagnoses the
failure from logs, files the incident record, creates an ask with the billing link and clear
options, and reports the incident at full severity in chat per `§Severity pierces the register`
above. Then it stops. The ask runs on DEFAULT routing and no page goes out, so the operator finds it
hours later in chat scroll and says: "you should have messaged me on Telegram and really tried to
get my attention." `mcp__minsky__principal_notify` — described in its own tool text as "send the
principal a message on their configured channel (Telegram)" — sits unused in the tool list the
entire time.

### Three root causes (mem#779)

1. **The escalation-capability probe never ran.** The agent probed whether IT could fix the
   billing problem (correctly: no) but never probed whether it HAD an attention channel to the
   principal — the same "checked one channel, concluded the capability itself is missing" shape
   `user-preferences.mdc §Probe before deferring` names for tooling generally.
2. **Severity informed the REPORT, not the ROUTING.** `§Severity pierces the register` correctly
   pierced the altitude register — the chat report was full-detail — but altitude and transport
   are different axes, and nothing on the ask escalated its transport.
3. **No structural binding existed.** Nothing in the rule corpus, the ask router, or form-lint
   connected "production incident / operator-only remediation" to a transport requirement; the
   severity-trigger list governed reporting depth only.

### The ask-carries-decision / notify-carries-attention split

Two Minsky primitives serve genuinely different jobs, and the failure happens when they are
treated as substitutes for each other:

- **The ask (`asks_create`) carries the DECISION.** It is durable, structured, and queryable —
  the options, the context refs, and the eventual response all live in the task record regardless
  of how (or whether) the principal was alerted to its existence.
- **`principal_notify` carries the ATTENTION.** It is a one-line page to the principal's
  configured channel (Telegram) — no decision payload, just "something needs you, here is where."

A correctly-formed ask, routed on the DEFAULT service-window strategy, satisfies the first job and
fails the second silently: the principal only discovers it by independently checking the
inbox/scroll. For a severity-triggered, operator-only blocker, both are required —
`forceImmediate: true` on the ask (skips the service-window suspension) PLUS a
`principal_notify` page pointing at it (closes the discovery gap for a principal who has stepped
away).

**Both halves of that prescription are superseded, and the rule text reflects it.**
The page is folded into `severity: "incident"` on the ask itself (one notification, no
separate `principal_notify` call). The router's suspend branches are retired — no ask is
held for a window, so `forceImmediate` is a stored no-op and the rule no longer instructs
agents to pass it. The `missing-force-immediate` form-lint check (below) keeps its trigger for
calibration continuity but its message names `severity` as the whole instruction.

### Dedupe carve-out

The page is redundant, and should be skipped, when the principal is ALREADY actively responding
in the same conversation. The page exists for the walked-away case — exactly the shape of a
multi-hour overnight gap — not for a principal who is already present and
engaged; paging them mid-exchange adds noise without adding attention.

### Mechanical backstop (mt#3436)

A rule amendment alone is advisory — nothing stops a future turn from repeating the incident. The
`asks.create` form-lint (`packages/domain/src/ask/form-lint.ts`, the form-lint seam) adds a sixth,
calibration-first check: `missing-force-immediate` fires when `kind` is `authorization.approve` or
`stuck.unblock`, the question matches incident vocabulary
(`outage|down|credits|failing|production|incident|429`, case-insensitive), and `forceImmediate` is
not set. Unlike the five original checks, this one is deliberately **advisory-only** — it is
excluded from `validateFormLintNotViolated`'s hard-reject boundary and only warns (recorded to
`.minsky/ask-form-lint-calibration.jsonl`) — because it has no calibration evidence yet that
authors ignore it. It graduates to blocking only if that evidence accumulates, per the same
calibration-first ladder the five original checks themselves went through before they escalated.

That ladder is the default, not a requirement. A SEVENTH check
(`missing-decision-options` — a `direction.decide` created with an absent or empty `options`
array) sits directly in the blocking set, without a calibration term: unlike the vocabulary-matching
check above, it has no false-positive class to measure, because an optionless `direction.decide`
renders zero response buttons by construction. The ladder exists to accumulate evidence about a
HEURISTIC's precision; a check whose precision is structural has nothing to accumulate.

### How the rule's transport instructions changed

Held here rather than in the rule, so the rule states only the current instruction.

- **`forceImmediate` (retired).** The rule used to say to pass `forceImmediate: true`
  alongside the marker, because the flag controlled whether an ask waited for the next service
  window before landing in the inbox. The router's suspend branches were retired with the
  service-window runtime, so no ask waits and the flag is a stored
  no-op.
- **The marker routes.** The rule used to warn that marking a non-operator-routed ask was
  inert. That described a defect: `severity: "incident"` set a flag the router read to skip its
  policy phase and then ignored when picking a target, so five of the seven kinds
  (`capability.escalate`, `stuck.unblock`, `information.retrieve`, `coordination.notify`,
  `quality.review`) went to a subagent, retriever, peer or reviewer and reached no human. The
  router now forces `operator` + inbox for every kind carrying the marker.

### Cross-references

The originating incident record and memory (incident memory + interim discipline) · the structural
fix (rule + form-lint backstop) · the service-side alert-sink (the sibling mechanism for
SERVICE-detected incidents; this section covers the AGENT-detected path) · `humility.mdc
§Escalation packaging` (the ask's FORM discipline; this section adds the TRANSPORT half) ·
`packages/domain/src/ask/form-lint.ts` (the mechanical backstop's `missing-force-immediate` check) ·
the form-lint hard-reject precedent this check deliberately does NOT join.

## Register of delivery (mt#3287)

The Tier-1 contract specifies what a report contains and where detail lives; this section
specifies how it reads. The failure it prevents: turn-end reports that render routine task-tracker
edits as drama; the principal's read: "a weird, Claude-specific stylistic AI voice … conspiratorial,
almost … This isn't engineering writing." The AI-voice family also includes cadence uniformity,
reveal-signposting, faux-profound closers, contrastive reframes, and metronome/aphorism cadence
("mimics insight without providing any"). Fixes to the family land on the ARTIFACT surface
(`engineering-writing`'s AI-voice-tells checklist, with its structural-tier upgrade), which chat
never loads. This section is the chat-surface register spec; the artifact checklist is its sibling.

### The structural-tier tells

- **Setup→turn→reveal arc** — the report is plotted as a story ("It's systemic, and already
  tracked." … "I did it anyway.").
- **Beat lead-ins** — paragraphs uniformly opening on a bolded label ("**The fix:**",
  "**Where it stands:**"), giving every paragraph the same dramatic shape.
- **Punch-fragment drum-hits** — short fragments deployed to close a beat rather than state a fact.
- **Significance bids** — flagging one's own work as noteworthy ("one judgment call worth your
  attention"), a claim the content must earn on its own.
- **Bow-tie closers** — "Nothing left on your plate for closeout."
- **Conspiratorial frame** — prose presupposing a shared unfolding operation, casting the reader
  as co-protagonist. This is why the register reads FAKE: the form asserts stakes the content
  does not have, and the reader feels the mismatch before naming it.

### Why the contract itself feeds the register

The contract's imperatives ("lead with what matters," "surface contestable judgment calls")
specify placement, not sound; the model fills the unspecified "how" with its trained theatrical
default, so "surface the judgment call" executes as "dramatize the judgment call." The in-rule
fix decouples them: surfacing a call is one flat declarative sentence carrying its basis.

### Worked pair (from the originating incident)

Flagged: "**One judgment call worth your attention:** mt#NNNN states that re-kinding to
`umbrella` is _not_ a safe workaround … I did it anyway. It was safe here for a specific
checkable reason …" — a reveal arc plus an attention bid wrapped around a rule-compliant edit.

Accepted rewrite (same content, flat): "mt#NNNN warns re-kinding can strand a task (mt#MMMM).
That risk didn't apply here: PLANNING is legal in both state machines, and the successful
transition afterward confirmed it."

### Escalation budget

Per `work-completion §Temporary mechanism budget`: 2+ principal flags of dramatic register
within 14 days means rule-tier is insufficient — escalate to a
log-only detector in the wall-of-text calibration-first pattern (the wall-of-text detector is the
structural template; candidate heuristics: bolded lead-in density per report, punch-fragment count,
known closer-phrase list). Do not build the detector before that threshold trips.

### Growth accounting (mt#3287, 2026-07-28)

This section exists in docs (not the rule) precisely to keep the always-loaded rule small.
The register amendment grew the source rule `communication-contract.mdc` 7,927 → 9,203 bytes
(+1,276); compiled `CLAUDE.md` 80,832 → 82,294 bytes (+1,462) — under the 2,000-byte
growth-justification gate threshold (`hook-files.mdc`), and far under the compile budget the
corpus trims restored (before the trims CLAUDE.md ran ~137-141KB). Tier justification:
the amendment revises an existing `alwaysApply` rule in place, and turn-report composition is
per-turn discipline (the rule-admission criterion).

## Generation-time enforcement for scope-boundary answers (mt#3985)

### The decision: prose, not a detector

The failure (`family:principal-altitude`) is ordinary conversational answering — the
agent re-argues a dependency's substance instead of stating what the thread needed and stopping.
The family's only enforcement-tier fix is the wall-of-text detector, and it is
Stop-time: it measures the PRIOR turn from the NEXT turn's context. In the session that exposed this failure it fired accurately on other turns and was irrelevant to
this one — a Stop-time signal cannot prevent
a generation-time failure by construction, not by gap.

No generation-time mechanism fits. The violation has no checkable surface property: not length
(the reply that re-argued hook latency was not egregiously long), not a keyword list (there is no
fixed vocabulary for "substance owned elsewhere" — it differs every time), not a template
mismatch (it is a plain answer, not a mis-filled report). Distinguishing "context this thread
actually needs" from "a dependency's substance that belongs to another owner" requires knowing
the current thread's scope and who owns the adjacent concern — a judgment call about
conversational boundaries, not a property of the text. This is a deliberate prose-tier choice per
`/retrospective` step 4's requirement that prose be chosen on purpose: the norm is stated in
`communication-contract.mdc §Scope: every turn, not only report boundaries`, and no cheaper or
more mechanical tier was found to fall back to.

### What would change the decision

Recurrence within the wrong-register budget (2 incidents / 14 days) is evidence
the rule text alone is insufficient — not evidence a detector is now findable, since the reason
none fits (a judgment call, not a surface property) does not change with recurrence count. The
next escalation, if warranted, is generation-time steering (e.g. a mid-turn nudge), not another
post-hoc scan — untried, not recommended here, and not built speculatively.

## A message about how you are communicating (mt#4531)

Rule: `communication-contract.mdc §A message about how you are communicating authorizes nothing`.

**The failure this prevents.** After the principal wrote _"you need to be way more
concise. This is way too much information. I cannot process all of this. We already have
communication style guidelines don't we? Why are you talking this way?"_, the agent acknowledged in
two sentences, invoked a skill and resumed tool work. The principal's next message: _"Okay, no, I
wanted you to summarize all this concisely, not just keep going. Come on."_ The transcript
corroborates it exactly — that turn carried 38 + 5 words of prose and 10 tool calls.

**Why the pull is strong here specifically.** The complaint interrupts work that feels urgent, and
it arrives with no explicit stop instruction, so "acknowledge and continue" reads as efficient.
Aggravating: the `ask-routing-deferral` detector had fired on the agent's prior question, so
at the exact moment the principal wanted fewer words and no action, a live advisory was pushing
toward action. Two advisories pulled opposite ways and the wrong one won. That is what the
precedence half of the rule settles.

**Why the deferral detector's payload does not restate the precedence rule.** It would be the
obvious place — the conflicting pull originates there — and it is the wrong place. That guard's
`attentionCost.denialMessageSizeChars` is 1121, and its declaration in
`registry-prompt-scan-guards.ts` records that number as an exact measurement of the saturated
render, states that raising it again is not the fix (trimming the prose is), and notes that raising
it cascades into `MERGED_CONTEXT_BUDGET_CHARS`. The same comment warns off redesigning that payload
while work on what makes the detector FIRE is in flight. And the rule is
always-loaded, so it is already in context whenever the detector fires — a second copy would cost
~142 chars per fire plus a budget cascade to say something the reader already has. The pointer
lives in `hook-observers.mdc`'s entry for the detector and at its `buildReminder` call site.

### Revisited after R7 (mt#4531, 2026-08-25): the prose choice stands, and one premise above is now wrong

A turn-end report that runs long is a different surface from a scope-boundary answer, so it is
not a test of the decision recorded above, which is scoped to "substance owned elsewhere"; the
prose choice stands. Read the paragraphs above as current on their own subject.

**One premise above is corrected**: _"The family's only enforcement-tier fix is the wall-of-text
detector … and it fired accurately elsewhere in the R6 session."_ The accuracy claim was inherited
rather than checked. The detector measured only the FINAL assistant block of a turn, so a 597-word
wall sitting in the FIRST block of an 854-word turn measured as 110 words and produced no fire at
all. It was not a Stop-time signal arriving too late; on that turn it was a signal that could not
see the thing it was built to see. The measured unit is now the largest block (chosen by replaying
2574 turns).

**Two consequences for this section's reasoning, in opposite directions.** The Stop-time limit it
names is real and unchanged — a post-hoc scan still cannot prevent a generation-time failure. But
"no cheaper or more mechanical tier was found" was reached partly on the belief that the existing
detector was working correctly and was simply mistimed. One of the two was false, and a
measurement defect is exactly the kind of thing a "no mechanism fits" conclusion should be checked
against before it is recorded. The prose tier stands here; the lesson is that the SURVEY behind a
tier decision deserves the same verification as the decision.

**Also corrected: a long-report recurrence is not evidence that an advisory carries no weight at
generation time.** An early reading said the detector fired and three more over-budget turns
followed. The transcript shows one fire, and the three turns after it measured 110, 5 and 152 words
at the final block — the reminder was COMPLIED WITH, narrowly, while total turn prose rose.

### Widened to questions about the agent's own decisions (mt#5267, 2026-12-16)

The section's trigger is "the subject is your own communication", and the failure is wider. The
principal asks "who decided that? why did you do that?" about a default the agent shipped, and
later "why mention smee?". Those messages arrive mid-turn, beside tool results. The agent keeps
editing and replies with status lines ("Smee line removed") until the principal writes "i asked you
a question". The questions are about a DECISION, not about communication, so a
communication-only trigger does not match; the mid-turn delivery makes them easy to treat as
background.

The rule therefore covers both: a direct question about something the agent did or decided is
answered in prose before any state-changing tool call, and a mid-turn message carries the same
weight as a turn-opening one. "Why X?" is explicitly not "undo X", because the failure's other half
is reacting to a question with an edit.

Tier stays prose: whether a reply answers a question is a reading judgment, not statically
decidable, and no detector can test it. Revisit on recurrence.

### Cross-references

The principal-altitude family root memory · the wall-of-text detector (the one enforcement-tier
fix that exists, and its Stop-time limit) · the largest-block measurement fix and the ADR-031
amendment · the depth-request override the recurrence also implicates · the wrong-register
escalation budget · `/retrospective` step 4 (tier selection discipline).

### A question about what was done, and a question whether it is done

The rule tells three kinds of question apart, because they ask for different things and look alike.
All examples are made up. The first two differ by one word.

| The principal writes                                                                                                                 | What it asks for                                                | A right turn                                                                                                                                                                    | A wrong turn                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "**Why** did you assign it?" (also "who decided that?", "what did you base that on?")                                                | An account of something the agent did or decided.               | Answers in prose: what it weighed and what it got wrong, if anything. Does not undo the assignment. If unfinished authorized work remains, continue that work in the same turn. | Reassigns the task before answering, or instead of answering: "why" was read as "undo". Or answers and then stops while the original request is still open. |
| "**Did** you assign it?" (it is not assigned, and it plainly should be: it sits in the queue, or the principal asked for it earlier) | That it be assigned.                                            | "No. Assigning it now", and the assignment is made in the same turn.                                                                                                            | "No, not yet. Shall I?" The principal has to say the same thing a second time.                                                                              |
| "Did you delete the old data?", "Did you change the retry limit without telling me?" (it did not)                                    | To know. The person is checking, often hoping the answer is no. | "No." Do not perform the queried act. If unfinished authorized work remains, continue that work in the same turn.                                                               | "No. Deleting it now": the agent does the very thing the person was worried about. Or "No." and then stops while the original request is still open.        |

**How to tell the second from the third.** The words are the same, so the words do not decide it.
Ask whether doing the thing is plainly what the person wants: they asked for it before, it is open
work that is the agent's to hand out or do, or the question only makes sense as a reminder. A
question about an act nobody asked for, about something destructive or hard to undo, about a
decision the principal reserves, or about another agent's task is a check. So is any question with
"without telling me", "by accident" or "already" in it that reads as a worry. When it is not plain,
answer the check and do not perform the queried act: the person can say "then do it" in three words, and an unwanted act can cost much
more than that. If unfinished authorized work remains, continue that work in the same turn. When the answer is yes, every one of these is a plain question: answer it. If unfinished authorized work remains, continue that work in the same turn; a status check does not authorize new work, and it does not defer work already requested.

A message can hold two kinds: "why isn't this assigned?" wants the reason first and then, where the
assignment is plainly wanted, the assignment.

**Why they stand in one paragraph of the rule.** The first sentence was written after an agent
kept working through a question about its own conduct. Read alone, it teaches that a question from
the principal never starts work, and that is how the second failure came about: a status question
was answered accurately and the work it pointed at was left undone, several times in a row. The
second sentence read alone teaches the opposite mistake, that every "did you" is an order, so the
check stands in the same sentence as the request.

## Questions and reasons

In December 2026 this section of the rule replaced "The terminal actionables block".

**Why the whole question belongs in the chat.** On 2026-12-22 the chats moved their open questions
into asks, because the principal had written about questions in chat text: "This is what we have the
asks system for". From then on the chats only named their asks. The principal wrote from the phone:
"Explain that. Ask me here and whatever else you need from me", and an hour later: "Ask me here and
make sure to explain that." Between the two, one chat wrote out eight short questions in one numbered
message. The principal settled five of them in a single reply, asked back about an unexplained term
in two, and asked for a check first in one. So the ask stays the record, where the answer is read,
and the chat carries the question where the principal reads.

**What counts as asked.** The opposite mistake is as costly: in the same night one chat put six
questions to the principal 66 times. A question that was written out once in full is asked. Naming
its ask afterwards is enough. There are three reasons to write it out again: the principal asks about
it, the facts behind it change, or the principal comes back after three or more reports, because the
one with the question is then probably unread too. An agent cannot see what was read, so the rule
counts its own reports. While the principal is away, the ask alone is enough; the question is
written out when they are back.

**Why questions stand outside the report budget.** A question squeezed into the budget loses its
reason or its options, and then comes back as a question from the principal. The limit of four lines
keeps a list of questions readable on a phone.

**Why the reason comes along.** All 59 messages of December 15 to 22 that looked like asking back
were read. 22 asked for the reason behind a decision, a request or a number, 13 for the meaning of
something the agent had named, 10 why something had happened, 5 what exactly was wanted, 3 where
things stood. Six were new requests.

**What the replaced section was.** From August on, a report could end with one marked section for
what the principal may want to act on. It was meant as temporary. Two reports of buried requests in
14 days were to count as failure, but nobody looked at the trial. In those two weeks the principal
wrote 22 messages because it was unclear what was needed of them; whether the requests were buried or
just not understandable was not sorted out. Agents used the section in 20% of their closing messages
in the first two weeks (469 of 2,375), in at most 22 of 732 from December 15 to 21, and in 1 of 323
the night after.

**If this text does not work either.** Rule text alone has often failed in this area. From December
15 to 22 the principal asked back after 41% of the closing messages that were followed by either
asking back or acting at once (59 and 84). If that share has not dropped two weeks after this text
went live, take the text out and do not reword it.

## The composition layer — register/volume vs channel/sort (mt#4439)

The altitude register above is a **volume** dial: receipts / standard / executive control HOW MUCH
gets said on one channel. A separate axis was never addressed — **which channel a given utterance
belongs to at all.** This section records the distinction, and the principal's brief that produced
it, so that a later reader cannot collapse the two and "fix" a sorting complaint by turning the
register down.

Full design: **RFC: The composition layer — a delivery boundary for the agent↔principal channel**
(Notion `3c6937f0-3cb4-81dc-95d0-d6cdf59dfaee`), Draft.

### The two axes, stated so they cannot be conflated

- **Register / volume (SHIPPED).** How much is said. A verbose report and a terse report
  differ on this axis.
- **Channel / sort (THIS, open).** Whether an utterance is working-noise or composed delivery. A
  verbose composed report and a terse composed report are BOTH composed; a wall of
  thinking-while-working is composed at NEITHER volume.

**The one-sentence test** (an acceptance criterion of the composition-layer design): turning the
register down makes the stream shorter without making it sorted — which is why a volume register
does not prevent a sorting complaint.

### The principal's brief, verbatim — including the correction

A tempting diagnosis is _"he reads to the end, so put actionables at the end."_
**The principal corrected that himself**, and the correction is preserved here because inheriting
the original framing would re-derive the wrong fix:

> _"The fact that I read to the end is a consequence. It's a contingent consequence of the way that
> I've been trained to interact with AI ... There's a big wall of text and my eyes kind of glaze
> over it because a lot of it is thinking done while working versus a direct response to me."_

**End-reading is an ADAPTATION to the defect, not a property of the reader.** A placement rule
optimizing for it would cement the symptom and leave the cause.

What he asked for instead is attunement:

> _"Really on a higher level what I'm asking for here is more about attunement ... for the agent to
> attune to what I, or honestly any supervisor or entities interacting with a counterparty
> interlocutor, would want to know."_

The managerial coaching he offered as the model — note that it is neither "say less" nor "reorder,"
but _build a model of the counterparty and sort your material against it_:

> _"Hey don't just dump all the technical context and all that stuff on to everybody there. Keep
> that aside and then figure out what information is actually relevant to communicate."_

And the structural diagnosis, which is a claim about the substrate rather than about discipline:

> _"When the agent speaks, the agent does tool calls and then the agent sometimes does thinking.
> All those are basically the same ... To me it feels like there's a sort of missing layer. There
> isn't room for the agent to carve out some space explicitly to structure the communication with
> the outside world within."_

**Personal-register note.** The principal introduced the meetings analogy through his own
description of his own history. Reuse it as HIS analogy if it is quoted; do not restate it as a
characterization of anyone else, and do not treat it as a description of the agent's defect. The
transferable content is the coaching, not the label.

### Why two adjacent mechanisms do not cover it

- **The heartbeat rule MANDATES the noise.** `user-preferences.mdc §Progress heartbeats` requires a
  status line every 10 minutes or 15 tool calls, at _every_ register, explicitly as scroll lines.
  That rule is correct — silent stretches left the principal blind — and it has nowhere to put its
  output but chat. Part of the wall is a rule working as designed.
- **The cockpit's fold cannot absorb it.** `turnIsFoldable`
  (`src/cockpit/web/lib/conversation-action-bursts.ts:154`) folds only turns that are pure
  machinery; its docblock states the rule outright — _"A turn holding BOTH prose and a tool call is
  not foldable — it has speech in it, so it stays."_ Process narration IS prose, so it is exactly
  the class that escapes the fold.

### The three categories, and the one with no home

|                       | what it is                                    | audience                              | home today                       |
| --------------------- | --------------------------------------------- | ------------------------------------- | -------------------------------- |
| Reasoning / CoT       | cognition that happens to be legible          | none — the model to itself            | yes; harnesses collapse it       |
| **Process narration** | _"Let me check X." "Now wiring the handler."_ | the principal, live, for supervision  | **NO**                           |
| Composed delivery     | the answer, the report, the packaged result   | the principal, at the decision moment | yes — chat, PR body, task record |

The middle row is speech-shaped and addressed (so not CoT) and unsorted and uncomposed (so not
delivery). **It enters the delivery channel because that is the only channel it can reach.**

The CSCW / agent-framework survey recut this by **value half-life** rather than audience, which exposes a fourth
class the audience cut leaves homeless: **durable content emitted mid-work** ("the prod config was
already broken") — not narration, because it does not expire; not composed delivery, because nobody
packaged it. Under half-life it defines composition's job: **composition is the act of sweeping the
durables out of the ephemeral stream into the package.**

### The honest limit

**Structure creates the room, not the attunement.** A boundary and a fold neither build nor apply a
model of the counterparty. The mechanism guarantees the MOMENT of composition, not its QUALITY —
and the RFC says so plainly rather than letting a reader infer that shipping the primitive
discharges the brief.

### Cross-references

The composition-layer design · the CSCW / agent-framework survey that corrected it · §Questions
and reasons (which replaced the interim marked section) · surface declaration (a prerequisite for the
two-renderer split) · the fatigued compressor · Suchman's double-edge (principal-reserved) · the
narration-theatre correction.

## Cross-references

`user-preferences.mdc §Plain-language first` · `§Progress heartbeats` ·
`cockpit-deeplinks.mdc` · `humility.mdc §Escalation packaging` · `decision-defaults.mdc` ·
`subagent-routing.mdc §Escalation to Opus` (dispatch-context register carve-out; sets the register
on the consuming side) · the Ask subsystem
(`docs/architecture/adr-008-attention-allocation-subsystem.md`) · the Tier-1 contract (this rule's
origin) · the altitude register · the trust-accrual successor to model tier · the Tier-2 digest ·
the enforcement detector · the principal-attention-scarcity umbrella · the register of delivery ·
the artifact-surface sibling (`engineering-writing` skill) · the severity transport binding · the
originating incident and its memory.

## Moved here from the rule when it was shortened

**Origin.** The rule extends the attention-allocation frame from **asks** (decisions routed to the
principal) to **reports** (status pushed at the principal). Source: [RFC: Communication
altitude](https://www.notion.so/39e937f03cb481febdeae249014e356f) (accepted 2026-07-15): the
channel contract first, the altitude register second.

**The cockpit row of the channel table.** The table classifies channels for reporting and states no
surface's product identity. The cockpit's direction is to become the principal's primary live point
of contact (mem#554, `/product-thinking`), so `Pull` in its row does not mean an after-the-fact
product.

**Why the override is read before the default.** Skipping the check silently resets every new
conversation to the default. **Why executive is sampled:** agent silence is self-assessed.

**`forceImmediate`** is still accepted, so a call passing it does not fail. Every ask lands in the
inbox at creation.

**What the substrate guarantees, in full.** Exactly one notification per ask (the claim is a
conditional write, so a later edit cannot re-notify; a second `asks_create` is a new ask and does).

**The missed page.** A correctly diagnosed, correctly filed, correctly severity-reported incident
(recorded in mem#779) still cost about 4h of avoidable downtime because no notification was sent.
In a later recurrence the principal's last message was 39 minutes old: the walked-away case, not an
active exchange.

**Decision artifacts.** The failure recurred 4 times in 14 days across 4 surfaces.
