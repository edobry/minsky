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
   A check that cannot tell a wrong port from a right one is not a check. In the live comparison
   only a disagreement with Python counts as catching it: a harness that could not ask Python
   fails the test instead.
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

| Helper                                                                                          | Stands for                                                                                                                                        |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pyRound`, `pyFloatRepr` (`float.ts`)                                                           | `round(x, n)` with ties to even on the exact binary value; the text of a float                                                                    |
| `pyTruthy`, `pyEq` (`values.ts`)                                                                | `bool(x)`; `a == b`                                                                                                                               |
| `pyAdd`, `pySub`, `pyMul`, `pyTrueDiv`, `pySum` (`arith.ts`)                                    | `a + b`, `a - b`, `a * b`, `a / b` and `sum(items)`, with Python's results for mixed types and its type errors                                    |
| `pyGet`, `pyGetItem`, `pyContains`, `pyDictMethod` (`access.ts`)                                | `x.get(key, default)`, `x[key]`, `key in x` and the dict methods, with the error a value of the wrong type raises                                 |
| `pyIter`, `pyReversed` (`access.ts`)                                                            | `list(x)` and `reversed(x)`: what a `for` loop goes through                                                                                       |
| `compareStr`, `compareNumbers`, `pyLessThan`, `pySorted` (`order.ts`)                           | `a < b`, for any two values, and `sorted(items)`, with `key` and `reverse`                                                                        |
| `pyStr`, `pyLen`, `pyStrip`, `pyJoin`, `pySplitLines`, `pyEncodeUtf8`, `pyReadText` (`text.ts`) | `str(x)`, `len(text)`, `text.strip()`, `text.join(items)`, `text.splitlines()`, `text.encode()` and `path.read_text(encoding='utf-8')` of bytes   |
| `pyRepr` (`repr.ts`)                                                                            | `repr(x)` of every value the value model holds, except a set of several items                                                                     |
| `pyInt` (`int.ts`)                                                                              | `int(x)` of a bool, an int, a float, a str or bytes                                                                                               |
| `pyRegex` (`regex.ts`)                                                                          | `re.compile(pattern, flags)` with `match`, `search`, `fullmatch`, `findall`, `sub` and `split` (below)                                            |
| `pyTomlLoads` (`toml.ts`)                                                                       | `tomllib.loads`, with ints and floats kept apart                                                                                                  |
| `posixPath`, `posixName`, `posixRelativeTo`, `comparePosixPaths` (`posix-path.ts`)              | `Path(a) / b`, `path.name`, `path.relative_to(root)` and the order of two paths                                                                   |
| `pathIsDir`, `pathIsFile`, `pathExists`, `pathEntriesBelow`, `pathReadBytes` (`posix-fs.ts`)    | `is_dir()`, `is_file()`, `exists()`, `rglob('*')` and `read_bytes()`                                                                              |
| `pathReadText`, `pathResolve`, `pathExpandUser` (`posix-fs.ts`)                                 | `read_text()` with the class of error Python raises, `resolve()` and `expanduser()`; checked through `profile.resolve` and `profile.suite_folder` |
| `pyMissingArguments` (`arguments.ts`)                                                           | The TypeError of a call that leaves out arguments; checked through `profile.load`                                                                 |
| `pyJsonDumps` (`json-dumps.ts`)                                                                 | `json.dumps` with `sort_keys`, `ensure_ascii`, `indent`, `separators`, `allow_nan`                                                                |
| `pyJsonLoads` (`json-loads.ts`)                                                                 | `json.loads` of a str, with Python's error messages and positions                                                                                 |
| `PyDict.has`, `PyDict.get` (`values.ts`)                                                        | `k in d` and `d.get(k, default)`, where `1`, `1.0` and `True` are one key                                                                         |
| `PySet.has`, `PySet.delete` (`values.ts`)                                                       | `x in s` and `s.discard(x)`, where a set is looked up as the frozenset it equals                                                                  |
| `pyErrorBases`, `pyIsInstance` (`values.ts`)                                                    | The base classes of an exception class; whether `except <class>` catches an error                                                                 |

A helper that does not reproduce some Python behaviour throws an ordinary `Error` that says so.
It never returns an approximation. An exception class missing from the table of base classes is
such a case: it is an error until the class is added, or declared with `declarePyError` when the
benchmark defines it.

### Regular expressions

A pattern keeps its Python spelling in ported code and is handed to `pyRegex`:

```ts
const RESULT = pyRegex(String.raw`^\s*--- (PASS|FAIL):\s+(.+?)$`, { multiline: true });
```

The same text would mean something else to JavaScript. `\d`, `\w`, `\s` and `\b` go by Unicode in
Python, `$` also matches before a last newline, a line ends at `\n` alone (JavaScript also ends one
at `\r`, U+2028 and U+2029), `\B` matches nowhere in an empty text, and `re.I` lets `İ` match `i`.
`pyRegex` reads the pattern into a tree and writes a JavaScript expression that means what Python
means by it. The matching itself is JavaScript's: both engines try alternatives in the same order.

`findall` gives what Python gives: a list of str, or of tuples when the pattern has several groups.
Ported code that goes on with the texts asks `findallTexts` (one group or none) or
`findallGroups` (several), which give the same content as `string[]` and `string[][]`.

What it cannot carry over exactly is refused with an ordinary error. When the pattern is read:

- lookbehind, named groups, backreferences, inline flags, comments, conditional and atomic groups,
  possessive quantifiers;
- the escapes `\A`, `\N{...}`, `[\b]` and octal ones such as `\0`;
- a capturing group inside a repeated part or a negative lookahead, and repeating something that
  can match nothing, because the two engines treat these differently;
- `re.I` with a character outside ASCII;
- a count of 4,294,967,295 or more, groups nested more than 50 deep, and every pattern Python
  itself refuses.

When it is used: `findall`, `sub` and `split` with a pattern that can match nothing and something,
because the two engines go on from an empty match differently; `split` with a pattern that has a
group; `sub` with a replacement that holds a backslash; and any text of more than 2,000,000 UTF-16
units, because JavaScript's engine gives up on a long match and says that there is none.

Which characters are letters depends on the Unicode version. Python 3.13 knows version 15.1 and
Bun 1.5.0 knows 17.0, so `evals/parity/py/unicode.ts` lists the characters added in between and
the classes leave them out. Every class is compared with Python's over all 1,114,112 code points,
in CI too. A Bun upgrade that brings a newer Unicode version fails that check until the list is
extended.

### TOML

`pyTomlLoads` is Python's own reader, `tomllib`, carried over function by function. Two readers that
exist were tried first. Bun's gives `1` for `1.0` and refuses an int above 2^53. The package
`smol-toml` keeps ints and floats apart, and compared with Python it read some documents to other
values, accepted a dozen forms Python refuses, and did not come back from one unfinished array. The
carried-over reader agrees with Python on 120,000 generated documents, error messages and the
places they name included. A document with a date or a time is refused with an ordinary error,
because the value model has no such value.

## Running the checks

From the repository root:

```bash
bun run test:evals-parity
```

This is what CI runs. It replays the recorded answers through the ports, runs the unit tests of
the ported modules, and needs no Python. The tests that need live Python are listed as skipped,
each with what it needs.

```bash
PARITY_LIVE=1 bun run test:evals-parity
```

This also starts the oracle (`uv run --locked python -m parity.oracle` in `evals/`) and, for
every function, asks live Python for the recorded answers again and compares the port with it on
fresh inputs: 2,000 for each function, unless its check names another number (a function without
arguments is asked once). It needs `uv`; the first run builds the locked environment of `evals/`.
With `PARITY_LIVE=1` a missing `uv` is a failure, not a skip. Run this before opening a pull
request that touches a port or a helper.

```bash
PARITY_LIVE=1 PARITY_RECORDS=<folder>:<folder> bun run test:evals-parity
```

This also replays real trial records: every `agent/session.jsonl` below the folders named, which
are folders of jobs such as `evals/jobs`. Python and the port each read a record and each hash
what they make of it; only hashes and counts are compared, and a difference is reported by the
record's position in the sorted list and the name of what differs. Nothing of a record is printed
or written. Without `PARITY_RECORDS` this test is listed as skipped.

A record is a regular file of that name directly in a folder called `agent`. A folder may be
given with a trailing slash, relative to the working folder, or be the `agent` folder itself. A
link is not followed and is no record, and that holds for the folders named as well: a folder
that is itself a link is refused, with or without a trailing slash, and so is one that is
missing or is a file. Every folder is checked before any is read, and the refusal names the
folder by its position in the list, not by its path. Give the folder the link points at instead.

A named folder is looked up as it is spelled, by the operating system. No part of the spelling
is collapsed as text first: `missing/../jobs` is missing, although `jobs` is there, and `..`
behind a link leads up from where the link points. Links and `..` above the last name of a
spelling are the operating system's to follow. Only a trailing slash and a trailing `/.` are
taken off, which name the same folder in every case. Records are counted by the path of the file
itself, so a record reached through two spellings is one record.

Every record found is compared, or the test fails: each
side reads a record in one read and hashes the bytes it read, and when the two hashes differ,
because a trial that is still running appended to the record in between, both read it again. A
record that has not settled after three reads fails the test and is named by its position. Run
the replay again when its trial has ended.

```bash
PARITY_LIVE=1 PARITY_SUITE=<folder> bun run test:evals-parity
```

Some live tests read the real task folders of the pinned suite. They look for it at `evals/suite`,
or at the folder `PARITY_SUITE` names (the one that holds `v2/tasks`), and are listed as skipped
without it. Nothing of the suite is recorded. The variable the benchmark uses for the same folder,
`MINSKY_EVALS_SUITE`, has no effect here, because the test setup removes the settings of the machine.

```bash
PARITY_RECORD=1 PARITY_LIVE=1 bun test --preload ./tests/setup.ts --timeout=15000 ./evals/parity/py/json.test.ts
```

This takes the recorded answers of one test file again, from live Python, and then runs every
check of that file. Record again when the inputs of a check change or when the Python source
changes. One check does not run while recording: the one that looks at all recordings of a
Python file together (below). Run the tests once more without `PARITY_RECORD` for it.

### Two lists of inputs

The recorded answers and the live comparison do not use the same inputs, on purpose.

- **Recorded:** the hand-picked examples of a check, then 100 generated cases (a check can name
  another number; the larger checks record 200 to 400), generated from the seed of the check's name.
- **Live:** 2,000 generated cases from the next seed, so that a live run asks Python about
  inputs no recording holds.

What makes the short list enough is checked on every pull request, not assumed from its
length: a recording has to enter the function it is about, reach every line of it that an input
could reach (or name the line with the reason), and catch every port that is wrong on purpose.
Where a check has hand-picked examples, each such port has to be caught by one of them, so that
no flaw is caught only by the luck of what was generated. A recording that fails one of these
fails CI, and gets more examples.

A recording is evidence only about the inputs in it, so it is also refused when it no longer
holds exactly the inputs its check names. Its first line holds the counts and the seed, and
those are compared; so are the inputs themselves, on every pull request and without Python: the
examples one by one, and the generated cases made again from the seed. An example replaced by
another, a row taken out or put in, another generator and other keyword arguments are each
refused, also when counts and seed are unchanged. This is what makes "caught by a hand-picked
example" mean something: the first cases of a recording are the check's examples only while the
two lists agree. An upgrade of fast-check that changes what a seed generates therefore fails
every recording, and each is taken again.

Recording all 2,000 live cases was weighed and not done. A recorded case takes about 770 bytes
(3,041 cases in 2.3 MB for the first ported module), so 2,000 cases in each of its 23
recordings would add about 35 MB for that one module and the same again at every re-recording. Compressed files would be
smaller, but a recorded answer could then no longer be read and reviewed line by line.

What this leaves out: an input that only the live comparison generated is compared only while
the Python exists and somebody runs the live tier. A disagreement found there is added to the
check's examples, which puts it into the recording. Once a Python module is deleted, its
recordings are the only reference left.

Properties of the recorded files worth knowing:

- A file recorded from a function of the benchmark names the Python source its answers came from
  and the SHA-256 of that source. When the source changes, the replay test fails and says so, so
  an edit to the reference cannot pass unnoticed. The oracle reports which file answered each
  call, and a recording is refused when that is not the named source: several folders of the
  benchmark hold a module of the same bare name.
- Such a file also says which lines of the source its inputs ran (`coverage` in its first line):
  the functions the inputs entered, the lines of those functions no input reached, and the
  functions of the file no input entered. A lambda or inner function that never ran counts as
  unreached lines of the function around it. A check fails until every unreached line is reached
  by a new input or named in the check with the reason, and a recording whose inputs never enter
  the function it is about is refused.
- All recordings taken from one Python file are checked together (`parityModule`): every function
  of the file has to be entered by one of them or be named with the reason it is not.
- A file recorded from a function of Python itself (`round`, `json.dumps`) has no source file. It
  names the Python version instead, its `coverage` is `null` because the lines of Python's own
  code are not measured, and the live run asks Python for its answers again.
- At recording time every answer is asked for a second time under another hash seed, and the file
  is written only when both agree on the result and the arguments after the call. A function
  whose answer depends on the order a Python set happens to iterate in is refused there, because
  no fixed recording of it would be true. A refused recording leaves the file as it was. The
  message of an exception has to agree as well when the check compares messages. Otherwise it
  may differ: sorting a set that holds an int and a str fails with a message that names the two
  types in the order the set happened to give them.
- A call is compared on what it returns or raises and on what it leaves in its arguments, those
  passed by position and those passed by keyword.
- A function that needs more than values goes through an adapter: a Python function under
  `evals/parity/` that builds what the wire cannot carry and then calls the benchmark. The check
  of a function that reads files hands both sides the description of a tree, and each builds it
  in a temporary folder of its own. Both sides hold a description to the same limits, so that
  nothing is written or read outside that folder: names are plain relative paths, a link points
  inside the tree, nothing lies below a file or a link, and neither the root nor a name asked
  for climbs out (`evals/parity/trees.py`, `evals/parity/harness/tree.ts`). The two sets of
  limits are compared with each other like a port with its original. The recording names the adapter's file and hash beside the
  source's, and has to enter the benchmark function the check is about.
- A test can read one recorded answer (`recordedAnswer`). The tests of the ledger's findings do:
  what they say Python does is Python's own recorded answer, not the port's.
- A recording holds no path of the machine it was made on. The recorder refuses an answer with a
  path into the temporary or a home folder, and a test looks through every recording: such an answer
  is true on one machine only, and a check that passes there fails in CI. An adapter puts a fixed
  word in place of its temporary folder, and a check that uses `..` starts deep enough below it.
- A recording is ASCII. A character outside printable ASCII is written as `\u` and exactly four
  hex digits (two such escapes for a character above U+FFFF), so a hex digit that follows an
  escape is the next character: `\u0f6ad` is U+0F6A and then `d`, two characters. Count
  characters after decoding the line as JSON, not by eye. One recorded row of `reversed` reads
  this way, and a test beside the check pins what it holds.

## Adding a module

1. Read the Python module and write down what it does: the functions other code calls, their
   inputs and outputs, every side effect, and the evidence for each statement (a test, a line).
2. For each function, write a `parity({...})` declaration: the Python function, its source file,
   a generator of inputs, hand-picked examples for the known traps, and at least one
   wrong-on-purpose port. The checks of a benchmark module go in
   `evals/parity/<folder>/<module>/`, so that the port's own folder holds only the port and its
   unit tests. `evals/parity/agent/accounting/` is a worked example, written up in
   [its specification](architecture/evals/accounting.md). The other modules ported so far are
   [`golang.py`](architecture/evals/golang.md),
   [`js_profiles.py`](architecture/evals/js-profiles.md) and
   [`profile.py`](architecture/evals/profile.md).
3. Record, then read the list of unreached lines and add inputs until it is empty or explained.
   Add one `parityModule({...})` declaration for the Python file, and name there each function no
   recording enters, with the reason.
4. Write the port until the replay and the live comparison pass. Where the Python does something
   that looks wrong, reproduce it and add a ledger entry.
5. Port the module's Python unit tests to `bun test`. A test that runs a program of the machine
   (`go`, `python3`) is a `liveTest`: it runs only with `PARITY_LIVE=1` and fails there when the
   program is missing.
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
- A Python file directly in `evals/agent/` that is added, edited or removed, and `local.sb` when
  it is added, edited or removed, **does**. The test makes these changes one at a time and
  compares each digest with the one before it.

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
  truthiness, equality, order and `sorted`, the four arithmetic operators and `sum` with
  Python's type errors, `x.get`, `x[key]` and `in`, iteration, `str()`, `repr`,
  `int()`, `len` of a str, `strip`, `splitlines`, regular expressions within the limits above,
  `tomllib.loads`, `str.join`, and the part of `pathlib` that joins, compares, resolves and reads paths. Not yet built:
  slicing, `min`, `max`, the other str methods, bytes methods, decoding with
  `errors='replace'`, `%` and f-string formatting, float `//`, `re.escape`, `shlex`, time
  formatting, SHA-1 and HMAC, dataclasses, `tarfile`, the rest of `pathlib`, seeded `random`. Each is added with the first module that needs it and checked the
  same way.
- **Behaviour the value model cannot express.** Object identity (`is`, `id()`), and with it
  whether two arguments, or an argument and the result, are one object; NaN as a dictionary key
  or set member; a str holding the two halves of a surrogate pair as separate characters; an int
  of more than 4300 digits; Python's recursion limit, which the helpers for JSON and `repr`
  stand in for by refusing more than 500 levels of nesting, and the one for TOML by 300. The helpers refuse these with an error instead of
  guessing.
- **Exception messages**, unless a check asks for them. By default only the exception class is
  compared.
- **Values that are not built-in types.** The oracle carries `None`, bool, int, float, str, bytes,
  list, tuple, dict, set and frozenset. A class instance, a path object or an enum needs a decision
  in the module's own checks about what is compared.
- **Timing, threads and signals.**
- **Safety of the oracle.** It calls a function only when the module is a file of the benchmark
  or one of five standard-library modules, the function is reached without passing through
  another module and, in a benchmark module, is defined in the module named (a standard-library
  module is not held to that: a function of `operator` is defined in `_operator`), and it is
  not one of the built-ins that run or load what they are handed. It serves one file per module name: a request for a second file under a name
  it has already loaded is refused, and needs an oracle of its own. All this guards against a
  mistyped target. It is not a sandbox: a benchmark function is called as it is. No check may name
  a function that starts a model, a container or a benchmark run.
- **Other machines.** The baseline was recorded on macOS with Python 3.13; recorded answers name
  the Python version they came from.
