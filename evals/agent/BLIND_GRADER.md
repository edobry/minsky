# Offline blind grader (mt#5653, ADR-049)

Independent grader for FeatureBench v2 tasks F1 F2 F3 F4 F6 F8. It sees only an opaque job: a JSON handoff v1, the
candidate patch bytes, controller-attested worker retirement, and the reviewed descriptor. It never sees arms,
providers, models, timing, history, the allocation key, supervisor data or credentials.

## Modules
- `blind_handoff.py`: handoff validation and release checks (digests, retirement, non-overlapping writable storage).
- `blind_grader.py`: container policy audit, per-node report parsing, expectations, verdicts, seals, join.
- `blind_runner.py`: host-side runner. `Grader.grade_candidate(handoff, candidate, *, retirement, grader_writable,
  worker_writable)` is the controller's callable; `Grader.commit()` closes the ledger and returns the pre-label
  commitment. Pure host logic; the only side effect is `docker create/start/cp/rm` of its own container.
- `blind_report_plugin.py`: pytest plugin copied into the container; writes a per-node JSON-lines report.
- `blind_replay.py`: matched control replays (operator tool; see below).

## Safety boundaries
- Each execution is one fresh container: `--network=none`, no mounts, `--cap-drop=ALL`, no-new-privileges, fixed
  offline env, input by stdin tar, image pinned by digest/ID. The runner refuses to start an argv that deviates.
- The candidate patch must touch only the descriptor's source paths (no tests, conftest or config); anything else is
  a `fail` before execution. The patch must replay canonically against the executed baseline tree.
- The host copies the report out of the stopped container, MACs it with a key that never enters a container, and
  cross-checks it against pytest's own summary. Candidate stdout is never a verdict input. **Limit:** candidate
  source runs in-process with the tests, so a deliberately adversarial candidate could try to misreport; the defence
  is the control batch (a forging candidate would make the defective tree pass and fail the join) plus the summary
  cross-check, not isolation of the test process.
- Missing or inconsistent evidence is a `hold`, never a pass. A phase whose pytest never finished after the run
  started is a candidate-caused `fail`.

## Running the control replays (operator)
    cd evals && python3 -m agent.blind_replay --evidence <private copy of mt5546 evidence> \
        --descriptors <offline-prep/grader dir> --out <private output dir> F6 F1 F2 F3 F4 F8

Every Docker operation holds `architecture-probes.lock` then `hard51-tools.lock` (waits indefinitely), loads one
image at a time from the pinned mt5546 caches (anonymous public registry reads only), removes only its own tags and
containers, and deletes only the temporary layers it fetched. Run it detached with all stdio redirected. No model,
account, key or paid service is used. Exit code is 0 only when all six tasks joined cleanly and every required
defect variant (missing-test, binary, mode, deletion, collection-error) was exercised; `batch.json` lists problems.
