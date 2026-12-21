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

Ledger token usage (`dispatch-ledger.ts`) is not a point outcome and is never
converted: no tokens-per-point ratio is assumed. Today nothing in the repository
records quota-point outcomes, so rows must be supplied explicitly.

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

All instants are Unix epoch milliseconds. Every section is optional; an absent file is a cold
start.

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

Plan evidence exists only for rows sampled after plan recording began, and the Claude source
does not always report a plan, so the plan can legitimately be unknown. Isolation is the
caller's attestation and is not checkable here. Binding needs the account to be enrolled in
`capacity_accounts`.

## Capturing worker intervals (opt-in)

The proposal command needs completed work intervals. Rather than writing them by hand,
wrap the worker you were going to run anyway. Code:
`packages/domain/src/capacity/worker-intervals.ts` (pure log, attribution, join),
`worker-interval-recorder.ts` (opt-in edge), `sqlite-worker-interval-store.ts`.

```bash
MINSKY_WORKER_INTERVALS=1 bun scripts/run-worker-interval.ts \
  --provider anthropic --model claude-opus --kind implementation --size m \
  [--decision-id <opaque>] [--exclusive] [--probe-account] -- claude -p < prompt.txt
```

Everything after `--` runs exactly as given: arguments, working directory, environment and
stdin/stdout/stderr are the worker's, and its exit code is returned (127 if it cannot be
started; a signal ends as 128 plus its number). The wrapper chooses no model and stores no
command, argument, prompt or path. Without `MINSKY_WORKER_INTERVALS=1`, or with missing or
invalid labels, the worker still runs and nothing is recorded.

Events live in `~/.local/state/minsky/conductor/worker-intervals.sqlite` (owner-only), a file
and table separate from the decision telemetry in `dispatch-ledger.sqlite`. They are joined
only by the optional opaque `--decision-id`.

### What is recorded

| Event          | Meaning                                                                                       |
| -------------- | --------------------------------------------------------------------------------------------- |
| `started`      | the process was spawned; carries labels, the attestation flag and an account fingerprint      |
| `spawn-failed` | the spawn itself failed: no worker ran, nothing is attributed                                 |
| `finished`     | the process ended: `exited-zero`, `exited-nonzero` or `signaled`, plus an account fingerprint |

A `started` with no `finished` (the wrapper was killed) is **incomplete**: its end is unknown.
Replaying an event is a no-op; a different event under the same id is refused.

### Account checks and attribution uncertainty

`--probe-account` runs the same local collection as `capacity assess` at launch and at
completion and stores a keyed fingerprint of the verified account (never the account id). It
is off by default so existing consent is not widened; without it the interval is
`unverified` and never eligible. Only the Claude client can be verified this way.
`--exclusive` is the caller's attestation that nothing else drew on the account meanwhile.

An interval is passed to the estimator as exclusive only when all hold: attested at launch,
exited zero, the same verified account at both ends, and the account matches the one being
assessed. Everything else is passed WITHOUT the attestation, so it is never eligible but still
counts as possible overlap for its neighbours. A run on a different verified account is left
out; an account switch inside a run is not. An incomplete interval is treated as running until
the assessment time, so it contaminates every later bracket of its provider. Ledger silence is
never exclusivity: interactive work, other machines and unwrapped launches are invisible, and
`exclusivityInferredFromSilence` is always `false`. A wall-clock interval is not a measured
draw, so every joined view says `attribution: "unverified"`.

### Reading it back

- `scripts/propose-capacity-demand.ts` loads recorded intervals for its provider on its own;
  `--input` is no longer needed for them, and an absent file is a cold start. The report adds
  `workerIntervals` (coverage and counts) and `holdout`.
- `holdout` is the chronological split: coverage (abstentions count against it), range hit
  rate and the paired error of the estimate against the kind-and-size-blind baseline, or
  `insufficient-data`.
- `bun scripts/report-worker-intervals.ts [--decision-id <id>]` is read-only. `coverage` gives
  counts, first launch to last completion and the wall-clock time covered. The decision join
  is `intervalsForDecision(records, decisionId)` over `readWorkerIntervals()`.

### Limits

One incomplete launch contaminates later intervals of its provider until the evidence window
passes it; there is no manual resolution yet. The spawn is recorded after it happens, so a
wrapper killed in between leaves an unrecorded run. Support counts runs, not independent
workloads. The estimate is only as good as the attestation.

```
bun test --preload ./tests/setup.ts packages/domain/src/capacity/worker-intervals.test.ts
```
