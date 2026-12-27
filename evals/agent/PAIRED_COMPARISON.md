# Compare Claude Code, Codex and Gemini on FeatureBench

Run the offline example from the repository root with Python 3.13.

```sh
PYTHONPATH=evals python3.13 -B -m agent.paired_comparison
```

The example prints both proposed first rounds. It opens no study files, starts no client
and produces no grades. Its model names illustrate configurations. They do not establish
availability, price or comparable tiers.

| Models per client | Claude Code | Codex | Gemini | Total attempts | Matched pairs planned |
| --- | ---: | ---: | ---: | ---: | ---: |
| Two, two, one | 24 | 24 | 12 | 60 | 30 |
| Two, two, two | 24 | 24 | 24 | 72 | 36 |

Each model gets one plain attempt and one with Minsky on each of the six active
FeatureBench tasks. Each task starts with the same reviewed prompt, base and tool
environment in both conditions. A pair changes only Minsky activation. A model with
a fixed setting needs a recorded fixed setting on both sides. Comparing settings named
"low" across vendors does not establish equivalent compute.

## Freeze a proposed round

`agent.paired_comparison.build_plan` takes the following keyword arguments.

- `cases` maps every active key in `paired_controller.ACTIVE_KEYS` to six pins.
  `promptSha256`, `baseSha256` and `graderSha256` identify the exact instruction,
  base archive and reviewed grading descriptor. `treeOid` is the baseline Git tree.
  `toolsSha256` and `isolationSha256` identify the reviewed tool and isolation
  manifests, including image versions and limits. Keep the source manifests separately.
- `participants` supplies the provider, runtime, model candidate and effort as shown by
  `example_inputs()`. The proposed Gemini runtime is `agy`. The effort belongs to
  the selected model. An unknown or silently substituted setting cannot match.
- `original_profiles` supplies the four Claude Code and Codex profiles from the
  independently retained baseline. Read these from the reviewed original allocation,
  never by filtering the proposed participants. Every field of each profile has to
  match. The example uses a separate synthetic list in `example_originals()`.
- `seconds` fixes the same positive time budget for every attempt.

For execution only, the planner randomizes pairs, keeps each pair together and starts each
model with the plain arm on three tasks and Minsky on the other three. It generates new
opaque identifiers every time. Save the returned proposal once. Keep its
`commitment(plan)` independently, before executing anything. Rebuilding a plan generates
a different commitment. Neither the proposal nor its digest approves a launch.

Use `verify_plan(plan, expected_commitment, original_profiles=originals)` with those
independently preserved inputs.
A digest computed from the file being checked would only verify its internal consistency.
Keep the full proposal, including the key from blind identifiers to models, on the
operator side. Sending jobs in execution order would reveal the pairs.

## Prepare the blind grading queue

After collection closes, call `agent.paired_evidence.release_batch` once on the trusted
side. Pass the plan, prior commitment, observations, handoffs, patch bytes by blind
identifier, independent retirement check and `original_profiles=originals`. Supply
an observation for every attempt. For a recorded unsupported, invalid, interrupted
or timed-out attempt omit the handoff and patch. An incomplete collection, unexpected
candidate, unverified retirement or mismatched patch stops the release.

The result is a private receipt and a queue of jobs. The controller generates a fresh
random value after collection and orders individual blind identifiers by the digest
of that value and the identifier. The order uses no task, arm, pairing or timing
information. Two jobs can be neighbors by chance. Keep the receipt and its order
digest with the operator. Give each fresh grader just one [handoff and patch](BLIND_GRADER.md)
with the required trusted retirement evidence and grading descriptor. Keep the queue,
execution order, pairing key and other jobs out of each grader. The separate runtime
still has to enforce storage isolation and seal the results.

## Check evidence before comparing a pair

`agent.paired_evidence.reconcile` takes the proposal, its prior commitment, three
independently collected mappings keyed by blind identifier, and the receipt made with
`commit_evidence(observations, handoffs, seals)`. Pass the same independent baseline as
`original_profiles=originals`. Preserve this evidence receipt before joining
outcomes to conditions. The receipt detects changes after collection. It does not
authenticate the collector or make a client self-report trustworthy.

1. The trusted supervisor records `blindId`, `status`, `task`, `arm`, actual
   `provider`, `runtime`, `model`, `effort`, `casePins`, `seconds` and the submitted
   `patchSha256`. It verifies `isolated`, `retired`, `fallback` and `accountingComplete`.
   For `treatment`, record `absent` for verified plain operation and `verified` only
   after independently confirming Minsky activation. Instructions alone are insufficient.
   Preserve the raw verification separately under operator control.
2. Count each admitted generation, including descendants through teardown. The meter
   and independent receiver supply counts `admitted` and `observed`. Each count must
   match its own list of unique identifiers, `admittedIds` or `observedIds`.
   For comparable usage the two lists must identify the same requests. Use opaque SHA-256 values
   derived from unique per-request identifiers, never prompt text or credentials.
   Counts describe admitted requests. Provider completion and billing remain separate.
   A request identifier claimed for different attempts by either source withholds
   every affected attempt, including conflicts with an interrupted run.
3. Preserve each exact handoff and each separate seal returned by the blind grader.
   A changed archive, a changed proposal or an unplanned record stops the join.
   Within the verified archives, a missing arm, interrupted observation, wrong setting,
   unverified cleanup, inconsistent handoff or held verdict withholds the pair. A valid
   failed task remains comparable.

The result gives matched pair identifiers and reasons for withheld arms. No half-pair
can contribute an outcome. If only one source has extra receipts and the supervisor
verified cutoff and cleanup, keep the correctness verdict, including a miss. Record
`revoked: true`, `accountingComplete: false` and the single `accountingReasons`
entry `missing_receiver_id` or `unknown_receiver_id`. The join reports affected
pairs and arms under `usageUnknown`. Exclude those pairs from usage and efficiency
comparisons. Do not estimate the missing amount or substitute zero.

An unresolved request, duplicate, crossed identity or missing record is a separate
fault. Any of these still prevents credit. See `test_paired_evidence.py` for synthetic records.

## What remains before a real run

The [native preflight](paired_client/README.md) still refuses an unsupported provider
and live mode. Each participant needs a verified native route that records actual model
and effort, enforces the same tools and restrictions, and proves the treatment separately
from the task outcome. A worker login or a prior OpenCode trial proves none of those
facts about this route. Keep subscription terms, current capacity, isolation, cost
and launch authorization separate from the example. Preserve the original two-client
study, including its frozen inputs and budget, unchanged.
