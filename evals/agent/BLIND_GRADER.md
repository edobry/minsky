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
  plus the submission, and every protected file has its reviewed content. The shell records the protection step's exit
  code before starting either test phase. A nonzero exit stops both phases and puts the job on hold, even if the script
  already printed a record. The host requires exactly one application record followed by one success marker before
  the test checks. An extra record in either phase's output, duplicate fields, a malformed path list, or missing or
  reordered evidence puts the job on hold. The pytest reporter checks captured stdout and stderr during collection and
  test execution, including passing tests. It records only the presence of a submission marker. Only whole lines count
  as markers. A mention inside a diagnostic is harmless.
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

This runs the real grading script on a small local repo without Docker. The capture regression requires pytest.
If your Python has none, name the folders that hold pytest and its dependencies in `BLIND_TEST_PYTHONPATH`.
The captured-output check runs real passing tests with terminal capture display disabled.

Acceptance requires a separately authorized `paired_exercise --controls-only` replay on the final revision.
Compare all six case verdicts with the table in PR #4232. The local tests alone cannot establish that result.

`paired_exercise` checks the same rule on the real images. For each case it grades two candidates made outside the
container, the way the controller makes them. The reference solution with extra files and tampered protected files must
pass. Unchanged code with the same tampering must fail. Both must list exactly the protected files as left out.

After the controls it runs four scripted clients in their containers (`paired_client/README.md`) and grades what they
hand in. A case without reviewed container images is refused before any Docker call, with the reason. Add
`--controls-only` to check the grader on such a case. That starts no client, and the evidence says `controls only`.

## Supervising a paired exercise

See [the parent guide](PAIRED_PARENT.md) for the independent observation sources,
private channel, image checks and conditions for an offline rehearsal.

A trusted local parent must supervise `agent.paired_exercise`. The parent obtains the
study owner's permission, the exclusive host window and current production checks.
It launches from the reviewed code in a clean environment with no credentials, using
a private connected Unix stream socket pair. Pass only the child's end with
`pass_fds=(child.fileno(),)`, then close that end in the parent. The parent must be
able to refuse an individual step. No file, inherited environment value, previous
approval or message from a study client can supply the next decision.

Supply absolute `--evidence` (trusted offline copy), `--v2`, `--runs` (the shared
lock directory), a fresh private `--out`, `--task`, `--owner` (current UUID),
`--run-id` (fresh 32 lowercase hex digits) and `--supervisor-fd` (the child file
descriptor). Record the planned scope, the clean commit and its evals tree, and
compare the guarded code against the original reviewed revision. Keep the original
checkout and evidence. A new exercise records its own revision.

The driver holds `architecture-probes.lock` and then `hard51-tools.lock` through
reconciliation. See [the wire format](paired_supervisor.py) for the complete set
of fields. For each request, the parent must do the following.

1. Verify the owner, locks, run, case, exact commit and evals tree, step order and
   pinned inputs independently. Compute `pins` with `paired_image.digest` on the
   list of the parsed plan, frozen controller record, SHA-256 of the exact descriptor
   bytes, reviewed client pins (null for controls alone) and scope string. For an
   image step check the private plan in `ownership.jsonl` against the approved
   manifest, config, layer chain, disk estimate and protected inventory. The first
   journal entry binds the run. The planned entry keeps a private list of three
   items under `plan`. Its first item is the engine ID and protected image map, its
   second is the exact loader identity and tag, and its last is the expected new
   image row. Each row contains tags, repository digests, architecture, ordered
   layer IDs and referring containers. Recompute `asset` with `paired_image.digest`
   over that list. A plan larger than 4 MiB stops before import. Only the digest
   and byte estimate travel over the socket.
2. Start a fresh observation on the same host monotonic clock after this request.
   Check backup and restore status, service responsiveness, owner and host
   reservations, actual Docker disk space, guest memory and swap, Mac pressure
   and paging. Check importer quiescence independently before recovery. Missing,
   stale, conflicting or uncertain evidence must stop the next operation.
3. Reply once within 30 seconds, echoing the exact challenge. Use only the documented
   fields. Never send a prompt, submission, label, service diagnostic or login.
   A refusal stops the run. Cleanup and handback each require a fresh decision.

Cache verification and the disk helper require loader clearance. Loading requires
at least the greater of 74.2 GiB and the latest tested restore size plus 22 GiB,
growth, overhead and the full compressed and unpacked overlap. Growth and overhead
each have a 1.5 GiB minimum. Later steps keep at least 50 GiB and the restore reserve
plus growth. Guest memory must exceed production headroom plus 14 GiB for an arm,
client setup or native client launch and 8 GiB otherwise. Require normal host pressure, flat paging counters
and zero guest swap. The loader has no demonstrated memory cap. Increase margins
or refuse the step whenever the measured host or the approved window requires it.

The driver reads verified local layers only, using per-file cache control on macOS.
It checks again after load, before measurements, preparation, reference runs and
whole-submission patch construction and each control grade, then before each arm,
client setup, native launch and independent grade. A `client` decision covers setup.
Once the trusted side and process watcher are ready, a separate `native` decision
must still be fresh at launch. Time spent waiting for that decision counts toward
the setup limit. The client's measured time starts afterward. The guarded loader always keeps
its source layers, including with `--keep-image`. It retires only the new exact
tag after checking the full inventory, with no force or pruning.

The unbuffered, nonblocking transfer and the wait for importer exit share a single
1,800 second allowance. A timeout closes the input pipe and records uncertainty.
The importer or engine may still be active. Keep the host reserved and reconcile
the importer and protected inventory under both locks before any further action.
The timeout never grants permission to kill a process or retire a tag.

The private journal records `trial_started` before setup. In `trials`, a trial ID
maps to null while cleanup is outstanding, true after verifying removal of its
labelled containers and volumes (`trial_retired`), or false on failed verification
(`trial_unverified`). Check both resource types independently under the locks.
An interrupted or unverified trial stops new arms and automatic image retirement.
Keep the host reserved for manual recovery even if the image inventory matches.

Read `evidence.json` together with the private ownership journal. An interrupted
write, an importer of uncertain status, a changed inventory or a missing handback
requires the owner to reconcile actual state before further work. A verified
retirement can precede a refused handback. Never assume an exception released
the disk, repeat an import automatically, or use the separate replay command
below to continue a refused exercise.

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
and tag, and if Docker then lists that image with no remaining tag it removes that untagged leftover. It
refuses to load when the image ID is already present, and it never deletes an image that still has another
tag. Newly fetched layers are released after a successful case. Keep all output private. No model call
or paid service is needed.

Exit code 0 requires a clean join for all six tasks and joined coverage of collection-error, missing-test, binary,
mode and deletion. F6 joins with its semantic defect. Its separate deletion control must seal `hold` with the sole
reason that the fail-to-pass report is missing. F8 covers joined deletion by removing
`pandas/core/reshape/concat.py` from the candidate. Each task writes `evidence.json`, including the separate F6
control outcome, and `batch.json` lists acceptance problems.
