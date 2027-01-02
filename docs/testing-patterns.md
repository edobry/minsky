# Testing patterns: known divergences and gotchas

Cross-observation notes that don't fit `docs/testing.md` (test-suite overview) or
`docs/bun-test-patterns.md` (mocking recipes) — findings from specific incidents where
a test result surprised someone, kept here so the next observer doesn't have to
re-investigate from scratch.

## mt#2662: local `bun test` red, CI `bun run test` green, identical commit, same day

### Observation

A local run of `src/mcp/subagent-dispatch-tracker.test.ts`
against the exact content of main's HEAD (commit `05547b401`) reproduced 6 failing
tests. CI's required `build` job — which runs `bun run test` over (among other paths)
`./src`, the same file — reported `success` on that same commit, same day. The test file has since been made
date-independent (mooting the specific 6 failures), but the
divergence mechanism itself — how CI and a local run of ostensibly the same command over
identical content could disagree — was left undiagnosed and is the subject of this entry.

### What the 6 failures actually were

`subagent-dispatch-tracker.test.ts` (before the fix) hardcoded `BASE_DATE = new
Date("2026-05-11T12:00:00.000Z")` and built fixtures relative to it (`hoursAgo(n)`).
Several assertions depend on the tracker's `getCadence()` / `getEscalation()` methods,
which queried "last 24 hours" against the real wall clock (`new Date()`) at call time —
not an injected clock. At the time of the observation, `BASE_DATE` was **~57 days** stale relative to
real "now". Every fixture built from it sat far outside any 24-hour (or 26-hour) window
used by the assertions. This is a **static, deterministic** drift, not a time-of-day
boundary effect — it fails identically at any hour of any day past
`BASE_DATE + threshold`. The fix threads an optional `now: Date` parameter
through `getCadence()`/`getEscalation()` and pinning every test call site to `BASE_DATE`.

Reproduction (still valid — checks out the pre-fix pair of files against current
`tests/setup.ts` and runs them in isolation):

```bash
# CAUTION: this overwrites the two files in your working tree. Run `git status`
# first and make sure it's clean (no uncommitted changes to these two paths)
# before doing this, and restore with `git restore` immediately after reading
# the result — don't leave the tree in this state. Prefer a scratch worktree
# if you want to avoid touching your primary checkout at all:
#   git worktree add /tmp/mt2662-repro 05547b401
#   cd /tmp/mt2662-repro && bun install --frozen-lockfile
#   bun test --preload ./tests/setup.ts --timeout=15000 src/mcp/subagent-dispatch-tracker.test.ts
#   cd - && git worktree remove /tmp/mt2662-repro
git show 05547b401:src/mcp/subagent-dispatch-tracker.ts > src/mcp/subagent-dispatch-tracker.ts
git show 05547b401:src/mcp/subagent-dispatch-tracker.test.ts > src/mcp/subagent-dispatch-tracker.test.ts
bun test --preload ./tests/setup.ts --timeout=15000 src/mcp/subagent-dispatch-tracker.test.ts
# 35 pass, 6 fail, exit code 1
git restore src/mcp/subagent-dispatch-tracker.ts src/mcp/subagent-dispatch-tracker.test.ts
```

### What was ruled out

Investigation compared CI's exact invocation against local invocations along every axis
named in the investigation spec:

- **Preload.** Both `bare bun test` (via `bunfig.toml`'s `[test] preload =
["./tests/setup.ts"]`) and `bun run test` (package.json script, which passes
  `--preload ./tests/setup.ts` explicitly) load the same preload file.
- **Bunfig / glob resolution.** `bunfig.toml`'s `pathIgnorePatterns` excludes only
  `services/**` and `src/cockpit/web/**`. `src/mcp/subagent-dispatch-tracker.test.ts` is
  covered by both a bare `bun test` scan and the package.json `"test"` script's explicit
  `./src` argument — it is not silently excluded either way.
- **TZ / clock skew.** The drift is ~57 days; no plausible timezone offset or clock skew
  between a local machine and a CI runner explains a pass vs. fail flip at that
  magnitude.
- **Stale / carried-over CI check.** Verified via the GitHub Actions API — replicable
  with `curl -s https://api.github.com/repos/edobry/minsky/actions/runs/28900851179`
  (or `gh api repos/edobry/minsky/actions/runs/28900851179`) — that the `build` job for
  commit `05547b401` was a genuine fresh `push`-triggered run (`event: "push"`,
  `run_attempt: 1`, `created_at: 2026-07-07T21:45:09Z` — 3 seconds after the commit's
  own `2026-07-07 17:45:06 -0400` = `21:45:06Z` timestamp, itself read with `git show -s
--format='%H %ci' 05547b401`), not a rerun and not a check carried over from an
  earlier commit or the PR's pre-merge synthetic-merge test.
- **Note on tooling:** `mcp__minsky__forge_ci_run_view_log` (the in-repo MCP tool for
  fetching a workflow run's raw step logs) failed to decode every entry for both this
  run and a separate fresh run tried during this investigation — every log entry
  returned `[DEFLATE entry could not be inflated (unexpected end of file)]`. The
  unauthenticated GitHub REST API (`.../check-runs` and `.../annotations`, both used
  above) was the working fallback and is what all API-derived claims in this doc are
  sourced from. **Since fixed** — GitHub writes run-log ZIP entries in streaming
  mode (general-purpose bit 3 set, local-header sizes zeroed; true sizes only in the
  central directory), which the tool's ZIP parser didn't handle. The tool now reads
  authoritative sizes from the central directory and decodes step logs correctly; the
  raw step-log path is a working source again.
- **Bun exit-code semantics in general.** A synthetic single-file test with one failing
  assertion (`bun test <file>`) correctly returns exit code 1 locally. Running
  `subagent-dispatch-tracker.test.ts` alone returns exit 1 with the expected 6 failures.
  Bun version matches exactly: local `bun --version` == CI's pinned `1.2.21`
  (`.github/workflows/ci.yml`, `oven-sh/setup-bun@v2`).

### What was found (indirect signal): CI's `Test` step can report `success` despite a real, currently-reproducible failure

Querying the GitHub Checks API directly for commit `05547b401` — replicable with
`curl -s https://api.github.com/repos/edobry/minsky/commits/05547b401/check-runs`
(unauthenticated works; this is a public repo) or the equivalent
`gh api repos/edobry/minsky/commits/05547b401/check-runs` — shows the `build` check
run (id `85736968600`, same workflow run `28900851179`) concluded `success`. But that
same check run's own annotations — `curl -s
https://api.github.com/repos/edobry/minsky/check-runs/85736968600/annotations` (or
`gh api repos/edobry/minsky/check-runs/85736968600/annotations`) — include:

```json
{
  "path": "src/cockpit/cockpit-credential-integration.test.ts",
  "message": "Expected: false, Received: true",
  "annotation_level": "failure",
  "title": "error: expect(received).toBe(expected)"
}
```

This is a **real, independently-reproducible failure**, unrelated to date drift. Running
it locally, in isolation, against current main:

```bash
bun test --preload ./tests/setup.ts --timeout=15000 src/cockpit/cockpit-credential-integration.test.ts
# 15 pass, 1 fail, exit code 1
#
# 161 |       const result = await writer.setConfigValue("bogusTopLevel.key", "value");
# 162 |       expect(result.success).toBe(false);
#                                    ^
# error: expect(received).toBe(expected)
# Expected: false
# Received: true
#   at src/cockpit/cockpit-credential-integration.test.ts:162:30
```

Same file, same assertion, same message the CI annotation recorded — this test is
genuinely broken on main right now (tracked separately; it is a pre-existing
gap in the `ConfigWriter` / Zod strictObject schema, unrelated to the tracker's
date-drift bug).

**The conclusion this supports:** on the exact CI run being investigated
(`05547b401` / run `28900851179`), the `Test` step (`bun run test`) executed a genuine,
still-currently-reproducible failing assertion — and the check run still concluded
`success`. Since the `subagent-dispatch-tracker.test.ts` failures from that same run are
deterministic (not order- or timing-sensitive), the most parsimonious explanation is that
**the same failure-swallowing mechanism that let the `cockpit-credential-integration`
failure through also let the tracker's 6 failures through**, on that same `bun run test`
invocation. This was verified as a live phenomenon, not conjecture: two independent test
files, both provably broken by direct local reproduction, both present in the exact CI
run whose `build` job nonetheless reported `success`.

### Root cause, pinned: a test reached the MCP server's own exit

`bun test ./src` used to stop after about a tenth of its files, with exit code 0 and no summary.
This section blamed Bun for months. The cause was our own code.

When the MCP server notices that its code is out of date, it waits until no request is open and
calls `process.exit(0)` 200 ms later. One test in `src/mcp/drift-gate.test.ts` makes a server
notice this, and it did not replace the exit. So the whole `bun test` process ended a moment after
that test, normally and with exit code 0, while a later file was running.

This fits everything the first investigation saw:

- The last file in the log was not the one at fault. It was the file that happened to be running
  when the timer fired, often `server.test.ts`.
- Each `src/mcp` file passed alone, because `drift-gate.test.ts` finishes before the timer fires.
- A group of files stopped only when it contained `drift-gate.test.ts` and ran long enough after it.
- No stack showed a caller. A timer starts a new stack and the engine drops the frames of tail
  calls, so a stack taken inside `process.exit` was empty.

It also explains the green `build` above: the run ended early with exit code 0, and nothing checked
for the missing summary.

What found it was a preload that keeps a stack from the moment each timer is created and prints it
when `process.exit` is called inside that timer. `tests/setup.ts` now does this in every test run.

**What prevents it now:**

- Tests build a server with `createTestServer` (`src/mcp/test-support/create-test-server.ts`), whose
  exit does nothing. A test about the exit passes its own `exit`. Without that option the server
  still ends its process, as it does in production.
- A `process.exit` inside a test process fails the run: exit code 0 becomes 1, and other codes stay
  as they are. Processes that a test starts are not affected. The message says where the call came
  from:

  ```
  ::error::process.exit(0) was called inside the test process while src/mcp/server.test.ts ran.
  It ends the run without a summary, so the run fails with exit code 1.
  Called in a timer created while src/mcp/disconnect-log-segments.test.ts ran:
      at scheduleExit (src/mcp/server.ts:2715:7)
      at poll (src/mcp/server.ts:2721:9)
  The first timer in that chain was a timer created while src/mcp/drift-gate.test.ts ran:
      ...
      at <anonymous> (src/mcp/drift-gate.test.ts:370:13)
  ```

  The first line names only the file that was running. The last block leads to the file at fault.
  If a promise or event callback made the call, the message may not know the caller and says so. An
  earlier file can then be at fault: run each of them together with the file that was running.

- The runners fail every run that ends without a complete report, whatever ended it (see
  [A printed summary is not a result](#a-printed-summary-is-not-a-result)).

The workaround was a separate runner that gave each `src/mcp` file a process of its own. It is gone:
these files are part of the main list, like the rest of `src`. To reproduce a failure in one of them,
run that file alone first, then together with the files before it in the shard's log.

### Practical takeaway

**A green `build` check on this repo's CI is now hardened against the silent-truncation
class described above** (see `.github/workflows/ci.yml`'s `Test` step) — a truncated run
now fails the step instead of reporting `success`. A green
`build` check in CI history that predates this hardening was not proof that `bun run test`
found zero failures or even ran to completion. Going forward, if a PR's local test run is red on a file also touched by CI and
CI is somehow still green, treat that as a bug in the hardening itself (file a task) — it
should no longer be possible for the two to silently disagree the way they did in the
original incident.

### Cross-references

- The `subagent-dispatch-tracker.test.ts` date-drift fix uses an injected-clock seam.
- `cockpit-credential-integration.test.ts` is the concrete broken test this same CI run
  failed to catch.
- `forge_ci_run_view_log`'s DEFLATE decode failure (the same tooling gap noted above under
  "Note on tooling") is unrelated to this bug but surfaced via the same CI-log-fetching path.
- `.github/workflows/ci.yml` — the `Test` step (hardened) of the `test-unit-part` job. `build` is the
  gate that requires every leg to have succeeded.
- The full-suite gate runs in `.husky/pre-push` + CI (`scripts/run-tests-gated.ts`), which
  fails closed on the run's own JUnit report (`evaluateReportedRun`).
- The fast changed-file-scoped pre-commit gate (`scripts/run-related-tests.ts`) judges each of its
  partitions by the same check, per `docs/architecture/hooks/fast-related-test-gate.md`.
- `package.json` — the `"test"` script runs `scripts/run-tests-main.ts`.
- `bunfig.toml` — `[test]` defaults (`preload`, `randomize`, `pathIgnorePatterns`) used by
  bare `bun test`

## Pending work between test files

The preload checks work from earlier files before the next file's first test body.
It checks remaining work after the final file. A timer callback that replaces its own
timer during the two cleanup turns keeps the original file's attribution. The
[advisory report](testing.md#pending-timers-or-children) counts pending handles at
that instant. It cannot establish how long they remain active.

Silence does not establish cleanup. The check sees real global timeouts and intervals
through Bun's timer handles, and direct children launched through the wrapped
`Bun.spawn`. It can miss work that ends before inspection, work between retries,
fake timers, calls that bypass the wrappers, garbage-collected handles, and anything
a child starts. A process that exits early can miss the final check.

## Test order is randomized

`bunfig.toml` sets `[test] randomize = true`. Every `bun test` process shuffles the files it was
given and the tests inside each file, and prints the seed it used as a line ` --seed=<N>` above its
pass/fail counts. That holds for every `bun test` started in the repository root: a single file you
run by hand, the pre-commit and pre-push gates, and the main, hook and component suites in CI.

It does not hold for the packages under `services/`. Their tests are started inside the service's
own folder (`cd services/reviewer && bun run test`), bun reads `bunfig.toml` from the folder it is
started in, and none of them has one. They run in the order bun finds them.

**What gets shuffled together.** Only tests that share a process can disturb one another. The
sharded runners (`bun run test:sharded`, `test:hooks`, `test:components`) start several processes,
each with a fixed list of files; the order is random inside each process and the lists themselves
do not change with the seed. `bun run test` and the gates run one process over all their files.

**One seed per sharded run.** A sharded runner picks one seed, hands it to every process, and names
it in its first lines together with the command that repeats the run:

```
run-tests-main-sharded.ts: random test order, seed 2205576569. Repeat this order with:
  TEST_SHARD_COUNT=4 bun scripts/run-tests-main-sharded.ts --ci-shards --part=1/1 --seed=2205576569
```

For each process that failed it prints the same command with `--only-shard=<n>`, which runs that one
process again and nothing else. Pass `--seed=<N>` yourself to choose the seed. A process whose output
does not carry bun's own ` --seed=<N>` line fails: it means bun did not shuffle, and a run that says
it was random when it was not must not pass.

The command repeats the order exactly when the split is fixed, which it is with `--ci-shards` and
always for the hook and component suites. Without `--ci-shards` the main suite is split by this
machine's timing history, which every run updates; the runner says so next to the command.

For a single process, read the seed off bun's output and add `--seed=<N>` to the same command with
the same files. The order follows from the seed and the list of files, in the order given.

**Is a red run caused by the order?** Run the repeat command once.

- It passes: the failure was random (load or timing), not the order.
- It fails the same way: run it once more with a different `--seed`. If that passes, the test
  depends on the order. If it fails under every seed and also when its file runs alone, the test or
  the code is simply broken.

**What this costs.** Nothing in CI time: no job was added, and each normal run is one more sample of
the orders. The price is that a test which depends on the order can turn a pull request red that
did not touch it. Running the job again picks a new seed and usually passes, so the cost to that
pull request is one repeated job. Do not stop there: the failed run names its seed, so repeat it,
find the test, and repair it or report it. Otherwise it will fail somebody else's run later.

**A test that starts `bun test` itself.** The run it starts is shuffled too, and without a seed bun
draws a new one each time. If the test passes only when that run passes, start the run with a
fixed `--seed=<N>` and check that bun printed it (`reportsSeed` in `scripts/test-order-seed.ts`),
as `scripts/related-tests-git-env.test.ts` does. Otherwise the seed of the run around it does not
repeat a failure of the test, and the repeat command reads as "random".

**Many orders at once.** `.github/workflows/test-order-sweep.yml` runs the three sharded suites
under a list of seeds, and after them the suites that are one `bun test` command and need nothing
but the installed packages (`test:eslint-rules` and the `test:evals-*` scripts), one after another
in one job. It does not run `test:ops`, the suites under `tests/integration` or the packages under
`services/`. It starts only by hand (`workflow_dispatch`), so it costs nothing until it is asked
for. Use it around a Bun upgrade or a change to how the files are split over the processes.

**The bunfig key is the switch.** With `randomize = false` written in `bunfig.toml`, neither
`--seed=<N>` nor `--randomize` on the command line shuffles anything (measured on Bun 1.5.0), and
bun prints no seed line. A loop over seeds on such a tree reports a clean result and has tested
nothing. Do not set the key back to `false` to make a test pass.

Prefer a reproducer without a seed where one exists. Building the collision directly, by filtering
to the block that inherits its starting state (`-t "<name>"`) or by running the two files that
collide in the order that fails, keeps working when a file gains a test. A seed stops reproducing
then, without saying so.

**Write order-independent tests.** The failure shapes found, as a checklist for what to avoid:

1. **Reassigning a spy handle.** `spy = mock(...)` over a `spyOn` handle means `afterEach`'s
   `mockRestore()` restores the replacement — which restores nothing — and leaks the spy onto the
   real object for every later test.
2. **A shared fixture mutated in sequence.** A repo/db/dir built once in `beforeAll` where test 2
   changes what test 1 asserts. Build per-test state in `beforeEach` instead.
3. **A sequential narrative split across `test()` calls.** If a test's comment says "still X from the
   previous test," it is one scenario — write it as one test with phases. Separate `test()` calls
   buy no isolation when none of them can run alone.
4. **A module-global reset only in `afterEach`.** `bun test` shares one process across FILES, so
   this makes your test depend on every predecessor in the whole suite tidying up. Reset in
   `beforeEach` too — establish your own precondition rather than trusting the one you inherited.
5. **Changing a shared registry without putting it back.** The mirror of shape 4. Registering into
   `sharedCommandRegistry` in a `beforeEach` leaves your entries there for every later file, and
   unregistering in teardown deletes whatever an earlier file registered. Record what each id held
   before your first change, once, and restore exactly that in `afterAll`: an id that was absent is
   unregistered again, an id that was taken gets the same object back. Worked example:
   `src/adapters/shared/commands/debug.test.ts`. A file that wants the whole registry to itself
   calls `useEmptyCommandRegistry()` (`src/mcp/test-support/empty-command-registry.ts`): each test
   starts from an empty registry and the earlier contents come back after it.
6. **Expecting a module's load-time effect.** A module that registers itself when it is first
   imported does so once per process. A test that empties that registry and a test that expects the
   registration cannot both rely on the import: the second one must register what it needs itself.
7. **Tests of one file that continue each other.** bun shuffles the tests inside a file too. A
   second test that reads what the first one wrote to a folder made in `beforeAll` fails when it
   runs first. Make the fixture in `beforeEach` and let each test take its own steps to the state
   it starts from. Worked example: `packages/domain/src/rules/rule-bundles-on-disk.test.ts`.

To check that a file does not depend on the order, run it under a range of seeds:
`for i in $(seq 1 20); do bun test --preload ./tests/setup.ts --seed=$i ./<file>; done`.

## Parallel-sharded test runner (`bun run test:sharded`)

The main suite (`bun run test` / `scripts/run-tests-main.ts`) runs strictly sequentially in
one `bun test` process (~130s wall-clock for ~655 files, as measured).
`scripts/run-tests-main-sharded.ts` splits the same file set across N concurrently-spawned
`bun test` processes and reports one aggregated pass/fail result.

**Where each runner is used.** CI's `test-unit-part` and `test-forced-tz-part` jobs run
`bun run test:sharded`. `bun run test`, `.husky/pre-push` and
`src/hooks/pre-commit.ts` are unchanged and still use the sequential path.

**CI can split each run over several machines.** `--part=1/2` runs the first of two parts, and
`--part=1/1` the whole suite as one part, which is what CI does now: a second part ends a run sooner
only while GitHub has machines free. The files
are divided over the parts first, then over the worker processes of each machine. The hook suite
of the second time zone is divided the same way, in the same jobs. The checks `test-unit` and
`test-forced-tz` are small jobs that wait for the parts. They are red when a part failed, was
cancelled or skipped, and also when green parts do not add up to the whole suite. For that, every
part reports the split it worked out and the files it ran, and all reports must agree (`describePart`
in `scripts/run-tests-main-sharded.ts`, compared in `ci.yml`). `build` checks the same for the
parts of `test-unit`. To change the number of parts, change the `part` list in the matrix of
`test-unit-part`, which both jobs use: `["1/1"]` or `["1/2", "2/2"]`. More than two parts also need
more `outputs` in both jobs. `tests/architecture/ci-gates.test.ts` runs the comparison for one and two
parts, with missing, repeated and wrongly numbered ones.

**CI assigns files deterministically.** Both jobs use eight workers on four cores to
overlap waits for timers and subprocesses. The `--ci-shards` flag uses a fixed table in
`scripts/ci/test-shard-weights.json` and leaves the local duration cache untouched. `--part` needs
it, because every machine must work out the same split.
The runner assigns the longest files first to the least loaded worker, then distributes
the rest round-robin in sorted order. Test discovery decides which files run. An obsolete
weight cannot add a file, and a new test needs no entry.

**Reading worker costs.** With `CI=true`, look for one `[shard-resources]` record per
worker before the shard output. Match `shard` to the assignment in that suite and part.
The Pacific job runs main and hooks together, each with its own shard zero. The runner
uses a monotonic clock anchored to Unix time for `startUnixMs`. Add `wallMs` to get the
observed exit time. Compare these intervals on the same machine to see overlap. The
suite clock also includes draining the output pipes and stops before logging the records.

`userUs` and `systemUs` are CPU microseconds reported by Bun for that worker. Zero is
a reading. A `null` means the reading was missing or invalid. The counters cannot tell
you how busy the whole machine was or which descendant processes they include.
`maxRssRaw` is the raw peak resident memory reading in the platform's units. Workers
can peak at different times, so adding their peaks does not give the machine's peak.

To refresh the table, use a clean checkout and set aside the original
`scripts/test-duration-cache.json` if it exists. Take three successful runs of
`TEST_SHARD_COUNT=8 bun run test:sharded` at the same revision. Start **each** run
with no cache file. Move each fresh output to its own sample file before starting
the next run. Discard any failed run's output. Restore the original cache when done,
even if sampling stops early.

Keep only files present in all three samples with at least one second in each.
Use the median milliseconds for each. Missing JUnit measurements can otherwise carry
over from a previous run. Compare the slowest worker in both time zones before
committing a new snapshot. Timing drift affects balance, never test selection.

**Correcting outliers from hosted runs.** For a missing or clearly wrong entry, use the
"slowest files" tables from both time zones (see Slow cases below). Each worker reports only
ten files. An absent time is unknown. For several corrections, reserve whole pairs of
successful first attempts before estimating costs. Use files consistently visible in both
jobs and keep hook and component timings separate.

Replay both tables on the same sorted list from `discoverTestFiles()` with eight workers.
For each reserved job, subtract the reported times from their original workers and add
them to the workers assigned by each table. Try spreading the remaining time evenly too.
Compare the slowest worker in each replay, check that each file still runs once and
compare the actual CI jobs separately. A projection assumes that a file costs the same
after it moves. Process startup, contention and the unreported files can change that cost.

The December 2026 correction used ten pairs. A file qualified if it took at least one
second in every job and its median differed from its weight by at least 2.5 seconds.
Missing weights counted as zero. For 29 files the weight is the median in milliseconds.
Three estimates allow for faster startup. For `skipped-sources` and `build-copy-skills`,
62.5% of the median is halfway between the observed cost and a 75% cut.
For `run-tests-nested-summary`, the estimate is the median of the faster half.
These adjustments are specific to this sample.

Adding a file can move every later unweighted file to another worker. Check the
discovered file count and the original worker for every reported path in both jobs.
A match on those fields still leaves the unreported paths unknown. Repeat the comparison
when the file list or startup costs change.

Seven further pairs projected a lower peak in both time zones on the 1,757-file list.
Older assignments gave mixed results, including higher peaks on shorter lists. Of 29
later pairs matching the counts and reported assignments, the projected peak fell in
24 normal jobs and 21 forced time zone jobs. The larger of the two projected
peaks rose in seven pairs. Record first-attempt wall times, setup and queueing separately.

To reproduce the grouping of a CI job, run
`TEST_SHARD_COUNT=8 bun run test:sharded --ci-shards --part=1/1` with the part from the job's name.
Without `--part`, the command runs the whole suite. For the second time zone, also set
`TZ=Pacific/Kiritimati`. That job runs the same part of the hook suite
(`bun run test:hooks --part=1/1 --shards=2`) alongside the main suite. The `test-suites` job runs
all of it (also `--shards=2`) alongside `bun run test:components --shards=2`. Only the component
suite's processes load the DOM preload. Both jobs wait for both suites and fail if either exits
unsuccessfully.

**Hook and component tests.** `bun run test:hooks` (`scripts/run-tests-hooks.ts`) runs the tests of
`.minsky/hooks`, and `bun run test:components` (`scripts/run-tests-components.ts`) those of
`src/cockpit/web`. Both use up to four processes, started and judged like the shards of the main
suite. Give either command part of a file name to run only the files that match, or `--shards=N` for
another number of processes. They always use the fixed weights in
`scripts/ci/test-shard-weights.json` and have no local cache, so their groups are the same
everywhere for the same N. To refresh the weights, take the median of three hosted `test-suites`
runs for every file of at least half a second in the "slowest files" tables. If one process still
ends last in all three, raise the weight of its slowest file. Two tests that use the same file
outside their own temporary folder, or of which one imports the other, must run in one process:
list them in `runTogether` in the suite's script.

**Slow cases.** After the shard output, on passing and failing runs, the runner prints each
shard's ten slowest cases and ten slowest files, read from that shard's JUnit report. `!`
marks a case that used more than half of its own time limit, including one outside the ten.
The report does not record limits. The runner reads a case's own
from its declaration and labels it `own`. Otherwise it compares against the run's `--timeout`,
labelled `default`; `own limit not read` means a shorter one could not be ruled out (a computed
test name, or an imported or reused constant name). A shard with no readable timings says so, and its result
does not change.

### Usage

```bash
bun run test:sharded
```

Locally, on a 16-core machine, this reduced wall-clock from ~77–85s (sequential) to ~11–17s
(sharded) — roughly a 4–5x reduction. Numbers vary by core count and machine load; the
runner logs the shard count and per-shard timing on every invocation.

### Env var overrides

- **`TEST_SHARD_COUNT`** — overrides the auto-detected shard count (default:
  `os.cpus().length`, capped to the file count). Must be a positive integer.
- **`TEST_SHARD_TIMEOUT_MS`** — overrides the per-shard timeout (default: 5 minutes,
  grounded in the ~130s sequential baseline). A shard exceeding this is killed, together with
  the processes its tests started, and treated as FAILED; every other still-running shard is
  killed too, since the overall run has already failed at that point.

### How it works (brief)

- **Shard-splitting:** greedy LPT (longest-processing-time-first) bin-packing by historical
  per-file duration, round-robin fallback for files with no timing history yet (cold start).
- **Duration cache:** `scripts/test-duration-cache.json` (gitignored, local/machine-specific)
  — a flat `{ file: durationMs }` map. Local runs merge fresh per-shard JUnit timings
  into it and retain earlier entries for files without a new measurement.
  `--ci-shards` still produces JUnit reports for scope checks and leaves the local
  cache untouched. Remove the local cache to reset local grouping to round-robin.
  Corrupt or unreadable, it is silently ignored (falls back to round-robin), never a
  hard failure.
- **Aggregation contract:** each shard is judged by the JUnit report its own process writes
  when it finishes (see [below](#a-printed-summary-is-not-a-result)), then the runner prints
  one unified summary line and one `<N> fail` line in bun's own exact textual shape, which is
  what `ci.yml` greps for.
- **Cross-shard file-targeting:** `bun test <path>` matches positional args as SUBSTRINGS
  against its own default repo-wide discovery, not as exact single-file targets — confirmed
  empirically: `packages/domain/src/**` mirrors several `src/**` paths one-for-one (e.g. both
  `src/composition/container.test.ts` and
  `packages/domain/src/composition/container.test.ts` exist), and the shorter path is a
  literal substring of the longer one, so an un-prefixed shard arg could incidentally also
  run a sibling shard's file. Every file arg is `./`-prefixed to prevent this, with a
  defense-in-depth backstop (`detectShardScopeViolations`) that fails a shard closed if
  anything still leaks in.

### A printed summary is not a result

Some tests start a nested `bun test`, whose own `0 fail` and `Ran 1 test across 1 file` land
in the same output as the run that contains them. Text therefore cannot show that the outer
run finished: when a run stops early with exit 0, a nested summary is the only one left.

`run-tests-main-sharded.ts`, `run-tests-gated.ts`, `run-related-tests.ts` and
`run-tests-clock-shifted.ts` pass each `bun test` process a private `--reporter-outfile` path and
read the result from there (`evaluateReportedRun` in `scripts/run-tests-gated.ts`). Bun writes that JUnit report after
its last test file, and a process that stops early leaves none. A run passes only when:

- the report exists, is complete and counts 0 failures;
- the output contains a completion summary whose test, file and failure counts all match the
  report (with a `-t` filter bun prints only the matching tests, so that count may be lower);
- the process exits 0; and
- the report lists every file the run was given, and for a shard no others. (Bun leaves out a file
  that it cannot match or that `bunfig.toml` ignores, and still exits 0. The first step of a
  change-scoped gated run has no such list, because bun picks its files. Its second step, the
  folder tests, has one.)

The report lists every file bun loaded, including files with no tests or only skipped tests.
Because each process needs its own report, `test:sharded` refuses `--reporter` and
`--reporter-outfile`. To get a report of your own, run
`bun scripts/run-tests-main.ts --reporter=junit --reporter-outfile=<path>`.

It also refuses `--changed` and `--shard`, which make bun leave out files: the run could then not
show that every file ran. Use `bun scripts/run-tests-gated.ts` for what the branch changed, or pass
the flag to `bun scripts/run-tests-main.ts`. A `-t` filter is accepted. A `--path-ignore-patterns`
that matches a file of the suite fails the run, which names the file.

`run-tests-gated.ts` reads one case from output: `--changed` selecting no test file, for which
bun writes no report. It accepts that only when the whole output is bun's "nothing to run"
message, which cannot happen once any test file has loaded and run the preload.

### Tests that read or execute a file by path

The pre-push gate keeps Bun's `--changed` selection. For any change it also runs tests that scan
whole folders and tests in the main list that quote a changed filename. It skips files already
in Bun's report. An unreadable diff or missing merge base still selects the full list.

The staged check also selects the tests that enumerate workflow files. For a direct
child of `.github/workflows`, `bundle-reflect-polyfill.test.ts` and
`main-watch-workflows.test.ts` check both `.yaml` and `.yml`. Only `.yml` enters
`folded-ci-checks.test.ts`. None of these scans includes nested files.
In a sample of 50 commits the two workflow changes already selected the bundle and
folded checks. Adding the main watcher check twice cost an estimated 0.05 seconds
based on its measured test time. A new workflow can now select the checks even when
nothing imports or names it.
The hook suite remains separate. Its nine whole-folder tests took 31.57 seconds in one
local run, while the 81 whole-folder tests on the main list alone exhausted the 60-second
staged partition in another.

When workspace source changes, the gate also follows imports through package exports and
relative re-exports. For example, changing a helper behind `@minsky/domain/ask/blocking-wait`
selects tests that import the public entry point, even when Bun misses the package boundary.
The gate uses the merge check's dependency reader and runs only tests on the main list.
It does not run lint or type checks a second time. Computed module names that cannot be
resolved statically can still escape this scan.

On a checkout with 1,752 main test files, changing `packages/domain/src/ask/receipt-digest.ts`
selected 81 folder and path candidates in 395 ms. Including workspace imports selected 302
candidates in 2,491 ms, including `src/adapters/shared/commands/asks.get-may-act.test.ts`.
These are single local measurements before subtracting files in Bun's report, excluding test
execution. If reading an importer fails, the gate runs the full main list.

For example, changing `scripts/tab-watcher/tab-watcher.sh` selects a test containing either
`"scripts/tab-watcher/tab-watcher.sh"` or `join(import.meta.dir, "tab-watcher.sh")`. Only the
last component needs to be literal. The gate reads both names of a rename and matches deletions
without opening the missing file.

The scan reads test source as text. A comment or the same filename in another directory can
select an extra test. A name assembled from fragments, escaped characters or a variable supplied
by another module can escape detection. For those changes, run the full main list with
`MINSKY_PREPUSH_FULL_SUITE=1 bun scripts/run-tests-gated.ts`.

On a local checkout with 1,743 main test files, the watcher change added three candidates to
the 81 whole-folder tests, including `snapshot-grouping.test.ts`. An unrelated document with
a unique filename added none. Over nine interleaved scans of the watcher change, median selection
time rose from 183 ms to 239 ms, including reading the files. This excludes running tests.

### Cross-references

- Not handled yet: full prevention of the cross-shard file-targeting collision (beyond the
  `./`-prefix fix), and an unrelated test-isolation flake observed only under sharded
  concurrent execution.
- `scripts/run-tests-sharded-prototype.ts` — the merged prototype this production
  runner hardens; its own file docstring explains why it stays as a historical reference
  rather than being extended in place.

## Test-runner wall-clock watchdog (`MINSKY_TEST_WATCHDOG_MS`)

### What it does

Every `bun test` child spawned by the runner chain now runs under a wall-clock budget. On
expiry the runner sends `SIGTERM`, waits a grace period, then escalates to `SIGKILL`, and the
run **fails closed** — a timed-out run always exits non-zero and can never be counted as a pass.

Implementation: `scripts/spawn-with-watchdog.ts`. Wired into `run-tests-gated.ts` and
`run-tests-main.ts`. `run-tests-main-sharded.ts` has its own limit (`TEST_SHARD_TIMEOUT_MS`) and
sends `SIGKILL` at once. All of them also end the processes that the tests started.

### Why it exists

`--timeout=15000` is bun's **per-test** timer. A test that blocks the event loop synchronously
never lets that timer fire, so the whole run hangs with no upper bound. Such hangs have left `bun test` processes spinning at 100% CPU indefinitely — the
worst ran 2h20m each, and four such processes once burned ~400% of
a 16-core host at once (killing them dropped the load average from 85 to 7.3).

### Why the budget is not just `Bun.spawnSync({ timeout })`

Because that option does not enforce. Measured — two children identical except for a no-op
`SIGTERM` handler, both under `timeout: 2000, killSignal: "SIGTERM"`:

```
no SIGTERM handler: elapsed=2005ms   exitCode=null  signal=SIGTERM   success=false
ignores SIGTERM:    elapsed=25011ms  exitCode=0     signal=undefined success=true
```

A child that ignores `SIGTERM` runs past its budget to completion and is reported as
`exitCode: 0, success: true` — a hung run that reads as a PASS, which is worse than a visible
hang. `child_process.exec` has the identical defect. `spawnSync` also blocks the JS thread, so
no in-process timer can fire to send the second signal; hence async `Bun.spawn` with an explicit
two-stage kill.

### Default budgets

The normal local gate shares 875 seconds across selection, the main run and any additional
tests. The pre-push hook calls the same command as `bun run test:all`. A fallback to the
full list still spends this budget. The main runner gets the remaining time, with its
nested test watchdog set 10 seconds earlier for cleanup. The additional step gets only
what remains when the main runner finishes. Either step fails the gate if time runs out.

The default push allows 900 seconds. The gate leaves 10 seconds for the two 5-second
watchdog waits (child, then descendants) and 15 seconds for Git, using the remote verification
timeout as an allowance for one remote operation. This is headroom, not a guarantee of
transfer time. The gate cannot see time spent before it starts, a shorter caller deadline,
or a blocked synchronous operation until it returns.

CI and explicitly full runs (`MINSKY_PREPUSH_FULL_SUITE=1`) keep the independent limits below.
The normal gate also caps these limits and any override at its remaining time.

| Runner                                    | Budget | Observed normal runtime |
| ----------------------------------------- | ------ | ----------------------- |
| `run-tests-gated.ts` -> one runner script | 20 min | — (outermost)           |
| `run-tests-main.ts` -> `bun test`         | 15 min | ~103s                   |
| `run-tests-gated.ts` -> the folder tests  | 15 min | ~48s                    |

Budgets are ordered **outer > inner** deliberately. The inner watchdog must fire first so the
actual `bun test` leaf is killed by its own runner; if the outer fired first it would kill the
middle process and orphan the leaf — the `PPID 1` orphans that motivated this work. The ordering
is asserted by a test, not just by this table.

### Overriding the budget

```bash
MINSKY_TEST_WATCHDOG_MS=1800000 bun scripts/run-tests-main.ts   # 30 min
```

Applies to whichever runner reads it. Non-numeric, zero, and negative values are **ignored** in
favor of the default — an unbounded run is the bug this exists to prevent, so the override
cannot be used to disable the watchdog.

### What a timeout looks like

```
::error::run-tests-main.ts exceeded its 900s wall-clock watchdog (ran 901s) and was terminated
with SIGKILL after ignoring SIGTERM. This is a HANG, not a test failure — see mt#NNNN.
Raise the budget with MINSKY_TEST_WATCHDOG_MS=<ms> if the run is legitimately slow.
```

Read it as a **hang**, not a failing assertion: no test reported failure, the run was stopped
because it exceeded its budget. `SIGKILL after ignoring SIGTERM` additionally means the child
did not respond to a polite termination request. If the run was legitimately slow (a cold cache,
a heavily loaded host), raise the budget; if it was not, you have found a hang worth
investigating.

### Known limitation

The watchdog kills its **direct child**, not a process group: `process.kill(-pid, ...)` requires
the child to lead its own group, and Bun's spawned children inherit the parent's group, so a
group kill would signal the runner's own group. The leaf-first budget ordering above covers the
observed chain instead. A grandchild spawned by something other than these runners is not
covered.

## A run fails when it leaves too much in the temp folder

`bun run test:hooks`, `bun run test:components`, `bun run test:sharded` and
`bun scripts/run-tests-gated.ts` fail when their tests leave more than 100 KB or more than 10 folders
created with `mkdtemp`, wherever they were made. The message names up to ten folders, their size and the test file that was running when
each folder was made. The code is `scripts/lib/temp-leftovers.ts`.

**Why these numbers.** In an empty temp folder a clean hook suite left nothing, and a clean full main
suite left 4 entries with 3 KB in them. The leak that led to this check left about 10 MB per folder,
and 160 GB in two days, because nothing looked.

**How a run knows its own folders.** Other programs and other runs use the same temp folder, so new
names there say nothing about who made them. `tests/setup.ts` therefore notes every folder that a
test process makes with `mkdtemp`, in a file that belongs to the run
(`MINSKY_TEST_TEMP_LEDGER`, set by the runner). Such a name is random and never one that exists. At
the end the runner looks which of those folders still exist. So several runs at once do not disturb each
other, and the check works the same way here and in CI. It is on in both, because a leak that is
merged reaches every machine.

**To repair a failure**, remove the folder in `afterEach` or `finally`, and first wait for the child
processes that use it: one that is still running can make the folder again. Give a child with a home
folder of its own the environment from `src/utils/test-utils/private-home.ts`.

**What the check does not see:**

- A run that is killed, also with Ctrl-C: it never gets to the look. It leaves the runner's own
  folders (`test-temp-ledger-*`, and `run-tests-sharded-*` or `bun-run-report-*`), one
  `minsky-test-state-*` for each test process, and the folders of the cases that were running.
- A folder that a child process made for itself, unless the child loads `tests/setup.ts` too.
- A file or folder that a test made without `mkdtemp`, under a name of its own choice.
- What a child writes after the run has ended.
- A plain `bun test <path>`, `bun run test`, or the clock-shifted `bun run test:clock-shifted`.
  These runs do not start the leftover check.

To see everything a run leaves, give it an empty temp folder: `TMPDIR=$(mktemp -d) <command>`.

## A path given to `bun test` needs its leading `./`

The runners start `bun test` with `./<path>` for every file. **The leading `./` is not style**, and
a command typed by hand needs it too.

Bun's positional filters are substrings, per its own docs: _"Any test file with a path that matches
one of the filters runs. Filters are commonly file or directory names; glob patterns are not yet
supported."_ And separately: _"To run a specific file, you must prefix the path with `./` or `/`.
This distinction … helps the runner distinguish between a literal file path and a filter name that
should be matched as a substring against test file paths."_

So the bare form `src/cockpit/web` also selects **`src/cockpit/web-dist.test.ts`** — a file that
lives in `src/cockpit/`, not the web tree, and is already covered by the main suite. Measured:

| Positional form     | Tests / files | `web-dist` wrongly pulled in                              |
| ------------------- | ------------- | --------------------------------------------------------- |
| `src/cockpit/web`   | 2790 / 210    | **yes — 12 testcases, run a second time under happy-dom** |
| `./src/cockpit/web` | 2781 / 209    | no                                                        |

A trailing slash (`src/cockpit/web/`) measures identically clean today, but it is still a substring
filter — it works only because no other path happens to contain that string. The `./` form is bun's
documented switch to literal-path semantics, so it is correct by specification rather than by
accident of current filenames. `scripts/run-tests-main.ts`'s `toBunTestArgs` and
`runShardedSuite` prefix every path for this reason, and a process that still runs a file it was
not given fails the run.

### `--path-ignore-patterns` does NOT take a comma-separated list — repeat the flag

The flag replaces the list in `bunfig.toml`, which leaves `src/cockpit/web` out of plain `bun test`
runs. `scripts/run-tests-components.ts` therefore passes it, and lists only
`src/cockpit/web/dist/**`, a gitignored build output. Two patterns need the flag twice. The other
form **fails silently**:

```bash
# WRONG — the second pattern is dropped, with no error and no change in the test count
--path-ignore-patterns='services/**,src/cockpit/web/dist/**'

# RIGHT — repeat the flag
--path-ignore-patterns='services/**' --path-ignore-patterns='src/cockpit/web/dist/**'
```

Measured by planting a test-shaped file at `src/cockpit/web/dist/__bundled.test.ts`: the comma form
picked it up **exactly as if no ignore had been passed at all**, while the repeated form excluded
it. Both forms report the same `Ran 2781 tests across 209 files`, so the run count cannot tell them
apart — only a file the pattern is supposed to exclude can (a probe that returns the same
result when the thing is broken is not verification).

## The CPU-loaded nightly

[Clock-Shifted Tests](../.github/workflows/clock-shifted-tests.yml) has an independent
`loaded` job. It runs daily at 07:37 UTC and on manual dispatch. It leaves the clock
alone. The main and component suites each run under load, in separate steps.
A main-suite failure still lets the component step run. Neither job gates PRs.

Open the failed step's log in Actions for the seed, shard heading, failing test
name and repeat command. The existing `main-watch` workflow opens or updates
the P0 issue for a failed workflow on main. A failure under load is a lead.
The printed repeat command runs without load. To repeat under load, check out
the same revision and replace only the script path in that command. Use
`scripts/run-tests-loaded.ts main` for `scripts/run-tests-main-sharded.ts`
or `scripts/run-tests-loaded.ts components` for `scripts/run-tests-components.ts`.
Keep the printed seed, shard number and shard count. The nightly main run uses
`--ci-shards` so local duration history cannot change the split.

For example, run one command at a time on an otherwise idle machine, replacing
the example numbers with those in the log.

```sh
TEST_SHARD_COUNT=4 bun scripts/run-tests-loaded.ts main --ci-shards --seed=1427660801 --only-shard=2
bun scripts/run-tests-loaded.ts components --shards=4 --seed=2978152891 --only-shard=2
```

Omit `--only-shard` to run every shard. The number of load workers still follows
the host's CPU count. Compare with the unloaded replay to investigate whether
elapsed time affects the verdict.

The helper starts one CPU-bound process per available logical CPU. This gives
the suite a competitor for every CPU without adding a memory, disk or network
workload. The suite starts after every worker signals readiness. Losing a worker
invalidates the run. On completion, error or interruption the helper stops and
awaits its own children. Workers check that their owner still exists and stop
independently at the main runner's 15-minute watchdog limit. The usual shard
and per-test deadlines still apply. A passing run cannot exclude failures under
heavier contention.

On Linux, the job also runs `bun scripts/run-tests-loaded.ts typing`. The old
typing test passed three ordinary loaded runs. To expose it, this short pass
pins all the workers and just that test to the first CPU in the allowed mask.
The owner stays unpinned. Only the test child has lower scheduling priority
(`nice -n 10`). The test still uses its own fake clock and the seed that
exposed the old real-time assertion. A filter miss, a different passing test
or a missing seed fails the job. This extra pressure applies only to the
typing case, so other tests can still need more load to reveal a failure.

## The clock-shifted nightly (`bun run test:clock-shifted`)

A test pinned to an absolute instant and compared against a real-clock window passes until the
wall clock crosses it, then reddens CI with no warning. Three have done exactly that — a 1-day
fuse, a 14-day fuse, and a 7-day fuse that took `main` red for every PR. The
defect is undetectable when introduced: the 7-day fixture was harmless when written and was
armed months later by an unrelated production change that never touched the test.

The remedy is temporal rather than static: **run the suite in the future.** A scheduled job
(`.github/workflows/clock-shifted-tests.yml`, 07:37 UTC daily) runs the corpus with the clock
moved +30 days, so a fixture that would expire in the next month expires tonight instead.

The prevention half is the convention in `testing-standards.mdc §Testable Design` — inject the
clock, never read it at the point of use. Nothing lints that; this is its backstop.

### Running it

```bash
bun run test:clock-shifted              # default +30 days
bun run test:clock-shifted -- --days=180
bun run test:clock-shifted -- --days=-30  # backward, for a fixture valid only after some instant
```

Covers `ROOTS` **plus `./.minsky/hooks`** — the hooks tree is outside the pre-push runner's scope
for latency, but it is where one of those bombs actually lived.

### Reading the exit code — three values, deliberately

| Exit | Meaning                                                                                                          |
| ---- | ---------------------------------------------------------------------------------------------------------------- |
| `0`  | The corpus is clean at this horizon.                                                                             |
| `1`  | A test's outcome depends on the shift. Each failure is a bomb, or an exemption candidate.                        |
| `2`  | **The run itself is broken** — preflight failed, the exemption list is malformed, or discovery found zero files. |

Collapsing `2` into `0` would defeat the whole mechanism. This is a **default-empty probe**: its
output is a list of failures, so a shim that silently stopped working produces an empty list,
byte-identical to a clean corpus. Hence the runner PROVES the shift is in effect before
every suite invocation, via a probe subprocess, and refuses to continue if it is not.

### Why the horizon is 30 days

From the observed **fuse** — the interval between a fixture being armed and detonating — not from
how often detonations happen. The three instances' fuses were 1, 14 and 7 days; +30d is roughly
twice the longest. Inter-arrival is the wrong quantity: a nightly at any positive horizon catches
every bomb eventually, so the horizon buys **lead time**, not coverage.

### Two gotchas found building it — both cost a real debugging cycle

1. **A probe that uses `console.log` under `tests/setup.ts` emits nothing.** The preload replaces
   every console method with a no-op mock, so a console-based probe reads exactly like a probe
   that failed to run. Use `process.stdout.write`.
2. **`class ShiftedDate extends Date` assigned to `globalThis.Date` breaks `instanceof`.** A Date
   built inside native code (`fs.stat().mtime`) is a REAL `Date` and is not an instance of the
   subclass, so `expect(x).toBeInstanceOf(Date)` fails on identity rather than on time. The shim
   uses a **Proxy** over the real constructor, which forwards `prototype` to the same object and
   keeps identity intact. Do not "simplify" it to a subclass.

### What the shift does NOT move

Each of these is a real coverage bound, and a shifted-run failure in one of them is not a bomb:

- **Filesystem timestamps.** Real elapsed time advances a file's mtime and the clock together;
  the shim advances only the clock, so a test that writes a file and measures its age sees a file
  suddenly 30 days old.
- **Subprocesses.** A test spawning the real CLI gets an unshifted child — the env var is
  inherited, but the child never preloads the shim. In-process coverage only.
- **Monotonic clocks** (`performance.now()`, `process.hrtime()`) and **`Date.parse`**, neither of
  which reads the wall clock.

### The exemption list

`tests/clock-shift-exemptions.ts`, with **two classes that age in opposite directions**:

- `intentional-time-coupling` — the test genuinely asserts an absolute date. Permanent; this is
  the repo's inventory of deliberate time-coupling, which did not exist anywhere before.
- `probe-artifact` — the test is fine and the shim cannot represent its world (the filesystem
  case above). A **debt against the shim**, so every entry requires a `retiredBy` task; the
  runner refuses to start on an entry without one.

Keeping them separate is the point: one undifferentiated list would let shim defects accumulate
inside what reads as a record of deliberate choices.

## The test-reachability invariant (`bun run check:test-reachability`)

A test file can be committed, reviewed and merged while running in **no suite at all**. Four such
holes existed before this check, and every one of them was found by a person who
happened to look while doing something else:

| Hole                                             | Found by                                  | Closed by                             |
| ------------------------------------------------ | ----------------------------------------- | ------------------------------------- |
| `src/cockpit/web/*.test.tsx` top level           | a person, mid-implementation              | selecting the whole folder            |
| `scripts/**/*.test.ts` (20 files, 246 tests)     | a person placing a test beside its module | adding `scripts/` to the runner roots |
| `tests/utils/` (2 files — **2 of them failing**) | a planning audit                          | a follow-up change                    |
| `tests/*.test.ts` top level (4 files)            | a person choosing where to put a new test | a follow-up change                    |

Silent non-execution is worse than a failure: the file READS as coverage and provides none. The
`tests/utils` case shows the end state — two `generateDiffSummary` assertions drifted out of
agreement with the implementation and nothing noticed, because nothing ran them.

`scripts/test-reachability.ts` is the execution-side sibling of `scripts/typecheck-coverage.ts`
and deliberately mirrors its shape: a pure comparison core, an allowlist where every
entry must record a reason, and its own CI step.

### Reached by WHAT

**"Named by some `test:*` script" is not sufficient.** A file reachable only by a script nothing
invokes is exactly as unrun as a file named by nothing — the same reasoning `typecheck-coverage`
uses when it counts only tsconfig projects a CI step actually runs. So the covered set comes only
from suites reachable from a workflow that triggers on `pull_request`.

Two exclusions follow from that and look like bugs otherwise:

- **`clock-shifted-tests.yml`** is `schedule` + `workflow_dispatch` only, so it gates no PR. It
  would also add nothing, since it walks `ROOTS` + `GRAPH_ONLY_ROOTS` — the same lists, holes
  included.
- **`release.yml`** triggers on a `v*` tag push and runs a bare `bun test`, which walks nearly
  everything. Counting it would mark almost every file covered and make the check vacuous, and a
  suite that runs only at release time cannot stop a bad merge anyway.

`scripts/check-test-changed-line-coverage.ts` is recorded in `CHANGE_SCOPED_RUNNERS`
rather than skipped: it genuinely runs tests, but only the ones a PR ADDS, so it keeps no file
covered from one PR to the next.

### A workflow triggering on a PR is not the same as its jobs RUNNING on one

The check parses job and step `if:` conditions and classifies each into three verdicts, because
crediting a job that does not run is the same failure this invariant exists to catch, one level up:

- **`runs-on-pr`** — no condition, `always()`, `success()`, `!cancelled()` (what `ci.yml`'s steps
  use — identical to `always()` on a run that is not cancelled),
  `github.event_name != 'schedule'` (which is TRUE on a pull_request), `strategy.job-index == 0`
  (every matrix has a first job), or `matrix.<key> == '<value>'` where the job's matrix lists that
  value on one line. Counted as coverage.
- **`never-on-pr`** — an expression requiring some other event and never naming `pull_request`,
  like the docker suite's `github.event_name == 'schedule' || (workflow_dispatch && ...)`;
  `github.event_name != 'pull_request'`; or `matrix.<key> == '<value>'` for a value the listed
  matrix does not have. Contributes nothing.
- **`conditional`** — anything undecidable statically: a secret probe, a `needs.*` output, an
  input. **Fails closed.** Such a suite is real coverage sometimes and none other times, so it
  never satisfies the invariant alone; a file reached only this way is reported under
  `REACHED ONLY BY A CONDITIONAL JOB`, naming the guard.

This is not hypothetical. `integration-tests.yml` once gated its GitHub API and Supabase suites on
secrets, and both could conclude **`skipped`** on a PR while their three test files would be counted
as covered. The Supabase job still works that way. Honouring conditions also reveals that the nine
`*.testcontainer.integration.test.ts` files run on **no** PR at all — the job that runs them is
nightly-and-manual only. Twelve files would otherwise be credited to jobs that had not run.

### The allowlist, and why stale entries fail the build

Every entry needs a non-empty `reason`. Beyond that an entry is one of two kinds, and the
architecture test asserts the distinction:

- **Tracked** — a hole someone intends to close. Requires `tracking: "mt#N"`, so it cannot quietly
  become the status quo.
- **Permanent** — an exclusion that is a design decision rather than a gap: a secret-gated job, a
  nightly-only suite. Its `reason` must contain `PERMANENT BY DESIGN` **and cite the workflow guard
  or trigger responsible**, so a later change to that guard is visibly a change to this entry's
  premise. There is no task to file for these, and inventing one would be worse.

**A prefix matching no unreached file fails the check as STALE.** This is deliberate and stricter
than the sibling `typecheck-coverage` invariant, which reports stale entries without gating. The reason: an exemption that outlives its hole is exactly how a closed
gap keeps a live licence to reopen silently — the entry is still there, still matching nothing,
and the day a file lands under that prefix it is exempt for a reason that stopped being true
months earlier. Deleting a stale entry is a one-line change, and it is the same kind of bookkeeping
the `tracking` requirement already imposes.

Allowlist prefixes match with the same `pathCovers` used for suite roots, so a directory covers its
descendants, an exact path covers only itself, and a `*` glob is honoured — which is what lets the
nightly testcontainer suite be one entry instead of nine that go stale on the tenth file.

### Three parsing traps, all of which made it green for the wrong reason

Each of these produces a clean report while real
holes are open. They are the reason the unit tests exist:

- **Prose is not a command.** `ci.yml`'s own error string reads `bun test did not print a
completion summary line ("Ran N tests across M files")`. Parsed as an invocation, its word
  `tests` became a positional root covering the entire `tests/` tree — 1669/1669 reached, four
  real holes hidden. `bun test` must now be in COMMAND POSITION (start of segment, after a shell
  operator, or behind `VAR=value` prefixes).
- **A comment describing a spawn is not a spawn.** The runner-detection heuristic reads a script's
  source; this script's own docblock quotes `["bun", script]` to explain the gated runner, so the
  check classified ITSELF as an unregistered runner and aborted with exit 2 the moment it was
  wired into CI. Comments are stripped before matching, and the signal requires an actual spawn of
  `bun` — importing `ROOTS` to REASON about files is what a coverage check does, not what a runner
  does.
- **`run: |` matches an inline-command pattern.** Without a negative lookahead, the block-scalar
  indicator is captured as a command whose body is the literal `|`, silently dropping every
  multi-line step — which is where most suite invocations live.

A fourth is structural rather than a bug: a value-taking flag must consume its value, or
`--preload ./tests/setup.ts` leaves `./tests/setup.ts` looking like a positional root and every
preloading suite appears to cover the whole `tests/` tree.

### Paths are anchored prefixes, deliberately

`bun test`'s positional arguments are SUBSTRING filters (see `scripts/run-tests-main.ts`'s header
for the repro). This check models them as anchored prefixes instead, which is stricter: a
substring model counts more files as covered, so every error it made would hide a hole. The repo
already prefixes generated file arguments with `./` precisely to anchor the match, so the strict
model is also the accurate one.

## A test server on a kernel-chosen port names 127.0.0.1

`server.listen(0)` and `Bun.serve({ port: 0 })` with no host bind the wildcard
address. On macOS the kernel can hand such a listener a port number that another
program already holds on 127.0.0.1. Both binds succeed. A request to
`127.0.0.1:<port>` then goes to the other program, because its socket is the
more specific one, and the test reads that program's answer.

It shows as a single request in a passing file getting a body the route never
sends, for example `JSON Parse error: Unexpected identifier "not"` from a
stranger's `not found`. The file passes alone and in hundreds of repetitions,
because the kernel hands out ports in sequence and reaches a held number about
once per round of the range. A developer machine has many long-lived loopback
listeners (each Claude Code process holds one that answers `not found`), so the
fault is far more likely there than on a CI runner.

Name the address on both sides:

```ts
server.listen(0, "127.0.0.1", onListening);
Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
```

A listener bound to 127.0.0.1 is never handed a held port.
`tests/architecture/loopback-test-servers.test.ts` fails on a test file or a
`*.test-helpers.ts` file that leaves the host out of `listen(0, ...)`,
`listen({ port: 0 })` or `Bun.serve({ port: 0 })`. It does not see a port held
in a variable, a `listen()` with no arguments, or a listener in another kind of
helper file, so those are for the author to check. Scripts that are not tests
are not read either. Also, `bun scripts/verify-loopback-port-collision.ts` shows
both behaviours on the machine it runs on.

When a response that must be JSON is not, say what answered (the address the
server bound, the status, the headers, the first bytes) in place of a bare
parse error. `src/cockpit/routes/conversation-rehydrate.test.ts` does.
