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
- `seconds` fixes the same positive time budget for every attempt.

The planner randomizes the order of pairs, keeps each pair together and starts each
model with the plain arm on three tasks and Minsky on the other three. It generates new
opaque identifiers every time. Save the returned proposal once. Keep its
`commitment(plan)` independently, before executing anything. Rebuilding a plan generates
a different commitment. Neither the proposal nor its digest approves a launch.

Use `verify_plan(plan, expected_commitment)` with that independently preserved value.
A digest computed from the file being checked would only verify its internal consistency.
Keep the full proposal, including the key from blind identifiers to models, on the
operator side. The grader gets only the [existing handoff](BLIND_GRADER.md).

## Check evidence before comparing a pair

`agent.paired_evidence.reconcile` takes the proposal, its prior commitment, three
independently collected mappings keyed by blind identifier, and the receipt made with
`commit_evidence(observations, handoffs, seals)`. Preserve the receipt before joining
outcomes to conditions. The receipt detects changes after collection. It does not
authenticate the collector or make a client self-report trustworthy.

1. The trusted supervisor records `blindId`, `status`, `task`, `arm`, actual
   `provider`, `runtime`, `model`, `effort`, `casePins`, `seconds` and the submitted
   `patchSha256`. It verifies `isolated`, `retired`, `fallback` and `accountingComplete`.
   For `treatment`, record `absent` for verified plain operation and `verified` only
   after independently confirming Minsky activation. Instructions alone are insufficient.
   Preserve the raw verification separately under operator control.
2. Count each admitted generation, including descendants through teardown. The meter
   and independent receiver supply positive integer counts `admitted` and `observed`
   with matching unique `admittedIds` and `observedIds`. Use opaque SHA-256 values
   derived from unique per-request identifiers, never prompt text or credentials.
   Counts describe admitted requests, not provider completion or billing.
3. Preserve each exact handoff and each separate seal returned by the blind grader.
   A changed archive, a changed proposal or an unplanned record stops the join.
   Within the verified archives, a missing arm, interrupted observation, wrong setting,
   unverified cleanup, inconsistent handoff or held verdict withholds the pair. A valid
   failed task remains comparable.

The result gives matched pair identifiers and reasons for withheld arms. No half-pair
can contribute an outcome. See `test_paired_evidence.py` for synthetic records.

## What remains before a real run

The [native preflight](paired_client/README.md) still refuses an unsupported provider
and live mode. Each participant needs a verified native route that records actual model
and effort, enforces the same tools and restrictions, and proves the treatment separately
from the task outcome. A worker login or a prior OpenCode trial proves none of those
facts about this route. Keep subscription terms, current capacity, isolation, cost
and launch authorization separate from the example. Preserve the original two-client
study, including its frozen inputs and budget, unchanged.
