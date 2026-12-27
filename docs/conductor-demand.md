# Conductor workload demand estimates

Estimates how many percentage points of one allowance a workload costs, from past
outcomes that were measured around a known piece of work. Read-only and advisory:
it schedules, spends and switches nothing.

Code: `packages/domain/src/capacity/demand-estimate.ts`. Report script:
`scripts/estimate-capacity-demand.ts`.

## Measured, inferred and manual stay separate

- **Measured outcome** — two readings of one allowance bracketing one work unit. The
  delta is `after.usedPercent - before.usedPercent`.
- **Inferred estimate** — a low/median/high range computed from several eligible
  outcomes in an exact stratum, with its sample support and a confidence label.
- **Manual estimate** — a range someone stated. It wins over inference for its
  stratum, is labelled `basis: "manual"` and `confidence: "manual"`, and has support 0.

Ledger token usage (`dispatch-ledger.ts`) is not a point outcome, and this estimator never
converts it. A ratio of points to tokens is measured separately, from stored readings and local
transcripts: see [Cost in points from stored readings](#cost-in-points-from-stored-readings).
That report assumes that the allowance follows list-price ratios, and nothing uses its result yet.

## Strata

An estimate uses only outcomes with the same subscription, plan epoch, provider,
model, allowance (limit id, scope, window length), workload kind and size band. The
shared weekly allowance and a model-scoped one (for example Fable) are different
allowances, so a workload that drew from both is two rows sharing a `workUnit`.
Nothing is pooled across strata.

## Eligibility

A row is rejected, and counted by reason, when any of these holds:

| Reason                                 | Meaning                                                                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `malformed`                            | fails the strict schema (unknown or free-text fields included)                                                                                    |
| `future`, `too-old`                    | ends, or its after-reading was taken, after the injected `now`; or older than `maxAgeMs`. A manual estimate declared after `now` is also `future` |
| `duplicate`                            | an exact replay of an accepted row; only one copy counts                                                                                          |
| `conflicting-duplicate`                | rows sharing an outcome id, or a work unit and allowance, with different content; all are rejected                                                |
| `unknown-usage`                        | either reading is null                                                                                                                            |
| `plan-change`                          | plan epoch differs between the readings (upgrade inside the interval)                                                                             |
| `window-reset`                         | reset time differs, is unknown, or the window ended before the second reading                                                                     |
| `counter-regression`                   | the counter fell without a reset                                                                                                                  |
| `measurement-gap`                      | readings do not bracket the work                                                                                                                  |
| `stale-measurement`                    | a reading is more than `maxGapMs` (default 15 min) from the work                                                                                  |
| `untracked-overlap`, `unknown-overlap` | declared concurrent work outside tracking, or unknown                                                                                             |
| `tracked-overlap`                      | another work unit on the same subscription ran anywhere inside this row's measured bracket (first reading to second), eligible or not             |

A row whose first reading is later than its second is `malformed`.

## Agent-facing behavior

- `estimateDemand(eligible, manual, query)` returns an estimate or a typed
  abstention (`no-data`, `sparse-support`, `all-zero-evidence`; default minimum
  support 3). It never guesses on cold start. Points are quantized, so evidence
  that is all zeros means "below one reported step", not "free", and abstains
  rather than certifying a zero-cost fit.
- `demandEntriesFor(eligible, manual, base, allowances, bound)` returns
  `DemandEntry[]` for `adviseCapacity` / capacity assess. An abstention becomes
  `percentPoints: null`, which advice reports as unknown demand. `bound` defaults to
  `high`, the conservative end.
- Confidence is a label from support (`low` under 5, `medium` under 10, `high`
  from 10), not a probability.

## Evidence limits

- Support counts rows, not independent workloads of the same shape.
- Points are as granular as the provider reports them.
- Isolation relies on the declared `concurrency` field plus tracked overlap. An
  honest `unknown` is rejected; a wrong `isolated` is not detectable here.
- With fewer than 10 rows the range is min to max; from 10, the 10th to 90th
  percentile, except that a trimmed upper endpoint of zero is replaced by the maximum
  when any row consumed points, so positive evidence is never trimmed away.

## Verification

```
bun test --preload ./tests/setup.ts packages/domain/src/capacity/demand-estimate.test.ts
bun scripts/estimate-capacity-demand.ts              # real: eligible 0, holdout insufficient-data
bun scripts/estimate-capacity-demand.ts --synthetic  # invented fixtures, labelled
bun scripts/estimate-capacity-demand.ts --outcomes <file.json>
```

The holdout orders by start time and puts every work unit with a row starting at or
after the 70% boundary into the test side, so equal start times and one workload's
several allowances never straddle it. A training row is used only if its after-reading
was taken before the first test workload started; others are `embargoed` from both
sides. It reports
coverage (abstentions count against it), range hit rate, and mean absolute error
against a baseline that ignores kind and size. The synthetic run only shows the
machinery works; it says nothing about real accuracy. The real eligible count at
the time of writing is 0.

## Proposal command: bind advice to the observed plan and measured windows

`scripts/propose-capacity-demand.ts` is the agent-facing entry point. It connects the live
allowance assessment, retained quota history with observed plans, and the estimator, so the
caller supplies neither a plan epoch nor points. Pure adapter:
`packages/domain/src/capacity/demand-proposal.ts`.

```
bun --no-env-file scripts/propose-capacity-demand.ts anthropic --model opus          # zero input
bun --no-env-file scripts/propose-capacity-demand.ts anthropic --model opus \
  --input jobs.json --workload-model claude-opus --kind implementation --size m    # with evidence
bun --no-env-file scripts/propose-capacity-demand.ts --synthetic                     # invented example
```

Flags: `--model` (short name for scoped allowances, e.g. `opus`), `--workload-model` (estimator
model id, `claude-` or `gpt-` style; default `claude-opus` / `gpt-5`), `--kind`
(`implementation|review|audit|refactor|cleanup`), `--size` (`xs|s|m|l|xl`), `--input <file>`.
Output is one JSON document on stdout. It carries the stored subscription's own id as
`subscription.ref` and no provider account id, connection detail or free text.

### Input file

All instants are Unix epoch milliseconds. The input file is optional and so is every section
in it. Recorded worker intervals (next section) are loaded separately and automatically, with
or without an input file; an absent input file and an absent worker ledger are each a cold
start for their own part.

```json
{
  "intervals": [
    {
      "workUnit": "task-1234-impl",
      "provider": "anthropic",
      "subscription": "current",
      "model": "claude-opus",
      "kind": "implementation",
      "size": "m",
      "startedAt": 1797868800000,
      "endedAt": 1797872400000,
      "isolation": "exclusive"
    }
  ],
  "manual": [
    {
      "estimateId": "est-impl-m",
      "model": "claude-opus",
      "limitId": "claude",
      "scope": "all",
      "durationMinutes": 10080,
      "kind": "implementation",
      "size": "m",
      "pointsLow": 3,
      "pointsHigh": 6,
      "declaredAt": 1797860000000
    }
  ],
  "estimates": { "all/10080": 5 }
}
```

- `intervals`: completed work only (`endedAt` must be at or before the assessment time). No points
  field exists; unknown fields make the interval invalid. `subscription` is `current` (this ran
  on the account being assessed) or the stored subscription id from `subscription.ref`; work
  naming another subscription is counted and otherwise ignored. `isolation: "exclusive"` is the
  caller's attestation that nothing else drew on the subscription meanwhile; without it the
  interval is never eligible. `workUnit` is an opaque id (letters, digits, `_ . : # -`, at most
  64 characters); `provider` is `openai` or `anthropic`.
- `manual`: a stated range for one stratum. It is bound to the verified subscription and the
  current plan period (neither is written in the row), wins over inference for that stratum, and
  is ignored while the subscription is unverified. A `declaredAt` after the assessment is
  rejected as `future`.
- `estimates`: points per `<scope>/<durationMinutes>`, passed to the live assessment as given.
  It wins over everything. An explicit `null` means unknown demand and is never replaced by an
  inferred value.

### What it reads

The signed-in local client (as `capacity assess` does; a live read may refresh the private
snapshot cache) and stored quota history through a read-only connection to the configured
local Postgres, for the bound subscription only, bounded to the last 60 days and 600,000 rows.
It writes nothing to Postgres and makes no hosted call.

### How the pieces are bound

- **One snapshot.** The live client is collected once. Both assessments (the first to find the
  allowances and plan, the second to score the derived estimates) read that retained snapshot
  at one assessment time. A second assessment that does not describe the same readings and plan,
  or that fails, makes the whole result `unknown` (`reassessment-mismatch`,
  `reassessment-failed:<reason>`); the first result is never substituted.
- **Subscription.** The collector's verified native account id is looked up in
  `capacity_accounts` and its `capacity_subscriptions` row, inside the query. Usage values and
  timestamps are never compared, so a lagging sampler, or another account reporting the same
  numbers, cannot change the answer. Not enrolled, ambiguous or unreadable leaves the
  subscription `unverified` (`account-not-enrolled`, `binding-unavailable`) and demand stays
  unknown.
- **Evidence cut.** Stored rows observed or received after the first assessment's own time are
  excluded and counted. The live readings and the live plan count as evidence even when the
  sampler has not stored them yet.
- **Plan period.** The latest contiguous run of one observed plan across every allowance of the
  subscription, ignoring reset boundaries. A same-reset plan change starts a new period; so does
  a return to an earlier plan or a live plan that differs from the stored one, so history from
  before is never reused. Missing evidence or two plans at one instant is `unknown`. The period
  start is derived from observations; no epoch is ever supplied or invented, and a reading that
  no known plan covers drops its bracket (`unknownPlanBrackets`).
- **Measured points.** For each interval and each observed allowance, the latest reading at or
  before the start and the earliest at or after the end bracket the work. Screening then
  excludes resets, plan changes, stale brackets and regressions. Every other supplied interval
  of the same subscription that falls inside a measured bracket excludes it as
  `tracked-overlap`, including an interval that has no bracket of its own.
- **Cold start.** With no intervals the report abstains (`no-data`) per allowance and still
  states the current plan, headroom and the live assessment's fit.

### Limits

Plan names are allowlisted per provider: OpenAI keeps the names the Codex session log reports,
Anthropic has `pro`, `max`, `ultra` and `other`. The Claude usage cache carries no plan, so it
comes from the `claude auth status` answer the opt-in refresh helper already requests before each
check. Only `planTier: max_20x` is mapped, to `ultra`: Anthropic renamed Max 20x to Ultra and
moved existing subscribers ([changelog](https://claude.com/changelog/ultra-plan)). The changelog
does not say how the client labels the plan, so the mapping rests on the rename. Every other
reported tier is stored as `other`; a missing or malformed tier is no evidence.
`subscriptionType` is not used, and the raw tier text is never stored.

An `other` observation ends the plan period before it. Proposals abstain with
`plan-unrecognized` while it is the newest one, no costs are pooled across it, and two `other`
observations are never treated as the same plan.

A plan belongs to the account at an instant, not to the process that wrote the usage cache. The
record therefore means "the client reported this tier for this account during this check". The
helper writes a note only when the signed-in account is the same before and after and the cache
reading was observed between the start of the `auth status` command and the end of the last
command of the check (`/usage`, or `auth status` itself when another client had already refreshed
the cache). A reading fetched by another client on that account inside that window is labelled
too. The note, `claude-plan.json`, holds a digest of the account, the reading's time and the plan,
and the sampler labels exactly that reading. The client may cache the tier after an upgrade, so it
does not date an entitlement change. Readings observed outside a check have no plan, and neither
does the live reading in `capacity assess`: the plan reaches proposals through stored history. If
the cache is replaced before the sampler stores a labelled reading, that observation is lost.

Plan evidence exists only for rows sampled after plan recording began, and older rows are never
filled in, so learned Claude costs start counting from the first reading that carries a plan.
The plan can legitimately be unknown. Isolation is the
caller's attestation and is not checkable here. Binding needs the account to be enrolled in
`capacity_accounts`.

## Capturing worker intervals (opt-in)

The proposal needs completed work intervals. Wrap the worker you were going to run anyway.
Code: `packages/domain/src/capacity/worker-intervals.ts` (pure log, attestation, attribution,
join), `worker-interval-recorder.ts` (opt-in edge), `subscription-binding.ts` (verified
subscription lookup shared with the proposal), `sqlite-worker-interval-store.ts`.

### 1. Run the worker through the wrapper

```bash
MINSKY_WORKER_INTERVALS=1 bun scripts/run-worker-interval.ts \
  --provider anthropic --model claude-opus --kind implementation --size m \
  --decision-id dec-0001 -- claude -p < prompt.txt
```

Everything after `--` runs exactly as given: arguments, working directory, environment and
stdin/stdout/stderr are the worker's, and its exit code is returned (127 if it cannot start; a
signal ends as 128 plus its number). The wrapper chooses no model and stores no command,
argument, prompt or path. `--decision-id` is optional and joins the run to a dispatch-ledger
decision. For a Codex worker only, `--native-session <uuid>` supplies the worker's OWN native
conversation id; nothing is inferred from the environment, because the launching process's
identity is not the worker's. Without `MINSKY_WORKER_INTERVALS=1`, or with labels the storage
schema rejects, the worker still runs and nothing is opened, probed or written (labels are
validated before any file is created).

Events live in `~/.local/state/minsky/conductor/worker-intervals.sqlite` (owner-only), a file
and table separate from `dispatch-ledger.sqlite`.

### 2. What launch records, and what it cannot promise

Opted in, the wrapper tries to verify the stored Minsky subscription behind the signed-in
local client at launch and at completion (the same local collection as `capacity assess`,
plus a read-only lookup of the enrolled account). For a Claude worker no flag is needed; for a
Codex worker the check stays unknown unless you pass `--native-session <uuid>` (see step 1). That
subscription id is stored in the private ledger file as a join key. The wrapper, the attest
command, `report-worker-intervals.ts` and the per-run interval rows never print it; the
proposal still prints the verified subscription's own reference as `subscription.ref`
(see above), which is the one place an id of that kind appears. Because it is stored at the
time of the run, a later remap of an account to another subscription cannot re-attribute an
old run.

This check describes the machine's client, not the worker: a worker started with another
configuration, credentials or model would look identical. So launch records no exclusivity and
no promise. A failed, unavailable or ambiguous check is stored as unknown, and an unfinished
launch (wrapper killed) has an unknown end.

| Event          | Meaning                                                                        |
| -------------- | ------------------------------------------------------------------------------ |
| `started`      | the process was spawned; labels and the launch-time subscription (or unknown)  |
| `spawn-failed` | the spawn itself failed: no worker ran, nothing is attributed                  |
| `finished`     | the process ended: `exited-zero`, `exited-nonzero` or `signaled`, subscription |
| `attested`     | a later, explicit statement that makes the run eligible evidence (next step)   |

### 3. Attest the run (the only route to eligibility)

This is the only way one worker's run becomes evidence for the estimator above, and it needs a
time when nothing else drew on the allowance. The
[cost report](#cost-in-points-from-stored-readings) needs neither the wrapper nor a quiet
machine, but it does not price single workers.

```bash
bun scripts/attest-worker-interval.ts 3f9c2a7e41b8d05c6a1e9b72 --model claude-opus \
  --from 1797868000000 --to 1797876000000 --confirm-no-competing-work
```

For a Codex run, add the same `--native-session <uuid>` you gave the wrapper at launch; without
it the current subscription cannot be verified and the command refuses
(`unverified-subscription`).

The interval id is printed nowhere by the wrapper; read it from
`bun scripts/report-worker-intervals.ts --decision-id dec-0001`. You state that the worker
really used that model and the CURRENT verified subscription, and that nothing else (interactive
sessions included) drew on that allowance from `--from` to `--to`. The window must cover the
whole run AND both quota readings that bracket it: run the proposal once and read
`capturedBrackets` (`from`/`to` per run) for the exact timestamps; a window that stops at
process exit leaves the gap before the next reading unattested and is counted in
`screening.attestationWindowGaps`. The command appends one immutable event, refuses for an
unfinished or failed run, a different model, a window that does not cover the run, or a
current subscription that cannot be verified or differs from the one verified at both ends of
the run, and records nothing in those cases.

### 4. Read it back

- `scripts/propose-capacity-demand.ts` loads recorded intervals for its provider on its own and
  matches them to the verified subscription. The report adds `workerIntervals` (coverage and
  counts), `capturedBrackets` and `holdout`.
- `holdout` covers captured runs only; hand-supplied `--input` intervals are never pooled into
  it. It is the chronological split: coverage (abstentions count against it), range hit rate and
  the paired error of the estimate against the kind-and-size-blind baseline. With no paired
  comparison it is `insufficient-data` (`no-paired-comparison`), never an evaluation.
- `bun scripts/report-worker-intervals.ts [--decision-id <id>]` is read-only and works on cold
  start: coverage counts, first launch to last completion and wall-clock time covered; the
  join is `intervalsForDecision(records, decisionId)` over `readWorkerIntervals()`.

### What is eligible, exactly

An interval reaches the estimator as exclusive only when all hold: an attestation exists, the
run exited zero, the same verified subscription was seen at both ends and in the attestation,
that subscription is the one being assessed, the attested model equals the launch label, the
attested window spans the run and both measured bracketing readings, and the ledger is
trustworthy on read. Everything else is passed WITHOUT the attestation: never eligible, but still counted
as possible overlap for its neighbours. The launch and completion checks describe this
machine's client, not the worker, so they never remove a run from overlap checks: only an
attestation naming a different subscription does, and an unattested run stays a possible
contaminant whatever those checks said. A switch inside a run is not left out either. Two
intervals sharing an id are never exclusive, and a hand-supplied row can never enter the
captured holdout (provenance is tracked per measured outcome, not by id). An unfinished interval is treated as running until the
assessment time. Silence is never exclusivity (`exclusivityInferredFromSilence` is always
`false`), and a wall-clock interval is not a measured draw, so every joined view says
`attribution: "unverified"`.

Trust is re-checked every time the ledger is read, not only when an event is appended. A stored
row that no longer parses (`corruptEvents`), or parses but contradicts its neighbours
(`inconsistentEvents`: an orphan completion or attestation, a repeated event, a completion
after a spawn failure, or an event stored before its prerequisite, such as a completion ahead
of its launch or an attestation ahead of its completion, a completion stamped before its
launch, or an attestation that contradicts its own launch or completion; each event counts
once, and any inconsistent run counts at least one), blocks exclusivity for every run. A single run whose own events
contradict each other (`inconsistentRuns`) loses its attestation for every consumer (the
proposal, the coverage counts, the decision join, and `attest-worker-interval.ts`, which
refuses it) and stays in overlap checks as an unknown interval, including against
hand-supplied rows. Its start is the earliest recorded launch; with several completions, a
completion stamped or stored before its launch, or a completion for a spawn failure, its end is
unknown (treated as still running). An attestation that disagrees with the launch or completion
subscription, the launch model, the run's success, or the window and recording time is
ignored in the same way.

### Limits

One unfinished launch contaminates later intervals of its provider; there is no manual
resolution yet. The spawn is recorded after it happens, so a wrapper killed in between leaves
an unrecorded run. Interactive or other-machine work is invisible; only your attestation
speaks to it. Support counts runs, not independent workloads. The live run recorded on the
pull request covered capture and the proposal reading an UNATTESTED run (correctly
ineligible); the attestation step is covered by automated tests only.

```
bun test --preload ./tests/setup.ts packages/domain/src/capacity/worker-intervals.test.ts
```

## Would a model-specific estimate have changed the choice?

Run the offline comparison with invented work on two models sharing a week.

```bash
bun --no-env-file scripts/compare-capacity-demand.ts --synthetic
```

Ten measured jobs give seven for training and three for comparison. The suggested
order changes once. One job that was expected to fit ends at 100% used. The report
can show that the other model would have ranked first. How that job would have
turned out on the other model remains unknown. The report makes no change to routing.

To reproduce the same case through the input path, pipe the fixture into the reader.

```bash
bun --no-env-file -e 'import { exampleDemandReplay } from "./packages/domain/src/capacity/demand-report-fixtures"; console.log(JSON.stringify(exampleDemandReplay()))' | bun --no-env-file scripts/compare-capacity-demand.ts --stdin
```

### Supplying aggregate evidence

Use a local file of approved anonymous aggregates with
`bun --no-env-file scripts/compare-capacity-demand.ts --stdin < aggregates.json`.
The command reads a single JSON object. It neither opens a transcript nor contacts
a provider. Keep identities, prompts, credentials and individual messages out of
the input. Replace identities consistently with local labels. All instants are
Unix milliseconds. The fixture above is a complete example.

- `now` is the cutoff for the report. `rows` holds one record per job and
  allowance. Put the measured outcome described above in `outcome`. Include
  `complete` and `promotion` booleans. Optional `samples` hold intermediate
  `observedAt` and `usedPercent` pairs in order. Give every row its own
  `outcomeId`. Reuse the same `workUnit` for that job across its allowances.
- Each entry in `decisions` supplies `id`, `at`, `workload` (kind and size),
  the original eligible `options` in order, and `observed`. Include the original
  priority, difficulty, pin, estimates, bounds, `workers`, `resetBacked` choices
  and room policy where used. Preserve the original expiry of each reading. If
  the decision used an older balance, supply `lastReading` with `maxAgeMs` and
  `unknownPacePerHour` along with any known `recentPace`. Replay uses the age
  and the rate available at the decision to project the balance.
  Each option gives the account label, provider, subscription label, plan period
  (`planEpoch`), model, preference and measured windows at that instant. Supply
  only the pinned option for a pinned choice.
- Record a wait as `{"kind":"wait"}` and a missing outcome as `{"kind":"unknown"}`.
  A run has `kind` equal to `ran`, account, model and work unit. Give the
  `accepted`, `intervened` and `retried` flags only when observed. Missing flags
  stay out of their respective denominators.
- Optional pace uses points per hour for `account|scope/durationMinutes` and the
  intended runtime. For token comparisons, `tokenPlan` and `tokenReceipt` each
  need `knownAt`, `input` (uncached), `cacheWrite`, `cacheRead` and `output`.
  Only a plan known before the decision can predict cost. Only earlier training
  receipts calibrate it. Weights assume the dated Anthropic standard rates and
  five-minute cache writes. Missing or ambiguous prices leave the comparison open.

See `demand-records.ts`, `demand-meter.ts` and `demand-estimate.ts` in
`packages/domain/src/capacity/` for the exact input fields and validation.

### Reading the comparison

The split starts at 70% of eligible rows in time order. Jobs tied at the boundary
and all measurements of a held-out job stay together. Earlier jobs that cross the
boundary are set aside. Training also stops at breaks in the evidence, including
a changed plan, renewal, promotion or a drop seen during a wait. A flat or partial
measurement may hide consumption. The report counts these as censored. It counts
each observed upward change once even when the change spans several points.
Overlapping allowances keep separate errors and share a work count.

`cohort` counts every valid decision, including waits before the first measured
job. Measured runs, waits and unknowns add up to the number replayed. Missing
or censored readings count as unknown outcomes.

`choices` compares the original ranking with one that fills missing estimates
from similar jobs on each model. It preserves explicit estimates and pins.
`observed` counts the documented outcomes for that comparison. Both cover the
held-out period when a split exists and the whole cohort when no readings
qualify. `forecasts` scores only attributable held-out measurements. Each
`paired` comparison uses the same jobs on both sides for errors, undershoots
and false fits. Check the coverage and independent interval counts. `mae` is the mean absolute error in points of one allowance.
The baseline uses the median for the same model across workload kinds and sizes.
An undershoot means actual use exceeded the upper estimate. A false fit means
the estimate fit in the remaining points but the reading reached 100%. Its rate
uses predicted fits as the denominator. A null rate has no denominator. The
report never declares a winner from a change in ranking alone.

## Token use from local transcripts

Reports how many tokens each main chat and each worker on this machine used, by model and over
time. It needs no allowance readings, so it works while the usage checker is stopped. It reads
transcripts, writes nothing and calls no provider.

```
bun --no-env-file scripts/report-transcript-usage.ts                      # last 7 days
bun --no-env-file scripts/report-transcript-usage.ts --days 1 --summary   # totals only
bun --no-env-file scripts/report-transcript-usage.ts --since 2026-12-21T23:57:00-05:00 --bucket 60
bun --no-env-file scripts/report-transcript-usage.ts --since 2026-12-20T00:00:00Z --until 2026-12-21T00:00:00Z
```

The range includes its start and excludes its end. `--until` sets the end (default: now). `--days`
counts back from that end, so `--until` with `--days 1` is the day before it; the default is 7
days. `--since` sets the start and overrides `--days`.

The range selects messages by their earliest line; it does not limit which lines supply their
counts. A message still being written when the range ends can gain tokens later, so a rerun with the
same `--since` and `--until` gives the same totals only while the transcript contents are unchanged.

Code, under `packages/domain/src/capacity/`: `transcript-usage.ts` (pure: parse, count once,
bucket, weigh), `transcript-usage-files.ts` (finds and streams the files) and
`transcript-usage-prices.ts` (the price table, with its source and the date it was read).

It reads every project folder under the Claude projects directory (`$CLAUDE_CONFIG_DIR/projects`
when set, otherwise `~/.claude/projects`), including workers started by a workflow. Files last
modified before the range are skipped. The output is one JSON document with totals first, and it
holds no message text, prompt, worker description, path, project name or account data.

### How messages are counted

- A message is identified by its id and counted once across repeated lines and across files. A
  resumed or copied chat repeats old messages; the main chat, then the older file, owns them.
- Lines for one message can differ while the reply streams, so each token class takes its largest
  value. Some lines report zeros at the top and the real counts under `iterations`; both are read.
- A message belongs to the range and the time bucket of its earliest line in any file, including a
  line written before any usage was known.
- A record appears for every chat or worker with any activity in the range, or that owns a message
  counted in it, so the records add up to the totals. One with no usage there has zero tokens, and takes its model from the worker's metadata file if there is one.
- A record's `start` and `lastActivity` cover its whole file; its tokens cover the range only.
- Every timestamped line except `attachment` lines counts as activity, for `start`, `lastActivity`
  and presence in a range, because an attachment can be copied from a parent chat with its old time.
- Every line is checked to be a JSON record. Lines that are not are counted under
  `scan.unreadableLines`.

`looksFinished` is a guess: the harness marked the worker finished, or the last reply ended its
turn and nothing followed. A file whose last line is cut off or damaged is never reported as
finished.

### Names

A model is shown only when it is in the price table. An agent type is shown only when it is built
into the harness or defined in this repository's `.claude/agents/`. Every other name is replaced by
`other-1`, `other-2` and so on, the same label for the same name within one run. Models and agent
types are numbered separately.

### The weighted total is an assumption

Token classes and models are weighed by their published list prices, expressed in units of one
Sonnet 5.6 input token. It is **not** a cost in allowance points; the
[cost report](#cost-in-points-from-stored-readings) measures that. A model that the table does not
list is left unweighted, and its label is listed under `weighting.unlistedModels`.

### Not handled

- The one-hour and five-minute cache writes are priced separately in the weighted total but
  reported as one `cacheWrite` count.
- The US-only inference surcharge is ignored.
- A worker's metadata file often names a model tier such as `sonnet`, not a model id. It is not
  in the price table, so a record with no usage shows an `other-<n>` label for it.
- Codex transcripts are not read.

## Cost in points from stored readings

Reports how many points of a weekly allowance one million weighted tokens cost. It compares the
stored readings of the signed-in Claude account with the tokens in this machine's transcripts, so
it works while many chats run at once and needs no launch wrapper. It only reads, asks no provider
and stores nothing. `capacity recommend` does not use the result.

```
bun --no-env-file scripts/report-claude-cost.ts                      # last 7 days
bun --no-env-file scripts/report-claude-cost.ts --days 14 --summary  # without the single windows
bun --no-env-file scripts/report-claude-cost.ts --since 2026-12-20T00:00:00-05:00 \
  --until 2026-12-22T00:00:00-05:00 --boost 2026-12-21T19:00Z/2027-01-04T00:00Z
```

The range includes its start and excludes its end. The run stops with a message when no Claude
account is signed in, or when that account has no stored weekly readings in the range.

Code, under `packages/domain/src/capacity/`: `claude-cost.ts` (pure: windows, figure and
comparisons), `claude-cost-figure.ts` (the exported result) and `recent-history.ts` (the bounded
read-only query).

### Method

1. **Windows.** The readings of one allowance are walked in time order. A window closes at the
   first reading at least one point above its start, and the next one begins there.
2. **Tokens.** Each window gets the weighted tokens of every local main chat and worker between its
   two readings, each message counted once. The shared week counts all models, the Fable week only
   Fable.
3. **Figure.** All points of the usable windows divided by all their weighted tokens. The range is
   the lower and upper quartile of the window ratios.
4. **Rounding.** Stored readings keep one decimal, so a window can be off by 0.1 points. The low
   end subtracts that from every window and the high end adds it.

A window is left out, and listed with its reason, in these cases:

| Reason            | Meaning                                                                      |
| ----------------- | ---------------------------------------------------------------------------- |
| `renewal`         | the weekly renewal passed, or the renewal time moved by more than a minute   |
| `meter-fell`      | the meter went down without a renewal, as after a used reset                 |
| `boost-boundary`  | a boost began or ended between two readings                                  |
| `gap`             | two readings are more than 30 minutes apart                                  |
| `meter-full`      | the meter reached 100, so its true rise is unknown                           |
| `unpriced-tokens` | a model or speed without a list price was used                               |
| `no-local-tokens` | the meter rose, but no transcript on this machine holds tokens for that time |
| `under-one-point` | the readings ended before the meter had risen a point                        |

`onePointRises` counts how often the meter rose by a point before any window is left out, so it
shows how much evidence the exclusions cost.

### How much evidence is enough

Fewer than 5 usable windows give no figure (`too-few-windows`, or `no-readings` when there is
nothing at all). Fewer than 20 give a provisional one. The report says how many are missing.

### Boosts

A boost changes what a point is worth, so the time before, during and after it are separate periods
with their own figures. Boosts come from the recorded promotions of the account
(`capacity promotion`), including announced ones that were never confirmed.
`--boost <from>/<to>` is used only when none is recorded. The boost of December 2026 is
`2026-12-21T19:00Z/2027-01-04T00:00Z`, and that time needs its own figure. If the recorded
promotions cannot be read and the flag is missing, the run stops.

### Worked example

These numbers are invented. The meter rises by exactly one point in each of eight windows, and each
window holds 500,000 weighted tokens. The figure is 8 / 4 = 2 points per million. The low end is
(1 - 0.1) / 0.5 = 1.8 and the high end (1 + 0.1) / 0.5 = 2.2. With eight windows it is provisional
and 12 more are needed. The same case runs as a test:

```
bun test --preload ./tests/setup.ts packages/domain/src/capacity/claude-cost.test.ts \
  -t "the range is the quartiles"
```

### Reading the result

- **Use from elsewhere pushes the figure up.** claude.ai, a phone or another computer moves the same
  meter and leaves no local tokens. `unexplainedShare` is the part of the rise above what the local
  tokens cost at the low end.
- **Another account on this machine pushes the figure down.** Only the signed-in account's meter is
  read, but every local transcript is counted, and this is not checked: transcripts name no
  account. The truth is near the low end only if all use on this machine in the range drew on the
  signed-in account, not on another one or on an API key.
- **Unreadable transcripts and damaged lines push the figure up.** Their tokens are missing. The
  report then carries a warning first among its notes and beside each figure. A file's half-written
  last line is not counted as damage.
- **The overall figure can lie outside its range** when one window holds far more tokens than the
  others.
- **`flatPointsPerHour`** measures the same windows by the clock, for comparison only. When many
  chats run steadily, tokens and hours rise together, so a similar spread does not show that tokens
  are the wrong measure.
- **`listPriceCheck`** compares the windows with a lower and a higher share of cached tokens, and of
  the most used model. Cached reads are about 96% of tokens in the shared week and hardly vary, so
  a wrong weight for them cannot be seen this way.

### Not handled

- Only transcripts under the Claude projects directory of this machine are counted. When old
  transcripts have been deleted, their time shows a rise without tokens.
- A figure describes its own period. It is not a forecast and is not checked against later windows.
- Points per worker, by agent type or model, are not estimated.
- A change of plan inside the range is not detected.
- A message counts at the time of its first line, so a long reply can fall one window early.
- Mythos tokens are not counted toward the Fable week. Whether they draw on it is not known.
