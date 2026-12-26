# Task sizing

Use the estimates to compare planned implementation work and decide where to inspect a task
more closely. A broad change, expensive first attempt and difficult design decision can occur
independently. The worker reports them separately. It never changes eligibility, dispatch,
model choice, order, quota or task status.

## Read a forecast

For a single task, supply its qualified ID in `TASK_ID`. The compact form omits task prose and
the legacy estimation prompt. Without `--sizing-only`, `tasks estimate` retains its existing
prompt, context and suggested prompt model. That suggestion does not come from this scorer.

```sh
minsky tasks estimate "$TASK_ID" --sizing-only --json
minsky tasks list --status READY --show-sizing --json
```

The same MCP commands are `tasks_estimate` with `taskId` and `sizingOnly: true`, and
`tasks_list` with `status: "READY"` and `showSizing: true`. A list carries `sizing` on
each returned task and one `sizingReference` for the whole response. The ordinary list
performs no additional reads. Filter for implementation tasks to reduce irrelevant results.

```sh
minsky tasks list --status READY --kind implementation --show-sizing --json |
  jq '.tasks[] | {id, state: .sizing.state, reason: .sizing.reason,
    scope: .sizing.breadth.size, demand: .sizing.workload.size,
    signals: .sizing.complexity.signals}'
```

1. Require `state == "estimated"`. Keep an abstention unknown. Reasons include unsupported
   source or kind, work already started, missing scope or verification, oversized input,
   a stale transition, missing record, unavailable storage and the batch cap.
2. Read `complexity` for checks, acceptance criteria, paths, dependency count, parent status
   and named concerns such as rollout, permissions or compatibility. These are textual clues.
   They can miss synonyms or match a negation. They do not score competence or safety.
3. Read each forecast's `size`, `estimate`, `low`, `high`, `support` and
   `outsideTrainingRange`. Confidence is low. A value outside a training feature's range
   makes extrapolation especially uncertain. `aboveTrainingUpperThird` marks the upper third
   of **fitted estimates**. It is a broader review signal than a large realized workload.
4. Once a worker is under consideration, inspect `sizingReference.byWorker[model]` for
   observed p10, p50, p80, p90, count and large count on that model's historical assignments.
   Use no default for an unknown model. Comparing those medians cannot tell whether a
   different model would have succeeded on the same work.

| Forecast   | Observed target                                       |      Small |              Medium |      Large |
| ---------- | ----------------------------------------------------- | ---------: | ------------------: | ---------: |
| `breadth`  | Files in the opening PR                               |        1–6 |                7–13 |        14+ |
| `workload` | First Claude implementer's price-weighted token usage | ≤1,376,191 | 1,376,192–3,408,378 | ≥3,408,379 |

The usage unit is one Sonnet 5.6 input token at the reference list rates. The recount uses
the [transcript accounting](../packages/domain/src/capacity/transcript-usage.ts) and
[price table](../packages/domain/src/capacity/transcript-usage-prices.ts) dated 2026-12-22.
It counts cache reads, writes, ordinary input and output at their relative rates. It excludes
later workers, supervisor effort and downstream rework. It cannot predict subscription
points, charges, wall time, delivered value, success or Codex consumption. For actual
capacity decisions, use [measured allowance history](conductor-demand.md) for the same
provider, model and accounting period. Keep the definition of size consistent across records.

## What runs automatically

The shared status command emits a best-effort `task.status_changed` event after a real change.
On entry to READY, the in-process worker reads the task and adds `payload.sizing` to that same
event before insertion. There is no second write, scheduled process, network inference or
per-task model invocation. No-op transitions do not take a snapshot. A missing event cannot be
reconstructed from a later read. Direct backend operations that bypass status events, including
auto-created workspaces that skip planning, have no automatic snapshot.

Use `events_list` with `eventType: "task.status_changed"` and `relatedTaskId` to find the
original forecast. Compare its version and normalized input fingerprint with a fresh read
before comparing outcomes. For evaluation, select the first eligible READY event before the
first launch. Do not backfill earlier tasks with current text. The event records neither
spec text nor a token vocabulary. A read failure records an abstention if the event store is
still writable. Reads never persist estimates.

The worker accepts Minsky implementation tasks in TODO, PLANNING or READY. Recorded implementer
launches and previous transitions into execution, review or completion exclude restarted work.
Absent history cannot establish that work never started. The parser reads title, Summary,
Scope, Success Criteria and Acceptance Tests or equivalent verification headings. Nested
headings such as In scope and Integration inherit their parent field. Excluded work,
reviews, implementation notes and their nested sections stay out. Fenced examples and
empty headings supply no evidence. Rewriting a planning field can change a fresh estimate.

One indexed query loads eligible inputs by returned ID, including parent and dependency
edges. It inspects up to the normal list cap of 500 distinct Minsky IDs per call. Additional
rows stay in place with a batch-limit reason. The title limit is 256 characters. A document
larger than the 32,768-character prefix needs an explicit end of plan within the prefix.

## Calibration and checks

Version `minsky-2026-12-24-v2` uses separate log-linear ridge fits to 13 numeric features.
The fit uses log-transformed counts, training centering and scaling, clipping at three
standard deviations and a unit ridge penalty. Prediction is on the original scale. Size
boundaries are thirds of the training outcomes. The range applies the 10th and 90th
percentiles of observed-to-predicted ratios when each training family is left out in turn.
A family groups a parent and its direct children where the original link is available.
Ranges describe historical error and have no guaranteed coverage.

The retrospective used original creation inputs matched by unique title and the first 100
spec characters. Current READY specs can have more planning detail. The first opening
webhook on an implementation task branch supplied file counts. Of 959 linked tasks from
the December 16–25 UTC window, 563 had matching inputs and dates. The worker sample
covered 215 of 318 first starts on December 22–24, including 215 of the 280 with the
required worker and completion records. Missing matches and work without PRs can bias
both results. These are single-project exploratory checks.

| Target and UTC window  | Earlier fits | Later cases | Correct band vs single median | Large caught | False alarms | In range | Mean absolute error vs median |
| ---------------------- | -----------: | ----------: | ----------------------------: | -----------: | -----------: | -------: | ----------------------------: |
| Files, Dec 24–25       |          423 |          91 |                      42 vs 27 |        10/23 |           11 |       73 |                  7.02 vs 6.80 |
| Files, Dec 23          |          326 |          67 |                      31 vs 21 |        10/32 |            6 |       56 |                  7.88 vs 8.25 |
| Weighted units, Dec 24 |          144 |          71 |                      26 vs 19 |        11/28 |            3 |       51 |                3.57M vs 3.86M |
| Weighted units, Dec 23 |           83 |          59 |                      18 vs 18 |         2/20 |            1 |       46 |                2.39M vs 2.33M |

On Dec 24, a broader upper-third screen caught 17 of 28 large runs with 13 false alarms.
The earlier private text model caught 12 with one false alarm and 3.38M error. A simple
interface-or-access and verification-length grouping caught nine with 12 false alarms
and 3.89M error. The numeric worker keeps private vocabulary out of the release at a
measurable accuracy cost. When the assigned worker was already known, its historical median
caught 24 with four false alarms and 2.34M error. Model mix shifted between days.
These comparisons do not establish a routing rule. On the later file sample, always
guessing the most common observed class would have scored 41 of 91.

Excluding training families shared with the later test set removed 29 breadth and 14 workload
cases. Refit errors were 7.18 files and 3.61M units. The latter refit changed the large
threshold, so compare raw errors across these splits. Use prospective snapshots and
independent completion, rework and review evidence before changing dispatch policy.

## Check on a different task mix

A second source supplied 84 of the 89 Dec 25 UTC implementation tasks created that day
with an opening PR by midnight. Use the last full task spec and title returned to the
workspace creator before the first recorded implementer launch, execution transition or
PR opening, whichever came first. Of those reads, 83 preceded or coincided with READY.
This check can overlap the two Dec 25 cases in the table. Do not pool the samples.

The replay held the published fit fixed and treated parent and dependency links as absent because
the earlier responses did not include the graph. Mean absolute error was 3.40 files
against 5.14 for the historical median of nine. With the graph at replay time it was 3.37. The task
mix changed sharply. The model assigned the right band to 51 tasks, while simply guessing
small would have scored 69 correctly. Both actual large changes were scored small. On 3,030
pairs with different file counts the model ranked 57% correctly, giving a tie half
credit. Title length alone ranked 47.0% correctly. Pairs share tasks.

This is a check on scope only. All 138 first implementer records for Dec 25 were still
pending without usage measurements at the check. A workspace creator does not identify
the worker or its consumption. Exclude unmetered work from the usage comparison and show
the missing count alongside it.

## How a workflow can use the results

- Show the two ranges and named concerns at planning time. A small change touching
  permissions or a data migration still warrants the relevant checks. Never downgrade
  a model or drop checks solely because a task scores small.
- Before allocating capacity, check actual allowance data for the proposed worker. Keep
  the current plan if the score is missing or the worker has no comparable history.
- To assess a routing change later, compare similar work under both choices. Keep failed
  launches and retries in the cost. Track verified completion, review findings and later
  fixes separately from consumption. Predicting PR size cannot establish which worker
  would have completed the same task correctly.

## Replay locally

Run from the checkout with a private JSON array of one observation per task. Each row has
`day` (creation for files, first launch for usage), `closed` (opening or finish), numeric
`family`, positive `units` and `features` copied from the pre-work `complexity` object.
Dates are UTC calendar dates. For usage include the exact recorded `model` and optionally
a prior pre-assignment forecast in `previous`. For breadth omit the model and supply a
positive integer file count. Keep raw observations outside the repository.

```sh
bun scripts/evaluate-task-sizing.ts "$USAGE_CASES" 2026-12-24
bun scripts/evaluate-task-sizing.ts "$USAGE_CASES" 2026-12-23
bun scripts/evaluate-task-sizing.ts "$FILE_CASES" 2026-12-24 --files --until=2026-12-26
bun scripts/evaluate-task-sizing.ts "$FILE_CASES" 2026-12-23 --files --until=2026-12-24
```

Only outcomes closed before the split train the model. The default test uses starts on
the specified day. With `--until`, test starts on or after the split with outcomes before
the exclusive end. Compare `learned` across all `tested` cases with `overall` (median).
For a comparison with an earlier pilot use `learnedOnPrevious` and `previous`. Both use
the same `previousCoverage` paired cases and are null if there are none. This subset
does not change the fit or thresholds. Adding `--exclude-families` removes training
relatives of every test case before fitting. Supplied historical predictions remain
fixed, so that sensitivity check does not retrain the old pilot.
The evaluator requires all three historical comparison groups. It prints aggregate
coefficients and metrics without updating the running worker. Publish reviewed model,
thresholds, counts, worker summaries and a new version together in
[the calibration module](../packages/domain/src/tasks/task-sizing-calibration.ts).
