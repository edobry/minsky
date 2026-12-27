# `observability reviewer-cost`

Reports reviewer attempts, token coverage and recorded dollar estimates from `review_timing`.
The command uses the daemon's existing database connection. You do not need a database URL.

```bash
minsky observability reviewer-cost [--since <iso>] [--until <iso>] [--json]
```

## Flags

| Flag            | Meaning                                                        |
| --------------- | -------------------------------------------------------------- |
| `--since <iso>` | Include rows created at or after this timestamp.               |
| `--until <iso>` | Include rows created before this timestamp.                    |
| `--json`        | Return the structured report, including counts for each group. |

Omit either bound to leave that end of the window open.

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
  report. Historical cache omissions can inflate estimates because the calculation treated
  unknown cache usage as zero. Avoid comparing a flagged window with a clean one.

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
These amounts cannot establish what was billed or which plan was used.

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
