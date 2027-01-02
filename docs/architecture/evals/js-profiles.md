# JavaScript and TypeScript repositories of the benchmark: WebClients and Tutanota

`evals/agent/js_profiles.py` holds the development profiles of two repositories of the benchmark,
Proton Mail's WebClients (`webclients`) and Tutanota (`tutanota`), and reads the output of
Tutanota's test runner, `otest`. Like [`golang.py`](golang.md) it builds commands that others run
and reads text others captured. It starts nothing and reads no file.

This page is the specification the TypeScript port, `evals/agent/js_profiles.ts`, is held to. The
method of the port, and how to run its checks, is in
[the porting guide](../../evals-typescript-port.md).

## Which code runs

The Python runs. The TypeScript is used by nothing but its checks and the port of
[`profile.py`](profile.md), until the programs that use the profiles are ported and switched.

## Names

| Python            | TypeScript                | Used outside the module by            |
| ----------------- | ------------------------- | ------------------------------------- |
| `ANSI`            | `ANSI`                    | nobody                                |
| `WEBCLIENTS_TEST` | `WEBCLIENTS_TEST`         | tests only, and through `TOOLCHAINS`  |
| `TUTANOTA_TEST`   | `TUTANOTA_TEST`           | tests only, and through `TOOLCHAINS`  |
| `TUTANOTA_MOUNTS` | `TUTANOTA_MOUNTS`         | tests only, and through `TOOLCHAINS`  |
| `TOOLCHAINS`      | `TOOLCHAINS` (a `Map`)    | `profile.py`                          |
| `PUBLIC_TEST`     | `PUBLIC_TEST` (a `Map`)   | `profile.py`, `development.py`        |
| `DEV_MEMORY_MB`   | `DEV_MEMORY_MB` (a `Map`) | `profile.py`                          |
| `RUNNERS`         | `RUNNERS`                 | `development.py`, `task_preflight.py` |
| `otest_counts`    | `otestCounts`             | tests only                            |
| `executed_tests`  | `executedTests`           | `development.py`                      |
| `failing_files`   | `failingFiles`            | `task_preflight.py`                   |
| `test_file`       | `testFile`                | `development.py`                      |

The port takes `string` and `string[]`, which is what every caller passes, and gives counts as
`bigint`. What Python does with other types is not specified. `otest_counts` returns `{}` when
there is no report; the port returns `null`.

## Behaviour

### The two scripts

`WEBCLIENTS_TEST` and `TUTANOTA_TEST` are the texts handed to `sh -c`. They are stored in preflight
records and compared with them byte for byte, so the port holds the same bytes. The second one
contains a JavaScript program for the container's Node; it is text here and is not run by any
check.

`WEBCLIENTS_TEST` checks its arguments before it touches the checkout: every file has to lie below
`packages/components/`, otherwise it prints `No Jest workspace for <file>` and exits 2, and without
a file it prints `Specify a test file` and exits 2. The ported tests run it that far under `sh`.

### Reading otest's output

- Colour codes (`ESC [`, digits and semicolons, one letter) are taken out first. A code that is cut
  short stays in the text.
- `otest_counts(out)` reads every `passing: N failing: N skipped: N` and returns the numbers of the
  last one, or `{}`. The digits may be of any script.
- `executed_tests(runner, out)` is passing plus failing, or `None` without a report. Skipped tests
  do not count, unlike in [`golang.executed`](golang.md).
- `failing_files(runner, out)` is `None` without a report. Otherwise it is the sorted list, without
  repetition, of what follows `FAIL ` on the lines that start with it, with whitespace removed at
  both ends. otest names a spec and a test, no file, so an id is `spec > path | test name`.
- Both raise `ValueError` with the runner's name for any runner but `otest`, before they read the
  output.

### `test_file(repository, path, roots)`

Whether the repository has a pattern in `PUBLIC_TEST`, the path matches it, and the path lies below
one of the roots. `$` in the two patterns also matches before a last line end, so a path that ends in
one is accepted here; the caller refuses it.

## Invariants

- Nothing here starts a process, reads a file or reads the environment.
- `mounts` of both toolchains leave out Bun, which `profile.py` adds.

## Evidence

| Statement                      | Rests on                                                                                     |
| ------------------------------ | -------------------------------------------------------------------------------------------- |
| Scripts, toolchains, constants | the recording `profile.constants`, which holds the values of all three modules               |
| otest's output                 | `js_profiles.otest_counts`, `.executed_tests`, `.failing_files`, and the ported parser tests |
| `test_file`                    | `js_profiles.test_file`                                                                      |
| The argument checks            | the ported tests that run `WEBCLIENTS_TEST` under `sh`                                       |

Every line inside a function of `js_profiles.py` is run by a recorded input.

## Python tests and where they went

Ported with this module, to `evals/agent/js_profiles.test.ts`: `OtestParserTests`,
`WebclientsWrapperTests`, and `ResolveTests` of `test_js_profiles.py` except two. The others test
another module and move with it: `CommandTests` (`development.py` and `task_preflight.py`),
`test_inventory_codes` and `test_before_toolchains_exclude_the_new_repositories` (`hard51.py`). Of
`test_tutanota_offline_inputs_are_mounted_read_only_and_ignored` the port leaves out the look into
`evals/.gitignore`, which is about that file and not about this module.

## What this does not cover

- Arguments of other types than the callers pass.
- Whether `TUTANOTA_TEST` builds and runs Tutanota's suites. That needs the pinned image and its
  offline inputs, and no check here starts a container.
