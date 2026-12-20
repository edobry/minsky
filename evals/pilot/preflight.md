# Task preflight

Every task goes through an offline preflight before a model session spends subscription quota on it. The preflight makes no model calls. It needs Docker Desktop, the uv-managed environment and the task's image already pulled.

```sh
uv run --locked python -m agent.task_preflight TASK [TASK ...]
```

`TASK` is a directory name under `suite/v2/tasks`. To use another checkout of the pinned suite, such as the isolated one `python -m agent.hard51 checkout` makes, set `MINSKY_EVALS_SUITE` to its root (the directory holding `v2/`). Hashing, profile resolution, the container checks and the Harbor controls then all read that checkout. Each run writes `pilot/preflight/TASK.json`. `./dev-pilot TASK` refuses a task unless that record says `supported`. The Harbor controls reserve their two task containers' memory in the Docker host's ledger (see the README's development container memory section), beside whatever `pilot/matrix.py --execute`, `./dev-pilot` or another preflight has reserved, and never wait for it: if the reservation does not fit, or a launcher from an older checkout holds the host exclusively, the task is recorded `deferred` (or an existing record is left untouched) and the run can simply be repeated later. Add `--skip-controls` to check the development container without the Harbor controls; the record then says `unverified` and `./dev-pilot` still refuses it.

## What the agent is told

Every arm on every provider gets the same development instructions from `agent/development.py`: the `./dev check`, `./dev lint` and `./dev test <test file>` interface, the synced roots, and a request to run `./dev check` and the tests it judges relevant before finishing. The instructions name no test file. The agent chooses tests from the public checkout and the issue. Which paths `./dev test` accepts depends on the repository's layout. Where tests have their own synced root that the agent cannot edit (Element Web, NodeBB, ansible, qutebrowser), it accepts any existing file under that root. Open Library keeps its tests beside the code inside its editable roots, so there it accepts only paths matching its test-module pattern (`tests/**/test_*.py` under `openlibrary` or `scripts`), and nothing outside those roots. These rules govern only what the agent may run; they are separate from the preflight's own public-test selection below. The grading patch's test selection (the public and hidden tests below) is used only by preflight and the grader.

The instructions carry a protocol id, `development.PROTOCOL` (currently `unguided-1`). The adapter passes it to the client, which records it as `dev_protocol` and includes it in the harness fingerprint, so a frozen run cannot mix protocols. `pilot/summary.ts` adds it to the comparison key. Development trials recorded without it ran the earlier guided instructions, which asked the agent to run the grading-modified test files; they appear as `guided-unrecorded` and never pool or pair with unguided trials. `agent.verify_matrix_launch` fails a trial that recorded another protocol or whose instructions named a grading test.

## What it resolves per task

The development profile comes from the task's own pinned files, not from constants in the adapter. `agent/profile.py` reads:

- the image from `task.toml`,
- the public tests: existing test files that the grading patch modifies, so their original versions are visible to the agent. They are private preflight controls: the development prompt never names them (see below),
- the hidden tests: files the grading patch creates, which must not exist in the checkout,
- the source roots that sync into the container and the editable roots that may appear in a submitted patch,
- any asset roots: non-code directories a reference fix edits alongside the code. They sync and may appear in a submitted patch like an editable root, but are never a lint, check or test target.

The repository's toolchain supplies the project check, lint and test commands, read-only mounts and any Docker Compose override. Element Web uses its TypeScript compiler, ESLint and Jest. NodeBB uses its own ESLint configuration, Mocha and Redis with the jemalloc build in `pilot/allocator`. Element Web's asset root is `res/css` (stylesheets); `res/img` and `res/themes` stay excluded. Ansible uses the image's Python and pytest: its project check compiles every module under `lib` without writing bytecode, because the images carry no Python linter, and its asset root is `changelogs/fragments` (release-note YAML). Open Library and qutebrowser also use the image's Python and pytest, with the same syntax-compile check over their editable trees (`openlibrary` and `scripts`; `qutebrowser`). Open Library runs with `PYTHONPATH=/app` as its verifier does. qutebrowser's unit tests need an X display: they run under `xvfb-run -a` with the pytest-xvfb plugin turned off (its own X server crashes at exit and fails a fully passing run) and Qt on the offscreen platform, and its asset root is `doc/help`. WebClients (`agent/js_profiles.py`) type-checks `packages/components` with its TypeScript compiler and runs Jest from that workspace; only its co-located `*.test.ts(x)` files are public tests, so the mail and drive applications and the Karma specs under `packages/shared` are outside its roots. Tutanota type-checks the project and runs its own `otest` runner over only the requested suites from `test/tests/Suite.ts`, with two mounted inputs built by `hard51/tutanota-inputs.sh`; its asset root is `doc`. A task from any other repository, a grading patch outside the synced roots, a reference patch outside the editable roots or a task with no public test file is rejected with the reason in its record.

The preflight then fills in the source revision from the image and the baseline output of the project check.

## What it checks

1. The task files match the pinned suite's `SHA256SUMS`.
2. The image's checkout is clean, its revision matches any earlier approved record, the public tests exist and the hidden tests do not.
3. The project check's baseline output matches any earlier approved record exactly. For the Element Web search task the earlier record is `pilot/dev/known.txt`.
4. A deliberate error written into an editable root surfaces as a new diagnostic (TS2322 for TypeScript, `no-undef` for NodeBB, `SyntaxError` for the Python repositories), and the output returns to the baseline once it is removed.
5. The public tests run on the unchanged checkout. A run with no reported test count fails, and so does a pytest run that only skipped or failed at collection: only passed, failed, xfailed and xpassed tests count as executed. Any public test run that takes longer than the development command limit (300 s, `COMMAND_SECONDS` in `agent/development.py`) also fails, because the agent's `./dev test` would time out on it; the first run is the cold one.
6. The reference solution is applied. The project check and public tests run against the original tests, then again after the grading test patch.
7. Harbor runs its built-in `nop` and `oracle` agents through the task's own verifier. The unchanged checkout must score 0, the reference 1, both trials must finish without exceptions and execute the same non-empty test set. The reference must pass every test it executes, and when the task lists its graded tests (`fail_to_pass` and `pass_to_pass` in `tests/config.json`, JSON or Python-literal lists) every one of them must be among those passes. A skipped test is not a pass. A task whose unchanged checkout runs fewer tests, for example because a hidden test module cannot import before the fix, is rejected. When the only tests the reference did not pass were skipped on both trials and lie outside the graded set, the rejection says so, so the evidence for any future exception is kept; the task is still rejected.

## Obsolete-test conflicts

A reference solution sometimes changes an interface that an original test still uses, and the grading patch replaces that test. Diagnostics or test failures that the reference introduces in a public test file and that disappear with the grading patch are recorded under `obsolete_test_diagnostics` or `obsolete_test_files_runtime` and flag the task `obsolete-test`. The task stays usable. Read those diagnostics as expected when they appear in an agent's development feedback. A diagnostic that remains after the grading patch rejects the task.

A grading patch can also delete or rename a Jest snapshot test without touching its `.snap` file. Every test then passes, but Jest in CI mode exits 1 because the snapshot file holds entries no test checked. The reference must still exit 0 with the updated tests, so the task is rejected. When Jest's summary shows obsolete snapshots as the only cause (no failed or skipped suite or test, no failed, written or removed snapshot), the count is recorded as `obsolete_snapshots` and the rejection names it.

For ansible, only modified unit test modules (`test/units/**/test_*.py`) are public tests. Grading patches also edit integration YAML, sanity ignore lists and `ansible-test` helpers, which pytest cannot run and the upstream verifier does not select.

Open Library keeps its tests beside the code (`openlibrary/**/tests/test_*.py`, and the same under `scripts`), so `./dev test` accepts a file there when it matches that pattern; other paths inside the editable tree are refused. For qutebrowser only modified unit test modules (`tests/unit/**/test_*.py`) are public tests; end-to-end features and helpers are not, as the verifier deselects them.

## Isolation

Development containers have no network and no mounts containing source, settings, credentials or the Docker socket. The grading test patch is applied only inside the preflight's own throwaway container and by Harbor's verifier. It is never copied into an agent checkout. Submitted patches still pass through `make_patch` in `agent/adapter.py`, which drops test, configuration and tool paths before the patch reaches the grading container.

## Reproducing elsewhere

Another agent or a CI runner on an arm64 Mac with Docker Desktop needs this directory, the suite checkout at commit `66f92766bba642462d4bbe5479e83f91f9211862`, the task images, `pilot/dev/bun` and `pilot/dev/arm` (Linux arm64 Bun and its libraries), for NodeBB the jemalloc build from `pilot/allocator/build`, and for tutanota `pilot/dev/esbuild-arm64` and `pilot/dev/tutanota-native/`, which `sh hard51/tutanota-inputs.sh` builds from nodejs.org, the npm registry and the pulled task image and checks against recorded hashes. Run `uv run --locked python -m unittest agent.test_development` first; it needs no Docker. Preflight records store mount sources and Compose files relative to this directory and are resolved on the machine that uses them, so the committed records are portable. The Harbor configs and control logs that preflight and `./dev-pilot` generate hold absolute paths and are written under `jobs/`, which is not committed. The Compose override in `pilot/allocator/compose.yaml` holds no machine path: it anchors the jemalloc bind on `MINSKY_EVALS_ROOT`, which preflight and every launcher set to this directory. A manual `harbor run` against a NodeBB config needs `MINSKY_EVALS_ROOT="$PWD"` from here, and Compose refuses to start without it.
