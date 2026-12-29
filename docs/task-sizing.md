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

## Compare forecasts with outcomes

Every `tasks list --show-sizing --json` includes a `sizingFeedback` summary for the
project, even when the list shows just one READY task. Ordinary lists skip the extra work.
Read the same comparison with breakdowns or individual cases using the following commands.

```sh
minsky tasks sizing-feedback --json
minsky tasks sizing-feedback --details --json |
  jq '.cases[] | {taskId, excluded, forecast, outcome, usage}'
```

In MCP, use `tasks_sizing-feedback` with `details: true` for the cases. A single project
must resolve through the workspace, repo or current directory. A missing database or an
unresolved project returns `state: "unavailable"` and a reason.

The comparison runs on read. There is no separate job to start. Later reviews, additional
workers and closing events affect the next read. The fit stays fixed. The report keeps
the **first recorded READY snapshot** per task, including abstentions. It selects the
latest 500 such tasks, before exclusions, and flags a truncated population. The reader
deduplicates deliveries and considers the first observed opening. Per task it checks
up to 64 records of each kind (workspaces, launches, PR events, reviews and findings).
Before checking branches, the reader uses the receipt time index to select at most
16,384 recent webhook envelopes across the server. This covered 16,047 receipts in
a five-day sample. All ties at the first omitted time are excluded. An overflow in
an evidence series or a task window reaching that cutoff excludes the affected
task from scoring and increments `coverage.incomplete`. An earlier
implementation, PR or execution transition disqualifies a late snapshot. A closing or
revision event can prove prior work even when the opening delivery is missing. Webhook
history starts at the earliest snapshot or workspace in the sample, whichever came first.
An older PR created outside Minsky can escape detection if it left no later evidence.
A missing READY event leaves a task outside the population. If the plan changes after READY,
the original prediction still faces the eventual outcome. A miss can reflect scope drift.

### What counts as evidence

- `summary.coverage` shows who is missing. Review and usage coverage differ. An unmeasured
  task can still inform opening file error. An unreviewed task cannot earn an approval.
  Check `issues` before using any count. Worker logs are local to the machine running the
  CLI or private stdio server. A shared HTTP server, including a shim backed by one,
  reports `local-usage-unavailable` and still computes database outcomes. Removing logs
  reduces coverage on subsequent reads.
- `summary.breadth` scores the opening file count from the first same-repository,
  task-branch PR. `summary.workload` scores the first measured Claude implementer in the
  original unit. Both compare the same cases with their training median (9 files and
  1,819,312 weighted units). `mae` is the mean absolute miss. `inRange` counts observations
  inside the published range. Compare `exact` with both `baselineExact` and
  `alwaysSmallExact`, and check `missedLarge` against `large`. A change in the mix of
  work can make always predicting small hard to beat.
- `byBand` groups outcomes by forecast workload. `byWorker` splits those groups by
  harness and observed first model. `byModel` tests whether higher workload forecasts
  put bigger token users first _within_ one harness and model. `concordance` gives a
  tied prediction half credit, skips equal actuals and is null without comparable pairs.
  Pairs share tasks. A rank of 0.5 is the expectation for guessing.
- `outcomes` reports approval or a change request on the opening commit only. A revised
  PR has a different head in a synchronize delivery or a review. An additional reviewed
  head after requested changes is stronger evidence of rework. One revision can contain
  several fixes, a rebase or a scope change. Blocking dispositions come from the
  [reviewer's classifier](../services/reviewer/src/resolution-classifier.ts).
  `fileChanged` counts findings whose cited file changed before approval.
  `fileUnchanged` counts those resolved without such an edit. Open and inconclusive
  findings stay in `otherOrUnknown`. Neither a changed file nor a merge establishes
  that a defect existed or that the product met the user's goal.

### Who used the tokens

Claude readings need a matching parent and worker, a confirmed end and a readable
transcript. When a launch has no task ID, the reader can recover the assignment from
Minsky's workspace and spawn records. It checks the native agent file, parent tool ID,
assignment, a write to that workspace and handback. A read or arbitrary shell command cannot qualify a child on its own. The result carries `spawn`
attribution. A conflicting named task prevents this recovery. The reader deduplicates streaming message snapshots within
the invocation window and applies the original reference rates. A missing first attempt
cannot be replaced with a later successful one.

Codex attribution is an inference. An implementer child must belong to the workspace
creator and reference the workspace and task in its own tool inputs. A matching task
title, a prompt or a conversation that created several workspaces is insufficient.
A generic Codex worker also needs a matching pending implementation launch and
an implementation action. These cases carry `dispatch-workspace` attribution.
If two children claim one launch across active and archived files, the inferred
assignments stay ambiguous. A second turn makes a finished worker `resumed` and
excludes its combined total from first-attempt measurements.
Identical copies of a child count once. If copies disagree or one cannot be read,
the reader withholds that child's total and individual responses. It keeps the
earliest observed start for the task so a retry cannot replace a disputed attempt.
The [usage reader](../packages/domain/src/tasks/task-sizing-usage.ts) checks the owning
thread, distinct response IDs, a finished turn, one model and agreement with the cumulative
token counter. This avoids [recounting inherited history](https://github.com/ccusage/ccusage/issues/897).
If other tasks appear in the inputs, a completed Minsky write must identify the
single matching workspace in the child's native execution records. A conflicting
workspace operation, including a literal write outside the cohort with no completion
event, rules out a whole-worker count. An unrelated task cited in a spec can still appear. Unrecorded side work
can escape the check.
Keep this evidence apart from a direct Claude invocation. Work done directly in a
supervisor chat can have a PR and remain unmetered.

`usage.observedTokens` adds measured workers from the same harness. Cached reads are
already included. `observedWeighted` is available for priced Claude readings. Compare
`measuredWorkers`, `observedWorkers` and `dispatches`. These are observed subtotals.
A worker can make several attempts in one conversation. Supervisors, other machines,
direct launches and downstream repairs may be missing. Raw tokens do not measure
subscription points or equivalent work across providers. The reader caps a worker file
at 32 MiB and checks at most 500 recent Codex rollout headers (32 KiB each).

### When to use the score for model selection

The report always leaves `routing.ready` false. More observations can validate the
forecasts. They cannot show what would have happened under a different assignment.
[Policy evaluation with partial observations](https://arxiv.org/abs/1103.4601) explains
why prior choices matter. The following evidence would justify a separate routing decision.

1. On later tasks held out by time and task family, beat simple baselines, especially on
   costly misses. Check matched coverage, prediction ranges and rankings within each
   candidate model. Investigate missing outcomes and drift before trusting a gain.
2. Record what was eligible, recommended, selected and actually run. Compare current
   selection with escalation against forecast-guided selection on comparable low-risk
   work. Hold permissions, checks, task family and budget constant. Randomize within
   eligible groups in an approved trial. Keep failures and crossovers in their assigned arm.
3. Decide up front the minimum capacity saving and maximum acceptable loss in verified
   completion, review quality, later fixes and turnaround. Size the trial from those
   tolerances and observed variation. Charge every attempt, including retries, per
   accepted result. Use a common capacity unit or compare within one subscription.
   Require uncertainty intervals to clear both savings and quality limits on fresh
   work. Keep the current choice where the evidence is sparse or the downside is high.

## Follow an implementation task from creation through merge

```sh
minsky tasks sizing-feedback --history --json
minsky tasks sizing-feedback --history --since 2026-12-23 --until 2026-12-24 --details --json
```

Use the same options in MCP as `history`, `since`, `until` and `details`. The date window
selects **creation** dates in UTC, inclusive at the start and exclusive at the end.
Evidence can arrive later. The read includes evidence observed through
`summary.window.measuredAt` (Unix milliseconds). The dates do not recreate the state of
the database at an earlier time. Ordinary feedback selects recorded forecasts instead,
so the two populations can differ.

- `byCreationDay` includes implementation tasks even when planning, assignment, READY,
  a forecast, a PR or a merge is missing. A receipt from a worker must identify that
  same task. A mixed task can appear under both providers. Local observed token totals
  are subtotals. Keep the denominators and the number without usage beside them.
- `byForecast` uses the first recorded prediction date and version on tasks in this
  creation window. `byVersion` pools the matching rows across those dates. The live
  score does not read today's task description to fill in a historical prediction.
  `primary` and `median` compare the same observed targets. `screen` counts the
  predictions in the upper third of fitted training values. It can miss fewer large
  tasks while producing more false alarms.
- New READY events store the reference medians, size thresholds and model-specific
  distributions as `sizingComparison` alongside the unchanged forecast. The alternate
  prediction uses the earlier median for the **observed** first Claude model.
  `workload.paired` requires both this frozen alternative and measured usage. Its
  `byModel` split shows where the alternative lost. The original v2 medians and
  thresholds stay pinned for records without that field. These records cannot earn
  retrospective challenger credit. In each detail row, `reference` contains the
  median points, training cutoff and size limits used to score that forecast.
  Unknown versions without compatible references stay visible as incompatible.
- With `--details`, each case starts at project task creation. `requested` is unknown
  because a reliably linked earlier user request is unavailable. Timestamps are Unix
  milliseconds. `firstWork` is the explicit IN-PROGRESS event, if present.
  `workEvidence` identifies the first execution signal, sometimes just the opening PR.
  Workspace setup alone does not prove execution. `elapsedMs` runs from creation to the
  first linked merge, including queue time, parallel work and holds. A DONE status alone
  never supplies a merge time.
- Inspect each linked PR, including replacement attempts and the reviewed revisions.
  The forge merge time takes priority for that PR, followed by an explicit Minsky
  merge event. The timeline ends there. The current task status is shown separately.
  An action after merge may identify a PR that opened earlier and link its earlier
  reviews. The late action contributes no status, file count or reviewed commit. If
  the first PR lacks an opening file count, a replacement cannot supply it.
  Reviews on new commits after a change
  request are a rework indicator. A review decision cannot prove production quality.
  An attempt crossing the merge is retained without charging its entire usage.

The reader checks the latest 500 tasks in the window. Narrow a truncated window before
comparing groups. It checks up to 64 entries per evidence series and scans at most
32,768 recent webhook envelopes on this explicit read (27,265 at initial replay).
Minsky resolves the first linked merge before counting the entries in each series.
Only activity from creation through that merge (or the read time for open tasks) counts
toward those limits. A delayed notification can still establish an earlier merge time.
`incomplete` marks tasks crossing a bound. An independently recorded merge remains visible,
but the report withholds partial event lists and excludes the task from scoring. Older
events may have expired before collection. Even a complete read cannot recover them.
Missing events can make a task look unreviewed or without PRs. Keep dated extracts of
the aggregate output to distinguish later evidence from model changes.

### Compare the Claude capacity forecast

Each estimated READY event includes `sizingComparison.capacity`. It freezes three
candidate ranges before anyone assigns the work. No model call, extra job or routing
change is involved. Each estimate represents **one first implementation worker** in
Sonnet-input-equivalent units. It cannot rank two tasks for the same model or tell
you which model would do a better job.

In the history report, look at `summary.coverage.withCapacity` for the number of
eligible snapshots. `measuredCapacity` counts those with a comparable outcome.
With details, `capacity.byModel` shows the frozen ranges and `capacityModel` names
the model that supplied the outcome. A null model means no score yet or no valid
match. A shared reader with `local-usage-unavailable` can show the saved estimates
but cannot establish their accuracy. Missing measurements never count as zero.

- Under `byForecast` or `byVersion`, select an entry in `workload.capacityByVersion`.
  Its `version` identifies the shadow release. The outer version still identifies the
  primary scorer. `withCapacity` counts that release's saved, eligible estimates.
  A release can have snapshots and zero observations.
- In that entry, `primary` and `shadow` score identical tasks. Lower `mae` means
  smaller average absolute errors. Check `missedLarge`, `falseAlarms`, `inRange`
  and `intervalScore` alongside it.
- Use `paired` for a three-way comparison. Its `worker` is the earlier median for the
  actual model. This comparison requires all three forecasts. `byModel` shows where
  the gains and losses occur within the same release.
- Only an identifiable, complete first Claude worker starting after the snapshot can
  supply a score. Unsupported models, Codex, partial responses, and missing or
  incompatible shadow tables add no observations. Existing task and model-median
  comparisons keep their own eligibility rules.

Version `pooled-input-rate-2026-12-24-v1` uses 207 corrected observations closed
before December 24 UTC. Divide each weighted amount by its model's input rate
relative to Sonnet 5.6, pool the results, take the 10th, 50th and 90th percentiles
and multiply by each candidate factor before rounding. The fixed factors are 1
for Sonnet 5.6, 2 for Opus 5.6 and 4 for Fable 5.2. Cache pricing differs, so this
is an approximation. The table does not predict subscription percentage points.

To reproduce the release, run the single-date Claude replay below on the corrected
cases with date `2026-12-24`, without excluding relatives. Compare
`capacityCalibration` with the stored table. Both replay modes report the fixed V1 factors
as `capacityInputFactors` when applicable. They are stored alongside the release
and do not follow later changes to the accounting price table. Rolling replay
refits the distribution at each origin after removing test families. Compare
`days[].capacity` and `overall.capacity` within that replay. Never copy a replay result into an
earlier event. On the 92 December 24 launches, the frozen table reduced mean
absolute error from 3,120,015 to 2,205,096. It missed 11 of 39 large jobs. The
per-model median missed five with nine false alarms, versus none for the shadow.
These are retrospective results on historical assignments.

### Investigate gaps in usage

The regular read reconstructs workers from the records currently available. Rerunning
it also recovers old tasks when a missing link arrives. A diagnostic read can look
for individual responses in local creator, PR author and worker files as well.

```bash
minsky tasks sizing-feedback --history --direct --since 2026-12-23 --until 2026-12-24 --details --json
```

This can scan large local conversations. The reader streams creator files up to 512 MiB.
Use the local CLI. The shared service never reads these files. A missing direct section
means the diagnostic was not run. Check `summary.issues` and `summary.truncated` first.

- `withoutUsage` retains its original meaning, tasks without a complete worker.
  A complete worker is still only one component of the task's cost.
- `directOnly` counts tasks in that group with individual, attributable responses.
  Per-task `direct` lists raw tokens and response counts by harness, model and source.
  `creator` is the workspace creator. Where the creation link is missing, the reader
  can locate a conversation via a PR creation event and a unique `pr-author` link
  to that workspace. It still requires an addressed response. The link alone cannot
  establish a worker measurement or a start time. `worker` denotes evidence from an attempt
  without a complete in-window measurement. Keep these subtotals separate.
- `withoutAnyUsage` counts tasks with neither measurement. Its `sharedOnly` subset
  has evidence of activity mixed with other or unresolved operations. See
  `sharedActivity` for the provider. No fraction of that response is allocated.
  A shared copy also invalidates a matching individual response ID, in either order.

Claude snapshots are matched by message ID, including individual actions of children
that handled several tasks. The Codex reader checks active and archived files, including
creators whose conversations started before the task window. It pairs a response with
a task using a literal tool address or resolved Minsky arguments inside a matching
call and return in the same thread and turn. A response can contain context from
earlier work, so treat these counts as evidence of usage, never a total or an estimate
of incremental cost. Other machines, unlinked creators, missing files and asynchronous
calls can leave gaps. A missing measurement never establishes zero use.

For first-worker backtests require `firstWorker` and a comparable target. Its
`started`, `ended`, `tokens` and `weighted` fields describe one worker. Do not use
the provider subtotal or substitute a later worker for an unknown first attempt.
Diagnostic counts never enter forecast error or model selection.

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
`day` (creation for files, first launch for usage), `closed` (first observable outcome date), numeric
`family`, positive `units` and `features` copied from the pre-work `complexity` object.
Dates are UTC calendar dates. For usage include the exact recorded `model` and optionally
a prior pre-assignment forecast in `previous`. For breadth omit the model and supply a
positive integer file count. Keep raw observations outside the repository.

The default usage target is the first Claude worker's `weighted` amount. With
`--codex`, use only the first Codex worker's raw `tokens`, including cached input
once. Keep the two datasets and their errors separate. The Codex replay fits a
historical comparison on raw tokens. It does not change the live estimate.

Use the date the measurement could first be read for `closed`. For example, a PR
opened Monday with its opening delivery first received Wednesday cannot train
Tuesday's fit. Use Wednesday, even if the body names Monday. For usage, use the
later of worker completion and availability of the complete measurement. If a
timestamp is missing, use the earliest later date with positive evidence of
availability or omit the case from the chronological replay and count the gap.
The initial usage reconstruction assumes local receipts were readable at recorded
completion. A later import would violate that assumption.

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

## Rolling backtest and dated results

```sh
bun scripts/evaluate-task-sizing.ts "$FILE_CASES" 2026-12-18 --rolling --files --until=2026-12-27
bun scripts/evaluate-task-sizing.ts "$USAGE_CASES" 2026-12-23 --rolling --until=2026-12-27
bun scripts/evaluate-task-sizing.ts "$CODEX_CASES" 2026-12-23 --rolling --codex --until=2026-12-27
```

Each UTC day is a new [forecast origin](https://otexts.com/fpptr/tscv.html). The
training set contains only outcomes known before that day, excluding every known
family represented among that day's starts. The fit, thresholds and model-specific
medians are recomputed from that training set. This mode always excludes relatives.
An outcome arriving on or after the exclusive end cannot score. Starts with no
closed outcome in the input at all cannot enter this retrospective replay. See
the creation cohort report for the full denominator.

The result includes the protocol version, normalized numeric input digest and counts
by origin. Pool observations directly, so a day with two tasks does not have the same
weight as a day with 200. For a central 80% interval, the
[Winkler score](https://otexts.com/fpptr/distaccuracy.html) is width plus ten times
any distance beyond the nearer edge. Lower is better. Report the hit count too.

### December 26, 2026 snapshot

This reconstruction used successful original creation calls paired to their results,
not edited final descriptions. Features came from the submitted title, spec, parent and
dependency fields. The 2,727 matched implementation tasks included 668 positive opening
file counts and 295 eligible first Claude readings. Missing matches, unrecorded family
relationships and the delay before larger work finishes can bias these samples. This
run used the records available on December 26. The final UTC day was still in progress.

| Held-out target                    | Cases | Mean absolute error | Prior median error | Missed large | False alarms | In range |
| ---------------------------------- | ----: | ------------------: | -----------------: | -----------: | -----------: | -------: |
| Files, created Dec 18–25           |   530 |                9.44 |               9.48 |      159/198 |           27 |      415 |
| Weighted units, launched Dec 23–24 |   145 |           2,960,447 |          3,258,973 |        17/41 |           16 |      109 |

The broad upper-third warning caught 69 of 198 large openings for 73 false alarms.
For usage it caught 34 of 41 large cases for 44 false alarms. On files, a separate
experiment blending similar-task estimates with the fitted estimate cut average
error to 9.25 but missed 169 large changes. Retain the original for comparison.

On **127** launches where the observed Claude model had earlier data, compare the
same 127 original task estimates against that model's median. Mean absolute misses
were 2,810,186 versus 1,699,561, down 39.5%. Large misses fell from 11 to 1 of 28,
false alarms from 15 to 10. Range hits fell from 94 to 84. The interval score fell
from 16,830,526 to 9,156,194. The effect varied by model.

| Observed model | Paired cases | Original error | Model median error |
| -------------- | -----------: | -------------: | -----------------: |
| Sonnet 5.6     |           90 |      2,020,314 |            702,835 |
| Opus 5.6       |           13 |      1,399,209 |          3,435,823 |
| Fable 5.2      |           24 |      6,536,483 |          4,496,808 |

Only four earlier Fable examples supported that comparison. These are two launch days,
with assignments made by supervisors. A known-model median can inform capacity once
the worker is known. It cannot tell us who should have been assigned.
[Evidence on coding agent token usage](https://arxiv.org/abs/2604.22750)
also motivates checking errors within each model. A
[replication of agile estimation research](https://arxiv.org/abs/2201.05401)
motivates comparing against simple medians on every release.

For the next decision, compare the current assignment, the proposed routing rule
and escalation on independent low-risk work. Randomize within comparable task groups,
use identical tools, budgets and acceptance checks, and record declined assignments.
Measure the capacity spent on every attempt per independently accepted outcome. Agree
on maximum acceptable quality, rework and latency losses before the trial. Require
uncertainty bounds to rule out those losses and demonstrate a capacity benefit on
fresh work. [Uber's internal benchmark](https://www.uber.com/gh/en/blog/uber-swe-benchmark/)
illustrates repository-specific checks. [METR's follow-up](https://metr.org/blog/2026-02-24-uplift-update/)
explains why who opts in matters. A merge or a passed reviewer is a proxy for quality.
