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
`split.json` to either inventory command. The committed files were made with mt#5456's frozen split,
which contains no HARD-51 task, so they are the same with or without it.

The offline controls for one task run against that same checkout and need its image pulled first
(`docker pull --platform linux/amd64 <docker_image from its task.toml>`; see `pilot/preflight.md`).
For example, the Element Web task:

```sh
TASK=instance_element-hq__element-web-772df3021201d9c73835a626df8dcb6334ad9a3e-vnan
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

Measured on December 19, 2026 with mt#5456's frozen screen split excluded. No HARD-51 task was in that split.

| | before | after |
| --- | ---: | ---: |
| `supported` (fresh, offline controls pass) | 0 | 5 |
| `preflight-rejected` | 0 | 1 |
| `control` | 1 | 1 |
| `prior-exposure` | 3 | 3 |
| `edit-restriction` | 1 | 0 |
| `no-public-test` | 0 | 3 |
| `no-toolchain` | 46 | 38 |

The five supported tasks are element-web 772df302 (now possible because `res/css` is an asset root)
and ansible d33bedc4, d62496fe, de5858f4 and e9e60012 (the new ansible profile). In every one the
unchanged checkout scored 0 and the reference 1 under the task's own verifier, both trials executed the
same test set, and the deliberate syntax or type error surfaced in the development check. 772df302 was
reproduced from the isolated checkout through `MINSKY_EVALS_SUITE`. Flags: 772df302 has `obsolete-test` and
`obsolete-snapshot` (and one test skipped in the source on both trials, outside the graded set), and
e9e60012 has `obsolete-test` (see `pilot/preflight.md`).

Blocked:

- **ansible b748edea** (`preflight-rejected`): every development check passes, and Harbor scores nop 0
  and the reference 1, but the unchanged checkout executes 41 tests against the reference's 46. The
  five extra tests are graded, and they come from a hidden test module that cannot be collected before
  the fix. The same-test-set control rejects that. Next step: accepting it would need an explicit,
  separately reviewed exception to that control, not a change made here.
- **ansible 40ade1f8, c1f2df47, d72025be** (`no-public-test`): every unit test their grading patch
  touches is new and therefore hidden, so the agent would have no test to run. Next step: none within
  this harness's rules. Exposing a hidden test is not an option.

The remaining 38 are in repositories with no profile: openlibrary 8, flipt 7, teleport 6,
webclients 5, qutebrowser 4, vuls 4, navidrome 3, tutanota 1. Supporting another repository means a
profile for its toolchain, checked against its image as the ansible one was. The next candidates are
the two Go repositories with the most multi-file tasks that have public tests (flipt and vuls) and
openlibrary, which uses pytest like ansible.

## Limits

- `before.json` is computed with the current classifier and the old toolchain data; it is not a
  historical artifact, and it reads no preflight records.
- A `supported` row means the offline controls passed on this host (arm64 Mac, amd64 images under
  emulation). It says nothing about how hard the task is for a model.
- The ansible check is a syntax compile of `lib`, not a linter: the images carry no pyflakes, pylint
  or mypy, and the development container has no network to install one.
