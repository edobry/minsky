# Development profiles: how a benchmark task is checked, tested and admitted

`evals/agent/profile.py` answers, for one task of the pinned suite: which commands check and test
its repository, which folders are copied into the development container, which grading tests the
agent may run, and whether the task can be run at all. It reads the task's folder, joins what it
finds with the toolchain of the repository, and compares the result with the record an earlier
preflight wrote.

This page is the specification the TypeScript port, `evals/agent/profile.ts`, is held to. The
method of the port, and how to run its checks, is in
[the porting guide](../../evals-typescript-port.md). The Go repositories and the two repositories
of `js_profiles.py` have pages of their own: [Go](golang.md), [WebClients and
Tutanota](js-profiles.md).

## Which code runs

The Python runs. The TypeScript is used by nothing but its checks, until the programs that call it
(`task_preflight.py`, `development.py`, `client.py`, `matrix.py` and others) are ported and
switched. While the Harbor adapter stays Python it imports `profile`, so the Python file stays too.

## Names

| Python                        | TypeScript                                          |
| ----------------------------- | --------------------------------------------------- |
| `ROOT`, `DEV`                 | the same                                            |
| `SUITE`                       | `SUITE`, computed by `suiteFolder`                  |
| `RECORDS`                     | `RECORDS`                                           |
| `BUN_MOUNTS`, `PYTEST`        | the same, in `toolchains.ts`                        |
| `PY_COMPILE`                  | `PY_COMPILE`, in `toolchains.ts`                    |
| `py_compile_roots`            | `pyCompileRoots`, in `toolchains.ts`                |
| `TOOLCHAINS`, `DEV_MEMORY_MB` | the same as `Map`s, in `toolchains.ts`              |
| `PUBLIC_TEST`                 | `PUBLIC_TEST` (a `Map`), in `toolchains.ts`         |
| `SUBMISSION_EXCLUDED`         | `SUBMISSION_EXCLUDED`                               |
| `host`                        | `host`                                              |
| `dev_memory_mb`               | `devMemoryMb`                                       |
| `task_dev_memory_mb`          | `taskDevMemoryMb`                                   |
| `task_memory_mb`              | `taskMemoryMb(task, suite)`                         |
| `Unsupported`                 | a `PyError` of that class                           |
| `Profile`                     | the interface `Profile`                             |
| `Profile.path`                | `profilePath(profile, suite)`                       |
| `Profile.to_json`             | `profileToJson(profile)`                            |
| `patch_files`                 | `patchFiles`, which returns `{ modified, created }` |
| `repository`                  | `repository`                                        |
| `under`                       | `under`                                             |
| `colocated_test`              | `colocatedTest`                                     |
| `synced`                      | `synced`                                            |
| `resolve(task, suite=None)`   | `resolve(task, suite)`                              |
| `record_path`                 | `recordPath(task, records)`                         |
| `load(task)`                  | `load(task, { records, suite })`                    |
| `stale_field`                 | `staleField`                                        |

Where the Python reads the module globals `SUITE` and `RECORDS`, the port takes them as an argument
with that default. Python's tests replace the globals; the port's tests pass the argument.
`hard51.py` also empties and refills `TOOLCHAINS` and `PUBLIC_TEST` for the time of a comparison.
The port's maps are read-only, and how `hard51` gets its reduced set is settled when it is ported.

The fields of a profile keep their Python names, because they are the keys of the records on disk.

## Side effects and inputs from outside

- When the module is loaded it reads the environment variable `MINSKY_EVALS_SUITE`, once.
- `resolve`, `load` and `task_memory_mb` read files. Nothing is written and nothing is started.
- Files are read as UTF-8, and `\r\n` and a lone `\r` are read as `\n`. (Python's `read_text`
  without an encoding takes the encoding of the locale. It is UTF-8 on macOS and in the containers
  the benchmark runs in; another locale is not covered.)

## Behaviour

### Where things are

`ROOT` is the folder `evals`, with links resolved. `SUITE` is `evals/suite/v2/tasks`, or, when
`MINSKY_EVALS_SUITE` is set and not empty, `v2/tasks` below that folder: a leading `~` is the home
folder, a relative path starts at the working folder, and links are resolved as far as the path
exists. A task may be given as a path everywhere; only its last part counts.

### `patch_files(text)`

Cuts a git diff at every line that starts with `diff --git ` and reads the header of each piece,
`diff --git a/<old> b/<new>`. The file is named `<new>`. It is created when the piece has a line
that starts with `new file mode`, or the text `--- /dev/null` at the start of a line; otherwise it is
modified, a deleted or renamed file included. A header with a space or a quote in a name does not
have the form and its piece is passed over (L-024 in [the
ledger](../../../evals/parity/LEDGER.md)).

### `repository(task)`

The name of a task is `instance_<organization>__<repository>-<ten or more hex digits>...`. The
repository is the shortest text that fits: `instance_a__c-0123456789-d-0123456789` is of `c`. Any
other name raises `Unsupported`.

### `resolve(task, suite)`

Returns the profile, or raises `Unsupported` with the first reason in this order:

1. there is no file `task.toml` in the task's folder;
2. the name is no task name;
3. the repository has no toolchain;
4. the image named in `task.toml` is not tagged with the task's name;
5. the grading test patch touches a path outside the synced roots;
6. the reference patch changes nothing;
7. it changes a path outside the editable roots and the assets;
8. it changes a path a submission never carries (`SUBMISSION_EXCLUDED`);
9. the grading patch modifies no test the runner can execute.

A reason that lists paths lists them in the order of the patch, modified ones first. `public_tests`
are the modified files that match the repository's pattern in `PUBLIC_TEST`, or all of them for a
repository without a pattern (Element Web and NodeBB), sorted. `hidden_tests` are the created files,
sorted. The other fields are the toolchain's, and a field it lacks takes its default.

What is not a reason raises as it comes: a patch that is missing (`FileNotFoundError`), a
`task.toml` that is no TOML (`TOMLDecodeError`), one without the image (`KeyError`), an image that is
no str (`AttributeError`).

`SUBMISSION_EXCLUDED` ignores case as Python does, so `TEST`, `ſpec` and `fıxtures` are excluded
names too.

### `load(task)` and `stale_field(data, fresh)`

`load` reads `<records>/<task>.json`. It raises `Unsupported` when there is no such file, and when
its `status` is not `supported`; that message carries the record's `task` and its `reasons` joined
with `; `. It then builds the profile from the record, leaving out keys that are no field, and
raises `TypeError` when a field without a default is missing.

The record is then compared with the freshly resolved profile. `stale_field` names the first of
`image`, `public_tests`, `hidden_tests`, `check`, `lint`, `test`, `roots`, `editable`, `mounts`,
`compose`, `env` and, only when the record has it, `assets`, whose value differs; then `revision`
when the record's revision is not 40 hex digits in lower case; otherwise `None`. `load` turns both
into `Unsupported`. The other fields (`language`, `runner`, `control`, `hook_typecheck`) are taken
from the record as they are and are not compared, so a change to one of them in the toolchain does
not make a record stale (L-025).

### Memory

`dev_memory_mb` and `task_dev_memory_mb` look up the limit of a repository's development container.
`task_memory_mb` is `int(...)` of `environment.memory_mb` in `task.toml`: a float loses its
fraction, and a str is read as a number.

## Invariants

- `PY_COMPILE` and `py_compile_roots('lib')` do the same and are written differently. The first is
  in Ansible's records, so its bytes must not change.
- A profile holds no path of this machine: mounts and Compose files are relative to `ROOT`.

## Evidence

| Statement                    | Rests on                                                                                                                         |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Every constant and toolchain | the recording `profile.constants`                                                                                                |
| Where things are             | `profile.suite_folder`, `profile.host`; `record_path` through `profile.load`                                                     |
| Patches, names, paths        | `profile.patch_files`, `.repository`, `.under`, `.colocated_test`, `.synced`                                                     |
| `resolve`                    | `profile.resolve`, with the messages compared; every task of the pinned suite in a live run                                      |
| `load`, `stale_field`        | `profile.load`, `profile.stale_field`; `profile.stale_record`, Python's answer for each tracked preflight record, compared in CI |
| Memory                       | `profile.task_memory_mb`, `.dev_memory_mb`, `.task_dev_memory_mb`                                                                |

Every line inside a function of `profile.py` is run by a recorded input.

## Python tests and where they went

No Python test file is about this module alone. The tests whose subject it is are ported to
`evals/agent/profile.test.ts`:

- `test_python_repos.py`: `OpenLibraryProfileTests` and `QutebrowserProfileTests` as far as they
  resolve a profile, and `CompileCheckTests`, which runs the check of a profile on real files.
- `test_hard51.py`: `ProfileAssetTests`, `AnsibleProfileTests` and `LoadCompatibilityTests` likewise,
  and `SuiteOverrideTests.test_minsky_evals_suite_moves_every_task_path` for `SUITE` of this module.
- `test_development.py`: `test_profiles_and_records_hold_no_machine_paths`,
  `test_no_constants_leak_across_tasks`, `test_unsupported_tasks_are_rejected_with_reasons`,
  `test_patch_files`, `test_load_refuses_unapproved_or_stale_records` and
  `test_limits_are_per_repository_and_shared_by_both_arms`. They read two folders of the pinned
  suite; the ported ones build the same folders. What `test_profiles_come_from_each_task` states
  about the two real folders is part of the comparison of every task of the suite.

The profiles of the Go repositories and of WebClients and Tutanota are tested with
[their](golang.md#python-tests-and-where-they-went)
[modules](js-profiles.md#python-tests-and-where-they-went).

Not ported here, and moving with the module they test: every assertion about a prompt or a command
(`development.py`), `BeforeBaselineTests` and the other tests of `hard51.py`, the look into
`development.py` in `test_no_constants_leak_across_tasks`, `SUITE` of `task_preflight.py`, and what
`test_harness_preflight.py` and `test_screen_split.py` use profiles for.

## What this does not cover

- A preflight record whose fields have other types than the preflight writes. Python carries such
  a value along; the port refuses it with an ordinary error (L-026).
- `~name` in `MINSKY_EVALS_SUITE`, the home folder of another user, and a link that leads to itself
  (L-026).
- A locale that is not UTF-8.
- The message of a file that cannot be read. Its class is compared.
