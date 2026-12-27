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
- `blind_submission.py`: the rule for what is graded, and the step that applies a submission and puts the reviewed test
  files back. The grader copies it into its own container and runs it there before any submitted code.
- `blind_report_plugin.py`: pytest plugin copied into the container; writes a per-node JSON-lines report.
- `blind_replay.py`: matched control replays (operator tool; see below).

## What is graded
The agent's whole solution is graded. A submission can add files, edit any file, delete files, change modes and include
binary files. It never fails because of which files it touched. The tests decide.

Two kinds of files are treated differently:

- **Protected files are put back to their reviewed originals before any test runs.** These files decide how the graded
  tests run:
  - the test files named in the case's reviewed commands, and the `__init__.py` files of the test folders they sit in
  - every `conftest.py`
  - pytest and tox settings: `pytest.ini`, `.pytest.ini`, `pytest.toml`, `.pytest.toml`, `tox.ini`, `tox.toml`,
    `setup.cfg` and `pyproject.toml`
  - files that Python or pytest loads by itself at startup: `sitecustomize`, `usercustomize`, `.pth`, `.egg-link`, and
    the `.egg-info` and `.dist-info` folders that can register a pytest plugin

  An agent's changes to these files are left out and listed in the sealed verdict under `submission.leftOut`. They don't
  fail the submission by themselves.
- **Files that running tests creates are ignored**: `__pycache__`, `.pyc`, `.pytest_cache`, `.hypothesis`, coverage data,
  type-checker and linter caches, and tox, nox or `.venv` environments. A short reviewed list adds files that one case's
  own tests write, such as `test-data.xml` for pandas. Only new files are ignored. An edit to a file that the public
  checkout already has is always part of the submission.

`setup.cfg` and `pyproject.toml` can hold both pytest settings and project settings. They are put back whole. The grader
never reinstalls the project, and no graded test or `conftest.py` in the six cases opens these files, so pytest's own
settings are the only part a graded run reads. Putting the file back costs an honest agent nothing, and there is no
half-merged file to reason about. The agent's version is still in its patch.

A new file can land on a build output that exists only in the image, which the agent could not see. The submitted file
wins and is listed under `submission.replaced`.

The rule looks only at file names. It is the same for every submission and has no input that says who made it. The
controller applies it too, but only to leave out generated files and to keep a record. The grader's own copy decides.

### Where this differs from FeatureBench's `test.sh`
- `test.sh` puts back only the hidden test files that its test patch removed. This grader also puts back the other graded
  tests and the settings and startup files above. We compare two setups, so neither may change how its own tests are run.
- `test.sh` tries to reinstall the project first. This grader does not. It runs offline on the environment built into
  the image, so a changed dependency or entry point is not installed.
- `test.sh` gives unchanged code a zero without running a test, and skips the second group of tests when the first fails.
  This grader always runs both groups.
- `test.sh` scores by pytest's exit code. This grader compares every expected test by name and status.

### Limits
- Other files in test folders, such as shared helpers and data, are graded as submitted, as `test.sh` does. So is a new
  module that has the same name as a library.
- A package's own `__init__.py` above a test folder is product code and is graded as submitted, even though importing a
  test also runs it. The pandas reference solution changes `pandas/__init__.py`, so putting it back would fail a correct
  answer. No file that a reference solution changes is ever protected, and a test checks this for all six cases.
- Submitted code runs in the same process as the tests. It could still change how a test behaves or rewrite a file while
  it runs. See the trust model below.
- `paired_featurebench.Case.grade()` replays FeatureBench's own script for calibration. It keeps its older, stricter rule
  and refuses changes to tests and settings. Study submissions don't go through it.

## Safety boundaries
- Each execution is one fresh container: `--network=none`, no mounts, `--cap-drop=ALL`, no-new-privileges, fixed
  offline env, input by stdin tar, image pinned by digest/ID. The runner refuses to start an argv that deviates.
- The candidate is applied, and protected files are put back, by one script. It runs in the grader's container with the
  image's own isolated Python, before any submitted code. It then checks the whole checkout: every file is the baseline
  plus the submission, and every protected file has its reviewed content. If the script cannot confirm that, it leaves no
  record and the job is a `hold`.
- The patch must do exactly what it says. Its own headers name each file, mode and full content id, and these must match
  the result over the whole submission. The comparison uses ids rather than patch text, because compressed content and
  shortened ids differ between git installations. It starts from the bytes on disk, because two of the images differ
  from their own commit.
- Links and submodules are refused, as is a patch that git cannot apply.
- The verdict is computed from a per-node report written by a pytest plugin INSIDE the container that also executed
  the candidate's source. The host copies that report out of the stopped container, MACs it with a key that never
  enters a container, and cross-checks it against pytest's own summary text (also produced in that container). So the
  evidence is host-collected and tamper-evident after collection, but it is NOT produced outside the candidate's
  execution boundary. **Limit:** candidate source runs in-process with the tests, so a deliberately adversarial
  candidate could try to misreport both channels; the defences are protected files, the summary cross-check and the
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
  gold) remain scored `fail`s, because they are host-validated facts about the patch.
- Trust model (ask#14138, option A): ordinary pytest imports candidate code in the same process that reports results,
  so deliberate forgery inside that process is a documented RESIDUAL risk. It is bounded, not removed, by protected
  tests, host-side validation, the MAC and summary cross-check, and the sealed three-tree control join. Independent
  observation of in-process Python assertions is separate future work (see the observer study in the operator notes).

## Tests
    cd evals && python3 -m unittest agent.test_blind_submission

This runs the real grading script on a small local repo without Docker. The tampering checks need a real pytest. If your
Python has none, name the folders that hold pytest and its dependencies in `BLIND_TEST_PYTHONPATH`. Otherwise those
tests are reported as skipped.

`paired_exercise` checks the same rule on the real images. For each case it grades two candidates made outside the
container, the way the controller makes them. The reference solution with extra files and tampered protected files must
pass. Unchanged code with the same tampering must fail. Both must list exactly the protected files as left out.

After the controls it runs four scripted clients in their containers (`paired_client/README.md`) and grades what they
hand in. A case without reviewed container images is refused before any Docker call, with the reason. Add
`--controls-only` to check the grader on such a case. That starts no client, and the evidence says `controls only`.

## Running the control replays (operator)
    cd evals && python3 -m agent.blind_replay --evidence <private copy of mt5546 evidence> \
        --lock-root <shared study directory> --descriptors <offline-prep/grader dir> \
        --archives <dir with <rank>/workspace.tar.gz> --out <private output dir> F6 F1 F2 F3 F4 F8

Use a private copy with all pinned layers cached and a fresh output directory. Set `--lock-root` to the shared
directory containing `architecture-probes.lock` and `hard51-tools.lock`. The default is the parent of the
evidence directory, which can differ from the shared directory for a private copy. The command takes both locks
in that order per case and waits indefinitely for them. Each case can appear only once in a batch.

The loader can contact the anonymous public registry on a cache miss. For offline runs verify the complete
cache first and deny outbound connections. The replay loads one image at a time, removes its own containers
and tag, and releases newly fetched layers after a successful case. Keep all output private. No model call
or paid service is needed.

Exit code 0 requires a clean join for all six tasks and joined coverage of collection-error, missing-test, binary,
mode and deletion. F6 joins with its semantic defect. Its separate deletion control must seal `hold` with the sole
reason that the fail-to-pass report is missing. F8 covers joined deletion by removing
`pandas/core/reshape/concat.py` from the candidate. Each task writes `evidence.json`, including the separate F6
control outcome, and `batch.json` lists acceptance problems.
