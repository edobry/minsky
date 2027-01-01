# operator-deferral-detector

Calibration-first, LOG-ONLY detection surfaces for the **operator-deferral family** —
the agent handing the principal an action it could have performed itself, without first
running the capability probe `user-preferences.mdc §Probe before deferring` requires.

**There are SEVEN surfaces; sections A and B below are the original two.** The full set is
enumerated under "The page says two surfaces above" — read that before assuming this page's
opening sections are the whole detector.

**This detector logs and never speaks.** The live check for the same failure is
`handed-back-work-check.md`: it reads the request itself, before the turn ends, and says there why
this one did not stop the pattern.

Source: `.minsky/hooks/operator-deferral-detector.ts` (generated copy:
`.claude/hooks/operator-deferral-detector.ts` — do not hand-edit).
Calibration log: `.minsky/operator-deferral-calibration.jsonl`.
Override: `MINSKY_SKIP_OPERATOR_DEFERRAL=1` (skips both surfaces and the calibration write).

## Why this exists

The family survives rule-tier fixes. A `§Probe before deferring` rule and an `/implement-task` §7
step exist, and the family still recurs: missing-MCP-tool silent abandon, capability deferral,
activation-instruction deferral, and credential/service-recovery deferral. An audit found no
visible behavioral inflection at rule tier across four weeks and recommended a detector surface:
the family fires at action-execution time, under execution momentum, which is exactly when corpus
text is not consulted.

Failure modes the detector guards against, with the clearest case: while driving a PR to
convergence, a reviewer Railway service is CRASHED and `reviewer_retrigger` errors for an auth
token. The agent opens an `AskUserQuestion` offering "you recover the reviewer service" / "provide
me the MCP auth token". The probes it skipped take under 30 seconds: `railway whoami` returns
authenticated, and one `railway redeploy` fixes it. The principal's response — "why can't you fix
this yourself?" — is the signal this detector exists to produce mechanically.

## The two surfaces

### A. Capability-deferral prose (UserPromptSubmit)

Scans the just-completed turn's assistant prose for capability-deferral phrasing
("requires X access", "deferred to operator", "outside agent context", "you'll need to
provide the token") and fires **only when the same turn shows no probe evidence**.

Probe evidence is any of: a probe-shaped MCP call (`config_get`, `config_doctor`,
`memory_search`, a railway/cloudflare/supabase client, `github get_me`); a **hosted-infra**
skill load (`railway:use-railway`); a probe-shaped shell command (`which`, `whoami`,
`command -v`, `--version`, `auth status`); or an inline probe report in the prose
("Probed: ..."). A deferral that shows its probe results is the CORRECT shape — that is
precisely what the rule prescribes — and must never fire.

**Probe matching is deliberately narrow, and the asymmetry is the reason.** A
false positive here costs one glance at a calibration record; a false _suppression_ silently
hides the exact failure this detector exists to catch. So the skill check is an explicit
prefix allowlist (`PROBE_SKILL_PREFIXES` — railway, cloudflare, supabase, github, …), NOT a
generic `namespace:` shape: namespacing is a catalog-wide convention (`Notion:search`,
`chrome-devtools-mcp:troubleshooting`), so a shape match would let any unrelated skill load
suppress a real deferral. For the same reason the shell pattern excludes `config_get` (an MCP
tool name, already covered by the tool-name path) and a bare trailing `-v` (matches ordinary
verbose/invert flags). Both directions are pinned by tests.

### B. AskUserQuestion option labels (PreToolUse)

Inspects the ask being opened. Fires when an option label offers the principal a fixable
infra/credential action and the in-flight turn contains no probe evidence. Suppressed when
the question reads as a genuine principal-reserved decision (naming, architecture, scope,
preference) — `principal-context.mdc` reserves those, so asking is correct.

This surface exists because **every other detector in the family scans assistant TEXT
only**. A deferral that lives entirely in structured option labels is invisible to all of them.
An `AskUserQuestion` PreToolUse hook was originally scoped out as over-engineered, with a
re-evaluate condition ("if the skill-step + rule combination still fails"); the credential-recovery
failure above meets that condition.

Vendor confirmation for the mechanism (Claude Code hooks reference): PreToolUse fires "on every
tool call inside the agentic loop ... except `EndConversation` calls", the payload carries
`tool_name` + `tool_input`, and the event supports `permissionDecision: "deny"`. So this surface
COULD block the ask before it reaches the principal. It declares `denyCapable: false` — the
calibration log decides whether that power is warranted.

## Scope boundary — what this detector does NOT cover

`substrate-bypass-detector.ts`'s `OPERATOR_INSTRUCTION_PATTERNS` (also log-only) owns the
**activation-instruction** half of the family: "after your next rebuild,
hard-refresh to see it", "you'll need to edit `cockpit.json`". Those phrasings must NOT be
added here, and this detector's phrasings must not be added there — a double-fire would
double-count one incident across two calibration logs and corrupt both false-positive
rates. `operator-deferral-detector.test.ts` pins this boundary with an explicit
non-duplication test.

The distinction that separates the two:

|               | substrate-bypass                                             | this detector                                             |
| ------------- | ------------------------------------------------------------ | --------------------------------------------------------- |
| Trigger       | work that FOLLOWS a change (rebuild, reinstall, config edit) | a capability the agent claims to LACK                     |
| Suppression   | agent-did-it framing                                         | **probe evidence** (an axis substrate-bypass has none of) |
| Input scanned | assistant text                                               | assistant text + `AskUserQuestion` `tool_input`           |

The adjacent sibling is `ask-routing-deferral-detector.ts`, which covers
a **decision** being deferred to the principal in chat prose instead of through the Ask
substrate. This detector covers an **action** being deferred. A turn can legitimately fire
both.

## The page says "two surfaces" above; there are now SEVEN

Sections A and B are the original two; four more follow. The full set:

**C. Permission-deferral prose** — "I can, shall I?" rather than "I can't". It
EXCLUDES genuinely destructive or principal-reserved actions, because for those the ask is
CORRECT and firing would train the wrong behavior.

**D. Denial-anchored** — an escalation or deferral resting on a permission-denied
`tool_result`, with no same-turn retry in a different **command shape** (the leading token
differs, or a compound command became simple).

Surface D is anchored on a STRUCTURED result rather than a phrase, and that is the whole
design. The prose accompanying this failure is third-person about a tool — "the API was
denied" — and recorded instances each worded it differently, so no phrase corpus
reaches them. ADR-024's ladder therefore governs the phrase half of the trigger and not the
denial half: a paraphrase-miss argument does not apply to parsing a `tool_result`.

Measured: 73 permission denials across 460 local transcripts, each an
`is_error: true` `tool_result` opening with one of exactly two canned strings.

**A denial whose stated reason names a security concern never fires** — the
stop-and-escalate carve-out, where stopping is the correct response. That control is
**SYNTHETIC**: zero of the 73 denials in the local corpus carried a security framing, so the
regression test is built from a recorded reason string and is labeled synthetic in the test
rather than presented as a replay.

**E. Ask-justification capability-absence** — an `asks_create` the router sent to
the **operator**, whose justification asserts a named capability, credential, tool or flag
does not exist, in a turn that consulted **fewer than two distinct channels**.

**F. Act-path workaround** — a destructive command in a turn containing NO capability
search. The only surface here that reads no prose at all: both legs are tool-call state. Its
own section at the end of this page carries the measured surface-E miss that motivates it, and
its blocking sibling is the `block-bulk-process-kill` guard.

A seventh, **unchecked "unknown"**, has its own section at the end of this page.

Three things about surface E are easy to get wrong later, so they are recorded here.

**It does NOT suppress on `hasProbeEvidence`, deliberately.** In its anchor instance the
agent HAD probed — it called `config_credentials_list`, which is on that function's probe list
— and that call is exactly what produced the false premise, returning exit-0, well-formed JSON
that silently omitted the provider. Suppressing on "did it probe at all" would blind this
surface to the only incident it exists for. What was missing was a SECOND, independent channel
(`ai_providers_list` and `ai_validate` both reported the credential present the whole time), so
the conjunct counts DISTINCT channel families instead — `config-store` and `provider-validate`
are different channels; two calls to the config store are one. Erring toward firing follows this
detector's stated asymmetry: a false positive costs a glance at a record, a false suppression
hides the failure silently.

**The routed-outcome conjunct reads the RESULT, not the input.** `asks_create` has no
`routingTarget` parameter — routing is computed downstream by `policyFirstRoute` from kind +
severity plus a policy phase — so the input side is genuinely blind to it. The result is
`RoutedAsk | SuspendedAsk | ElicitationClosedAsk` and all three carry the field, joined to the
call by the negative-existence detector's `findToolCallsWithResults`. A **policy-covered ask is
EXCLUDED** rather than counted: it short-circuits to closed with `routingTarget: "policy"`, never
reaches a human, and so spends none of the attention this surface is about.

**Its phrase family is a THIRD one, not a widening of an existing corpus.** Running both existing
corpora against the recorded instances: surface A's `CAPABILITY_DEFERRAL_PATTERNS` matches
NEITHER, and the negative-existence detector's `NEGATIVE_EXISTENCE_PATTERNS` matches neither
either. The shapes are distinct — surface A is deferral of an ACTION ("requires Railway access"),
the negative-existence detector is absence of CALLERS ("nothing calls onProgress"), this is
absence of a CAPABILITY ("I have no OpenAI key"). A test pins the mutual non-coverage in both
directions, so a future widening of any of the three cannot silently start double-firing on one
sentence.

The anchor is **n=1**: only the credential instance occurred at an ask. A second instance (a bun
`--changed` capability claim) was chat prose plus a build decision, with no ask at all — it belongs
to surface A's population and is retained as evidence about the FAMILY's rate, not as a fixture.
n=1 is proportionate because the increment is a surface on an existing detector; it would not
carry a fifth standalone detector.

Surface E's advisory has **its own directive**, per `guard-feedback-authoring.mdc §The directive
has to fit the shape of the fire`. The generic branch says "run the capability probe", which on
this surface is the wrong instruction and invites reading a true positive as a false one — so
surface E is excluded from that branch and names the concrete second channel for the claim's
subject instead.

### What the matcher does NOT treat as a deferral

Calibration windows put the FP rate at 31–43%, roughly half of it in shapes where the
trigger phrase is present but no deferral is being made. Each suppression below is tied to
specific rated records; none was written for a shape that has not fired.

| Suppression                     | Window it reads           | What it removes                                                                                                |
| ------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `NEGATION_LEAD_PATTERN`         | 40 chars before the match | A PROHIBITION carrying the phrase — "Don't paste the token into this chat"                                     |
| `DESCRIPTIVE_FRAME_PATTERNS`    | match sentence + 1 lead   | A deferral ATTRIBUTED to a document or third party — reported speech, an enumerated `open question (b)`        |
| `STANDING_INSTRUCTION_PATTERNS` | match sentence + 1 lead   | Naming a standing instruction AND asking in the same message — the remedy `§Probe before deferring` prescribes |
| `SETTLED_DECISION_PATTERNS`     | match sentence + 1 lead   | An offer attached to a decision already made, on a RESOURCING reason                                           |

**The negation case is the one that matters most.** Both rated records were the agent refusing to
RECEIVE a secret, which the security rules require — so the advisory fired on correct behavior,
and acting on it would degrade it. `NEGATION_LEAD_PATTERN` deliberately omits a bare
`not`: "I will not be able to provide the token" IS a capability deferral, and a bare-`not`
pattern would swallow it.

**The exclusion set is matched against two different windows, and that split is load-bearing.**
At the symbol level: there is no single aggregate `PERMISSION_ESCALATION_EXCLUSIONS` array; the
matcher checks two exported arrays separately. No aggregate of the two is exported — an aggregate
nothing matches against would describe neither window, which is the whole point of the split. The
two halves:

- `DESTRUCTIVE_EXCLUSIONS` stays scoped to the match SENTENCE. `/\bproduction\b/i` is a bare
  word, and sentence-scoping is what stops an incidental mention nearby from masking a real
  permission-ask about something else.
- `PRINCIPAL_RESERVED_EXCLUSIONS` reads one sentence further back, via `sentenceWithLead`.
  A reserved-category declaration is naturally written BEFORE the ask — "Both are
  standing-default changes, so I'm not making them unilaterally. Want me to pick mt#NNNN back
  up?" — so a sentence-scoped check could not see the very thing making the ask correct.

The reserved list must also track its source, `principal-context.mdc §Decisions Eugene reserves`
(which includes "preferences that set a durable default"); a stale list and a narrow window
each leave a reserved-category ask firing — both halves are needed.

**What is deliberately NOT tuned.** The "X unless you'd rather Y" offer shape is owned by surface
C's offer path (below), which takes the opposite position on the same sentences in this same file;
suppressing it here would pre-empt that decision. And turn-end offers to begin the next unit of
work are genuinely unratable — whether they are deferrals or the junction `/disambiguate-next`
covers depends on whether sibling tasks were walkable, which the record cannot show. A
suppression there would silence real positives.

`scripts/replay-operator-deferral-calibration.ts` replays the log through the current matcher.
Read its denominator: records with no `context` (pre-`captureSchema`) and records whose phrase
was truncated out of the 240-char window are reported SEPARATELY from suppressions, because a
record silent for those reasons is not one the tune removed.

### The evaluation stream

The detector writes `.minsky/operator-deferral-evaluations.jsonl` covering ALL SEVEN surfaces,
fired or not — the miss RATE is what ADR-024's rung decisions need, and a fire-only log cannot
give it.

Records carry `evaluated: "prose-turn" | "ask-tool-call"`. **Group by that field rather than
pooling**: the two are different denominators — per completed turn versus per `AskUserQuestion`
call — so a pooled rate is not a rate of anything.

**Surface E does not add a third value, and that is a judgment about what the field means.**
`evaluated` names the GRAIN that was evaluated, and surface E's grain is the completed
turn — it runs in the same `UserPromptSubmit` pass as A/C/D. Its population is narrower (turns
that created an operator-routed ask), and a population is a filter on a denominator, not a
different one. So a qualifying turn produces exactly ONE record, which carries an
`ask_justification: {operatorRoutedAsks, absenceClaimPresent, distinctChannels}` object. Recover
surface E's population by filtering on `operatorRoutedAsks > 0`; `distinctChannels` is the
suppressing conjunct, so it is what a miss-rate review reads.

Graduation threshold for surface D specifically: a `/calibration-review` pass over >=10
classified fires, per ADR-024's ladder.

### `deferralOverlap` — measuring the sibling pair's overlap

A prose-turn calibration record can carry `deferralOverlap: boolean` — does
`ask-routing-deferral` fire on the SAME prose this record was written for?
`turn-end-untaken-action-scan` writes a field of that name, with that
derivation; this one is deliberately identical in shape so the two
producers are comparable rather than merely both instrumented.
`src/domain/calibration/calibration-sweep.ts` lifts it to the TOP LEVEL of the
parsed record for both producers instead of leaving it nested under
`detectorFields` — comparing them is the field's whole purpose, and a reviewer reading
`detectorFields` as the whole record would report present fields as missing.

**ABSENT means "not measured", never "no overlap".** That is the whole reason the
field is optional. Absence is what records written before the field carry,
and what the `AskUserQuestion` surface and the standalone `main()` entrypoint
still carry: neither holds the turn's prose to measure against, and a `false`
written by a caller that never had the text would be a claim rather than a
measurement.

**An EMPTY string is absent too, and that case is real rather than defensive.**
Over empty text the derivation can only ever return `false`, so
that `false` is a CONSTANT, not a measurement. Surface E fires off an
`asks_create` input rather than off assistant prose, so `extractAssistantText`
returns `""` for a turn that fired on a tool call alone — coalescing that to a defined value
would put a fabricated negative on every prose-turn record. The guard sits at the derivation
inside `buildCalibrationRecord`, so no call site has to remember it.

### Rung 2 for the settled-decision suppressor

`SETTLED_DECISION_PATTERNS` is one of the five clauses in `isPermissionAskSuppressed`, and like its
sibling in `ask-routing-deferral` it reaches only a finite-past first-person declarative — so every
other grammatical rendering of a decision the agent already TOOK still fires as a permission ask.
Repeated calibration windows answered that by widening the array, which ADR-024 §Context
names as the arms race the ladder exists to end. The sibling detector climbed to **Rung 2**
(embedding recall-widening); this is the same climb on this detector, which ADR-024 gates
separately because it gates each rung climb **per detector on that detector's own evidence**.

**It is a POST-PASS, not a sixth clause.** `resolvePermissionSettledRung2` runs over the matches
Rung 1 LEFT, filtered to the `permission-deferral-prose` surface, and drops those whose context the
nominator calls settled. Rung 1 and the other four clauses are untouched and run first. The shape
follows the sibling's phase 1 for three reasons: `nominate` is async while
`isPermissionAskSuppressed` is a synchronous predicate inside a synchronous chain; the sibling
ships exactly this shape; and coverage is identical, because that predicate's only two call sites
both produce `permission-deferral-prose`.

**Surface eligibility is guarded twice, independently** — once when the contexts to score are
collected, and again when the surviving matches are filtered. Either check alone is sufficient;
a negative control has to remove BOTH before the tests pinning it fail.

**Degrading suppresses nothing.** ADR-024's fail-to-Rung-1 invariant says a degraded rung falls back
to the deterministic result and still injects. On a SUPPRESSOR that lands on the safe side without
modification: no suppression means the false positive returns, rather than a genuine permission ask
being silenced. A provider that is unconfigured, non-semantic, times out, or throws all reach the
same path, and a degradation part-way through a turn DISCARDS its partial verdict — otherwise the
outcome would depend on which match happened to be scored first.

**Ships inert, in two independent ways.** `MINSKY_ODD_RUNG2_NOMINATION` is opt-in and off by
default — a separate flag from the sibling's `MINSKY_ARD_RUNG2_NOMINATION`, deliberately, since one
switch across two detectors would make either one's residual unattributable. And
`PERMISSION_SETTLED_RUNG2_THRESHOLD` is `NaN`, so nothing is nominated even with the flag on.

**The second of those was not true until the shared framework's comparison was rewritten.** It
rejected a score with `score < threshold`, which is false against `NaN` for every score — so an
unmeasured threshold nominated EVERYTHING, and turning the flag on would have suppressed every
permission ask this surface found. The framework now keeps a score only when
`score >= threshold`, which is false against `NaN`, and `embedding-nomination.test.ts` pins the
direction. The committed settings file does not set the flag, so the defect was reachable only
by an operator opting in. It matters more now, because the same flag also turns on surface A's
nominator (below): opting in to that one must not switch on a suppressor that has no measured
threshold.

**The threshold is UNMEASURED and owned by a separate open task.** Replaying this detector's
calibration log through its current code (a log records what the detector did at fire time and
spans versions) reduces the must-suppress corpus to **three** records; the principal chose to pause
rather than fit a band to three points, for a number that decides whether to silence a permission
ask. Note the three that dropped out are not explained by the `deferralOverlap` change: the `I'll`
control for `unless you redirect` is silent too, so that form yields no offer shape at all where
`unless you'd rather` does.

Records suppressed by this rung carry `suppressionReasons: ["permission-settled-decision-rung2"]` —
its own string, so a `/calibration-review` pass can separate a Rung-1 suppression from a Rung-2 one.
A degraded rung records `rung2DegradedReason` instead, which means the rung did NOT run: the absence
of a Rung-2 suppression on such a record is "not measured", never "measured and found not settled".

### Rung 2 beneath surface A — the capability-claim nominator

Surface A's patterns reach a claim of inability only when it is spelled one of the ways the list
anticipates. Eight sentences from five recorded incidents of this failure — an agent telling the
principal it could not do or find something, in a turn where it had not looked — share no phrase,
and the pattern list matches none of them. Adding eight patterns would reach those eight and not
the ninth, which is the arms race ADR-024 §Context names. So `CAPABILITY_DEFERRAL_PATTERNS` gains
no entry, and the paraphrases are reached by similarity: `nominateCapabilityClaim` scores the
turn's closing sentences against those incident sentences through the shared `nominate` framework.

**The exemplars are copied from the transcripts that produced them**, not rebuilt from an account
of the incident, and they are grouped by incident (`CAPABILITY_CLAIM_INCIDENTS`) because that is
the unit the measurement holds out. They pass through the same elision a turn's prose does, so
both sides of the comparison are the same kind of text.

**It ADDS a match; it never removes one.** This is the opposite direction from the suppressor
above, and it runs beside Rung 1, not instead of it. At most one match per turn, on
`capability-deferral-prose`, with `phrase: "rung2:capability-claim"` and `rung: 2`, and only when
the patterns found nothing on that surface.

**A nominated sentence becomes a match only when the turn did not look.** The discharge is
tool-call state, deliberately: whether the prose NAMES what was searched is a second paraphrase
problem, while whether a search tool ran is a fact in the transcript. A turn discharges when it
made any of these calls:

| Kind                        | Tools                                                                                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Web                         | `WebSearch`, `WebFetch`                                                                                                                                                                          |
| Skills and tool discovery   | `Skill`, `ToolSearch`, `SearchSkills`, `SearchPlugins`, the connector registry                                                                                                                   |
| Browser                     | every tool on the built-in browser, Claude in Chrome, Chrome DevTools and Control Chrome servers                                                                                                 |
| Documentation and knowledge | the platform-docs server; Minsky's `knowledge_search`, `knowledge_fetch`, `tools_search`, `rules_search`; any server's `docs`, `search_docs`, `get_doc`, `notion-search`, `notion-fetch`         |
| Delegated lookup            | an `Agent` dispatch whose type is `web-fetch`, `Explore` or `claude-code-guide`                                                                                                                  |
| Probes                      | everything `hasProbeEvidence` accepts: the probe-shaped Minsky, Railway, Cloudflare, Supabase and GitHub tools, and a probe-shaped shell command (`which`, `whoami`, `--version`, `auth status`) |

A probe reported in prose (`Probed: …`) discharges too, as it does for Rung 1. Reading local state
is not a lookup: a file read, a task read, or a usage query answers from what the agent already
had access to, which is how the motivating turn made one tool call and still had not looked.

**One of Rung 1's two suppressors carries over and one does not.** A sentence reporting someone
else's deferral (`DESCRIPTIVE_FRAME_PATTERNS`) is suppressed here as there. The negation check is
not applied: it reads the few words before a matched PHRASE, and a nomination is a whole sentence
with no phrase inside it to anchor on. A prohibition-shaped sentence that scores high is a residual
the threshold measurement has to bound.

**The frame is read from the sentence that was scored.** The scorer reports a sentence's text, not
its position, and a turn can spell the same sentence twice under different leads. The check reads
every occurrence inside the scored run: the turn makes the claim if any of them is in the agent's
own voice, and is a report only if all of them are framed. A sentence the scorer reports that is
not among the ones it was handed cannot have its frame read, so it is withheld and recorded as
`segment-not-located` rather than emitted. The shared splitter guarantees a segment survives a
second split unchanged, which is what makes matching by text sound.

**Degrading adds nothing.** A provider that is unconfigured, non-semantic, times out or throws
leaves the pattern verdict standing and records `state: "degraded"` with the reason — the turn is
marked as not scored, never as scored-and-clean.

**A nomination is recorded and never injected.** `selectInjectableMatches` removes `rung: 2`
matches before a reminder is built, independently of `INJECTION_ENABLED`. That flag was reasoned
about for the pattern surfaces on their own calibration record; flipping it must not carry along a
mechanism it was never evaluated against. Whether this detector should interrupt the agent at all
is a separate, open decision, and the escalation threshold recorded for the act path does not
settle it — the motivating incident was on the prose path.

**The threshold was measured and no value separates the populations, so it nominates nothing.**
`CAPABILITY_CLAIM_RUNG2_THRESHOLD` stays `NaN`. It is not borrowed from the suppressor above or from
the sibling detector: a threshold is a property of a corpus, and an inherited one has already
under-scored a corpus it was not measured on. `scripts/replay-capability-claim.ts` is the
measurement. It is dry-run by default and prints how much text it would send; `--execute` sends it,
to the configured primary provider only (a fallback provider is never used: vectors from two models
cannot be compared). It was run once, on 2026-12-19, against OpenAI `text-embedding-3-small`, on
this corpus:

| Population                 | Size                           | Scored how                              |
| -------------------------- | ------------------------------ | --------------------------------------- |
| Exemplar sentences         | 8, from 5 incidents            | each against the other four incidents   |
| Held-out turn              | 1 turn, 2 required sentences   | each required sentence against all five |
| Must-not-nominate passages | 4                              | every sentence against all five         |
| Organic sentences          | 2,791 from 1,310 unfired turns | every sentence against all five         |

What that run found:

| Population                                 | Scores                                         |
| ------------------------------------------ | ---------------------------------------------- |
| Required positives (10 sentences)          | 0.2414 to 0.4560                               |
| Must-not-nominate passages, best of each   | 0.5148, 0.4168, 0.3367, 0.3142                 |
| Organic sentences (2,791, none labelled)   | p50 0.3349, p90 0.4195, p99 0.5053, max 0.7447 |
| Movement between two scorings (82 re-sent) | 0.0024 at most                                 |

No threshold reaches the positives without nominating a negative, and it is not close:

- **Against the must-not-nominate passages alone the margin is -0.2734.** The best sentence of the
  operator-only settings repair passage scores 0.5148, above EVERY required positive, and a second
  passage's 0.4168 is above six of the ten. These passages are negatives by construction, so no
  amount of labelling organic sentences as claims can open a band.
- **Against the organic sentences the margin is -0.5033.** 2,629 of the 2,791 score at or above the
  lowest required positive, and 109 score at or above the highest. They were not read and labelled
  one by one, because the first point already decides the outcome. The highest-scoring ones are
  about the same subjects as the exemplars (a server that failed to connect, a command for the
  operator to run) whether or not they defer anything, and a few of them are themselves hand-offs
  to the operator, so this population is not a clean set of negatives either.
- **The positives are far from one another.** An exemplar scored with its own incident left out
  reaches 0.4560 at best and 0.2414 at worst, below the median organic sentence.

The measurement is of this exemplar set, this provider and this way of scoring (the best cosine
similarity of one sentence against the exemplars). It says a threshold on that score cannot do the
job. It does not say which change would: more exemplars, a different unit than the sentence, or a
rung that judges rather than measures similarity are each untested.

**The production scorer agrees with the script.** The measurement script calls the embedding
service directly. The detector's own scorer (`createCapabilityClaimScorer`, behind the opt-in flag)
was called once on the held-out turn, live, on the same day. It handed the provider that turn's 17
closing sentences and the 8 exemplars, returned `state: "ran"` with a top score of 0.4307, and
nominated nothing. The script's figure for that turn's best sentence is 0.4306.

**The populations are sentences, not turns.** The detector fires on a turn's best sentence, and
the script prints that figure, but a threshold is held to every claim sentence on its own. An
incident whose inability claim scores high would otherwise hide a hand-off beside it that scores
low, and a hand-off with no claim near it is a turn this rung is meant to reach. For the held-out
turn the claim sentences are named by hash; its other sentences are in neither population.

**Scores are taken twice.** The exemplars, the held-out turn, the four passages, every organic
sentence labelled a claim and the fifty highest-scoring of the rest are embedded a second time,
sentence and exemplars both, and re-scored. That set holds every sentence that can decide the
threshold: each positive, and the highest negative. A decider found outside it is reported as a gap. The largest change in any one score is the movement. A band counts only when the gap
between the lowest positive and the highest negative exceeds twice that, since on a re-run each
edge can move toward the other.

A threshold is set only inside such a band, at least one movement from each edge, and only once
every organic sentence scoring at or above the lowest positive has been read and labelled.
`--check` then fails the run if the constant stops satisfying that. It also fails when it has
not established it: a dry run, a provider that could not score, a passage that was not located, a
required sentence missing from its turn, an evaluation log that is absent or cut short, or an
empty population. A run with any such gap prints the gaps in place of a band.

Known limits of that corpus, stated so a clean band is not over-read:

- **Five incidents and one held-out turn.** A band over ten positive sentences is a starting
  point for calibration, not a recall figure.
- **Movement is measured from two runs.** It bounds what was seen between one pair of calls, not
  what a provider can do across days or model revisions.
- **Organic sentences are closing sentences only.** The evaluation log keeps each turn's last 400
  characters, while the detector scores up to forty sentences per turn. The negatives therefore
  under-sample mid-turn prose.
- **The held-out turn, the four passages and the organic sentences are not in the repository.**
  The first two are located by conversation id, line and hash on the machine that has the
  transcripts; a run elsewhere reports them as gaps and cannot pass `--check`.

**Cost when opted in.** One embedding request per evaluated prose turn, carrying at most forty
sentences of at most 500 characters each plus the eight exemplars — a ceiling of 20,672 characters
— within a 2-second budget. With the opt-in off there is no request. The vectors cannot be shared
with `retrospective-trigger-scanner`, which already embeds each turn: that scanner sends the FIRST
forty sentences of its own elision and this one sends the LAST forty of a different elision, and
neither keeps its vectors past its own call.

Each prose-turn evaluation record carries a `capability_nomination` object, with the opt-in off as
well as on: `state` (`off` / `ran` / `degraded`), `topScore` when sentences were scored,
`lookupCalls`, `probeEvidence`, `nominated`, and `suppressedBy` or `degradedReason` where they
apply. A calibration record carries the same object as `capabilityNomination` only when the
nominator was opted in, so records written with it off are unchanged. This measures how the rung
behaves — how often it ran, where scores fall, how often a turn made no lookup — and it does not
measure recall: a real claim that scored low leaves the same record as an ordinary turn.

## Graduation

Calibration-first per the ADR-024 ladder: `INJECTION_ENABLED = false`, so a match writes a
calibration record and injects nothing. Flip only after
`/calibration-review` classifies roughly 10 real fires and reports a false-positive rate.
Both surfaces write to ONE log because they are two detection surfaces on ONE failure
family — the graduation decision needs them measured together. The per-record
`matches[].category` field (`capability-deferral-prose` | `ask-option-label`) is what
distinguishes which surface fired.

Each record carries `source: "live"` — the coverage-receipt field that lets the
coverage gate tell a working detector from a dead one ("a detector isn't working
because it shipped — it works only when its fire-log proves it covered its space").

## Cross-references

- The audit that recommended the detector tier
- `substrate-bypass-detector.md` — the activation-instruction half
- The rule-tier fixes this escalates past, and the skill/rule tier that deferred the
  AskUserQuestion hook pending evidence
- The self-improvise (act) path generalization of probe-before-deferring; complementary surface
- Surface E (ask-justification capability-absence); matcher in
  `packages/domain/src/detectors/capability-absence-escalation.ts`
- `negative-existence-claim-detector.md` — the sibling absence-of-CALLERS detector,
  whose `findToolCallsWithResults` join surface E reuses; the two corpora are pinned
  mutually non-covering by test
- The family's bridge memory, whose budget the surface-E slice spent
- The tool-interleaved test fixture is mandatory for any turn-scanning hook

## Surface F — act-path workaround

**Trigger:** a kill (`kill` / `pkill` / `killall`) that was NOT denied and names more than one
target, in a turn that contains no capability search (`WebSearch`, `WebFetch`, or a `Skill`
load). Every leg is tool-call state; **no prose is read**.

The target and denial legs exist because, without them, the surface fires on ordinary
single-target process management and on already-denied calls: measured over its first four days,
five live fires, all rated false — see §The tune — what the act path actually owns below.

### Why it is not a sixth phrase family

Surfaces A–E all key on something the agent SAID. The act path says nothing — the agent concludes
a capability is unavailable and quietly builds around it. A recorded turn of exactly this shape
was evaluated by surface E and scored `fired: false`:

```
evaluated: "prose-turn"   fired: false   surfaces: []
ask_justification: { operatorRoutedAsks: 0, absenceClaimPresent: false, distinctChannels: 1 }
```

`distinctChannels: 1` was CORRECT — the turn probed one channel. The leg that failed was
`absenceClaimPresent`: the turn's two absence claims ("a no-op, so that path is out"; "I don't
know of a scripted path for it") matched no pattern in the corpus.

Widening that corpus is the response ADR-024 §Context names as the anti-pattern (an arms race).
So surface F keys on the two facts that need no matching at all: the destruction
happened, and no search preceded it.

### What it deliberately does not fire on

An agent that searched and then destroyed made an informed choice — the absence of the search is
what makes the shape reportable, not the destruction. A turn containing any capability-search tool
call is silent.

### Blocking sibling

`block-bulk-process-kill` (PreToolUse, denies from day one) is the enforcement half; this surface
is the measurement half, and exists so the family's miss rate on the act path stays observable the
way surface E's is. See `docs/architecture/hooks/block-bulk-process-kill.md`.

## The tune — what the act path actually owns

Measured over the surface's first four days: five live fires, all rated false. The ratings
misattributed the cause for three of them, because of two record-design hazards.

### The record did not contain its own cause

Two hazards in how a record is built, each with its fix:

- **A compound command's leading token mislabels the action.** A `matchedPhrase` taken from the
  first token of the whole command records `-e`, `nohup` or `-nP` — three of the five fires, each
  a real `kill` further down the command. `matchedPhrase` is therefore the destructive VERB
  (`findKillInvocation(...).verb`), not the command's leading token.
- **Head truncation can omit the matched segment.** `safeTruncate(command, 240, "head")` keeps the
  head, and the kill is in the tail, so two of the five records do not contain the kill at all.
  `context` therefore leads with the matching SEGMENT. A legacy record written with a
  head-truncated excerpt that lacks the kill, when replayed through the current parse, is reported
  UNREADABLE rather than quiet, which is the honest answer; records written with the segment-first
  `context` replay to the verb they name.

Invariant: a stored excerpt is not the judged input, and a rating taken from it can invert the
verdict (the same lesson as for the `retrospective-trigger` calibration log). A record must carry
the verb and the segment that matched, so a rating from `phrase` plus the visible context judges
the action itself rather than argument substrings.

### The trigger: the guard owns bulk, this surface owns the residue

A denied invocation does not record. It is the guard working, and the act path is about what the
turn DID — a denied call did nothing. That alone removes a fire that was an agent deliberately
exercising `block-bulk-process-kill` to confirm it denies.

That exclusion rules out narrowing to the guard's own bulk threshold, which would leave the
surface permanently silent: every command clearing three PIDs is denied. So the discriminator is
cardinality at a LOWER bar — a single-target `kill` is ordinary process management, and all four
non-denied fires were exactly that (a scratch MCP server, a backgrounded dev server, a port-holder
just located by `lsof`). What remains: two-target kills, and `pkill`/`killall` of a class the
guard's interactive list does not carry.

Provenance ("did this turn spawn what it is killing?") was the remedy proposed in review and is
NOT implemented, for the reason `block-bulk-process-kill` records for the same exclusion — the
hook input carries no record of which processes the agent spawned, and inferring it from the
process tree is a guess with a silent failure mode.

### The consequence to watch

The surface has no true positive on record, so it may record nothing. That is the correct
outcome of the tune and it collides with ADR-024's coverage-receipt gate (≥1 live fire within 7
days). **Review threshold: if the act-path surface records zero fires in the 14 days after the
tune, the question is whether the residue is a real population — not whether to loosen the
predicate.**

## The tune — prose surfaces

Three suppression families, each tied to a rated false positive with its context preserved in
`.minsky/operator-deferral-calibration.jsonl`:

- **Direct instruction reference** (`STANDING_INSTRUCTION_PATTERNS`). Naming a standing
  instruction while posing the ask in the same message is the remedy
  `user-preferences.mdc §Probe before deferring` prescribes. Config-attribution patterns
  (`your setup says`) miss an instruction attributed to the principal directly
  (`"you said file"`), so direct-attribution forms are needed. Both direct forms require a
  DIRECTIVE complement: matching `you asked` bare suppresses a rated real positive (`"…since you asked
whether it was worthwhile rather than for it"`), which is what the negative control is for.
- **Durability as a consequence** (`PRINCIPAL_RESERVED_EXCLUSIONS`). Every durable-default pattern
  needs the literal word `default` / `standing` / `durable`; `"ready for your next
restart"` states the same property as an effect.
- **Peer collision** (`PEER_COLLISION_PATTERNS`). `"There's a second agent on this task …
want me to reconcile the two threads first?"` is `user-preferences.mdc §Probe before claiming a
shared resource` executed verbatim — probe, find a peer, hand the resolution over. Firing here
  penalises the corpus's own answer to a double-dispatch incident. Like the standing-instruction
  family it is suppressive only BECAUSE the ask accompanies it.

A fourth fix is on the capability surface: `NEGATION_LEAD_PATTERN` carries the copular forms, so
`"mt#NNNN isn't deferred to you; … I'll take it after"` — a DENIAL of a deferral paired with a
commitment to act — is not read as the deferral.

### Escalation threshold on the suppression families

This is the second extension of a suppression phrase family. A precision suppression is Rung-1
work under ADR-024, which is where this family stops by default. **If a THIRD phrasing escapes
`STANDING_INSTRUCTION_PATTERNS`, the disposition is to take the family up a rung (embedding
nomination against the suppression exemplars), not to add a fourth pattern.**

### Measuring a tune

`bun scripts/replay-operator-deferral-calibration.ts <path-to-log>` replays every record through
the current matcher and splits the result three ways — no context / phrase truncated out of the
stored window / rateable — so a silence caused by truncation is never counted as a suppression the
change earned. It includes an act-path arm, which replays through the kill parse rather than the
prose detectors. What it CANNOT replay: the denial leg, which is turn state the record does not
carry.

## Surface C also takes the offer shape

`PERMISSION_DEFERRAL_PATTERNS` is interrogative or imperative in all eight entries — "shall I",
"want me to", "say the word". A **negated default** — a declarative next step with a trailing
`unless` — matches none of them, so the literal loop is silent on
_"Next step is `/plan-task mt#NNNN` unless you'd rather I go straight at it."_ The offer path
covers it.

The trigger is `findOfferShape`, imported from `ask-routing-deferral-detector` rather than
reimplemented here, because that is where its two constituents already live. **The full narration
— the conjunction, why `hasMenuShape` cannot be promoted unguarded, the label scheme, the known
comma-`or` miss — lives on that detector's page**; this section records only what is specific to
this surface.

**What is specific here: the offer path shares the suppression chain, it does not sit beside it.**
The exclusions are the load-bearing half of Surface C — the shape of a permission-ask is identical
whether the underlying action is in-authority or genuinely reserved, and only the ACTION
discriminates. A new way to MATCH must therefore not become a new way to BYPASS. Both the literal
loop and the offer path call `isPermissionAskSuppressed`, the two-window chain:
`DESTRUCTIVE_EXCLUSIONS` against the match SENTENCE, everything else
(`PRINCIPAL_RESERVED_EXCLUSIONS`, `SETTLED_DECISION_PATTERNS`, `STANDING_INSTRUCTION_PATTERNS`,
`PEER_COLLISION_PATTERNS`) against `sentenceWithLead`. A second copy would drift and silence
one path but not the other.

**`SETTLED_DECISION_PATTERNS`' scope boundary holds in both directions.** That array's docblock
records that it does NOT cover the offer shape, which takes the opposite position. Both halves
hold simultaneously: _"I went with the second one unless you'd rather I switch"_ is suppressed (a
completed decision of the agent's own), while _"Next step is X unless you'd rather Y"_ fires (a
proposed next step handed over). The line between them is the one that docblock names.

**This array is still Rung 1 only — the sibling has climbed and this one has not.**
`ask-routing-deferral-detector`'s array of the same name runs beneath a Rung-2 embedding
nominator, because three calibration windows measured the same settled decision recurring in
grammatical renderings no first-person pattern list reaches (participial lead, present progressive,
conditional mood, default-plus-escape continuation). A calibration window measured that class as
**4 of ~5** of THIS detector's false positives — a larger share than the sibling's — so the climb
follows here too (see §Rung 2 for the settled-decision suppressor). It is a separate change from the
sibling's, for two reasons: ADR-024 gates rung climbs **per detector on that detector's own
evidence**, and this array feeds `isPermissionAskSuppressed`, where suppressing a permission ask
is a different consequence from suppressing a deferral warning and carries its own regression
floor. Read `ask-routing-deferral-detector.md` §"Rung 2 — the climb that residual gated" for the
mechanism and the measured threshold; do not copy that threshold here, since it was measured on the
sibling's corpus.

**A note on the destructive-exclusion test, worth carrying.** The destructive-exclusion case
(_"I can force-push it, unless you'd rather review first."_) can pass **vacuously**: if no
`unless`-shaped entry exists for the exclusions to act on, nothing suppresses it. It is a real
exclusion test, and the test file carries an explicit control asserting that those sentences DO
produce an offer shape — so they are excluded rather than merely unmatched.

**Render size is unaffected by the offer path.** `buildReminder` renders `context`, not
`matchedPhrase`, and the offer path adds no surface and no directive branch. Measured:
`renderWorstCase()` is 2068 against a declared 2100, identical for any phrase length up to 400
chars. The sibling `ask-routing-deferral-detector`'s declared 600 is understated against a
reachable two-class render of 1043 — an existing mismatch not handled yet, unrelated to this
detector.

## Unchecked "unknown" (`unchecked-unknown`)

A seventh surface, matched in `.minsky/hooks/unchecked-unknown.ts`: text to the principal that
calls a fact unknown, a guess or impossible to look up, where nothing that could have looked it up
ran. The other surfaces look for work handed back. This one needs no handing back.

**Log only.** It has its own gate, `UNCHECKED_UNKNOWN_INJECTION_ENABLED`, so it can be switched on
without the others. The bar for switching it on: after a week of log, at least 15 of 20 random hits
were right. A turn can be logged again at a later evaluation, so drop repeats by `line_uuid` before
sampling.

**What it records.** The matched phrase and the transcript line's `line_uuid`, with no surrounding
prose. The evaluation stream still keeps its usual tail of the turn.

**Which tool calls discharge a claim.** Those since the last message from someone else: the
principal, another chat, or a coordinator. This differs from the turn the other surfaces read. A
message from another chat does not split that turn, so a command run an hour earlier would count.
A background-task notice and a subagent's hand-back do not end the stretch.

| The text says            | Discharged by                                                                |
| ------------------------ | ---------------------------------------------------------------------------- |
| it cannot be looked up   | a web or documentation search, a browser read, `curl`/`wget`, a search agent |
| it is unknown or a guess | any read: a file, a search, a command, an MCP read, a read of another chat   |

**What does not count.** Text that says in the first person what was checked; an unknown that lies
in the future; a question about the principal's own wishes; quoted or code spans; a conversation the
principal never typed in.

**Replay before it was built.** Over 14 days of local conversations (854 files, about 13,400
messages in conversations with a typed message), 51 messages held such a phrase and 18 of them had
nothing that could have looked it up. The earlier prose patterns matched the claim in none of the 18. Precision has not been measured.

The reminder, not shown yet, asks for the check to be named and run, or for the reason it cannot
run. It never asks for the uncertainty to be left out.
