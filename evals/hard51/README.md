# HARD-51 coverage inventory

`inventory.json` classifies every task in the SWE-bench Pro V2 HARD-51 list at suite commit
`66f92766bba642462d4bbe5479e83f91f9211862`: whether this harness can run it offline today and, if not,
the first reason it cannot. `before.json` is the same inventory under the toolchains that existed before
this change (no asset roots, no ansible profile), so the two files together are the coverage diff.

Both files hold only task ids, repository names, counts and directory prefixes two levels deep. They
contain no task statements, patch hunks, test names, test output or file names from the reference or
grading patches, so they can be committed without exposing benchmark content.

## Reproducing

Run from `evals/`. Nothing here calls a model.

```sh
# An isolated sparse checkout of the pinned suite: the HARD-51 task directories and v2 metadata only.
# Refuses an existing destination; never touches evals/suite.
uv run --locked python -m agent.hard51 checkout ~/.local/share/minsky-eval-runs/hard51/suite

# The inventory. --screen-split excludes tasks a screening run has already selected (read-only).
uv run --locked python -m agent.hard51 inventory --suite ~/.local/share/minsky-eval-runs/hard51/suite \
    [--screen-split PATH/TO/split.json] --out hard51/inventory.json

# Offline controls for one task (needs its image pulled; see pilot/preflight.md).
uv run --locked python -m agent.task_preflight TASK
```

The task list comes from `v2/hard51_ids.txt` in the commit's own tree, not from the checkout, so a
missing or deleted task directory is reported as `missing` or `hash-mismatch` rather than silently
dropped. The inventory refuses to write unless it finds exactly 51 distinct ids.

## Categories

Each task gets the first category that applies, in this order:

| Category | Meaning |
| --- | --- |
| `missing` | the task directory is not in the commit's tree |
| `hash-mismatch` | a checked-out file is absent or differs from `v2/SHA256SUMS` |
| `control` | used as a harness control (NodeBB 8168c6c4) |
| `prior-exposure` | already attempted by a model in an earlier pilot |
| `screen-split` | selected into an in-flight screening split |
| `no-toolchain` | its repository has no development profile in `agent/profile.py` |
| `test-outside-roots` | the grading patch touches files outside the profile's synced roots |
| `edit-restriction` | the reference patch edits files outside the profile's editable and asset roots |
| `no-public-test` | the grading patch modifies no existing test file, so the agent sees none |
| `single-file` | the reference fix touches one production file |
| `supported` | the offline preflight passed: checks, public tests, nop scored 0 and oracle 1 |
| `preflight-rejected` | the preflight ran and failed; `preflight_reasons` says which step |
| `preflight-unverified` | preflight ran with `--skip-controls` |
| `needs-preflight` | runnable by profile, not yet preflighted (or deferred because the Docker host was busy) |

`receipt` on a preflighted row records what each control ran and scored: test counts and exit codes
for the unchanged checkout and the reference solution before and after the grading patch, and the
Harbor `nop` and `oracle` rewards with executed and passed counts.

## Coverage

Measured on December 19, 2026 with mt#5456's frozen screen split excluded. No HARD-51 task was in that split.

| | before | after |
| --- | ---: | ---: |
| `supported` (fresh, offline controls pass) | 0 | 6 |
| `control` | 1 | 1 |
| `prior-exposure` | 3 | 3 |
| `edit-restriction` | 1 | 0 |
| `no-public-test` | 0 | 3 |
| `no-toolchain` | 46 | 38 |

The six supported tasks are element-web 772df302 (now possible because `res/css` is an asset root) and
ansible b748edea, d33bedc4, d62496fe, de5858f4 and e9e60012 (the new ansible profile). In every one,
the unchanged checkout scored 0 and the reference 1 under the task's own verifier, and the
deliberate syntax or type error surfaced in the development check. Three carry flags: 772df302
`obsolete-test` and `obsolete-snapshot`, and b748edea and e9e60012 `obsolete-test` (see
`pilot/preflight.md`). The other three ansible tasks (40ade1f8, c1f2df47, d72025be) are
`no-public-test`. Every unit test their grading patch touches is new and therefore hidden, so the agent
would see no test to run.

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
