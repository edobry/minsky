# Baseline of the Python tests

`python-tests.json` records how every Python test module under `evals/` behaves at one commit,
before any module is ported. A ported module's tests are compared with this record: a test that
passes here has to pass after the port, and a test that fails or is skipped here is a finding in
`../LEDGER.md`, not something the port has to turn green.

## The record

|              |                                                                                                                                           |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Commit       | `12c2d65abf4f2b8df927d3bda6dfb4544b8bb064` (`evals/` is identical at `73709cc28`, where a first run gave the same outcome for every test) |
| Python       | 3.13.18, from `uv run --locked` in `evals/`                                                                                               |
| Platform     | macOS (darwin, arm64)                                                                                                                     |
| Test modules | 89                                                                                                                                        |
| Passed       | 2,060                                                                                                                                     |
| Skipped      | 19                                                                                                                                        |
| Failed       | 10                                                                                                                                        |
| Errors       | 13                                                                                                                                        |

`python-tests.json` holds, per module: the test file and its SHA-256, the outcome of every test,
the text of each skip, failure and error, how many times the module reached for each blocked
program (`blockedCalls`), a blocked program that ran without its call being counted
(`blockedUnlogged`), and which of two import forms produced the result. It also says whether
`evals/` in the tested checkout differed from the commit: changed tracked files (none, or the
run is refused), Python files git does not know, and a count of other such files.

Modules that are not all passes: `agent.comparison.test_rescore` (1 error),
`feasibility.generic.test_generic` (2 failures), `feasibility.native.test_native` (8 errors),
`feasibility.opensandbox.test_probe` (4 failures, 4 errors, 1 skip), `instructions.test_general`
(2 failures), `instructions.test_larger` (2 failures). Skips: `agent.test_blind_submission` (14),
`agent.comparison.test_situations` (3), `agent.comparison.test_run` (1) and the one in
`feasibility.opensandbox.test_probe`. The ledger has the cause of each: L-001 to L-005 for the
failures and errors, L-006 and L-015 for the skips.

## Reproducing it

From the repository root of a checkout that has this folder:

```bash
bun evals/parity/baseline.ts --root /path/to/a/checkout/at/that/commit
```

The run takes about ten minutes and writes `python-tests.json` here. To see which test files
changed since the record:

```bash
bun evals/parity/baseline.ts --check
```

To run single modules and print the result without writing the record:

```bash
bun evals/parity/baseline.ts --only agent.test_accounting
```

A name after `--only` that is no tracked test module ends the run with an error. A full run is
refused when tracked files under `evals/` of the tested checkout differ from its commit, because
the record names that commit.

## Conditions of the run

The outcome of some tests depends on where and how they run. The record was made under these
conditions, and they are part of what it says.

- **One process per module**, started as
  `uv run --locked python <this repo>/evals/parity/unittest_report.py <module> <report>` from the
  tested checkout's `evals/`. Imports resolve as with `python -m unittest <module>`. Nine modules
  (`agent.test_paired_client*`) import only with `evals/agent` on the import path and were run
  that way; the record marks them `agent-on-path`.
- **No model, no container.** `claude`, `codex`, `docker` and `minsky` on `PATH` are stubs that log
  the call and exit 127. Each module gets stubs of its own, and the path of the log is written
  into them, so a test that starts the program with an environment of its own is counted too.
  Five modules reached for one: `agent.test_accounting` (`docker` twice, `claude` once),
  `agent.test_matrix` (`docker` once), `feasibility.generic.test_generic` (`claude` twice, `codex`
  once), `feasibility.opensandbox.test_probe` (`claude` four times, `codex` twice) and
  `feasibility.native.test_native` (`codex`, not counted). The first two pass anyway; their
  results are results under the stub.
- **What the counts leave out.** `feasibility.native.test_native` starts `codex` inside a sandbox
  where the stub could not write to the log. The record lists it under `blockedUnlogged` because
  the stub's file was read during the run; how often is not known. A count is therefore a lower
  bound. A test that replaced `PATH` altogether would reach no stub and leave no trace.
- **A stripped environment**: `PATH`, `HOME`, `LANG`, `TMPDIR`, an empty temporary
  `XDG_STATE_HOME`, and `PYTHONPYCACHEPREFIX` pointing at a temporary directory so that the run
  writes no compiled files into the tested checkout.
- **The tested checkout is not a Minsky workspace.** The comparison tests start their children in
  a macOS sandbox that denies `~/.local/state/minsky`, where workspaces live. A run from a
  workspace, which also lacked the pinned task suite, had 93 more failing tests and 28 more
  skipped ones than this record. The command refuses a full run from such a checkout.
- **The tested checkout has the pinned task suite** at `evals/suite`. It is not in version
  control; without it tests that resolve a task fail.
- **The `minsky` stub decides which checkout counts as live.** The comparison tests refuse to run
  from the checkout the `minsky` command on `PATH` runs from. With the stub first on `PATH`, no
  checkout is that one. Without it, 90 tests that pass in this record fail in the checkout
  `minsky` is installed from.
- **Tests that need Docker, a real server or `pytest` are skipped by their own guards** and stay
  skipped here.

## What this baseline cannot say

It is one run on one machine. It says nothing about tests that need Docker, a real Minsky server,
a model, or Linux. A test that passed under a stub may behave differently with the real program
present.
