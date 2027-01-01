# `observability reviewer-cost`

Reports reviewer attempts, token coverage and recorded dollar estimates from `review_timing`.
The command uses the daemon's existing database connection. You do not need a database URL.
It does not look up bills, read subscription meters or reprice past work.

```bash
minsky observability reviewer-cost [--since <iso>] [--until <iso>] [--json]
```

## Flags

| Flag            | Meaning                                                        |
| --------------- | -------------------------------------------------------------- |
| `--since <iso>` | Include rows created at or after this timestamp.               |
| `--until <iso>` | Include rows created before this timestamp.                    |
| `--json`        | Return the structured report, including counts for each group. |

Omit either bound to leave that end of the window open. For a repeatable comparison, use fixed
bounds on a period that has finished recording. The command reads several aggregates. A review
can arrive between reads in a live window. Each token subtotal and its count come from the
same query, but the report as a whole can span distinct database snapshots.

## Which rows count

Start with `tokenCoverage.attempts`. Each row with `iteration_index >= 1` counts once, even when
a later attempt succeeds on the same PR. `completeAttempts` counts rows with both `input_tokens`
and `output_tokens`. `incompleteAttempts` counts rows missing either or both. A recorded zero
counts as present.

The cost report uses a different denominator. `totals.calls` counts attempts with recorded input,
including those with missing output. This population also determines the distinct PRs, active
days, round split and cap statistics.

- `excluded.indexZeroRows` counts skips before the model call. These rows contribute to neither
  attempts nor calls.
- `excluded.nullTokenRows` counts attempts missing input. These attempts contribute to
  `incompleteAttempts` but fall outside `calls`.
- `excluded.nullCachedRows` counts calls missing the cached token count. These calls stay in the
  call and cost populations. Their cache usage remains unknown. Historical omissions can also
  affect stored estimates. Check coverage when comparing two windows.

## Reading the token totals

`usage.inputTokens` and `usage.outputTokens` sum the available readings separately. Check
`inputAttempts` and `outputAttempts` against `tokenCoverage.attempts`. Output can be present
even when input is missing. Each sum is null when its count is zero. A recorded zero counts.
Output already includes any reasoning tokens reported in that count.

A valid pair has recorded input and a cache read count between zero and the input count,
inclusive. `cacheCoverage.validPairs`, `missingPairs` and `invalidPairs` add up to
`totals.calls`. A missing reading has no cache count. A negative count or a count above
the input is invalid.

- `cacheHitRatio` averages each valid call's cache reads divided by its input. Each call
  carries equal weight. Only positive inputs have a fraction. `cacheCoverage.ratioCalls`
  gives the denominator. With 15 of 20 tokens cached, one unknown reading and 30 of 40
  cached, the average is 75% across two calls. The median input left after cache reads is 7.5.
- `usage.cacheReadTokens` and `usage.otherInputTokens` use all valid pairs, including a
  recorded zero input with zero cache reads. These subtotals cover only the paired inputs.
  Their sum can be smaller than `usage.inputTokens`.
- `rounds.r1.cachePairs` and `rounds.rGe2.cachePairs` give the counts behind
  `medianUncachedInputTokens`, the median of input minus cache reads. A median or ratio
  with no eligible records is null.
- Other input can include cache writes. The Claude adapter folds cache creation into the
  input count. The timing table has no separate write count, so `usage.cacheWriteTokens`
  stays null.

## Reading the estimates

Check `callsWithCost` and `callsWithoutCost` alongside `calls` in `totals`, `rounds.r1`,
`rounds.rGe2`, `atRoundCap` and each `perDay` row. The two counts add up to `calls` in that group.
A recorded cost of zero counts toward `callsWithCost`. A null cost counts toward `callsWithoutCost`.

| `costCoverage` | What the amount means                                                         |
| -------------- | ----------------------------------------------------------------------------- |
| `no-calls`     | No attempt in this group has a recorded input count.                          |
| `none`         | The group has calls, but none has a recorded estimate.                        |
| `partial`      | The amount is the subtotal of recorded estimates. Other costs remain unknown. |
| `complete`     | Every call in the group has a recorded estimate.                              |

For example, if three calls have estimates of $1.25, $0 and unknown, the recorded subtotal is
$1.25 across two of three calls. The round means and medians also use only recorded estimates.
Use `recordedEstimateUsd` in each group. It is null without estimates, zero for a measured
zero, and otherwise the sum of the recorded amounts.

### Where the dollar values come from

When the Reviewer can calculate an estimate, it stores the amount in `review_timing.cost_usd`
using the model rates and token counts available when it writes the timing row. The field can
be null for subscription runs or when a rate or required token count is missing. A null value
alone cannot tell you how the run was funded.

This CLI sums only stored estimates. Cockpit’s Reviewer history can also estimate a missing
amount from saved token counts and API list prices. That can give Cockpit a higher total for
the same reviews. Neither total establishes what you paid.

The date and model alone cannot identify the exact rate table used at review time.
The CLI shows up to six decimal places and labels positive averages below one millionth of a
dollar as `<$0.000001`.

`estimateEvidence.source` names the stored field. `byDayProviderModel` lists each day, provider
and model with a recorded estimate, including recorded zeros. Each entry counts both covered
and uncovered calls within that group. Unknown providers and models remain null. Groups
without any estimates still count in `perDay` and in the active-day denominator.

`estimateEvidence.rateTableVersion`, `funding`, `subscriptionUsage` and `actualSpendUsd` remain
null. Establishing those values requires separate evidence such as a versioned rate table,
an attested funding source, a matching plan meter or reconciled billing records.

### Compatibility

For compatibility, `totalCostUsd` and `perDay[].costUsd` stay numeric and return zero when the
group has no estimates. In that case the text shows an unavailable amount. Check coverage before
interpreting a numeric zero, a daily rate or a cost share.

- `totals.costPerActiveDay` divides the recorded amount by days with at least one input count,
  including days with no estimates. It is null when there are no active days.
- `rounds.r1` covers first reviews and `rounds.rGe2` covers re-reviews. The separate
  `atRoundCap` group counts calls whose latency array has **at least** `capValue` rounds
  (currently 10). A chunked review can record more than 10 rounds.
- `atRoundCap.shareOfCalls` uses all calls as its denominator. `shareOfCost` divides the recorded
  cap amount by the window's recorded amount when the latter is positive. With no estimates at
  the cap, that share can be zero in JSON even though the cost is unknown.

## When a review is missing

Zero attempts means the window contains no matching attempt records. Check the skip count, then
compare reviewer events and logs for the same interval. Missing token counts leave usage unknown.
Neither missing counts nor an empty report identifies a failure or proves the reviewer was idle.
