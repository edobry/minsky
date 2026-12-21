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
