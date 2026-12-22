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
- The verdict is computed from a per-node report written by a pytest plugin INSIDE the container that also executed
  the candidate's source. The host copies that report out of the stopped container, MACs it with a key that never
  enters a container, and cross-checks it against pytest's own summary text (also produced in that container). So the
  evidence is host-collected and tamper-evident after collection, but it is NOT produced outside the candidate's
  execution boundary. **Limit:** candidate source runs in-process with the tests, so a deliberately adversarial
  candidate could try to misreport both channels; the defences are path confinement, the summary cross-check and the
  control batch (a forging candidate would make the defective tree pass and fail the join), not isolation of the
  test process. Candidate-authored bytes are never parsed as a verdict except through those two channels.
- Executed-base identity: the baseline revision (`git rev-parse HEAD`) must equal the reviewed descriptor's
  `baseRevision` and the replayed baseline tree must equal the handoff `treeOid`; the replay also checks the loaded
  image's manifest digest against the descriptor's `graderImage`.
- Image identity: `Grader(image_attestation=dict(id, repo, manifest))` takes the attestation from the trusted loader
  (which verified manifest, config and rootfs); `repo` must equal the descriptor `graderImage`, and the live Docker
  id must equal the attested id at construction and before every job.
- Base archive identity: `Grader(base_archive=<bytes>)` receives the frozen PUBLIC `workspace.tar.gz` as trusted
  preparation input, apart from any blind job. Its raw sha256 must equal the descriptor `baseArchiveSha256` or
  construction is refused, and the handoff `baseSha256` must equal that verified digest. The archive is not re-derived
  in the container (tar/gzip output depends on file mtimes); the executed revision and tree checks still apply.
- Missing, malformed, incomplete (no `SessionFinish`) or inconsistent evidence (report vs pytest summary, wrong tree
  or revision, timeout) is an unscored `hold`, never a pass and never a scored fail. Real assertion failures in
  complete, consistent evidence stay scored. Patch-shape failures (not applying, non-canonical, tests differing from
  gold, paths outside the source set) remain scored `fail`s, because they are host-validated facts about the patch.
- Trust model (ask#14138, option A): ordinary pytest imports candidate code in the same process that reports results,
  so deliberate forgery inside that process is a documented RESIDUAL risk. It is bounded, not removed, by protected
  tests, host-side validation, the MAC and summary cross-check, and the sealed three-tree control join. Independent
  observation of in-process Python assertions is separate future work (see the observer study in the operator notes).

## Running the control replays (operator)
    cd evals && python3 -m agent.blind_replay --evidence <private copy of mt5546 evidence> \
        --descriptors <offline-prep/grader dir> --archives <dir with <rank>/workspace.tar.gz> --out <private output dir> F6 F1 F2 F3 F4 F8

Every Docker operation holds `architecture-probes.lock` then `hard51-tools.lock` (waits indefinitely), loads one
image at a time from the pinned mt5546 caches (anonymous public registry reads only), removes only its own tags and
containers, and deletes only the temporary layers it fetched. Run it detached with all stdio redirected. No model,
account, key or paid service is used. Exit code is 0 only when all six tasks joined cleanly and every required
defect variant (missing-test, binary, mode, deletion, collection-error) was exercised; `batch.json` lists problems.
