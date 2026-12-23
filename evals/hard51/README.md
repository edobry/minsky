# HARD-51 coverage inventory

`inventory.json` classifies every task in the SWE-bench Pro V2 HARD-51 list at suite commit
`66f92766bba642462d4bbe5479e83f91f9211862`: whether this harness can run it offline today and, if not,
the first reason it cannot. `before.json` is the same inventory under the toolchains that existed before
the HARD-51 work (no asset roots, only the element-web and NodeBB profiles), so the two files together are the coverage diff.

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
| `supported` (fresh, offline controls pass) | 0 | 8 |
| `preflight-rejected` | 0 | 20 |
| `control` | 1 | 1 |
| `prior-exposure` | 3 | 3 |
| `edit-restriction` | 1 | 5 |
| `test-outside-roots` | 0 | 2 |
| `no-public-test` | 0 | 8 |
| `single-file` | 0 | 4 |
| `no-toolchain` | 46 | 0 |

The four supported tasks are ansible d33bedc4, d62496fe, de5858f4 and e9e60012, made possible by the
new ansible profile. In each one, the unchanged checkout scored 0 and the reference 1 under the task's own
verifier. Both trials executed the same tests, the reference passed every test it ran, and the
deliberate syntax error surfaced in the development check. e9e60012 is flagged `obsolete-test`
(see `pilot/preflight.md`).

Four more come from the Open Library and qutebrowser profiles: openlibrary 53d376b1, 6e889f4a and
b67138b3, and qutebrowser c09e1439, under the same controls. The Harbor `nop` trial scored 0 and
`oracle` 1 on each, executing the same tests (8, 17, 64 and 105). b67138b3 is flagged `obsolete-test`:
two MARC parser test files fail against the reference until the grading patch updates them. Every
development command ran inside the 3,072 MiB container limit; no peak was recorded.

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
- **openlibrary 322d7a46** (`preflight-rejected`): every development check passes, and the reference
  passes all 11 graded tests in `openlibrary/tests/solr/test_update_work.py`. That module cannot be
  collected before the fix, so the unchanged checkout's verifier reports no test results at all. The
  control rejects a trial with an empty verdict before it compares the two trials' test sets, so this is
  a different gate from ansible b748edea's. Next step: none under the current rules. An empty verdict
  cannot be told apart from a broken verifier, and accepting one would need a separately reviewed change
  to that gate.
- **openlibrary 7cbfb812** (`edit-restriction`, also `no-public-test`): the reference edits `conf/`,
  outside every editable and asset root, and its three grading tests are all new, so the agent would
  have no test to run. An asset root for `conf/` would clear only the first gate; the second has no
  next step within this harness's rules, as for the `no-public-test` rows below.
- **qutebrowser e70f5b03** (`edit-restriction`): the reference edits `doc/changelog.asciidoc`, at the top
  of `doc/` and so outside the `doc/help` asset root. It has one public test. Next step: an asset root
  for the changelog, checked against its image.
- **openlibrary 0dc5b20f and 630221ab** (`no-public-test`): their grading tests are all new. Same as the
  ansible rows below.
- **ansible 40ade1f8, c1f2df47, d72025be** (`no-public-test`): every unit test their grading patch
  touches is new and therefore hidden, so the agent would have no test to run. Next step: none within
  this harness's rules. Exposing a hidden test is not an option.

openlibrary a48fd6ba and qutebrowser 3e21c821 and deeb15d6 are `single-file`.

JavaScript and TypeScript (`agent/js_profiles.py`): the WebClients (5) and tutanota (1) rows now have
profiles. Neither adds a supported task on this host. Each row with a public test passes every development
check offline, and each fails only in the task's own verifier, for reasons that come from running amd64 images
under emulation:

- **webclients 715dbd4e** (`preflight-rejected`): the type check (`tsc -p packages/components`, 983 files)
  is clean at baseline and surfaces the deliberate TS2322 error; the public Jest file passes 3 of 3 on the
  unchanged checkout and 5 of 5 with the reference and updated tests. In Harbor the reference scored 0: the
  verifier's cold run took 533 s with coverage on, the first graded test exceeded Jest's 5 s default timeout,
  and two later tests failed after it. The same tests pass in the development container. Next step: a host
  that runs the image natively, or an explicit decision to accept a timing-dependent oracle; re-running until
  it passes is not one.
- **tutanota f373ac38** (`preflight-rejected`): type check and control as above; the six public suites run
  257 tests on the unchanged checkout and 262 with the reference, all passing. In Harbor both trials executed
  no tests: the verifier's own esbuild, an amd64 Go binary, crashes in the Go runtime (`fatal error:
  lfstack.push`) under emulation before any test runs. Next step: a native amd64 host; the verifier is the
  suite's and is not edited here.
- **webclients 08bb0991, 5f0745dd** (`edit-restriction`): the reference edits `applications/storybook` and
  `packages/testing`, outside the editable roots. Neither has a public test either.
- **webclients c5a2089c, e65cc5f3** (`test-outside-roots`): their tests are in `applications/drive` and
  `applications/mail`, separate projects that the profile's type check and Jest command do not cover.
  c5a2089c also edits a single file, and e65cc5f3's only graded test is new.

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
- **Preflighted and rejected (15):** every other Go task, each in its own image: flipt 2ca5dfb3,
  3d5a345f, 524f2773, c188284f, cd18e54a and e2bd19da; navidrome 69e0a266, 874b17b8 and bf2bcb12;
  teleport 2b15263e and 65438e6e; vuls 5af1a227, ca3f6b1d, e1fab805 and ef2be3d6. In all 15, the
  negative control did not surface: `gofmt` aborted with the Go runtime error
  `lfstack.push invalid packing` instead of reporting the deliberate syntax error. The same abort
  occurred in five of five direct `gofmt` runs in the flipt 524f2773 image, including with
  `GOMAXPROCS=1`. Each record in `pilot/preflight/` keeps its failing output.

The abort comes from the host, not from the profiles. Docker Desktop on this Mac has its
Rosetta setting enabled, but the VM's `binfmt_misc` registers amd64 binaries to
`/usr/bin/qemu-x86_64` and there is no Rosetta entry, so these images run under QEMU user-mode
emulation. The error matches a known Go-runtime failure under QEMU
([qemu#2560](https://gitlab.com/qemu-project/qemu/-/issues/2560),
[golang/go#54104](https://github.com/golang/go/issues/54104)). It is the same runtime failure that stops tutanota's amd64 esbuild above. Every gate is unchanged; no Go
task is reported as supported until its controls pass on an amd64 host or under working Rosetta
translation. The development memory limits for the Go repositories (4 GiB, and 6 GiB for teleport)
are provisional because no run reached the test step to measure them.

Every HARD-51 repository now has a profile.

## Offline inputs for tutanota

The tutanota test command mounts two inputs from `pilot/dev/` (not committed, like the Bun binary). With the task
image pulled, `sh hard51/tutanota-inputs.sh` (from `evals/`) builds both and fails unless every hash below matches:

- `pilot/dev/esbuild-arm64`: `@esbuild/linux-arm64` 0.17.15, the version in the image, from the npm
  registry (`bin/esbuild` of the tarball whose sha512 integrity the registry lists; the binary's sha256 is
  `a4b8293dd4d8f6695521db082ae66f2405c74772098514ed0be742bb2ca98dd1`). The image's own amd64 esbuild
  crashes under emulation.
- `pilot/dev/tutanota-native/`: `better-sqlite3-7.5.0-linux.node` (sha256 `9ad60a22044271ee6c4dfe77ca0cdea03f39de345788fcb2ce70899d33f34bfa`) and
  `keytar-7.7.0-linux.node` (sha256 `d179a81d26c2416a10de1b56ba773c644aa3b11f8f56fdfa88a9313a3b6853ca`), built inside the pinned image by its own test build
  with the network off and `npm_config_nodedir` pointing at the Node v18.20.8 headers from nodejs.org (the
  tarball's sha256 `10ef9e563840b5be0f291a114afb726523178ee5f51d23bf532d28f22c23bce9` matches the release's `SHASUMS256.txt`). The test command copies
  them into the gitignored `test/native-cache/node/`, where the build looks before compiling.

It builds only the requested suites: the full suite takes minutes under emulation and holds clock- and
timing-dependent tests unrelated to any one task (two failed in otherwise clean runs).

## Limits

- `before.json` is computed with the current classifier and the old toolchain data; it is not a
  historical artifact, and it reads no preflight records.
- Go images do not run on this host (see above), so the Go profiles are checked only against
  host Go on a fixture module (`agent/test_golang.py`) and by the rejected preflights.
- A `supported` row means the offline controls passed on this host (arm64 Mac, amd64 images under
  emulation). It says nothing about how hard the task is for a model.
- WebClients' first Jest run in a fresh development container took 290 to 307 s against the 300 s limit on a
  development command; later runs take about 32 s. Preflight now rejects any task whose public test run exceeds that
  limit, so a task is not offered when the agent's first test call could time out. The 715dbd4e record predates the
  check and is rejected on its oracle result.
- `before.json` keeps only the toolchain fields the first change had (element-web and NodeBB), so a
  repository or profile field added later cannot change it.
- The Python checks (ansible, Open Library, qutebrowser) are a syntax compile of the editable tree, not a linter: the images carry no pyflakes, pylint
  or mypy, and the development container has no network to install one.
