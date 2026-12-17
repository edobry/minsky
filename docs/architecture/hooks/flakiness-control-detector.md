# flakiness-control-detector

Records a `tasks_create` whose spec claims something about a test failure's MODE — that it is
flaky, or equally that it is not — without recording the isolation control that would settle it.

Index entry: `hook-observers.mdc`. Override: `MINSKY_SKIP_FLAKINESS_CONTROL=1`.
Matcher: `packages/domain/src/detectors/flakiness-attribution.ts`. Adapter:
`.minsky/hooks/flakiness-control-detector.ts`.

## What it is for

The isolation control is one command: run the file alone. It costs about thirty seconds and it
discriminates. A spec that skips it routes the work toward a tolerance-shaped remedy — a bigger
timeout, a retry, a quarantine lane — on an unchecked premise.

The premise is often wrong, and the two directions of error cost differently. Failure modes the
control guards against:

- **A real defect filed as flaky.** CI timeouts filed as flaky fail when the file is run alone:
  the tests resolve live Telegram credentials and send real messages to the principal's channel on
  every full-suite run. Every tolerance-shaped fix would preserve the live sends.
- **A default bound misread as the assertion.** A wall-clock assertion reported as "failing at
  ~5002ms against a 5s bound" is bun's DEFAULT per-test timeout rather than the assertion; the real
  bound is 13s and is never reached.
- **A denial that the control falsifies.** A spec that says "not load-dependent and not
  timing-dependent … it fails deterministically" is contradicted by the control: the file passes
  alone (3 pass), its whole directory passes together (1533 tests), and only the 802-file run
  fails. The cause is cross-file pollution of a module-level singleton: order-dependence, the class
  the spec ruled out by assertion.

The first two are attributions and the third is a denial; the same command settles all three.

## Why the denial fires

A spec asserting a failure is NOT in some class makes a causal claim about failure mode exactly as
much as one asserting it IS. It is the more dangerous shape because it reads as the careful,
already-investigated verdict, so a reader is less likely to ask for the control.

The two families are matched by separate pattern lists and recorded separately. They share a
remedy, but a false-positive review needs to size them independently: a denial is the likelier
false positive, because a spec may legitimately deny a class it actually did test.

## What silences it

Either evidence shape `/create-task` §2b prescribes:

- **An isolation control** — a test invocation AND at least one observed count (`bun test … → 17
pass / 0 fail`). Both halves are required: a bare command is a plan, not an observation, and the
  failure this detects is precisely a spec that names what WOULD settle the question without saying
  what happened when it was asked. Checked document-wide, because a control that was run is
  evidence wherever it is recorded.
- **The literal `UNVERIFIED`**, within 600 characters of the claim. Checked for PROXIMITY, unlike
  the control: §2b says the marker goes "near the attribution", and a spec that marks some other
  claim `UNVERIFIED` three sections away has not marked this one.

A control that FAILS in isolation is the useful outcome — it means a real defect wearing a timing
costume. The matcher therefore accepts a fail-only observation; requiring a pass count would miss
the most valuable case.

## Posture

Calibration-first (the ADR-024 ladder), which in this family means log-only WITH a warning: it
writes a record AND surfaces a WARN, and never denies. Not record-only — the spec asks for the
warning, and the local precedent agrees; going silent as well would mean the agent filing the spec
learns nothing until someone reviews the log, which is most of the value gone. What calibration
buys is that the guard never DENIES while its false-positive rate is unmeasured.

Because it injects, its ceiling is measured from a `worstCaseCanary` rather than a `renderProbe` —
a probe is for a guard that renders but never injects, and leaving one here would exclude this
guard from the `MERGED_CONTEXT_BUDGET_CHARS` bucket it genuinely contributes to.

Its deny-tier neighbour on the same surface, `require-duplicate-check-record`, records why the two
differ: a literal-form presence check has no recall/precision axes, so there is nothing to
calibrate. This one matches prose vocabulary, which has both and a real paraphrase frontier.
Flipping it to blocking is the graduation decision the calibration data exists to inform, and it
needs an operator disposition via `/calibration-review`.

**Do not answer a paraphrase miss by widening the pattern lists.** That is the arms race ADR-024's
`## Context` exists to end; Rung 2 (embedding nomination) is the documented escalation and is gated
on measured recurring misses.

## Where the matcher lives, and why

ADR-024's ladder governs the `UserPromptSubmit` guidance-hook family, which matches trigger phrases
in the agent's own prose; this reads a tool call's payload, like the execution-evidence merge gate,
so Rung 1 is right on the merits rather than by default.

But ADR-024's Decision clause separately requires matchers to be built on the shared
`packages/domain/src/detectors/` framework "so all guidance hooks consume one mechanism instead of
divergent regex copies". So the matcher lives there and the hook is a thin adapter, as for the
other Rung-1 matchers.

## Recorded fields

Beyond the matched claims and their excerpts, each record carries both evidence flags separately —
so a review can tell "no evidence at all" (a true positive) from "evidence present but not where
the check looked" (a matcher bug) — plus `singleFileAcceptanceTestSuspected`.

That last one is a **sizing signal, not a trigger**. An acceptance test of the form "with a
reachable database configured, run the file — it passes" is already true of the unfixed code and
so can never distinguish a fix. A flakiness-class spec whose acceptance test is a single-file run,
when its evidence came from a full-suite run, is asserting a control it did not run. It is recorded
rather than matched on so a later pass can measure how common the shape is before deciding whether
it earns its own matcher.

## The two silencers, and why the denial one is a label

Two ways the detector could be silenced for reasons unrelated to the claim it should catch, and
the containment for each.

**Silencer 1 — counts from one condition.** `hasIsolationControl` accepts recorded counts such as
`55 pass, 12 fail, Ran 67 tests`. Such counts can be real and still be taken on a machine
simultaneously running a 900-second full suite plus several concurrent agent sessions. Counts
establish WHAT happened; they do not establish that the confound was HELD CONSTANT. For an
attribution that gap is tolerable — the counts at least show the failure is real. For a denial it
is disqualifying, because a denial is a claim about behavior ACROSS load conditions and a
single-condition measurement cannot reach it: to test a hypothesis about a threshold, you need
observations that straddle it.

**Silencer 2 — a marker excusing a claim it was not about.** A single document-wide boolean from
`hasUnverifiedMarkerNearClaim` would let a marker within 600 chars of ANY claim excuse EVERY claim:
an honest `UNVERIFIED` attached to a side note about whether slow MCP calls share a root cause with
a slow boot could land 255 chars from the unrelated word "intermittently" and thereby excuse the
load-bearing denial 2,146 chars away. Resolution is therefore per claim.

### Why the denial silencer is an authored label and not an inference

The obvious design infers the straddle from prose: pair each observed count with a nearby condition
word (`idle machine`, `in isolation` vs `under load`, `full suite`, `concurrently`) and require one
of each family. That was prototyped and **measured against a real spec text. It does not
discriminate** — a spec that falsely claims an idle machine and a genuine two-condition record both
score "two conditions present".

The reason is structural, not a tunable window. A spec can **claim** `idle machine` (falsely) and
separately **discuss** the full gated suite as the thing that is broken, so both vocabularies are
genuinely near counts. The difference between measuring two conditions and mentioning two
conditions is not in the text — it is in what the author did. **A detector cannot catch a false
statement about the environment.**

So a denial is discharged by a literal `Load control:` record, the same shape `Negative control:`
and `Execution evidence:` use for the same class of unknowable: the author states it and owns the
claim. Accepted forms: heading or plain label, optional `**bold**`, optional leading bullet, colon
required on the plain form, optional dash-subject — and a FENCED label does not count, because a
quoted convention is not an assertion of it.

**The label alone is not the record.** Two shapes carry the label while asserting the opposite of
compliance: the disclaimer (`Load control: was never run`) and the bare heading (`## Load control`
with nothing under it). `hasLoadControl` therefore requires the label to be backed, within 600
chars, by **two** test invocations and at least one observed count — two, because a denial is a
claim across conditions and one run cannot discharge it however it is labelled.

That check is deliberately structural rather than a negation vocabulary (`never run`, `pending`,
`TODO`): "was never run" is one phrasing of unboundedly many, and chasing them is the paraphrase
arms race ADR-024 §Context exists to end. A record with two runs in it cannot be a disclaimer.

A false `Load control:` record — two invocations and counts that were never observed — is a lie,
and catching lies is not this guard's job. Making the OMISSION visible is.

### A shadow attribution inside every denial

Per-claim resolution requires care about overlapping matches: `not load-dependent` CONTAINS
`load-dependent`, so the attribution pattern would match inside the denial and record a second,
contradictory claim about the same words — a claim that stays lit no matter what evidence the
author records. `extractFlakinessClaims` therefore skips an attribution match falling inside an
already-recorded denial span.

## Cross-references

`/create-task` §2b (the prose tier) · the Rung-1 matcher-placement precedent for the execution-
evidence gate · ADR-024 · ADR-028 D1/D2
