---
name: calibration-review
description: >-
  Review hook-calibration logs past their review threshold: false-positive-classify the
  matched records, file tune tasks directly, Ask only for enforcement-posture changes,
  then advance the watermark. Use for the periodic calibration sweep, or when asked to
  review the calibration data for a detector hook.
user-invocable: true
---

# Calibration Review

Closes the calibration → action loop for the detector hooks that ship in
**log-only calibration mode** (e.g. `causal-premise-detector.ts` with
`INJECTION_ENABLED=false`, mt#2216; `retrospective-trigger-scanner.ts`,
mt#2057). Those hooks write matches to a per-project calibration log but nothing
triggers a review — this skill is the review.

**Where the logs live, and why you cannot hardcode it (mt#4748).** The hooks write to
a project-keyed subdirectory of the state dir, NOT to the repo. `<key>` is a hash of
the repo root, so every recipe below globs it rather than naming it:

```
ls ~/.local/state/minsky/projects/*/<name>-calibration.jsonl
```

**Confirm that glob resolves to exactly ONE path before running any counting recipe
below.** TWO paths means two projects on this machine, and the recipes would silently
sum both logs. ZERO paths means this project has no calibration state yet — no hook has
fired here, or the state dir was cleared — and every count below then reads `0`, which
is indistinguishable from "the detector never fired." Neither case announces itself,
which is the same shape of defect as the one in the next paragraph.

**A `.minsky/<name>-calibration.jsonl` still present in the repo is FROZEN HISTORY, not
the current corpus.** Those files exist and stop at the mt#4748 migration, so reading
one returns real-looking records that end silently at the cutover — no error, no empty
file, just a truncated corpus that an FP rate computed over it will not reveal. Read the
state-dir path; treat the repo copy as an archive.

The mechanical part (enumerate logs, count fires, watermark, diversity
threshold) is the `calibration.review` command. **This skill does the
judgment** the command can't: deciding which fires are real positives vs false
positives, and disposing of the verdict — filing a tune task directly, or
packaging an enforcement-posture change as an Ask (Step 4's split, mt#3769).

## Step 1 — Run the sweep (read-only)

### Probe first — another pass may already be running (mt#4119)

Calibration logs are a SHARED resource across concurrent sessions, and a second
pass over the same log is pure waste: both agents classify the same records, and
only one ack can survive. **Both checks below run before Step 2's
classification** — that is the expensive and unrecoverable work. The sweep
itself is read-only and cheap, which is why one check sits on each side of it.

Two checks, both cheap:

1. **Before the sweep — search for a tune task or disposition ask already filed**
   against the detectors you are about to review: `mcp__minsky__tasks_search` on
   the detector name, and `mcp__minsky__asks_list` with
   `kind: "direction.decide"` for the ask side. One created in the last few
   minutes, naming one of your logs, is the visible signature of a pass in
   flight. That is exactly how R2 below was caught, and it is the cheapest of the
   two — it needs nothing but the detector names.
2. **After the sweep, before you classify — re-read the watermark.** This one
   consumes the sweep's own output, so it cannot run any earlier: if a log's
   `watermarkCount` moved between your read-only sweep and the moment you start
   classifying it, another pass acked it underneath you and those records are no
   longer yours to review.

**If the probe HITS: stand down on that log.** Do not classify it in parallel
and reconcile afterwards — the other pass owns it. Read what they filed, and if
your reading genuinely adds something (a resolved uncertainty, a differing
verdict), **fold it into their artifact** rather than filing a near-duplicate.
Do NOT ack: their token reflects the records they actually read, and yours does
not.

This is the PREVENTION half. Step 5a's `driftedPaths` is the DETECTION half, and
it necessarily fires after the work is already done — the two are not
substitutes for each other.

**Recurrences.** R1 (2026-08-10): two agents classified the same 42
`bare-entity-ref` fires within four minutes and filed overlapping findings;
neither probed. R2 (2026-08-13): two agents classified the same 10
`untaken-action` fires; the second found the collision only by reading ahead to
Step 5a, and by then had a finished classification to throw away. R1's fix was
to WRITE this guidance — into Step 5a, where it is reached only after the work it
exists to prevent. **If a THIRD collision occurs after this relocation, the fix
is mechanical rather than textual** — a sweep-time claim on the log, the way
`tasks_claims_list` works for tasks — per mt#4119's planning audit.

**R3 happened (2026-08-16), and the mechanical fix shipped (mt#4164).** Two
passes classified the same `bare-entity-ref` window one minute apart. The probe
below had been read and had returned nothing — correctly, because the other pass
had not filed an artifact yet. **The probe searches for ARTIFACTS, and
classification is entirely upstream of any artifact**, so no position in this
skill could have caught it.

So the sweep now takes a CLAIM on each review-due log before you classify
anything, and a log another pass is holding is dropped from your `reviewDue`
set and named in `claimedByOthers`. You do not have to run the artifact probe to
detect a live pass — the command does it. What the probe below is still for is
the case the claim cannot see: a pass that already FINISHED and filed, whose
claim was released. Read `claimedByOthers` in the sweep result, and if
`claimsUnavailable` is true the runtime could not name your pass, so you are
running with the pre-mt#4164 collision risk and the prose probe is all you have.

**That flag used to be true on EVERY MCP-invoked pass, which is to say almost
all of them (mt#4408).** `resolveActorId` read harness environment variables the
long-lived MCP server process does not have, so the claim was inert on the
default invocation path while the CLI path worked — measured 2026-08-21, the
same sweep returning `claimsUnavailable` `true` over MCP and `false` over the
CLI minutes apart. The server now injects the caller's resolved agentId
(ADR-006), so a true value here is once again the rare case the flag was written
for. Two consequences for reading a sweep: `claimedByOthers` is now populated
even when identity resolution fails (an unidentifiable pass no longer skips the
READ, so its `[]` means "checked, nobody" rather than "never looked"), and a
`claimsUnavailable: true` now also prints a WARNING line in text output rather
than sitting only in the JSON.

**Verify it yourself in one call, and know what a stale server looks like.** The
injection happens in the MCP SERVER process, so it only takes effect once the
server is running a build that contains it — a fix merged but not yet picked up
looks exactly like the defect:

```
mcp__minsky__observability_calibration-review   # no arguments
```

`claimsUnavailable: false` — working. `claimsUnavailable: true` — either your
server predates the fix (reconnect with `/mcp`, or restart the daemon) or
identity genuinely could not be resolved; the WARNING line says which is being
reported. To confirm the distinction rather than guess, run the CLI form
(`minsky observability calibration-review --json`) in the same repo: it resolves
identity from the harness environment on a completely different path, so
**CLI false + MCP true is the stale-server signature**, and both true means
identity is unavailable on both paths.

**Run the probe per LOG, not per PASS.** A log that becomes review-due partway
through a pass — a cadence detector firing mid-turn is the common way — has not
been probed by the search you ran at the start for different detectors. R3's
secondary aggravator was exactly this: the probe had been run, for the previous
pass's detectors, two days earlier.

Call the command read-only (do NOT pass `--ack` yet). **Keep the `reviewToken`
it returns** — Step 5's ack is refused without it, and the token from THIS call
is the one that binds the records you are about to classify (mt#3906):

- MCP: `mcp__minsky__observability_calibration-review` with NO arguments. It
  returns JSON already; the tool declares only `ack`, `askId` and `clearAskId`,
  and undeclared params are rejected at the MCP boundary (mt#2778). Passing
  `json: true` here fails — the rejection reads `expected boolean, received
string`, which points at a type, not at the real cause, so it costs a
  round-trip to diagnose.
- CLI: `minsky observability calibration-review --json` (`--json` is a CLI flag,
  which is where the MCP form's phantom parameter came from).

It returns, per registered log: `totalFires`, `firesSinceLastReview`,
`suppressedSinceLastReview`, `injectedFiresSinceLastReview` (mt#3197 — the
count the thresholds key off; a detection that was suppressed before injection
never reached the operator and is NOT a fire for cadence purposes),
`distinctPhrases`, `lowDiversity`, `pastThreshold`, `newRecords` (the
unreviewed matches), and `openAskId` (mt#2659 — set when a prior pass filed a
disposition Ask for this log that hasn't been resolved yet).

**`permissionQuestionsSinceLastReview` splits the permission questions at a turn end (mt#6201).**
`untaken-action`'s log also holds the records of that guard's permission-question arm. Each is
marked with `permissionQuestionArm`: the question, its `passReasons` and what the arm decided.
The command counts them apart: `sentBack` (the agent was told to check its question against the
rule), `passed` (a real question; `passReasons` say why) and `other` (a `Stop` hook had already
continued the turn, or the arm was not allowed to speak). The field is absent for a log with no
such record. Rate the two groups separately, never as one rate: a wrong send-back told an agent
to act, a wrong pass cost one question. The same records are in the general columns too, a
question sent back among `injectedFiresSinceLastReview` and one that passed among
`suppressedSinceLastReview`, so do not add the two views together.

**`distinctFiresSinceLastReview` and `ungroupableSinceLastReview` bound the fire
count to a RANGE — read them as a pair, never singly (mt#3866).** `firesSinceLastReview`
is a RECORD count, and a record is not a fire: one message re-scanned across
several turns writes several records. Measured on `ask-routing-deferral`, 6 of
its duplicate groups resolved to 5 re-scans and 1 genuinely-distinct pair, so a
raw count over such a window overstates by roughly 18%.

- **`distinctFiresSinceLastReview`** — records grouped by `(session_id,
  judged-text digest)`. Session-scoped deliberately: the identical closing
  sentence in two conversations is two fires, and a digest-only key would
  collapse them.
- **`ungroupableSinceLastReview`** — records carrying NO digest, i.e. written
  before mt#3866 or by a writer that has not adopted `captureFields`. These are
  in NEITHER column, because an un-groupable record is not evidence of a
  distinct fire and not evidence of a duplicate.

So `distinct: 3, ungroupable: 8` means the true count is somewhere in `[3, 11]`
and only the first number is measured. **Quote the range, not a point estimate**,
whenever `ungroupableSinceLastReview` is non-zero — and note that on a
pre-mt#3866 window `distinctFires` is 0 and says nothing at all.

To resolve a historical group that carries no digest, run
`bun scripts/resolve-calibration-duplicate-groups.ts <detector>` — it borrows a
digest from a sibling evaluation stream on `(session_id, timestamp ± 1s)`. Only
`causal-premise` hashes its judged input today, so `unresolvable` is the common
verdict and means "no oracle covered that turn", never "these are distinct".

### Step 1a — Reconcile any already-open disposition ask (mt#2659)

Before doing new FP-classification work, check any log whose `openAskId` is
set:

1. Call `mcp__minsky__asks_list` with `kind: "direction.decide"` and look for
   that id.
2. If the ask's `state` is terminal (`responded`, `closed`, `cancelled`,
   `expired`) — the operator has already decided. Clear the stale reference so
   the cadence detector resumes normal per-turn warnings for this log:
   `mcp__minsky__observability_calibration-review` with `clearAskId: "<id>"`
   (a single ask id, not an array). One pass files one ask, but that ask covers
   only the logs that pass actually REVIEWED — a mixed pass excludes whatever it
   skipped here — so several distinct open ask ids can coexist across the
   corpus, each stamped by a different pass. Clear them one call at a time,
   checking each id's state on its own. Then proceed to classify this log's NEW
   fires (if any) normally in Step 2 onward.
3. If the ask's `state` is still open (`detected`, `classified`, `routed`,
   `suspended`) — the operator hasn't responded yet. **Skip this log entirely**
   for this pass: do not classify its new fires, do not emit a second Ask for
   it, do not advance its watermark. The cadence-detector hook (mt#2659)
   already suppresses the per-turn nag for this log while `openAskId` is set —
   re-running this skill on a schedule must not re-surface the same pending
   question. Only logs WITHOUT an open ask (or whose ask was just cleared in
   step 2 above) continue to Step 2. (The command itself also refuses to
   silently `--ack` a still-open-ask log when `askId` isn't supplied — see
   Step 5 — so skipping here is belt-and-suspenders, not the only guard.)

   **If you skip anything here, remember it — it changes Step 5's arguments.**
   A pass that skips one log and reviews another is a MIXED pass, and passing
   `askId` on its ack call would advance the skipped log too, undoing this
   step. Step 5's "Which ack call to make" has the branch.

If the `reviewDue` array is EMPTY (after excluding still-open-ask logs per step
3 above), stop — nothing to review. Do not emit an Ask, do not advance
watermarks.

**Review-due is the trigger, not `pastThreshold` (mt#2878).** `reviewDue`
carries **six** reasons: `past-threshold` (the count+diversity bar),
`time-stale`, `never-reviewed`, `never-fired`, `watermark-stranded` (mt#4904)
and `all-suppressed` (mt#4049). A log due for one of the
time-based reasons is genuinely due for review even though it never
reached the count bar — a low-volume detector may never reach it at all. This
step used to stop on `pastThreshold` alone, which left those logs permanently
undischargeable: reviewed by nobody, warned about every turn. `--ack` now
advances every `reviewDue` log, so a pass that stops here on the old condition
re-opens exactly the gap mt#2878 closed.

**This sentence said "four" until mt#4049**, and had been wrong since mt#4904
added `watermark-stranded` — a count in prose is the kind of thing a later leg
silently dates. If you add a leg, this line and
`computeReviewDueLogs`'s own docblock are both part of the change.

**`all-suppressed` asks a DIFFERENT question, and Step 2's rate is the wrong
answer to it (mt#4049).** Every other reason routes a log so its fires can be
rated. This one routes a log with **zero** fires to rate: the detector detected
at volume and suppressed all of it, so the operator saw nothing. The question is
**"is this gate too broad?"**, and the evidence is the SUPPRESSIONS — read what
was withheld and judge whether it should have been. Do not compute a
false-positive rate here; `injectedFiresSinceLastReview` is 0 by the leg's own
definition, so any rate over it is a division by an empty population, not a
finding. Dispositions that make sense for this leg: **tune** (narrow the
suppression condition, if detections that should have reached the operator were
withheld) or **keep** (the suppression is correct and the detector is working as
intended) — a **flip** is meaningless for a log nothing is injecting.

**Read `undeterminedSinceLastReview` BEFORE answering that question (mt#5000).**
It is the subset of `suppressedSinceLastReview` whose reasons mean the detector
**could not complete its check** — a dependency it never reached, a substrate
read that failed, a bootstrap that did not run — as opposed to checking and
declining to inject. On a population that is mostly could-not-check, *"is this
gate too broad?"* is not merely hard to answer, it is **the wrong question**:
nothing ran that could be broad. The finding there is a broken detector, and the
disposition is neither **tune** nor **keep** — it is **file a defect against the
detector** and leave the gate alone.

Measured instance, and the reason this paragraph exists: `stale-state-assertion`
reported 242 suppressions across 388 records with **220 of them (91%)
undetermined** — its Rung-2 nomination stage never reached the embedding provider
because the hook did not bootstrap the domain. Every prior pass over that log
arrived under this leg and read the suppression as a gate to judge. None could
see that the detector had been blind, because until mt#5000 the column did not
exist.

**Do not read a LOW `undeterminedSinceLastReview` as clearance for a detector you
have not otherwise checked.** The column classifies the reasons a detector
actually WROTE; a detector failing in a way it does not record still reports
zero here.

**A below-count-bar log returns `newRecords: []` BY DESIGN** — `computeLogResult`
gates that field on `atCountThreshold`, so an empty array here means "under the
bar," never "no evidence exists." Read the raw JSONL for those logs
(`jq -c '.' ~/.local/state/minsky/projects/*/<name>-calibration.jsonl | tail -n <firesSinceLastReview>`)
rather than recording "cannot classify" from the empty array — the
`classifiability` verdict is computed over the un-gated records and will still
say `classifiable`. See §"Cannot classify" is a claim about the corpus.

**An `all-suppressed` log is the exception: it DOES carry its records (mt#4049).**
That gate is `atCountThreshold || allWithheld`, because routing a log for
review and then handing the reviewer an empty array would be a warning with no
evidence attached. So read `newRecords` directly for this leg rather than
reaching for the raw JSONL.

**`allWithheld` generalizes `allSuppressed` (mt#4970), and the two are equal for
every log without a log-only family.** It fires when the injected count is 0 and
the volume the operator never saw — SUPPRESSED plus LOG-ONLY-family — clears the
same bar. Both columns mean "the record matched and nobody saw it", which is what
keeps "is this gate too broad?" answerable. `evaluatedOnlySinceLastReview` is
deliberately outside the union: those records never matched, so there is nothing
to classify and their absence from review is correct.

**Bound the FP rate by `injectedFiresSinceLastReview`, and read
`logOnlyFamilySinceLastReview` beside it (mt#4970).** A per-FAMILY log-only arm
inside a LIVE detector produces records byte-identical to injecting ones — the
gating lives in the hook's own family set, not in the record — so before mt#4970
`untaken-action`'s 2026-09-04 window reported **120 injected where 23 reached the
agent**, and any FP rate computed over that denominator was 5x off. The two
counts now sit side by side: divide by the injected one, and treat the log-only
one as what it is — the fire volume a decision to promote that arm would rest on,
not warnings anyone received.

Note this is the per-FAMILY case. The per-DETECTOR sibling — a whole detector
quieted via `injection_enabled` — is still unsurfaced and owned by mt#4318; a
log can be affected by one, the other, or both.

### Step 1c — Disposer panel (mt#5046)

Run every pass, alongside Step 1b, and for the same reason it exists: this population is
invisible to Step 1's thresholds. A **disposer** is a code path that can set a terminal ask
state — `closed`, `cancelled`, `expired` — on an ask bound for the operator, with a responder
that is not the operator. Steps 1 and 1b both enroll by SUBSTRATE (a guard, a hook, a
calibration log), so a domain function that disposes of a principal-bound decision appears in
neither.

- Preview the SQL with `bun scripts/review-disposers.ts --sql-only`. The default also previews.
- With authorized read access and `DATABASE_URL` set to the review database, run
  `bun scripts/review-disposers.ts --execute`. This reads the counts in one read-only
  transaction. If it fails or only a preview is available, record that the counts were
  not checked.

Read each panel's event coverage and population separately. `NONE EMITTED` means there
is no event stream for this path. Keep machine-filed commit authorizations
(`metadata.commitMessage` present and non-null) separate from agent-authored decisions.

- **policy-first-route** is isolable for stored `authorization.approve` closes where both
  routing target and responder are `policy`. The routing phase was retired. Read the
  close and distinct citation counts for each population.
- **advancement-expiry** is not isolable. Expiry has no sweep marker and historical
  policy routing also ran at creation. Expiries with a missing responder are context only.
- **close-as-resolved** is not isolable. It can preserve an earlier response and cancellation
  metadata is best-effort. The current **stale-suspended-close** sweep uses this helper.
  Its tagged quality-review closes are a subset. Historical expiries are not isolable by
  responder. All 2,783 expired asks checked on 2026-09-11 had a null responder.

Never use context-only counts as a disposer's total or as the denominator of a rate.

**What the panel does NOT tell you, and must not be read as telling you.** Whether a citation
actually GRANTS the action it was used to authorize is a judgement — yours. A word-level
"grant vocabulary" regex over the quotes returns 111 of 1,724, and every one is a quote
*discussing* authorization rather than conferring it. The panel gives you counts and
distributions; the classification is Step 2's job, exactly as it is for a detector's records.

Origin: the router closed 1,700+ operator-bound asks over two months with no population ever
read, while six well-written recurrence notes accumulated against it (mem#1378).

### Step 1b — Coverage-receipt check (mt#2554)

Independent of the past-threshold gate above (a DEAD detector fires rarely, so it
will never trip `pastThreshold` — its problem is the ABSENCE of fires, which the
sweep's fire-count thresholds cannot see). Run this every pass, even when Step 1
found nothing to classify:

- CLI: `bun scripts/check-coverage-receipts.ts`

It reports one of three states per detector and exits non-zero only on the third
(mt#3502):

- **`[OK]`** — live receipts in the window. Nothing to do.
- **`[DORMANT]`** — no records, but the fire log shows the entry point RAN in the window.
  Healthy: it had nothing exceptional to report. Note it and move on.
- **`[FLAGGED]`** — no records AND no invocations. This is the mt#2057 9-day-dead-hook
  shape. Fold it into the Ask you emit in Step 4, or file a fix task — do not silently pass
  over it.

Two lines below the per-detector report name logs that no coverage verdict applies to
(mt#3519). They are different problems and must not be conflated:

- **`Unmapped: <names>`** — no guard DECLARES these logs, so the check has no invocation
  evidence for them. A DEFECT: add the missing `calibrationLog` declaration (or the
  `recordFireLogEntry` wiring, if the guard records no invocations at all) rather than
  reading the eventual flag as a dead detector.

  **What an unmapped log can and cannot be (corrected mt#4688).** This bullet used to say the
  check "can only ever flag them," which is wrong whenever the log has records:
  `checkCoverageReceipt` tests `hasCoverage` FIRST and short-circuits, so live fires earn
  `[OK]` with or without a declaration (`.minsky/hooks/coverage-receipt.ts:431-450`). What an
  unmapped log can never be is **`[DORMANT]`** — that branch is the one requiring invocation
  evidence. Nor is it excluded from `Checked:`; only `nonGuard` and `retired` are. So the
  defect is LATENT: the log reads healthy until its first quiet window, then flips straight to
  `[FLAGGED]` and reads as a dead entry point. Do not wait for the flag to appear before
  filing — an unmapped log reporting `[OK]` today is the same defect, unfired.
- **`[NON-GUARD] <name>: written by <producer>`** — the log has a declared producer that is
  not a guard at all (today: `ask-form-lint`, written on the `asks_create` command path).
  Not a defect and not fixable by a declaration — there is no entry point to instrument, so
  the check EXCLUDES these from `Checked:` rather than reporting a verdict about something
  that does not exist. Their records still feed the sweep in Step 1 exactly as before; only
  the liveness question is inapplicable.

The tool now makes the dormant-vs-dead call itself, from fire-log invocation evidence.
**Do not substitute the canary for that judgment.** An earlier version of this step said
"canary PASS + zero live fires → dormant"; that inference does not hold. A canary calls the
guard's exported PURE decision function, so it proves the LOGIC works while saying nothing
about whether anything still invokes it — which is precisely the dead-entry-point class
(mt#3019 / mt#3046 / mt#3308) the flag exists to catch. Run
`bun scripts/run-guard-canaries.ts` for the complementary question (**does it still decide
correctly?**), not as evidence of liveness.

Also read the `Unmapped (...)` line if present: those calibration logs have no guard
declaring them, so the check has no invocation evidence for them and can therefore never
report `[DORMANT]` — a quiet window takes them straight to `[FLAGGED]`. That is a wiring gap
to file, not a dead detector, and it is worth filing while the log still reads `[OK]`. This
sentence overstated the consequence until mt#4688; the corrected bullet above carries the
detail.

This is the LIVE-input complement to the canary's synthetic-input check; see
`docs/architecture/evaluation-loop-fire-log.md` §Coverage-receipt gate.

## Step 2 — False-positive classification

For each log in `reviewDue` (any reason — see Step 1's note; for a below-count-bar
log read the raw JSONL, since `newRecords` is gated), go through its records and
classify each as **real positive** or **false positive**:

- A record is a **false positive** if the matched claim was legitimate and did
  NOT need verification — e.g. `hadSameTurnVerification` is true, the matched
  phrase is a quote / example / doc reference, or the "claim" is not actually a
  volunteered causal/mechanism assertion.
- A record is a **real positive** if it is a volunteered "X because Y" /
  "running X will do Y" mechanism claim with no same-turn falsifier.

When the record alone is ambiguous, say so and lean toward calling it
**uncertain** rather than guessing — the goal is an honest FP rate, not a
flattering one. Compute `fpRate = falsePositives / injectedFiresSinceLastReview` per
log.

### "Cannot classify" is a claim about the corpus — it needs evidence (mt#3610)

Before dispositioning any log as **cannot classify** / **HOLD — unratable**, the
disposition MUST carry both:

1. **The tool's own verdict, quoted.** Each result now reports
   `classifiability` — `classifiable` / `not-classifiable` / `no-records`, plus
   the `evidenceFields` it found. **If the verdict says `classifiable` and you
   are about to write "cannot classify", you are contradicting the tool — stop
   and re-read the records before writing anything down.**

   **Read `classifiability.judgedText` beside it — they answer different
   questions (mt#3898).** `verdict` says whether the records carry ANYTHING to
   judge a fire by; `matches[].phrase` alone satisfies it.
   `judgedText.recoverability` says whether you can re-read the text the
   detector was looking at — `recoverable` / `partial` / `unrecoverable` /
   `no-records`, with `capturedRecords` of `recordsAssessed`.

   A log can be `classifiable` and `unrecoverable` at once, and that pair is the
   one to watch: you can rate what MATCHED and not whether the match was right
   in context. Say so in the disposition rather than reporting a bare FP rate —
   an unrecoverable population cannot support one. On `partial`, bound the rate
   to `capturedRecords` explicitly, exactly as §"A record without `captureSchema`"
   already requires.

   Originating incident (mem#623 R7, 2026-08-10): a pass on `bare-entity-ref`
   read `classifiable`, correctly, and could establish which refs were flagged —
   while every judged message was gone, so the question that mattered (was each
   ref genuinely un-clickable in context?) was unanswerable. Nothing in the
   output said so.

2. **A check against the RAW JSONL, not this command's rendering.** Name the
   field you EXPECTED to find and did not — that expectation is yours to supply,
   not the tool's: `classifiability` reports the evidence it FOUND, and never
   which fields a detector ought to have written (deriving "missing" would need
   a per-detector table that could drift from the parsers). Then check your
   expectation against the log itself:
   `jq -c 'select(.<field> != null)' ~/.local/state/minsky/projects/*/<name>-calibration.jsonl | wc -l`,
   and cite the count. The log file is the record; this command's output is a
   rendering of it.

**Read the record, not one object inside it.** A parsed record has two levels:
per-detector fields at the TOP level, and a nested `detectorFields` object
carrying keys the per-kind parse did not consume. `detectorFields` is
supplementary — quoting it as though it were the whole record reports the
top-level fields as missing when they are sitting right beside it.

Originating incident (2026-08-03, mem#827): a sweep dispositioned `wall-of-text`
"HOLD — cannot classify" and filed mt#3576 asserting its records held only
`textHash` and `suppressedByDepthRequest` — that pair being exactly its
`detectorFields`. All 186 records carried `wordCount`, `lineCount`, and
`trigger` at the top level of the same output. The false premise propagated into
an Accepted ADR and two task specs before anyone checked the log.

### A record with no judged text is un-auditable, not clean (mt#3607, corrected mt#4465)

**Bound the FP rate to the records whose judged text you can actually read.** A
record you cannot re-read is not evidence of correct behavior; it is evidence of
nothing, which is a different thing and must not be averaged in.

**`captureSchema` is one way a record carries judged text, not the only one — do
not equate its absence with unrecoverable (mt#4465).** This section used to say
absence "means the judged text is unrecoverable, so that record can never be
re-classified." That was measurably false for four logs at once, and the sweep
made the same understatement, so a reviewer trusting either was told to HOLD over
text sitting in every record. Measured 2026-08-29: `untaken-action` carried
`final_message_tail` on **390 of 390** records with zero `captureSchema`;
`negative-existence-claim` carried a populated `claims[].excerpt` on **90 of 90**;
`wall-of-text` carried `excerpt` on 433 of 620.

Absence of the marker means the writer **did not adopt the shared capture
contract** — which is what `capturedRecords` reports, and which is still worth
fixing. It does not, by itself, mean the text is gone.

**Read `judgedText.recoverability` and `recoverableRecords`; do not derive the
split by hand from `captureSchema`.** The sweep now checks the marker AND each
detector's own judged-text field (`JUDGED_TEXT_FIELDS` in
`src/domain/calibration/calibration-sweep.ts`), at both record levels:

```
# What to bound the rate to — the sweep's own numbers:
#   Judged text: PARTIAL — <recoverableRecords> of <recordsAssessed>
```

If you do split by hand, split on the field that log actually uses, not on
`captureSchema`:

```
jq -c 'select(.final_message_tail != "")' ~/.local/state/minsky/projects/*/untaken-action-calibration.jsonl | wc -l
```

**If the output says no judged-text field is mapped for a detector, that GONE is
about the MAP, not the data.** Check the raw JSONL for a field the sweep has not
been told about, and add it to `JUDGED_TEXT_FIELDS` rather than dispositioning
the log unratable.

This matters most where the judged artifact is MUTABLE. For a PR-body surface,
re-fetching the body and re-running the matchers answers "what would the detector
say TODAY", never "what was it judging when it fired" — mt#3584 lost a real false
positive exactly that way, because the body had been edited in between.

**For `retrospective-trigger`, recovering the judged turn is REQUIRED before you
classify a record — not an option (mt#3931).** A confirmed fire stores the
NOMINATED SEGMENT as its phrase, and that segment is routinely not the sentence
that justified the fire. Classifying from it inverts the verdict. Measured
2026-08-12: all four records this detector's tune task was built on were rated
false positives from a 160-character excerpt, and every recovered turn contains a
first-person admission the excerpt never showed — _"each round I fixed one layer
instead of tracing the flow end to end"_, _"I guessed a data shape instead of
reading it"_, _"I was relaying the schema file's claim, not checking it"_. Three
were rated by one pass, a fourth by a second pass, and the drafted remedy would
have taught the detector to ignore three genuine admissions. Recover first:

```
bun scripts/replay-retrospective-trigger-calibration.ts --session <id> --out /tmp/turns.json
bun scripts/pilot-rung3-confirm.ts --recovered /tmp/turns.json   # optional: re-run the pipeline
```

A record you cannot recover a turn for is `unclassifiable`, which is a real and
reportable disposition — it is not a licence to rate the phrase instead.

**A pre-capture record may still be RECOVERABLE from the transcript (mt#3821).**
"Unrecoverable from the record" and "unrecoverable" are different claims, and the
corpus had been treating them as one. For `retrospective-trigger`,
`bun scripts/replay-retrospective-trigger-calibration.ts` reconstructs the judged
turn from the session transcript and grades what it found: `recovered-verified`
(the turn matches the record's `judged_text_hash`) is the only verdict that
licenses using the text as a replay input; `recovered-corroborated` means the turn
contains the record's own quoted text; `recovered-unverified` is proximity in time
alone, a lead to check by hand. Transcripts do age out — 12 of 959 records had none
— so a recovery attempt can still end at `unreplayable`, which is a measurement,
not a pass. Nothing here changes the split above: a record whose text was recovered
this way is auditable BY THAT EVIDENCE, and should be reported as such rather than
silently folded in with `captureSchema`-bearing records.

## Step 3 — Recommendation

Per review-due log, pick one. Note what the log's reason tells you about the
evidence you are reasoning from (mt#2878):

- A **`past-threshold`** log cleared BOTH the fire-count and the diversity bar,
  so its sample is the strongest — this is the case the flip/tune thresholds
  below were written for.
- A **`time-stale`**, **`never-reviewed`**, or **`never-fired`** log reached
  this step on ELAPSED TIME, not volume. Its sample may be small (single
  digits) or, for `never-fired`, empty. A low-diversity log can now arrive here
  too, since the diversity bar gates only `pastThreshold`. Say the sample size
  out loud in the Ask and prefer **keep** over a flip you cannot support: an FP
  rate over 3 fires is not the same evidence as one over 30. For `never-fired`
  the question is not FP rate at all — it is whether the detector is still
  reachable (cross-reference Step 1b's verdict).

- **flip** — FP rate is low (rule of thumb: < ~20%): recommend enabling the
  hook's injection mode (e.g. flip `INJECTION_ENABLED` to `true` for the
  causal-premise hook, or stop treating retrospective-trigger as log-only).
- **tune** — FP rate is high: recommend tightening the detector's patterns
  (name the phrases driving the false positives).

## Step 4 — Dispose: file tune tasks yourself, Ask for posture changes

**First decide which half of the split each disposition falls in (mt#3769).** The
principal granted this in ask#7031 on 2026-08-05; before that, every disposition
was routed to an Ask, and five passes in two days left six suspended asks whose
routine half was approved as recommended 3 for 3.

- **File it yourself — no Ask.** A **tune**, or a **keep** that wants a
  supporting task (e.g. "keep, but capture context so the next pass can rate
  it"). Create the task with `mcp__minsky__tasks_create` and **name the task id
  in your pass output**. Creating a durable task is routine under
  `decision-defaults.mdc`; it changes no agent's behavior and is visible and
  closable if unwanted.
- **Ask — always.** Anything that changes **enforcement posture**: log-only →
  live, live → blocking, retiring a detector or one of its match categories, or
  changing a threshold. These change whether a detector interrupts agents, which
  is the thing the principal reserves. **One narrow exception**, below.

The line is _whether a detector interrupts agents_, not _whether someone writes a
task about one_. When a pass produces only file-it-yourself dispositions, it emits
NO Ask — go straight to Step 5 and read its no-Ask case.

#### The one exception: a match category a shipped change made provably dead (mt#3946)

The axis the split is really drawn on is **preference-bound vs determinate**, not
posture-vs-not. Posture changes are almost always preference-bound, which is why
the two coincide — but not always, and the gap costs the principal a round-trip
for a foregone conclusion.

Originating incident (2026-08-10, ask#7639): `mt#2565` shipped a display
linkifier that auto-links bare `mt#N` / `PR #N` refs, and the next pass measured
**13 of 13** injected warnings for that class as false BY CONSTRUCTION. The pass
filed an operator Ask anyway, because "retire a match category" is on the
always-Ask list. The operator answered with the recommended option and then said:
_"i dont think you needed me for that one."_ They were right — there was no
preference to express.

**Retire the category yourself, with no Ask, when ALL SIX hold:**

1. **A specific shipped change is named** — task id plus verified-DONE status —
   that is the reason the category's fires are now false. Read the status; do not
   infer it.
2. **The evidence is TOTAL, not merely lopsided:** 100% of the injected fires in
   the review window fall in the superseded class. A high-but-partial rate is a
   TUNE (already file-it-yourself) or an Ask — never this.
3. **The retirement is scoped to that ONE category.** The detector keeps firing on
   everything else. Retiring a whole detector stays always-Ask.
4. **No other OPEN Ask covers the same detector's posture.** If one is open, fold
   this into it rather than acting underneath it. ("Open," not "live" — this
   skill uses LIVE for a detector's enforcement posture, and an Ask has no
   posture; the two words must not blur here.)
5. **At least one live category remains on the detector.** Retiring the last one
   IS whole-detector retirement, and a detector with no live category is
   indistinguishable from a dead one — the failure `coverage-receipt.ts` exists to
   catch, which would FLAG it rather than recognize it as deliberate. Per
   **ADR-032**: _"a guard tuned into permanent silence is indistinguishable from a
   dead one."_
6. **The pass output names what it did NOT ask about** — the shipped change and
   its status, the fire counts, the detector's remaining live categories, and an
   explicit note that no Ask was filed. A wrong call must be visible.

**Why this does not reach the principal-reserved attention model.** ADR-031 makes
the attention model principal-reserved: anything changing _when and how the
principal receives guidance_ routes through an ask. A `Stop`-event advisory IS
rendered in the principal's scroll, so this is not automatically outside that.
Condition 2 is what settles it — a class whose every fire is provably false
carries no information, so retiring it strictly REMOVES noise and removes nothing
else. That is the direction ADR-031's attention model protects. It also satisfies
ADR-032's _"a move may never silence a fire the operator acted on"_: there is no
such fire in a provably-false class. **Weaken condition 2 and both arguments fail
with it** — which is why "obviously correct" is not a substitute for measuring.

If ANY of the six fails, the disposition is an Ask, exactly as before. When in
doubt, ask: this exception is for the case where asking is demonstrably a
formality, not for the case where you are confident.

A disposition that is BOTH (e.g. "flip to live, and file a tune for the phrases
driving the remaining FPs") files the task AND asks about the flip; do not fold
the flip into the task to avoid the Ask.

### When an Ask IS required

Emit a single operator-routed Ask via `mcp__minsky__asks_create` with
**kind `direction.decide`** (mt#2659 — corrected from `quality.review`; see
"Why `direction.decide`, not `quality.review`" below). Do not flip anything
yourself — the Ask decides it, not you.

**Acceptance bar: the ask must pass the cold-reader test.** The bar itself is
stated once, in **`/escalation-packaging` §The cold-reader bar** — read it
there rather than from a copy here. It applies to every operator-facing ask,
not only this skill's; mt#3326 originally installed it here alone, and
ask#7591 (2026-08-10) was the recurrence that reached the principal through a
path this skill does not touch, which is why the canonical text moved
(mt#3929).

What is specific to THIS skill: a disposition ask carries detector names and
`live` vs `log-only`, which are exactly the terms a cold reader cannot
resolve — so it clears the bar's "dispatch a real cold reader" trigger nearly
every time. Assume you need the subagent pass here rather than deciding you
don't. (Originating incident: ask#6448, 2026-07-29, filed by this skill,
failed exactly this test: seven undefined detector names, "live vs log-only"
never defined, and a recommended option that bundled a flip whose
precondition — dedup — was not yet satisfied.)

### Step 4a — Plain-language lead, THEN stats

The body must LEAD with a one- or two-sentence plain-language definition of
any term the reader needs (e.g. what "live" vs "log-only" means for a
detector), then one line per review-due log in this shape:

```
N. DISPOSITION — detector-name, live|log-only ("what habit it watches, in
   plain words"): stat summary. one-line rationale.
```

Stats (`injectedFiresSinceLastReview`/`totalFires`, FP rate, representative
false positives, `suppressedSinceLastReview` when non-zero) attach AFTER the
plain-language clause on the same line — never as the line's opening word.
A line that opens with a percentage or a raw detector identifier has not
been rendered for a cold reader yet.

Reference exemplar — the corrected ask#6448 body (fetch via
`asks_get id:91b77372-6b14-4a85-b526-25b703b3c1f8` to see it verbatim):

> Your behavior detectors either log quietly (log-only) or inject a visible
> warning into the agent's next turn (live). Four have enough review data to
> act on:
>
> 1. KEEP — ask-routing-deferral, live ("defers decisions in chat instead of
>    filing an ask"): ~0-10% false positives. Accurate; not yet changing the
>    habit.
> 2. TUNE — silent-stretch, log-only ("agent went quiet"): 8 of 12 fires were
>    sub-5-minute tool bursts, not real silence. Require a longer gap.
> 3. TUNE — wall-of-text, live ("turn report over budget"): 2 of 16 fires
>    false — one 56-word one-liner, one report you explicitly asked to be
>    long. Add a word-count floor; widen depth-request suppression.
> 4. HOLD — untaken-action, log-only ("said 'I'll do X', then stopped"): low
>    FP and flip-worthy, BUT it fires on the same turns as #1 — flipping now
>    risks double-injection. Land dedup first, then flip.
>
> Recommendation: approve 1-3 now; #4 only after dedup lands.

Notice: the opening sentence defines "live"/"log-only" ONCE, in plain words,
before any detector name appears; every numbered line names the habit in
quotes before the stats; and item 4 is split out as its own disposition
rather than folded into the headline recommendation — see Step 4b.

### Step 4b — Precondition-safe recommendation rule

**Never bundle an action whose stated precondition is not yet satisfied into
the ask's recommended option.** If a log's disposition is "flip, but only
after X lands" and X has not landed, that log's disposition is **HOLD**, not
"flip" — give it its own line and, if X doesn't already have a tracking
task, name one. The recommended option must be safe to click as written: an
operator clicking "approve the recommendation" must never trigger a
consequence (like the double-injection risk in the ask#6448 origin
incident) that the ask itself warns about one paragraph later. When in
doubt, split: one option approves the precondition-clear items, a separate
option (or a plain HOLD line, not a clickable bundle) covers the blocked
one.

### Step 4c — formWarnings / hard-reject handling (mt#3326)

`asks_create` now hard-rejects a call whose body/options fail any form-lint
check (over-word-budget, internal-tool-id, portal-no-link,
long-option-label, letter-prefixed-option-label) and lists the violations
in the error — it does not silently create the ask with an ignorable
warning anymore. Treat a rejection as a signal to shorten/restructure via
Step 4a's template, not as a cue to bypass:

- **Default response:** fix the wording (usually: apply the plain-language
  compression above, and move any per-log deep-dive detail into
  `contextRefs` instead of the body) and retry `asks_create`.
- **`acknowledgeFormWarnings: true`** is available for a pass that genuinely
  covers many logs and cannot compress under the word budget even after
  Step 4a's rewrite. Use it deliberately, not reflexively — every use is
  recorded on the calibration log (`acknowledged: true`) and is itself
  reviewable in a future calibration pass. Reaching for it before trying the
  plain-language compression defeats the point of this amendment.

The Ask body must still contain, per review-due log, the full stat
detail Step 4a's template attaches after the plain-language clause:

- the log name + `injectedFiresSinceLastReview` / `totalFires` + `distinctPhrases`
  (and `suppressedSinceLastReview` when non-zero — say so explicitly, since a
  large suppressed count means the detector's tune is WORKING, not that it is noisy)
- the FP rate and a few representative false positives
- the recommendation (flip / tune / keep / **hold**, per Step 4b) with one
  line of rationale

**You MUST NOT** edit any hook file, flip `INJECTION_ENABLED`, or change any
detector pattern — not even one you filed a tune task for. The split in Step 4
moved who may FILE A TASK, not who may change a detector: the flip is still the
principal's decision and the Ask still surfaces it. The skill's job ends at the
task or the Ask, never at an edit.

**Why `direction.decide`, not `quality.review` (mt#2659 regression fix).**
Per `packages/domain/src/ask/types.ts`'s AskKind table, `direction.decide` is
"Preference-bound choice — architectural, scope-level ... Operator (rarely
automatable)" — exactly what a flip/tune/retire disposition is.
`quality.review` is "Output needs validation — tests, reviewers, taste ...
Reviewer agent → operator" — a PR/output-review concern, not a policy
decision. The prior version of this skill used `quality.review`; ask
`483dbcb0-788a-4159-9d8a-ba718ba1f2b0` was filed under it and IS discoverable
via `asks_list kind:quality.review` (verified live — the routing to the
`inbox` transport does reach the operator surface either way), but a later
retrospective searched `kind:direction.decide` (the semantically-correct
taxonomy slot) and came up empty. Filing under the correct kind going forward
avoids repeating that search-miss.

## Step 5 — Record the ask id and advance the watermark

**If** an Ask was created, capture its `id` from the `asks_create` response —
under Step 4's split a pass may legitimately create none. Either way, re-run the
command with `ack: true`; **whether you also pass `askId` depends on whether an
Ask exists at all, and on whether this pass skipped anything under Step 1a.**
Check both first — the cases take different arguments and the wrong one destroys
data.

### Every ack carries `reviewToken` — the receipt from the sweep you classified (mt#3906)

`ack: true` is **REFUSED without `reviewToken`**, and the token to pass is the
one Step 1's READ-ONLY sweep returned — not one from a later call. Copy it from
that result's `reviewToken` field (the text output prints it as a trailing
`reviewToken: <value>` line).

**Why the ack cannot just re-count.** A pass is two invocations and each runs its
own sweep, so an ack that re-derives the count marks everything that arrived
while you were reading as reviewed by nobody. Measured on the 2026-08-10
`bare-entity-ref` pass: 93 records classified at 10:06, 99 acked at 10:15, six
discarded unseen — 35% of what that ack claimed to review, with
`watermarkAdvanced: true` as the only signal. The loss scales with the pass's
duration times the detector's fire rate, so the busiest log — the one most worth
reviewing — loses the most.

**What the result tells you afterwards**, all of which belong in your pass output:

- **`midPassArrivals`** — records that landed during your review, per log. They
  stay unreviewed and will be in the next sweep. This is expected, not an error;
  report the number rather than letting a later sweep reveal it.
- **`clampedPaths`** — the token's count sat BELOW an existing watermark (a stale
  token) on a log that is NOT stranded, so the watermark was left where it was
  rather than moved backwards. Note this is a write that LANDS and changes
  nothing, which is why it no longer counts toward `watermarkAdvanced` (mt#4941).
- **`repairedPaths`** (mt#4941) — the counterpart to `clampedPaths`, on the same
  starting condition and in the opposite direction. The watermark sat ABOVE the
  log's own record count, so its basis was gone (the log was rotated, truncated,
  or re-rooted under it). It is **reset to 0**, not to the count this sweep
  observed: a stranded log renders `firesSinceLastReview: 0` and `newRecords:
  []`, so you were shown nothing and classified nothing, and writing the observed
  count would mark the whole live corpus reviewed by nobody. **Expect these logs
  back in the next sweep with a real backlog** — that is the repair working, not
  a failure. A repair does not count toward `watermarkAdvanced` either, so a
  repair-only pass reads `watermarkAdvanced: false` beside a populated
  `repairedPaths`: nothing reviewed, N strands cleared.

  Until mt#4941 a stranded log was CLAMPED like a stale token, so its ack wrote
  the stranding value straight back and the log stayed review-due forever with
  nothing reviewable. If you see a log whose `watermarkStranded` is true and
  whose ack reports it in `clampedPaths` rather than `repairedPaths`, you are
  running a pre-mt#4941 build — including via a long-lived MCP daemon that
  predates the merge.
- **`unreceiptedPaths`** — review-due logs your token does not cover, so they were
  NOT advanced. Re-run read-only and ack again with the fresh token.
- **`newlyDuePaths`** (mt#4391) — logs that crossed a threshold DURING your pass,
  so they were review-due at ack time and were never in the set you classified
  against. NOT advanced. This is expected rather than an error — they are in the
  next sweep, in full — but report the names, because the whole class was
  invisible before this field existed.
- **`claimHeldPaths`** (mt#4391) — logs that WERE due when your token was issued
  but were held by another pass's claim, so Step 1 told you to stand down on
  them. Also NOT advanced. Same disposition as `newlyDuePaths`, different reason:
  these did not cross a threshold, they were simply someone else's to review.
- **`ackedByAnotherPass`** (mt#4408) — logs your token DID present as due that
  another pass advanced while you were classifying them. **This is the
  lost-ack case, and it means your review of those logs was duplicated.** Do NOT
  re-ack to force it through: the other pass's watermark reflects a review that
  actually happened. Read what they filed and fold your findings into it, exactly
  as Step 5a prescribes for `driftedPaths`.

  Read this field before concluding an ack did nothing. `driftedPaths` cannot
  cover this case — drift is detected per attempted WRITE, and a fully-lost ack
  attempts none, so every other diagnostic array comes back empty beside a bare
  `watermarkAdvanced: false`. Originating incident: mt#4408 R4 (2026-08-21), two
  passes over the same four logs ~15 minutes apart, found only by reading
  id-adjacent task numbers.

**Why the ack can decline to advance a log that is review-due at ack time.** The
token now records BOTH what each log counted at sweep time and WHICH logs the
sweep presented to you. `computeReviewDueLogs` runs again at ack time against
live state, so its set is not the set you read — a log can enter it after you
started. The count bounds how far a path advances; the set bounds which paths
advance at all. Measured before the fix: `wall-of-text` sat one injected fire
below the bar at sweep time, one record arrived mid-pass, and the ack advanced
its watermark 359 → 373, marking 14 records reviewed by nobody.

**A token minted before mt#4391 is REFUSED**, with a message naming the missing
`reviewDue` field. There is no safe reading of its absence — permissive would
restore the defect silently, on the path you believe is guarded. The remedy is
the one Step 5 already prescribes for a lost token: re-run the command read-only
and ack with the fresh one.

**`reviewDue` in that same payload is the PRE-ack set — it is not a post-ack
status field (mt#4334).** It names the logs the ack ACTED ON, not what is still
outstanding: the `computeReviewDueLogs(results, watermarks, …)` call in
`src/adapters/shared/commands/calibration.ts` runs against the watermarks as
read at the START of the call, and `--ack` then advances exactly that set —
which the comment directly above that call says outright. So a SUCCESSFUL ack
returns `watermarkAdvanced: true` beside a
pre-ack `reviewDue` byte-identical to the read-only sweep's, and that pair reads
exactly like an ack that did nothing.

**To confirm the outcome, re-run the command read-only.** Do not re-read the ack
payload, and do not re-ack — the ack is not in doubt, only its rendering.
Observed 2026-08-19 on a `silent-stretch` pass: the ack returned
`watermarkAdvanced: true` with `reviewDue` unchanged at 10 fires; an independent
read-only sweep a minute later returned `reviewDue: []`. This is the same
verify-the-outcome-not-the-action discipline the three fields above serve — the
difference is that here the misleading signal is a field that is CORRECT about a
question you were not asking.

**If you lost the token** (a `/clear`, a context switch, a resumed pass), do not
work around it: re-run the command read-only, re-read what it shows, and ack with
the new token. That is one call, and it is honest about what you actually saw.
Note the consequence — a token taken from a sweep you did NOT classify against
re-creates the defect by hand, so the re-read is the point, not a formality.

### Which ack call to make

**First: did this pass emit an Ask at all?** Under Step 4's split a pass whose
dispositions are all file-it-yourself emits none, and then there is no id to pass.

- **No Ask emitted (mt#3769).** Pass `ack: true` and **NOT** `askId` — the same
  call shape as a mixed pass below, for a different reason: there is no ask to
  record rather than one you must not over-apply. **This does not leave the
  cadence hook nagging.** Advancing a watermark removes the log from `reviewDue`
  outright, and `openAskId` only suppresses warnings for a log that is STILL
  review-due — so a log you advanced is quiet either way. Name the filed task ids
  in your pass output; that is what replaces the ask link.

  Note this composes with the skip rule: if a review-due log was ALSO skipped
  under Step 1a, the same `ack: true` (no `askId`) call is still correct, and
  `skippedOpenAskPaths` should name it.

**If an Ask WAS emitted — was any review-due log skipped under Step 1a
(still-open `openAskId`)?**

- **No — every review-due log was reviewed this pass.** Pass BOTH `ack: true`
  and `askId`. This advances the watermarks and records `openAskId` on each, so
  the cadence hook (mt#2659) suppresses its per-turn warning until the ask
  resolves.

  - MCP: `mcp__minsky__observability_calibration-review` with `ack: true`,
    `reviewToken: "<token from Step 1's read-only sweep>"`,
    `askId: "<id from asks_create>"`
  - CLI: `minsky observability calibration-review --ack` plus the CLI's
    generated flag for `askId` — check `--help` for the exact flag spelling

- **Yes — this is a MIXED pass.** Pass `ack: true` and **NOT** `askId`.

  - MCP: `mcp__minsky__observability_calibration-review` with `ack: true`,
    `reviewToken: "<token from Step 1's read-only sweep>"`
  - CLI: `minsky observability calibration-review --ack --review-token <token>`

  Confirm afterwards that the result's `skippedOpenAskPaths` names every log you
  skipped, and say in your pass output that you acked without `askId` and why.

**Why `askId` is unsafe on a mixed pass.** `askId` is a deliberate
REAFFIRMATION: `selectAckablePaths` skips a log only when `askId` is ABSENT
(`if (!askId && r.openAskId)` —
`src/domain/calibration/calibration-sweep.ts`). Supplying it therefore advances
EVERY review-due log, including the one Step 1a told you to leave alone —
marking its unreviewed fires as reviewed under an ask that does not cover them,
and overwriting its link to the ask that does. Live instance (2026-08-05,
mt#3707): `retrospective-trigger` was review-due with an open ask and **29**
unreviewed fires while two other logs were reviewable; acking with `askId` would
have silently erased that backlog.

**The cost of the mixed-pass form, so you don't go looking for it later.** The
logs you DO advance come out without `openAskId`. That is fine: advancing their
watermark removes them from `reviewDue` outright, so the cadence hook stops
warning about them anyway — `openAskId` only suppresses warnings for a log that
is STILL review-due. What you lose is the recorded link from those logs to the
ask deciding them; cite the ask id in the task record instead.

Mixed passes are the normal case, not an edge: four disposition asks were open
simultaneously on 2026-08-04. If you find yourself wanting an ack that both
preserves the skip AND records `openAskId`, that is a change to the command, not
a judgment call to make here — file it (mt#3727 carries the history).

Either form marks the reviewed fires, so the next sweep considers only new ones.
A watermark entry is CREATED where none existed — that is how a
`never-reviewed` log gets its first one (mt#2878). Both forms keep the loop
idempotent: a re-run with no new fires emits no Ask, and a re-run while the ask
is still open (Step 1a) skips straight past without re-asking.

`openAskId` is the part that differs, and only the no-skip form records it. See
the branch above for why that is the right trade on a mixed pass.

**What the command guarantees, in both forms.** `--ack` WITHOUT `askId` never
advances the watermark of a review-due log that already carries an `openAskId`;
that log is left untouched and named in `skippedOpenAskPaths`. This is the
MECHANISM the mixed-pass branch relies on — not merely a backstop for a missed
Step 1a skip, though it serves as that too. Passing `askId` advances every
review-due log regardless of any pre-existing `openAskId`, which is what makes
it an explicit reaffirmation and what makes it unsafe on a mixed pass. An
`--ack` call that omits `askId` never DROPS a pre-existing `openAskId` on the
logs it does advance — only `clearAskId` clears it.

### Step 5a — Read `driftedPaths`: another pass may have been running (mt#3899)

Every write this command makes — `--ack` and `clearAskId` alike — is reconciled
against the store as it stands at write time, not the snapshot the pass read
minutes earlier. A target another pass changed in between is **not** overwritten:
its edit is DROPPED and the path is named in the result's `driftedPaths` (and in
the text output's `Dropped N write(s)` line). An uncontended pass returns `[]`.

**A non-empty `driftedPaths` means your pass raced another one, and lost that
path.** Treat it as a real finding, not noise:

1. Say so in your pass output, naming the paths. A silent loss is the failure
   this reporting exists to prevent.
2. Do NOT re-run `--ack` to force it through. The other pass's watermark reflects
   a review that actually happened; overwriting it re-opens exactly the data loss
   Step 5's `askId` branch guards against.
3. Whatever classification work you did on a drifted log was duplicated — the
   other pass reviewed the same fires. Reconcile before filing: check for a task
   or ask that pass already filed on the same log, and fold your findings into it
   rather than filing a near-duplicate.

`watermarkAdvanced` and `clearedAskId` are now honest about this: each is false
when EVERY target of that operation drifted, so a pass that accomplished nothing
no longer reports success.

**Prevention lives in Step 1, not here (mt#4119).** `driftedPaths` is the
DETECTION half of this problem, and it can only fire after a pass has already
done its classification. The PREVENTION half — probe for a pass already in
flight, before you CLASSIFY — is stated at the top of **Step 1**, because that is
the only place it can be read in time to act on. It is deliberately NOT restated
here: this paragraph exists to point at it. (This relocation IS mt#4119; the
guidance previously sat in this section, where an agent following the skill in
order reached it only after the duplicated work was complete.)

## Cross-references

- Tracking task: mt#2483. Migration target for the recurring trigger: mt#2322
  (cockpit-daemon scheduler) — until then the trigger is an interim `/schedule`
  routine.
- Hooks reviewed: mt#2216 (causal-premise), mt#2057 (retrospective-trigger),
  mt#2471 (ask-routing-deferral; registered in the sweep by mt#2498).
- Memory `3772c77d` (the causal-premise pattern this calibration data measures).
- Asks subsystem: mt#1034 / ADR-008.
- mt#2619 — the calibration-review-cadence-detector hook this skill's warning
  points at.
- mt#2659 — ask-aware suppression: `openAskId` watermark field (Step 1a),
  `direction.decide` kind fix (Step 4), `askId`/`clearAskId` wiring (Step 5).
  Fixes the 2026-07-07 incident where the policy-coverage cadence warning
  fired on nearly every turn AND kept demanding a re-review already blocked on
  an open disposition ask.
- mt#3326 — Step 4's plain-language-lead template (4a), precondition-safe
  recommendation rule (4b), `asks_create` form-lint hard-reject handling
  (4c), and the cold-reader acceptance bar. Originating incident: ask#6448
  (2026-07-29), filed by this skill, failed a cold-reader actionability
  test. Reference exemplar: the corrected ask#6448 body (`asks_get
id:91b77372-6b14-4a85-b526-25b703b3c1f8`). Companion change: `asks.create`
  itself now hard-rejects form-lint violations at the tool boundary
  (`src/adapters/shared/commands/asks.ts`'s `validateFormLintNotViolated`),
  not just for asks this skill files.
