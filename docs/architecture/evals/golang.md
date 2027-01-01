# Go repositories of the benchmark: commands, results and allowed paths

`evals/agent/golang.py` says how the Go repositories of the benchmark (Flipt, Navidrome, Vuls,
Teleport) are checked and tested in the offline development container, reads the output of
`go test`, and decides which paths the agent under test may hand to the test and lint commands. It
starts nothing and reads no file: it builds commands that others run, and reads text others
captured.

This page is the specification the TypeScript port, `evals/agent/golang.ts`, is held to. The method
of the port, and how to run its checks, is in [the porting guide](../../evals-typescript-port.md).

## Which code runs

The Python runs. The TypeScript is used by nothing but its checks and the port of
[`profile.py`](profile.md), until the programs that use the profiles are ported and switched.

## Names

| Python          | TypeScript                      | Used outside the module by                 |
| --------------- | ------------------------------- | ------------------------------------------ |
| `RESULT`        | `RESULT`                        | tests only                                 |
| `SUMMARY`       | `SUMMARY`                       | nobody                                     |
| `TEST_FILE`     | `TEST_FILE`                     | tests only, and through `PUBLIC_TEST`      |
| `SOURCE_FILE`   | `SOURCE_FILE`                   | nobody                                     |
| `ENV`           | `ENV`                           | tests only, and copied into each toolchain |
| `test_command`  | `testCommand`                   | tests only                                 |
| `vet_command`   | `vetCommand`                    | tests only                                 |
| `syntax_check`  | `syntaxCheck`                   | tests only                                 |
| `control`       | `control`                       | tests only                                 |
| `executed`      | `executed`                      | `development.py`                           |
| `failing`       | `failing`                       | `task_preflight.py`                        |
| `check_files`   | `checkFiles`                    | `development.py`                           |
| `toolchain`     | `toolchain` (options as object) | tests only                                 |
| `FILE_ROOTS`    | `FILE_ROOTS`                    | `profile.py`                               |
| `TOOLCHAINS`    | `TOOLCHAINS` (a `Map`)          | `profile.py`                               |
| `PUBLIC_TEST`   | `PUBLIC_TEST` (a `Map`)         | `profile.py`                               |
| `DEV_MEMORY_MB` | `DEV_MEMORY_MB` (a `Map`)       | `profile.py`                               |

`_PACKAGES` is private and part of the text of two commands, so its bytes are compared there.

## The values it works on

Every caller hands these functions text and lists of text, so the port takes `string` and
`string[]`, and counts are `bigint`. What Python does with a value of another type is not specified
and not compared: `executed(None)`, for one.

The toolchains are looked up by the repository's name, which comes from the name of a task. The
port keeps them in a `Map`, because a plain JavaScript object also answers to `constructor`.

A toolchain's fields keep their Python names (`hook_typecheck`): they are the keys of the preflight
records on disk.

## Behaviour

### Commands

Each is a list of arguments. The caller adds file names at the end, after it has validated them.

- `test_command(tags)` is `sh -c <script> gotest`. The script replaces the file arguments with their
  package directories (`x/y/a_test.go` gives `./x/y`, `a_test.go` gives `./.`), each once and in
  `sort`'s order, and runs `go test -v -count=1`, then `-tags` and the tags joined by commas when
  there are any.
- `vet_command(tags)` is the same with `go vet`, and `-tags` before the packages.
- `syntax_check(dirs)` is `sh -c 'gofmt -e -l "$@" >/dev/null' gofmt` and the directories. Errors go
  to stderr with exit 2; the list of unformatted files is thrown away.
- `control(directory)` is the path `<directory>/preflight_control.go`, the text of a Go file with a
  syntax error, and `expected ')'`, which the check then reports.

The texts are stored in the preflight records and compared with them byte for byte
([`stale_field`](profile.md)), so a single changed byte makes every Go record stale. The shell text
holds one backslash before the `n` of `printf "./%s\n"`; the Python source spells it with two.

### Results

- `executed(out)` is `None` when `out` has no package summary. Otherwise it is the number of result
  lines: `--- PASS|FAIL|SKIP|ERROR: <name> (...)`, with any whitespace before it. Skipped tests and
  subtests count. A package that did not build has a summary and no result line.
- A package summary is a line that starts with `ok`, `FAIL` or `?`, then spaces or tabs, then the
  package. The line `FAIL` alone, which ends the output of a failed run, is none.
- `failing(public_tests, out)` is `None` without a package summary. Otherwise it is the sorted list,
  without repetition, of: for each package whose summary says `FAIL`, the public tests in the
  longest directory its import path ends in, or the import path when there is no such directory. A
  directory is taken from the public tests that have a slash. The length is counted in characters.
- Both patterns go by lines that end at `\n` alone, and `\s` and `\S` go by Unicode. Because `\s`
  also matches a line end, a result line can be put together from several lines of output, as
  `--- PASS:` followed by an empty line and `B (0.00s)`; that counts as one.

### Allowed paths

`check_files(op, files, roots, editable)` returns nothing or raises `ValueError`. It accepts `test`
when every file matches `TEST_FILE` and lies below a root, and `lint` when every file matches
`SOURCE_FILE`, not `TEST_FILE`, and lies below an editable root. An empty list is accepted. The
patterns allow letters and digits of every script and, because `$` also matches before a last line
end, a name that ends in one. The one caller, `development.command`, has refused a line end by
then: it asks `re.fullmatch(r'[\w./@+-]+', path)` first.

### Toolchains

`toolchain(go_roots, files, *, editable, assets, tags, control_dir)` returns the dict of a Go
repository. A file that is not in `FILE_ROOTS` raises `ValueError` with the unknown names sorted.
`editable` defaults to the Go roots; the module files are always added to it. The four entries of
`TOOLCHAINS`, `PUBLIC_TEST` (the same `TEST_FILE` for each) and `DEV_MEMORY_MB` are compared as
values.

## Invariants

- Nothing here starts a process, reads a file or reads the environment.
- No path is ever put into shell text: the scripts take paths as positional arguments.
- `editable` is a part of `roots`, and `assets` and `roots` have nothing in common (a ported test).

## Evidence

| Statement                            | Rests on                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------ |
| Every constant, toolchain and script | the recording `profile.constants`, which holds the values of all three modules       |
| Commands                             | `golang.test_command`, `golang.vet_command`, `golang.syntax_check`, `golang.control` |
| What the commands do                 | the ported tests that run them on a Go module, where a Go toolchain is on `PATH`     |
| Results                              | `golang.executed`, `golang.failing`, and the ported parser tests on captured output  |
| Allowed paths                        | `golang.check_files`, with the messages compared                                     |
| `toolchain`                          | `golang.toolchain`, `golang.toolchain.options`                                       |

Every line inside a function of `golang.py` is run by a recorded input.

## Python tests and where they went

Ported with this module, to `evals/agent/golang.test.ts`: `ParserTests` except the last one,
`RealToolchainTests` and `ProfileTests` of `test_golang.py`. The others test another module and
move with it: `test_preflight_rejects_zero_executed_tests_and_unreadable_failures`
(`task_preflight.py`), `CommandTests` (`development.py`), `SyncAndSubmissionTests` (`development.py`
and `adapter.py`), `InventoryTests` (`hard51.py`).

## What this does not cover

- Arguments of other types than the callers pass (above).
- Whether the commands suit a repository. They run in its container, which no check here starts.
