# Ledger of findings

What the port has found in the Python it replaces, and what the port deliberately does not
reproduce. The port's first duty is to match the Python, so nothing here is fixed in the change
that finds it: a finding is written down, the port reproduces the behaviour where it can, and a
fix comes later as its own change, named in the entry.

## Entry shape

Every entry has these fields, in this order:

- **Id.** `L-` and a number, never reused.
- **Where.** The module, and the line where that helps.
- **What the Python does.** Observed behaviour, not an opinion about it.
- **Why it is a finding.** What is wrong or fragile about it, or why it matters to the port.
- **Shown by.** The test or command that shows it, so the entry can be checked.
- **State.** One of:
  - `open`: recorded, nothing done yet;
  - `reproduced`: the port behaves the same, shown by the named test;
  - `not reproduced`: the port refuses the case with an error, for the stated reason;
  - `fixed in <change>`: the named later change altered the behaviour, in the port and, while it
    still exists, in the Python.

An entry is never deleted. When its state changes, the new state replaces the old one and says
which change did it.

## Findings from the baseline of the Python tests

The baseline is `baseline/python-tests.json`; its README gives the conditions of the run.

### L-001

- **Where.** `agent/comparison/test_rescore.py:42`
  (`Fixtures.test_every_id_is_on_the_declared_list_and_no_path_lies_under_a_home_folder`).
- **What the Python does.** Reads every file under `agent/comparison/fixtures/` that does not end
  in `.py` as text. Once Python has imported the fixtures package, the folder also holds
  `__pycache__/*.pyc`, which are not text, and the test raises `UnicodeDecodeError`.
- **Why it is a finding.** The test's result depends on whether something imported the package
  earlier, in this run or an older one. It errors in the baseline for that reason alone.
- **Shown by.** `bun evals/parity/baseline.ts --only agent.comparison.test_rescore` gives 31
  passes in a checkout with no `__pycache__` under the fixtures, and 30 passes and 1 error in one
  that has it.
- **State.** `open`.

### L-002

- **Where.** `feasibility/generic/test_generic.py` (`CliRoutes.test_claude`,
  `CliRoutes.test_codex`).
- **What the Python does.** Starts the `claude` and `codex` programs found on `PATH`, in a
  sandbox, against scripted servers on this machine. The tests are skipped only when
  `sandbox-exec` or the program is missing.
- **Why it is a finding.** They run real client programs, so their result depends on what is
  installed. Under the baseline's stubs both fail with exit code 127 and make no request to a
  model service.
- **Shown by.** The baseline record: 2 failures; the module called the `claude` stub twice and
  the `codex` stub once. Each failure's own text gives `exit_code: 127`, `model_requests: 0` and
  the stub's message as the program's output.
- **State.** `open`.

### L-003

- **Where.** `feasibility/native/test_native.py` (five `Lifecycle` tests and `setUpClass` of
  `Clis`, `Trials` and `Wrappers`).
- **What the Python does.** Starts `codex exec-server` in a sandbox and talks to it. The guard is
  only that a `codex` program exists.
- **Why it is a finding.** Same as L-002: under the stub the server exits at once and eight tests
  error with `Revoked: backend closed during initialize`. (Cause from reading the code.)
- **Shown by.** The baseline record: 8 errors, and `codex` under `blockedUnlogged` with no count.
  The stub's file was read during the run and its line in the log is missing, which fits a
  sandbox that denies the stub its write; that cause was not checked further.
- **State.** `open`.

### L-004

- **Where.** `feasibility/opensandbox/test_probe.py`.
- **What the Python does.** Imports the `opensandbox` package and Harbor's cloud extras.
- **Why it is a finding.** Neither is in the locked environment of `evals/` (`pyproject.toml`
  names only `harbor==0.29.0`), so 4 tests fail and 4 error in every run from that environment.
  The module also starts the `claude` and `codex` programs it finds on `PATH`.
- **Shown by.** The baseline record: `PackageNotFoundError: No package metadata was found for
opensandbox`; the `claude` stub called four times and the `codex` stub twice. Which tests made
  those calls was not traced.
- **State.** `open`.

### L-005

- **Where.** `instructions/test_general.py` (`Checksums.test_the_first_plan_is_untouched`,
  `Checksums.test_this_plan_matches_its_checksum`) and `instructions/test_larger.py`
  (`Plans.test_the_checksums_of_the_earlier_plans_still_match`,
  `Plans.test_this_plan_matches_its_checksum`).
- **What the Python does.** Compares a SHA-256 over a plan folder and the code shared by the
  plans with the value pinned in that plan's `frozen.sha256`.
- **Why it is a finding.** All four fail: at least one hashed file changed after its checksum was
  pinned. Which file is not determined. The four share `instructions/claude.py`, `compare.py`,
  `record_hook.py` and `score.py`, so those are the first place to look. A plan whose checksum no
  longer matches is, by that study's own rule, not the plan that was frozen.
- **Shown by.** The baseline record: 4 failures, each printing the hash it computed.
- **State.** `open`. Porting any of the hashed files changes these hashes again; that port has to
  say what a frozen plan means afterwards.

### L-006

- **Where.** `agent/test_blind_submission.py:16`.
- **What the Python does.** Skips 14 tests unless `pytest` can be imported, optionally from
  `BLIND_TEST_PYTHONPATH`.
- **Why it is a finding.** `pytest` is not in the locked environment, so these 14 tests run
  nowhere by default.
- **Shown by.** The baseline record: 14 skips with `pytest is not importable; set
BLIND_TEST_PYTHONPATH`.
- **State.** `open`.

### L-007

- **Where.** `agent/test_accounting.py`
  (`Matrix.test_api_key_and_paid_usage_are_refused_before_launch`) and `agent/test_matrix.py`.
- **What the Python does.** Through `pilot/matrix.py` the tests run `claude auth status` and
  `docker info`. A failing command becomes one more reason in a list, and the assertions only ask
  whether some reason is present.
- **Why it is a finding.** The tests pass whether or not the programs exist, so they do not show
  what the real programs would answer, and they reach for real programs from a unit test. (Which
  test makes which call comes from reading the code.)
- **Shown by.** The baseline record: `agent.test_accounting` called `claude` once, and in the
  first record also `docker` twice; `agent.test_matrix` called `docker` once; both pass.
- **State.** `open`.

### L-008

- **Where.** `agent/comparison/` tests (`test_batch`, `test_pins`, `test_run`, `test_situations`,
  `test_transcript`).
- **What the Python does.** Refuses to run from the checkout that the `minsky` command on `PATH`
  runs from, and starts children in a sandbox that denies `~/.local/state/minsky`.
- **Why it is a finding.** Their result depends on where the checkout is. In the checkout
  `minsky` is installed from, 90 of them fail that pass under the baseline's conditions. In a
  Minsky workspace 93 more tests fail and 28 more are skipped than in the baseline; that run also
  lacked the pinned task suite, and the two causes were not separated. A port has to keep both
  protections and say where its tests can run.
- **Shown by.** Three baseline runs of the same commit: from a workspace (94 errors, 22
  failures, 47 skips), from the main checkout with the real `minsky` on `PATH` (94 errors, 19
  failures, 19 skips), and with `minsky` stubbed (13 errors, 10 failures, 19 skips). Only the last
  is kept as the record.
- **State.** `open`.

### L-009

- **Where.** Nine modules `agent/test_paired_client*.py`.
- **What the Python does.** Import their subject as a top-level module, which works only with
  `evals/agent` on the import path.
- **Why it is a finding.** `python -m unittest agent.test_paired_client` from `evals/`, the form
  the README gives, cannot import them.
- **Shown by.** The baseline record marks them `agent-on-path` and keeps the import failure of the
  default form.
- **State.** `open`.

### L-010

- **Where.** `agent/test_paired_import.py`.
- **What the Python does.** Assigns `self.id` in a test case, which replaces `TestCase.id()`.
- **Why it is a finding.** Any test runner that calls `test.id()` fails on these tests. The
  baseline's reporter works around it.
- **Shown by.** `evals/parity/unittest_report.py`, `Recorder.name_of`.
- **State.** `open`.

### L-011

- **Where.** `feasibility/fixtures/python-src/repo/tests/test_core.py`.
- **What the Python does.** Nothing: it is a fixture, a file of a pretend repository.
- **Why it is a finding.** It is named like a test module, so a count of `test_*.py` files is one
  higher than the number of test modules (91 files, 90 modules).
- **Shown by.** `notModules` in the baseline record.
- **State.** `open`.

### L-015

- **Where.** `agent/comparison/test_situations.py` (three `RealServer` tests),
  `agent/comparison/test_run.py` (`RealServer.test_identity_and_asks_through_the_real_shim`) and
  `feasibility/opensandbox/test_probe.py` (`RealServer.test_refusals_without_side_effects`).
- **What the Python does.** Skips these five tests unless an environment variable asks for them:
  `COMPARISON_REAL_SERVER=1` for the four comparison tests, which need Docker and the real Minsky
  server, and `MT5488_SERVER=1` for the probe's, which needs the real server.
- **Why it is a finding.** They are the tests of those modules that use the real server, and no
  default run includes them. The baseline sets neither variable and blocks `docker`, so it does
  not run them either. A port of these modules is checked against them only when someone runs
  them by hand where Docker and the server are available.
- **Shown by.** The baseline record: 5 skips with the texts `needs Docker and the real Minsky
server: set COMPARISON_REAL_SERVER=1 (see README.md)` and `set MT5488_SERVER=1 to run the real
server`. With the 14 of L-006 these are all 19 skips.
- **State.** `open`.

## Findings from the port of `agent/accounting.py`

The port is `agent/accounting.ts`. Each finding below that is `reproduced` has a test in
`agent/accounting/findings.test.ts` under its id. What such a test says the Python does is read
from the answers recorded from Python, so it stays true if the port changes. The inputs are in
`agent/accounting/findings.ts`.

None of L-017 to L-020 was seen in real output. The 122 trial records the port was replayed over
hold 37,878 events: every one is an object, all 3,972 assistant messages with usage carry an id,
no token count is `null`, and no line is cut in two. They are findings about what the code does
with input it has not met yet.

### L-017

- **Where.** Every place that reads a trace: `agent/client.py:331` and `:501`,
  `agent/adapter.py:94`, `agent/paired_client.py:151`, `agent/paired_client_trusted.py:185` and
  `:186`. All hand `text.splitlines()` to `accounting._parse_lines`.
- **What the Python does.** `splitlines()` ends a line at a line feed and a carriage return, and
  also at U+2028, U+2029, U+0085, U+000B, U+000C and U+001C to U+001E. JSON allows the first
  three unescaped inside a str. A trace line that holds one is cut in two, neither half is JSON,
  and `_parse_lines` leaves both out without a word.
- **Why it is a finding.** An event disappears and nothing says so. When it is the `result`, a
  completed trial is classified `infra_error` and its usage is taken from the messages; when it
  is an assistant message, its tokens are not counted. Whether a client writes these characters
  unescaped is the client's choice: `JSON.stringify` does, Python's `json.dumps` does not unless
  asked.
- **Shown by.** The tests under "L-017"; the recording `accounting.trace_events`, examples
  `CUT_TRACE` and `WHOLE_TRACE`. The replay of real records counts, on every run, the records in
  which a line is cut this way.
- **State.** `reproduced`.

### L-018

- **Where.** `agent/accounting.py:46` (`codex_usage`), against `:56`, `:146` and `:190-192`.
- **What the Python does.** A count that is JSON `null` is treated in three ways. In a completed
  Codex turn it is added with `sum` and raises `TypeError`, so the trial gets no usage at all. In
  the cumulative count of a Codex session file it is handed on as `None`. In a Claude message or
  result it counts as 0.
- **Why it is a finding.** One malformed count costs a Codex trial its whole usage where a Claude
  trial loses nothing, and the fallback path returns a usage dict whose values are not all
  numbers.
- **Shown by.** The tests under "L-018"; the recordings `accounting.codex_usage` (examples
  `NULL_COUNT_TURNS`, `NULL_COUNT_RECORDS`) and `accounting._claude_norm` (`NULL_COUNT_USAGE`).
- **State.** `reproduced`.

### L-019

- **Where.** `agent/accounting.py`: every function that reads events with `e.get(...)`.
- **What the Python does.** `_parse_lines` keeps a line that is JSON and no object, such as
  `"note"` or `[1, 2]`. A function that reaches such an event raises `AttributeError`.
  `claude_usage` reads every event and always raises. `classify_claude` reads from the end and
  stops at the first result, `classify_codex` reads from the start and stops at the first
  completed turn, so each raises or answers by where the line stands.
- **Why it is a finding.** One stray line changes the outcome of a trial for one position of
  the line and not for another, and usage and outcome of the same trace can disagree about
  whether the trace is readable.
- **Shown by.** The tests under "L-019"; the recordings `accounting.claude_usage`,
  `accounting.classify_claude` and `accounting.classify_codex`, examples `STRAY_LINE_RESULT` and
  `STRAY_LINE_TURNS`, each as it is and reversed.
- **State.** `reproduced`.

### L-020

- **Where.** `agent/accounting.py:161` (`_messages_usage`): `mid = m.get('id') or id(m)`.
- **What the Python does.** The stream repeats an assistant message once per content block, and
  the function counts each message id once. A message with no id, or an id that counts as false,
  is told apart by the address of its object instead. Every parsed line is its own object, so
  such a message is counted once for each repeat.
- **Why it is a finding.** The usage of a message without an id is multiplied by its number of
  blocks.
- **Shown by.** The tests under "L-020"; the recording `accounting._messages_usage`, examples
  `REPEATED_MESSAGE` and `REPEATED_MESSAGE_WITHOUT_ID`.
- **State.** `reproduced`. The port tells such messages apart by object too. Asked whether
  `exclude` holds the address, it answers as Python does for a number no value handed in can
  be: never for a list, tuple, set or dict, and with Python's error for anything else.

### L-021

- **Where.** `agent/accounting.py:290-291` (`tree_digest`).
- **What the Python does.** A name in `relpaths` that does not exist adds its own text to the
  hash and nothing else. No error is raised. A folder that holds no file adds the same, and so
  does a link that leads nowhere.
- **Why it is a finding.** The digest cannot tell a missing input from an empty one. The client
  hashes `local.sb` by name (`agent/client.py:115`): were the file gone, the `runner` digest
  would be a valid-looking value for a harness without it.
- **Shown by.** The test under "L-021"; the recording `accounting.tree_digest`, examples
  `TREE_WITH_EMPTY_FOLDER` and `TREE_WITHOUT_THE_FOLDER`, which have one digest.
- **State.** `reproduced`.

### L-022

- **Where.** `agent/accounting.py:291-294` (`tree_digest`).
- **What the Python does.** Writes, for each file, a marker, the file's path and its bytes, one
  after the other, with no length and no end mark.
- **Why it is a finding.** A file whose bytes end in a marker, a path and more bytes hashes like
  two files. Two different trees can have the same digest. It takes a file that holds a NUL byte
  followed by `file`, so it does not happen by accident among source files, and it matters only
  if the digest is ever trusted against someone who chooses the files.
- **Shown by.** The test under "L-022"; the recording `accounting.tree_digest`, examples
  `TWO_FILES` and `ONE_FILE`, which have one digest.
- **State.** `reproduced`.

### L-023

- **Where.** `agent/accounting.ts`, through the helpers in `py/`.
- **What the Python does.** Decodes a trace line that is bytes; refuses an int of more than 4300
  digits in a JSON line, which `_parse_lines` then leaves out as no JSON; raises `RecursionError`
  on a line nested deeper than the interpreter allows; keeps NaN apart by object as a model
  name, message id or effort; reads a set of lines in an order it does not promise; and reads a
  file name that is not UTF-8. Inside one process it can also be handed, as `exclude`, the very
  address of a message, which it then leaves out.
- **Why it is a finding.** The port reproduces none of these. Each but the last is refused with
  an ordinary error, which never equals a Python answer, so a comparison that meets one fails
  loudly. The last cannot be refused, because the port cannot tell such a number from any
  other: it counts the message.
- **Shown by.** `docs/architecture/evals/accounting.md`, "What is covered and what is not". The
  generators of the checks produce none of these inputs.
- **State.** `not reproduced`.

## Findings from the port of `agent/golang.py`, `agent/js_profiles.py` and `agent/profile.py`

The tests are in `agent/profile/findings.test.ts` and read Python's recorded answers.

### L-024

- **Where.** `agent/profile.py`, `patch_files`.
- **What the Python does.** Reads the header of a file in a git diff as `diff --git a/`, characters
  that are no whitespace, a space, `b/` and again such characters. For a name with a space it
  takes the part before the space or finds no header, and a name git writes in quotes has no
  header of this form. A file without a header is left out, with no error.
- **Why it is a finding.** `resolve` refuses a task whose patches touch a path outside the allowed
  folders. A path that is left out or cut short is not checked, and a grading test with such a name
  is not listed. No task is affected: of the 756 file headers in the patches of the pinned suite
  none has a space or a quote in a name (counted 2026-12-30).
- **Shown by.** The test under "L-024"; the recording `profile.patch_files`.
- **State.** `reproduced`.

### L-025

- **Where.** `agent/profile.py`, `stale_field` and `load`.
- **What the Python does.** Compares eleven fields of a preflight record, and `assets` when it has
  them, with the toolchain of today. `language`, `runner`, `control` and `hook_typecheck` are
  not among them, and `load` hands on what the record holds.
- **Why it is a finding.** When one of the four changes in the toolchain, every record made before
  still counts as fresh, and trials run with the old value. The preflight has then not shown that
  the new control file fails the check.
- **Shown by.** The test under "L-025"; the recording `profile.load`.
- **State.** `reproduced`.

### L-026

- **Where.** `agent/profile.ts`, through `profileFrom` and `py/posix-fs.ts`.
- **What the Python does.** Builds a profile from a record whatever types its values have; reads
  `~name` in `MINSKY_EVALS_SUITE` as the home folder of that user; and raises on a link that leads
  to itself.
- **Why it is a finding.** The port reproduces none of these. Each is refused with an ordinary
  error, which never equals a Python answer. The preflight writes no such record.
- **Shown by.** `docs/architecture/evals/profile.md`, "What this does not cover", and the test under
  "L-026".
- **State.** `not reproduced`.

## What the value model does not reproduce

These are limits of `py/values.ts` and the helpers, not bugs in the Python. Each is refused with
an ordinary error, so ported code that meets one stops instead of going on with a wrong value.

### L-012

- **Where.** `py/values.ts`, `keyId`.
- **What the Python does.** Tells one NaN object from another by identity: `{nan: 1}[nan]` finds
  the entry only through the very same object, and a set can hold several NaN.
- **Why it is a finding.** A JavaScript number has no identity. NaN as a dictionary key or a set
  member is refused.
- **Shown by.** `keyId(NaN)` throws; the generators in `harness/arbitraries.ts` produce no NaN in
  those places.
- **State.** `not reproduced`.

### L-013

- **Where.** Every str.
- **What the Python does.** Can hold the two halves of a surrogate pair as two separate
  characters, which is a different str from the one character they would form.
- **Why it is a finding.** A JavaScript string cannot tell the two apart, and neither can JSON
  text, which the oracle speaks. Half a pair alone is carried correctly.
- **Shown by.** Reasoning only: no input that crosses the wire can show it.
- **State.** `not reproduced`.

### L-014

- **Where.** `py/json-dumps.ts`, `py/json-loads.ts`.
- **What the Python does.** Refuses to print or read an int of more than 4300 digits
  (`ValueError`), raises `RecursionError` on very deep nesting, decodes bytes after guessing their
  encoding, and compares a list holding one NaN object equal to itself.
- **Why it is a finding.** The first three are refused by the helpers. The last is a limit of
  `pyEq`, which says NaN equals nothing.
- **Shown by.** The comments at the top of the two files and on `pyEq`. For nesting, the tests
  under "what the JSON helpers refuse" in `py/json.test.ts`: both helpers refuse more than 500
  levels with an ordinary error.
- **State.** `not reproduced`.

### L-016

- **Where.** `py/values.ts`, `pyErrorBases` and `pyIsInstance`.
- **What the Python does.** Knows the base classes of every exception class, including the ones
  a module defines itself.
- **Why it is a finding.** The helpers hold a table of the classes of Python and its standard
  library that the benchmark uses. A class missing from it has no known base classes.
- **Shown by.** The recording `exception.bases` compares the whole table with Python. A missing
  class throws: "a class the table does not hold is an error" in `py/values.test.ts`.
- **State.** `not reproduced` for a class outside the table, until it is added or a port declares
  it with `declarePyError`.
