# Porting the benchmark harness from Python to TypeScript

The benchmark harness under `evals/` was written in Python. It is being rewritten in TypeScript
on Bun, one module at a time, and the rewrite has to behave exactly as the Python does: the
harness is a measuring instrument, and a port that rounds a cost differently or writes a hash
input in another key order changes the measurements without anyone noticing.

This guide explains how the port is checked, how to run the checks, how to add a module, and how
results from before and after the port stay comparable. The code it describes is in
`evals/parity/`.

## The method in short

"The port matches" is only worth something if a machine can show it. Five things do that.

1. **The Python is the reference.** Nobody decides from reading what the right answer is. The
   right answer is whatever the Python returns, bugs included.
2. **Recorded answers.** For a fixed list of inputs, the Python's answers are written to files in
   `evals/parity/golden/` and committed. Running the port over those inputs and comparing is fast
   and needs no Python, so it runs on every pull request. (Such tests are called characterization
   or golden-master tests.)
3. **A live comparison on generated inputs.** A small Python program, the oracle, answers "what
   does the Python return for this input?" over a pipe. A generator
   ([fast-check](https://fast-check.dev/)) produces thousands of inputs aimed at the places where
   the two languages differ, both sides are asked, and the first disagreement is shrunk to a small
   input and printed with both answers. (This is differential testing.)
4. **Ports that are wrong on purpose.** Each check names at least one plausible wrong port, such
   as "sorts keys by UTF-16 units" or "uses `toFixed`", and the recorded cases have to catch it.
   A check that cannot tell a wrong port from a right one is not a check.
5. **A ledger of what was found.** When the Python turns out to do something that looks like a
   bug, the port reproduces it first and the finding goes into `evals/parity/LEDGER.md`. The fix
   comes afterwards as its own change, so that "matches the Python" and "fixes the Python" are
   never mixed in one step.

This technique compares one implementation with another. It does not show that either is
correct, which is the reason for the ledger.

## Why plain JavaScript values are not enough

Python and JavaScript disagree about values the benchmark's output depends on. Ported code
therefore works on a small value model (`evals/parity/py/values.ts`) in which every Python type
has exactly one representation:

| Python             | TypeScript   | Why                                                                    |
| ------------------ | ------------ | ---------------------------------------------------------------------- |
| `None`             | `null`       |                                                                        |
| `bool`             | `boolean`    |                                                                        |
| `int`              | `bigint`     | No upper limit; `json.dumps` writes `1`, never `1.0`                   |
| `float`            | `number`     | `json.dumps` writes `1.0`                                              |
| `str`              | `string`     | Python counts and orders code points, JavaScript UTF-16 units          |
| `bytes`            | `Uint8Array` |                                                                        |
| `list`             | `Array`      |                                                                        |
| `tuple`            | `PyTuple`    | A tuple never equals a list                                            |
| `dict`             | `PyDict`     | Keeps insertion order for every key; `1`, `1.0` and `True` are one key |
| `set`, `frozenset` | `PySet`      |                                                                        |
| an exception       | `PyError`    | Carries the Python class name                                          |

Because an int is a `bigint` and a float a `number`, the type checker refuses to add one to the
other, which is the mistake that would print `3.0` where Python prints `3`.

Helpers that reproduce Python's own behaviour live in `evals/parity/py/` and are checked against
Python like any ported function:

| Helper                                      | Stands for                                                                         |
| ------------------------------------------- | ---------------------------------------------------------------------------------- |
| `pyRound`, `pyFloatRepr` (`float.ts`)       | `round(x, n)` with ties to even on the exact binary value; the text of a float     |
| `pyTruthy`, `pyEq` (`values.ts`)            | `bool(x)`; `a == b`                                                                |
| `compareStr`, `compareNumbers` (`order.ts`) | `a < b` for two str values or two numbers                                          |
| `pyJsonDumps` (`json-dumps.ts`)             | `json.dumps` with `sort_keys`, `ensure_ascii`, `indent`, `separators`, `allow_nan` |
| `pyJsonLoads` (`json-loads.ts`)             | `json.loads` of a str, with Python's error messages and positions                  |

A helper that does not reproduce some Python behaviour throws an ordinary `Error` that says so.
It never returns an approximation.

## Running the checks

From the repository root:

```bash
bun run test:evals-parity
```

This is what CI runs. It replays the recorded answers through the ports and needs no Python. The
tests that need live Python are listed as skipped, each with what it needs.

```bash
PARITY_LIVE=1 bun run test:evals-parity
```

This also starts the oracle (`uv run --locked python -m parity.oracle` in `evals/`) and, for
every function, asks live Python for the recorded answers again and compares the port with it on
2,000 fresh inputs. It needs `uv`; the first run builds the locked environment of `evals/`. With
`PARITY_LIVE=1` a missing `uv` is a failure, not a skip. Run this before opening a pull request
that touches a port or a helper.

```bash
PARITY_RECORD=1 PARITY_LIVE=1 bun test --preload ./tests/setup.ts --timeout=15000 ./evals/parity/py/json.test.ts
```

This writes the recorded answers of one test file again, from live Python, and then runs every
check. Record again when the inputs of a check change or when the Python source changes.

Three properties of the recorded files are worth knowing:

- Each file names the Python source its answers came from and the SHA-256 of that source. When
  the source changes, the replay test fails and says so, so an edit to the reference cannot pass
  unnoticed.
- Each file lists the Python lines no recorded input reached, inside the functions the inputs
  entered. A check fails until every such line is reached by a new input or named in the check
  with the reason it cannot be reached.
- At recording time every answer is asked for a second time under another hash seed. A function
  whose answer depends on the order a Python set happens to iterate in is refused there, because
  no fixed recording of it would be true.

## Adding a module

1. Read the Python module and write down what it does: the functions other code calls, their
   inputs and outputs, every side effect, and the evidence for each statement (a test, a line).
2. For each function, write a `parity({...})` declaration next to the port: the Python function,
   its source file, a generator of inputs, hand-picked examples for the known traps, and at least
   one wrong-on-purpose port. `evals/parity/py/json.test.ts` is a worked example.
3. Record, then read the list of unreached lines and add inputs until it is empty or explained.
4. Write the port until the replay and the live comparison pass. Where the Python does something
   that looks wrong, reproduce it and add a ledger entry.
5. Port the module's Python unit tests to `bun test`.
6. Where the module reads trial records, replay real records through both sides. Real records
   stay outside version control.
7. Commit the recorded files with the port.

Code that starts processes or containers, or writes files, cannot be compared by its return value
alone. For it, both implementations are run against fake programs on `PATH` and the commands,
environment and files they produce are compared. That part of the harness is built with the first
module that needs it.

## The baseline of the Python tests

`evals/parity/baseline/python-tests.json` records, for one commit, every Python test module under
`evals/` with the outcome of each test. A test that fails there is a finding for the ledger, not
something a port has to turn green. See `evals/parity/baseline/README.md` for the command, the
conditions of the run and the totals.

## How results stay comparable across the port

The benchmark stamps every trial with a fingerprint and compares results only between trials with
the same fingerprint. One part of the fingerprint, `runner`, is a hash of the runner's own source:
`freeze()` in `evals/agent/client.py` hashes every Python file directly in `evals/agent/` plus
`local.sb`. A port changes those files, so this needs care.

What the hash reads is pinned by a test (`evals/parity/fingerprint.test.ts`), which asks the
Python:

- Files under `evals/parity/`, TypeScript files anywhere (also next to the Python in
  `evals/agent/`), and files in subdirectories of `evals/agent/` **do not** change the hash.
- A Python file directly in `evals/agent/` that is added, edited or removed, or a change to
  `local.sb`, **does**.

From this follow the rules of the port:

1. **Porting changes no fingerprint.** A ported module and its tests are added beside the Python.
   The Python stays in place, unedited, and stays the code that runs trials. Results recorded
   while modules are being ported are comparable with results from before.
2. **The switch happens per program, not per module.** Python cannot import a TypeScript module,
   so a ported module is used by nothing but its checks until the program that starts it (the
   client, the preflight, a script) is itself ported. That program is then switched in one change.
3. **A switch changes the fingerprint once, and says so.** The change that makes TypeScript the
   running code and removes the Python changes `runner`, and with it every fingerprint. By the
   benchmark's own rule, results from before and after are then not pooled automatically. What
   connects them is a record written at the switch: the two `runner` values, the commit, and the
   parity run that showed the same behaviour (recorded cases, live comparison, and replay of real
   trial records giving identical metrics). An analysis that pools across the switch cites that
   record.
4. **As few switches as possible, and none during a run.** Each removal of a Python file from
   `evals/agent/` would be another fingerprint, so removals are gathered into the switch of a
   whole program. A run in progress works from its own pinned copy and finishes on the code it
   started with.
5. **After the switch the hash has to cover the TypeScript.** The ported `freeze()` must hash the
   files that are then the runner. Which files those are is decided in the specification of the
   client's port, and is a change of behaviour that the ledger records.

The preflight (`evals/agent/harness_preflight.py`) keeps a second hash, over more: every Python
file directly in `evals/agent/`, the folders `evals/agent/dev` and `evals/agent/shim` with
everything in them, and the repository's instruction, hook, skill and rule folders. A benchmark
run is refused unless a preflight report exists for exactly that hash with every check verified,
the live checks included. Two things follow. A ported file must not be placed in
`evals/agent/dev` or `evals/agent/shim` before the program that uses it is switched. And the
first run after a switch needs a new preflight report from the switched checkout, as the first
run from any new pinned copy does; that report makes a few live model calls.

## What this does not cover

- **Code with side effects.** Comparing commands, environments and written files against fake
  programs is described above and not built yet.
- **Most of Python's built-in behaviour.** There are helpers for JSON, rounding, float text,
  truthiness, equality and the order of two str values or two numbers. Not yet built: the
  operators with Python's type errors, slicing, `sorted`, `min`, `max`, `sum`, str methods,
  `repr`, `%` and f-string formatting, regular expressions, `shlex`, time formatting, `tomllib`,
  `tarfile`, `pathlib`, seeded `random`. Each is added with the first module that needs it and
  checked the same way.
- **Behaviour the value model cannot express.** Object identity (`is`, `id()`); NaN as a
  dictionary key or set member; a str holding the two halves of a surrogate pair as separate
  characters; an int of more than 4300 digits; Python's recursion limit. The helpers refuse these
  with an error instead of guessing.
- **Exception messages**, unless a check asks for them. By default only the exception class is
  compared.
- **Values that are not built-in types.** The oracle carries `None`, bool, int, float, str, bytes,
  list, tuple, dict, set and frozenset. A class instance, a path object or an enum needs a decision
  in the module's own checks about what is compared.
- **Timing, threads and signals.**
- **Safety of the oracle.** It refuses modules outside the benchmark and a short list of
  standard-library modules, which guards against a mistyped target. It is not a sandbox: a
  benchmark function is called as it is. No check may name a function that starts a model, a
  container or a benchmark run.
- **Other machines.** The baseline was recorded on macOS with Python 3.13; recorded answers name
  the Python version they came from.
