# HARD-51 coverage inventory

`inventory.json` classifies every task in the SWE-bench Pro V2 HARD-51 list at suite commit
`66f92766bba642462d4bbe5479e83f91f9211862`: whether this harness can run it offline today and, if not,
the first reason it cannot. `before.json` is the same inventory under the toolchains that existed before
this change (no asset roots, no ansible profile), so the two files together are the coverage diff.

Both files hold only task ids, repository names, counts and directory prefixes two levels deep. They
contain no task statements, patch hunks, test names, test output or file names from the reference or
grading patches, so they can be committed without exposing benchmark content.

## Reproducing

Run from `evals/`. Nothing here calls a model. Each block runs as written.

```sh
# An isolated sparse checkout of the pinned suite: the HARD-51 task directories and v2 metadata only.
# Refuses an existing destination; never touches evals/suite.
SUITE=~/.local/share/minsky-eval-runs/hard51/suite
uv run --locked python -m agent.hard51 checkout "$SUITE"

# The inventory (inventory.json) and the same tasks under the toolchains from before this change (before.json).
uv run --locked python -m agent.hard51 inventory --suite "$SUITE" --out hard51/inventory.json
uv run --locked python -m agent.hard51 inventory --suite "$SUITE" --before --out hard51/before.json
```

To exclude tasks that a screening run has already selected, add `--screen-split` with the path to that run's
`split.json` to either inventory command. The committed files were made with the parallel screening run's frozen split,
which contains no HARD-51 task, so they are the same with or without it. That split
(`pilot/screen/split.json` at that run's commit fb6d935, sha256
`e20f3dd5500ca6e73a477eddaaa49ba1851cc8a2507cc6a8b5357bb9dcbd61db`) lists 49 tasks, none of them
among the 51 ids.

The offline controls for one task run against that same checkout and need its image pulled first
(`docker pull --platform linux/amd64 <docker_image from its task.toml>`; see `pilot/preflight.md`).
For example, ansible d33bedc4:

```sh
TASK=instance_ansible__ansible-d33bedc48fdd933b5abd65a77c081876298e2f07-v0f01c69f1e2528b935359cfe578530722bca2c59
MINSKY_EVALS_SUITE="$SUITE" uv run --locked python -m agent.task_preflight "$TASK"
```

Every supported task id is in the manifest:

```sh
jq -r '.rows[] | select(.category == "supported") | .task' hard51/inventory.json
```

The task list and `SHA256SUMS` are read from the pinned commit's own tree, not from the checkout's working
files. A missing or deleted task directory is reported as `missing` or `hash-mismatch` rather than
silently dropped, and so is a file edited together with its working-tree digest, or a task file the
manifest does not list. The inventory refuses to write unless it finds exactly 51 distinct ids.
`inventory.json` reads the preflight records committed in `pilot/preflight/`, so the commands above
reproduce it from tracked inputs.

## Categories

Each task gets the first category that applies, in this order:

| Category | Meaning |
| --- | --- |
| `missing` | the task directory is not in the commit's tree |
| `hash-mismatch` | a task file is absent, differs from the pinned `v2/SHA256SUMS` or is not listed in it, or the directory holds an extra file or a symlink |
| `unreadable` | the verified task files could not be parsed |
| `control` | used as a harness control (NodeBB 8168c6c4) |
| `prior-exposure` | already attempted by a model in an earlier pilot |
| `screen-split` | selected into an in-flight screening split |
| `no-toolchain` | its repository has no development profile in `agent/profile.py` |
| `test-outside-roots` | the grading patch touches files outside the profile's synced roots |
| `edit-restriction` | the reference patch edits files outside the profile's editable and asset roots |
| `no-public-test` | the grading patch modifies no existing runnable test file, so the agent sees none |
| `image-mismatch` | `task.toml` names an image whose tag is not the task id |
| `profile-other` | the profile rejects the task for another reason |
| `single-file` | the reference fix touches one production file |
| `supported` | the offline preflight passed: checks, public tests, nop scored 0 and oracle 1 |
| `preflight-rejected` | the preflight ran and failed; `preflight_reasons` says which step |
| `preflight-unverified` | preflight ran with `--skip-controls` |
| `preflight-stale` | a supported record exists, but for another suite commit or a profile that has since changed |
| `preflight-incomplete` | a supported record lacks, or contradicts, the development checks or the nop and oracle receipts |
| `needs-preflight` | runnable by profile, not yet preflighted (or deferred because the Docker host was busy) |

`receipt` on a preflighted row records what each control ran and scored: test counts and exit codes
for the unchanged checkout and the reference solution before and after the grading patch, and the
Harbor `nop` and `oracle` rewards with executed and passed counts.

## Coverage

Measured on December 19, 2026 with the parallel screening run's frozen split excluded. No HARD-51 task was in that split.

| | before | after |
| --- | ---: | ---: |
| `supported` (fresh, offline controls pass) | 0 | 4 |
| `preflight-rejected` | 0 | 6 |
| `needs-preflight` | 0 | 11 |
| `control` | 1 | 1 |
| `prior-exposure` | 3 | 3 |
| `edit-restriction` | 1 | 1 |
| `no-public-test` | 0 | 6 |
| `single-file` | 0 | 1 |
| `no-toolchain` | 46 | 18 |

The four supported tasks are ansible d33bedc4, d62496fe, de5858f4 and e9e60012, made possible by the
new ansible profile. In each one, the unchanged checkout scored 0 and the reference 1 under the task's own
verifier. Both trials executed the same tests, the reference passed every test it ran, and the
deliberate syntax error surfaced in the development check. e9e60012 is flagged `obsolete-test`
(see `pilot/preflight.md`).

Blocked:

- **element-web 772df302** (`preflight-rejected`): the `res/css` asset root removes the edit
  restriction, and the type check and negative control pass. Two existing gates still reject it:
  - The reference with the updated tests exits 1 under Jest CI. Every one of its 57 public tests
    passes; the only cause is 3 obsolete snapshot entries left behind by tests the grading patch
    removed.
  - In an earlier run that reached Harbor, the reference passed 106 of 107 tests. The other test is skipped in the source
    on both trials and is not one of the 82 graded tests.

  Next step: either exception would change what the gates accept, which the task's spec rules out.
  Accepting this task needs an explicit decision to amend the gates. The checks that would back such
  an exception are already in the history of this change.
- **ansible b748edea** (`preflight-rejected`): every development check passes, and Harbor scores nop 0
  and the reference 1, but the unchanged checkout executes 41 tests against the reference's 46. The
  five extra tests are graded and come from a hidden test module that cannot be collected before the
  fix. The same-test-set control rejects that. Next step: accepting it would need an explicit,
  separately reviewed exception to that control.
- **ansible 40ade1f8, c1f2df47, d72025be** (`no-public-test`): every unit test their grading patch
  touches is new and therefore hidden, so the agent would have no test to run. Next step: none within
  this harness's rules. Exposing a hidden test is not an option.

### Go: flipt, navidrome, teleport, vuls

These 20 tasks now have development profiles (`agent/golang.py`): `go test -v` per package directory of
the public test files, `go vet`, and a `gofmt -e` syntax check, run with `GOPROXY=off` and
`GOTOOLCHAIN=local`, so a missing module or toolchain fails the run instead of being fetched.

- **Unsupported, with a reason that reproduces from the suite alone (5):**
  - flipt c1728053, teleport 7744f72c and f432a71a (`no-public-test`): the grading patch touches no
    existing test file.
  - teleport 1316e672 (`edit-restriction`): the reference edits files at the repository root and under
    `rfd/`, outside the `lib` and `tool` roots.
  - teleport eda668c3 (`single-file`).
- **Preflighted and rejected (4), one per repository:** flipt 524f2773, navidrome 69e0a266, teleport
  2b15263e and vuls ca3f6b1d. In all four, the negative control did not surface: `gofmt` aborted with
  the Go runtime error `lfstack.push invalid packing` instead of reporting the deliberate syntax error.
  The same abort occurred in five of five direct `gofmt` runs in the flipt image, including with
  `GOMAXPROCS=1`. Each record keeps the failing output in `pilot/preflight/`.
- **Not yet preflighted (11):** flipt 2ca5dfb3, 3d5a345f, c188284f, cd18e54a and e2bd19da;
  navidrome 874b17b8 and bf2bcb12; teleport 65438e6e; vuls 5af1a227, e1fab805 and ef2be3d6.
  They are untested, not failed.

The abort comes from the host, not from the profiles. Docker Desktop on this Mac has its
Rosetta setting enabled, but the VM's `binfmt_misc` registers amd64 binaries to
`/usr/bin/qemu-x86_64` and there is no Rosetta entry, so these images run under QEMU user-mode
emulation. The error matches a known Go-runtime failure under QEMU
([qemu#2560](https://gitlab.com/qemu-project/qemu/-/issues/2560),
[golang/go#54104](https://github.com/golang/go/issues/54104)). Every gate is unchanged; no Go
task is reported as supported until its controls pass on an amd64 host or under working Rosetta
translation. The development memory limits for the Go repositories (4 GiB, and 6 GiB for teleport)
are provisional because no run reached the test step to measure them.

The remaining 18 are in repositories with no profile: openlibrary 8, webclients 5, qutebrowser 4,
tutanota 1.

## Limits

- `before.json` is computed with the current classifier and the old toolchain data; it is not a
  historical artifact, and it reads no preflight records.
- Go images do not run on this host (see above), so the Go profiles are checked only against
  host Go on a fixture module (`agent/test_golang.py`) and by the rejected preflights.
- A `supported` row means the offline controls passed on this host (arm64 Mac, amd64 images under
  emulation). It says nothing about how hard the task is for a model.
- The ansible check is a syntax compile of `lib`, not a linter: the images carry no pyflakes, pylint
  or mypy, and the development container has no network to install one.
