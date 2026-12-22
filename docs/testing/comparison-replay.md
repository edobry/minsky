# Replay a changed comparison with Bun

Use this offline experiment when a changed comparison has a meaningful equality case.
A surviving change warrants investigation. It can mean the selected files missed a test
or that the two branches have the same observable effect.

## Select a control

Export a disposable tree with `git archive` from revision `cb676bee8`. Use frozen
dependencies in isolation, an empty HOME, PATH and NO_COLOR=1. Keep credentials and
live services out of the environment. Run one trial at a time.

Start with `packages/domain/src/configuration/local-cli-selection.ts`. Check that line
304 contains exactly one `port > 65535`. The mutation is `port >= 65535`. Use this command
for each leg of the trial, under the parent process described below.

```sh
bun --no-env-file test --preload ./tests/setup.ts --timeout=15000 ./packages/domain/src/configuration/local-cli-selection.test.ts
```

For another site, record its path, line, original expression, replacement and ordered test
paths. For the December audit these are the probe, path, line, expression, change and tests
columns of `faults.csv`. Join `expanded-results.csv` by probe. If a line moved, require a
unique expression match or record drift. Reject ambiguous edits.

## Bound the process and restore the tree

The Bun timeout applies per test. Use a parent outside the disposable tree with a **60 second
wall clock deadline per child**, including startup. This is the pilot's measurement cap.
Capture combined output, exit status and signal. On POSIX start a fresh process group.
For example, with Python's subprocess module use `Popen(..., start_new_session=True)`
and `communicate(timeout=60)`. On expiry kill the group with `os.killpg(child.pid, signal.SIGKILL)`,
reap the child and record timeout even if partial output contains a failure.

1. Save original bytes and require a clean baseline with at least one case.
2. Inside a try block change the one comparison and repeat the exact command. In finally,
   stop any surviving child group, restore the bytes and verify against the exported revision.
3. Repeat the baseline. Require the same clean case identities and counts. On any restoration
   failure stop, discard the tree and invalidate the trial. Remove disposable trees after
   exporting the evidence. Never reuse a contaminated tree.

## Classify before interpreting

Apply these checks in order. Preserve raw evidence locally.

- A deadline triggered by the parent is a process timeout. Check for this before
  interpreting the resulting kill signal.
- A Bun timeout diagnostic attached to a failed case (for example,
  `^ this test timed out after 50ms.`) is a **per-test timeout**, even with a complete
  summary, identical cases or other assertion failures. Ignore timeout words in test
  titles. Exclude either timeout type from detections.
- Launch errors, missing executables, other external signals and resource failures
  are infrastructure errors.
- Parse, import and preload failures are load errors, even if Bun prints a summary.
- Missing or inconsistent `Ran N tests across M files` output is incomplete, including exit zero.
  Count case lines only before the repeated failure recap. Compare sorted multisets of file
  and full case name, keeping duplicates and stripping durations. Set aside changed case sets.
- Require a relevant failing case to count a detection. Inspect the assertion or domain guard
  against the valid input. An unrelated exception or unexplained exit remains inconclusive.
- For a clean survivor, repeat the triple with the sorted union of the initial files and
  `findRelatedTestFiles([path], process.cwd())` intersected with `discoverTestFiles()`
  from the repository scripts. Record whether any files were added.

At the port boundary, 87 initial cases and 270 expanded cases passed on both versions.
With the added test the mutant rejects a valid selection at 65535. The original routes
the connection to that port. For a selection control, tighten `usedPercent <= MAX_PERCENT`
in `packages/domain/src/capacity/normalize.ts`. The adjacent test file passed 23 cases.
The expanded set failed 13 of 911 because 100% no longer represented an exhausted account.

## Check the harness

In an isolated fixture file import `test` and `expect` from `bun:test` and register one
passing case. Run it alone, then separately try each condition below. Delete the fixture
in finally and verify it is absent each time. Finish with the clean case again.

| Condition                                                                                           | Required outcome                                      |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Append `test("stop", () => process.exit(0))`                                                        | First case emitted, exit zero, no summary, incomplete |
| Append `test("hang", () => { while (true) {} })` with a one-second parent deadline for this control | Timeout, group killed and child reaped                |
| Launch a nonexistent executable                                                                     | Infrastructure error                                  |
| Append `const = ;`                                                                                  | Load error                                            |

To exercise the per-test timer, keep the passing case and add
`test("slow", async () => { await Bun.sleep(500); expect(1).toBe(1) })`.
Keep the parent deadline at 60 seconds. Run with Bun's `--timeout=15000`, then
`--timeout=50`, then `--timeout=15000`. Require two passes on both outer runs.
On Bun 1.5.0 the middle run exited 1 with the diagnostic above and a complete
two-case summary after 62 ms. Classify it as a per-test timeout.

None of these controls counts as a detected comparison.
