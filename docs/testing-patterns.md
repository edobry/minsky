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

### Root cause, pinned: full-suite `bun test` silently truncates with exit 0 when an MCP-server-lifecycle test file is in the file set

The indirect signal above (an annotated failure coexisting with a `success` conclusion)
motivated a direct, fresh, at-scale local reproduction of CI's _exact_ invocation —
`bun run test`, i.e. `bun test --preload ./tests/setup.ts --timeout=15000 ./src
./tests/adapters ./tests/domain ./tests/scripts ./tests/unit ./tests/mcp
./tests/dev-tooling ./tests/architecture ./packages/domain ./packages/shared/src` (the
literal `package.json` `"test"` script, run via `bun run test` exactly as CI's `Test`
step does — not a narrower `bun test <file>` invocation). Two consecutive runs, same
machine, same bun `1.2.21`:

```bash
bun run test > /tmp/full-run.log 2>&1; echo "EXIT_CODE=$?" >> /tmp/full-run.log
wc -l /tmp/full-run.log        # 659 lines, both runs, byte-identical structure
grep "Ran .* tests" /tmp/full-run.log   # <no match> — no completion summary, either run
tail -3 /tmp/full-run.log
# ...(JSON test-fixture noise from src/mcp/disconnect-tracker.test.ts)...
# EXIT_CODE=0
```

Both runs: **no `(fail)` lines, no `X pass / Y fail` summary, no `Ran N tests across M
files` line — nothing past a burst of JSON fixture output from one early test file —
yet exit code 0.** `time` on the second run: `2.750s total`. A 147-file, 9-directory
suite cannot have genuinely executed in 2.75 seconds; this is a truncated run reporting
false success, not a fast comprehensive one.

**Isolating the trigger.** The JSON noise (`"message":"mcp_disconnect"` /
`"mcp_process_start"` / `"mcp_reconnect"`, `"serverName":"srv"`) is
`src/mcp/disconnect-tracker.test.ts`'s own intentional test fixture output (it validates the
MCP-disconnect-cadence JSONL log shape documented in this repo's `CLAUDE.md`). Run
**alone**, that file is completely healthy:

```bash
bun test --preload ./tests/setup.ts --timeout=15000 src/mcp/disconnect-tracker.test.ts
# 57 pass, 0 fail, 163 expect() calls
# Ran 57 tests across 1 file. [545.00ms]
# exit code 0
```

Excluding it from the full-suite run (temporarily moved out of the tree, full `bun run
test` re-run, then restored) did **not** fix the truncation — it recurred, at the same
~2.4s / 54-line shape, this time on a **different** MCP-server-lifecycle file
(`"serverName":"Test Server"`, matching `src/mcp/presence-write-path.test.ts` and
`src/mcp/server.test.ts`). Both of those, run together in isolation, are also
completely healthy (39 pass, 0 fail, `Ran 39 tests across 2 files. [1345.00ms]`, exit
0).

**Conclusion.** This is not one broken file — it is a **class**: any test file in
`src/mcp/` that spawns/tracks real MCP server subprocess lifecycle events (real PIDs,
disconnect/reconnect JSONL fixtures) is healthy in isolation but, when it is part of
`bun run test`'s full ~147-file / 9-directory invocation, the entire `bun test` process
silently stops after that file's output — before printing that file's own summary, let
alone the aggregate one — while still exiting 0. This satisfies the "genuinely
Bun-internal" bar: the failure is not in this repo's test _logic_ (every implicated file
passes cleanly alone and in small combinations up to at least 2 files); it is in how
`bun test` 1.2.21 handles a large multi-directory file set that includes a real-subprocess-
spawning MCP test file. The exact internal fault (worker-thread crash on child-process
teardown, an fd/pipe interaction with Bun's own test reporter, or something else
Bun-side) was not isolated at this stage, but the _trigger class_
and the _externally observable shape_ (silent truncation, exit 0, no summary) are
pinned with a twice-independently-reproduced local repro, not just the
indirect CI-annotation signal above.

This fully explains both original observations:
`src/cockpit/cockpit-credential-integration.test.ts` sorts alphabetically before
`src/mcp/` (`c` < `m`), so it ran and its failure was captured as a check-run annotation
before the truncation point; `src/mcp/subagent-dispatch-tracker.test.ts` sorts after
`src/mcp/disconnect-tracker.test.ts` (`d` < `s`) within the same directory, so on the CI
run in question it most likely never ran at all — its 6 failures were never reached,
never annotated, and never affected the exit code.

**Disposition:** root cause pinned as genuinely Bun-internal
at the observable-behavior level; deep internal fault isolation narrowed to a minimal repro (reproduce with a minimal 2-file repro — one MCP-lifecycle file +
enough padding files to cross whatever file-count/worker threshold triggers it — instead
of the full 147-file suite, then either file an upstream Bun issue or land the
`bun test`-summary-line CI hardening described below).

### Minimal 4-file repro, refined trigger condition, CI hardening landed

The deep-fault-isolation follow-through had a narrowed goal: shrink the 147+/552-file full-suite repro to something small enough to
iterate on in seconds instead of minutes, then either isolate the internal Bun fault or
land the CI-hardening step regardless.

**A single MCP-lifecycle file is not sufficient to trigger truncation, even at
near-full scale.** This refines the "trigger class" framing above. Explicitly tested:

- `./src/mcp` alone (11 files, either as a directory arg or as an explicit
  shell-glob-expanded file list — both forms reproduce identically, so directory-arg
  vs. explicit-file-list is NOT the differentiator it initially looked like) —
  **truncates**.
- All 152 `src/*.test.ts` files, all other 8 test-script directories (338 more files,
  552 total), or any combination up to 537 files that excludes `src/mcp` entirely, or
  includes exactly ONE `src/mcp` file mixed into a large unrelated set — **all healthy**,
  full `Ran N tests across M files` summaries every time (verified at 90, 490, and 537
  files).
- The literal, unmodified `bun run test` (the full `package.json` `"test"` script, all 9
  directories, ~552 files) — **truncates**, reproduced 2/2, matching the original
  finding above.

**Minimal repro, bisected down from the 11-file `src/mcp` directory:**

```bash
bun test --preload ./tests/setup.ts --timeout=15000 \
  src/mcp/disconnect-tracker.test.ts \
  src/mcp/drift-gate.test.ts \
  src/mcp/presence-write-path.test.ts \
  src/mcp/server.test.ts
# exit 0, no "Ran N tests across M files" line — truncates mid-fixture-output,
# same shape as the full-suite run (JSON fixture burst from disconnect-tracker.test.ts
# cuts off abruptly, no per-file or aggregate summary after it)
```

Reproduced repeatedly (this exact 4-file set, and the 11-file `src/mcp` superset).
Bisection notes:

- Any 3 of these 4 files, in any combination tried (`disconnect-tracker` +
  `presence-write-path` + `server`; `agent-identity-integration` +
  `client-capabilities` + `command-mapper` + `disconnect-event-sweep` + `server`, i.e.
  the first 4 files + `server` with `disconnect-tracker` excluded), are healthy.
  `disconnect-tracker.test.ts` + `server.test.ts` alone (2 files) is healthy (93 tests,
  proper summary). So the fault needs at least this specific 4-file combination, not
  just "any 2 real-subprocess files" or "any file count `>= N`" — reinforcing that the
  earlier "one MCP-lifecycle file in a large file set" framing was too broad;
  `subagent-dispatch-tracker.test.ts` alone (the file that motivated the investigation) was never
  actually confirmed as a required OR sufficient trigger — it just happened to sort
  after `disconnect-tracker.test.ts` in the one real CI run that was directly
  investigated.
- Swapping `server.test.ts` for `source-freshness.test.ts` in an equivalent 9-file
  `src/mcp` subset (`agent-identity-integration` .. `presence-write-path` +
  `source-freshness`, i.e. skipping `server.test.ts`) is healthy — `server.test.ts`'s
  presence specifically matters, not just reaching 9 files.
- No further isolation of the exact internal mechanism was completed so far
  (see below for what was ruled out and what remains open).

**What this rules out about the mechanism:**

- **Not a native crash / segfault.** `~/Library/Logs/DiagnosticReports/` has no `bun`
  crash report timestamped during any of the truncating runs (newest entry pre-dates
  this investigation). Bun's own process is exiting via a normal `exit(0)` path, not
  being killed by a signal.
- **Not reporter-specific.** `--reporter=junit --reporter-outfile=...` truncates
  identically (no output file even gets written), so the fault is upstream of the
  configurable-reporter layer, in the core test-runner/worker path itself.
- **Not fixable by an exposed CLI flag.** `bun test --help` (1.2.21) exposes no
  worker-count / concurrency flag and no verbose/debug flag to probe further from the
  CLI surface alone; isolating the exact fault would need Bun's own source (worker-pool
  / child-process-teardown / stdout-pipe handling) or a native debugger, which was out of
  reach for this investigation.
- **Consistent with (not proof of) an stdout-pipe race.** Every truncating run stops
  mid-write, inside a rapid loop of synchronous `console.log` calls from
  `disconnect-tracker.test.ts`'s own fixture generation (real PIDs, JSONL disconnect
  events per this repo's `CLAUDE.md` §MCP disconnect cadence) — never at a clean
  test-file or test-case boundary. That shape (abrupt mid-line-burst stop, not
  "next file's summary line never appeared") is consistent with a lost/errored `write()`
  on a shared stdout fd racing against Bun's own internal test-file-transition or
  worker-teardown logic when multiple files are independently spawning and reaping real
  child processes concurrently — but this was not confirmed against Bun's source, so it
  remains a hypothesis, not a pinned mechanism.

**Disposition:** the CI hardening is independent of upstream disposition — see `.github/workflows/ci.yml`'s `Test` step,
which now fails the step whenever `bun run test`'s own completion summary
(`Ran N tests across M files`) is absent, or its own `N fail` summary line reports
`N > 0`, regardless of the process exit code. Filing an upstream Bun issue with the
4-file minimal repro above is not done yet; the repro is self-contained to this repo's `src/mcp/*.test.ts` files and does
not require the full checkout to reproduce once those 4 files are extracted, but was not
independently verified against a minimal _non-Minsky_ Bun reproduction (e.g. synthetic
files using only `Bun.spawn` without this repo's disconnect-tracker logic) yet.

**Detection alone was not sufficient — the full suite truncates near-deterministically,
so a fix (not just a gate) was required.** Repeated local runs (3/3) and the first live
CI run (1/1, see below) of the literal, unmodified `bun run test` ALL truncated — no
observed passing run of the full ~552-file invocation as originally composed. Landing
detection-only hardening on top of a near-100%-failure-rate step would have made the
`build` check permanently red, blocking every future merge to `main` regardless of code
correctness — an unacceptable regression discovered mid-implementation. `git status`
being clean was necessary but not sufficient here; the actual fix required avoiding the
trigger condition, not just detecting it.

**The fix: explicit file enumeration instead of directory-arg scanning, plus per-file
isolation for `src/mcp`.** Two more findings, on top of the pinned trigger
class above:

- **`bunfig.toml`'s `pathIgnorePatterns` does not reliably exclude a subdirectory once a
  CLI arg explicitly targets its parent.** `bun test ./src` still recurses into
  `src/mcp` even with `"src/mcp/**"` (and several other pattern variants —
  `"src/mcp/*"`, `"src/mcp"`, `"**/src/mcp/**"` — all tried) listed in
  `pathIgnorePatterns`. This contradicts the working `src/cockpit/web/**` exclusion,
  which turned out to hold only because nothing explicitly targets `src/cockpit/web` or
  `src/cockpit` as a bare directory arg elsewhere in this repo's scripts — passing
  `src/cockpit` explicitly (as tried during this investigation) also leaked `web/**`
  through, recursing past the ignore pattern the same way `src/mcp` did. Directory-arg
  scanning's interaction with `pathIgnorePatterns` should be treated as unreliable
  in general, not just for this one case.
- **An EXPLICIT FILE LIST does reliably respect an exclusion**, in every combination
  tried (verified up to 537 files). This is the mechanism `scripts/run-tests-main.ts`
  uses instead of bun's own directory/glob exclusion: it walks the same 9
  target directories itself, in-process, and excludes `src/mcp/**` (plus
  `src/cockpit/web/**` and `services/**`, mirroring `bunfig.toml`) before handing bun an
  explicit file list. `package.json`'s `"test"` script now runs this wrapper
  (`bun scripts/run-tests-main.ts`) instead of `bun test <9 directory args>` directly.
- **`src/mcp/**.test.ts`truncates even entirely on its own** (all 11 files, nothing
else) — so simply moving it into its own CI step (mirroring the existing`test:hooks`/`test:components`/`test:eslint-rules`pattern) would not have avoided
the bug, only relocated it.`scripts/run-tests-mcp-isolated.ts`(`bun run test:mcp-isolated`) instead runs each `src/mcp/\*.test.ts`file in its own
separate`bun test`process — every single-file combination tried during this
investigation was healthy — and applies the same completion-summary hardening
per-file internally (a single-file run always prints singular`"1 file"`, not
`"1 files"`— the regex needs`files?`, a bug this script's own first run caught).
`.github/workflows/ci.yml`gained a new`Test (src/mcp, isolated per file)` step
(`if: ${{ always() }}`, matching the existing sibling steps) that runs it.

Run `bun run test:mcp-isolated` to start one process per file, with up to four
processes running at once by default (fewer on machines with fewer available
cores). Use `bun run test:mcp-isolated --serial` to reproduce a failure one
file at a time. Use `bun run test:mcp-isolated --concurrency=2` to set the
limit explicitly. The runner accepts integers from 1 through 4. Each file
has its own timeout and must exit successfully with a test summary in every mode.

**This surfaced genuine, previously-hidden test failures.** Once the full suite
actually ran to completion for probably the first time in a while, several tests outside
`src/mcp` and outside the already-tracked `cockpit-credential-integration.test.ts`
failed for real — `createDomainContainer`'s architectural-boundary check,
`detectAgentHarness`/`hasNativeSubagentSupport` (two divergent copies of this test exist,
one under `tests/domain/runtime/` and one under `packages/domain/src/runtime/` — likely a
residual duplicate from an earlier extraction), `generateSubagentPrompt`'s operating-
envelope checkpoint-cadence assertions, and an `Asks — FakeAskRepository` projectScope
case. These were never actually passing; the truncation bug just prevented CI from ever
reporting them. Not handled yet: fixing or triaging these pre-existing test failures is a
separate, non-trivial body of work from the CI-infrastructure fix.

**Live confirmation on GitHub's hosted `ubuntu-latest` runner (not just local macOS).**
The acceptance-test demonstration run for the hardening ([run
28975783280](https://github.com/edobry/minsky/actions/runs/28975783280), job
[85982472493](https://github.com/edobry/minsky/actions/runs/28975783280/job/85982472493),
commit `c61c8b035` — a scratch commit carrying one deliberately-failing test, reverted
immediately after in the next commit, never merged) failed with exactly the
"no completion summary" branch of the new hardening — `bun run test` truncated silently
on the hosted runner itself, before ever reaching the deliberately-broken test file. This
is stronger evidence than originally planned: it confirms the truncation bug is not
macOS-local-machine-specific, it reproduces on Linux `ubuntu-latest` too, and it shows
the hardening catching the REAL bug live, not just a synthetic broken-assertion case
(the `FAIL_COUNT > 0` branch was never exercised in this run because the "no summary"
branch fired first). Pre-hardening, this exact run would have reported `success` — the
`bun run test` step's own exit code was 0.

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

- Original investigation: pinned the trigger class and the indirect CI-annotation evidence.
- Follow-up: minimal 4-file repro, refined trigger condition (multiple specific `src/mcp`
  files required, not "any one"), CI hardening, and (once detection alone proved
  insufficient — the full suite truncates near-deterministically) an actual fix via
  explicit-file-enumeration + per-file `src/mcp` isolation.
- Not handled yet: fixing or triaging the genuine pre-existing test failures the fix
  unmasked (`createDomainContainer`, `detectAgentHarness`/`hasNativeSubagentSupport`,
  `generateSubagentPrompt` operating-envelope checks, `Asks — FakeAskRepository`).
- The `subagent-dispatch-tracker.test.ts` date-drift fix uses an injected-clock seam.
- `cockpit-credential-integration.test.ts` is the concrete broken test this same CI run
  failed to catch.
- `forge_ci_run_view_log`'s DEFLATE decode failure (the same tooling gap noted above under
  "Note on tooling") is unrelated to this bug but surfaced via the same CI-log-fetching path.
- `.github/workflows/ci.yml` — the `Test` step (hardened) and the
  `Test (src/mcp, isolated per file)` step. Both are in the `test-unit` and `test-suites`
  jobs, and `build` is the gate that requires every leg to have succeeded.
- The full-suite gate runs in `.husky/pre-push` + CI (`scripts/run-tests-gated.ts`), which
  fails closed on the run's own JUnit report (`evaluateReportedRun`).
- The fast changed-file-scoped pre-commit gate (`scripts/run-related-tests.ts`) reuses
  `evaluateBunTestSummary` for its own fail-closed gating, per
  `docs/architecture/hooks/fast-related-test-gate.md`.
- `package.json` — the `"test"` script runs `scripts/run-tests-main.ts`; the
  `"test:mcp-isolated"` script runs `scripts/run-tests-mcp-isolated.ts`.
- `scripts/run-tests-main.ts` / `scripts/run-tests-mcp-isolated.ts` — the
  explicit-file-enumeration mitigation (see above).
- `bunfig.toml` — `[test]` defaults (`preload`, `randomize`, `pathIgnorePatterns`) used by
  bare `bun test`; see the note in the file itself on why `src/mcp` is excluded via the
  wrapper scripts rather than `pathIgnorePatterns`

## Test order is NOT randomized right now (temporary)

`bunfig.toml` sets `randomize = false`. Do not read that as "test order does not matter."

On Bun 1.2.21 a `true` setting was a **no-op** — that version prints
no seed and exposes neither `--seed` nor `--randomize`, so the suite ran in declaration order while
declaring otherwise. Bun 1.3.14 makes the setting real, which surfaces roughly **nine clusters** of
order-dependent tests. They were fixed one at a time and a different cluster appeared each run, so
the setting is off deliberately rather than blocking the Bun upgrade on an open-ended sweep.

Not handled yet: fixing the order-dependent population, restoring `true`, and adding a CI seed
rotation so the next order-dependence fails loudly instead of lying dormant. Escalate if this is
still open 10 days after the Bun 1.3.14 upgrade merged.

**Write order-independent tests anyway.** The four failure shapes found, as a checklist for what to
avoid:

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

To check a file is genuinely order-independent, force randomization on regardless of the config:
`bun test --randomize --seed=$i <file>` across a range of seeds.

## Parallel-sharded test runner (`bun run test:sharded`)

The main suite (`bun run test` / `scripts/run-tests-main.ts`) runs strictly sequentially in
one `bun test` process (~130s wall-clock for ~655 files, as measured).
`scripts/run-tests-main-sharded.ts` splits the same file set across N concurrently-spawned
`bun test` processes and reports one aggregated pass/fail result.

**Where each runner is used.** CI's `test-unit` and `test-forced-tz` jobs run
`bun run test:sharded`. `bun run test`, `.husky/pre-push` and
`src/hooks/pre-commit.ts` are unchanged and still use the sequential path.

**CI assigns files deterministically.** Both jobs use eight workers on four cores to
overlap waits for timers and subprocesses. The `--ci-shards` flag uses a fixed table in
`scripts/ci/test-shard-weights.json` and leaves the local duration cache untouched.
The runner assigns the longest files first to the least loaded worker, then distributes
the rest round-robin in sorted order. Test discovery decides which files run. An obsolete
weight cannot add a file, and a new test needs no entry.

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

A single clearly wrong entry can be corrected from the hosted logs instead: take the file's
time from the "slowest files" tables of both jobs (see Slow cases below). A file outside its
shard's ten does not show there.

To reproduce the CI grouping, run `TEST_SHARD_COUNT=8 bun run test:sharded --ci-shards`.
For the second time zone, also set `TZ=Pacific/Kiritimati`. That job runs the hook suite
(`bun run test:hooks --shards=2`) alongside the main suite. The `test-suites` job runs it
(`--shards=3`) alongside `bun run test:components`, in separate processes so only the component
suite loads the DOM preload. Both jobs wait for both suites and fail if either exits unsuccessfully.

**Hook tests.** `bun run test:hooks` (`scripts/run-tests-hooks.ts`) runs the tests of
`.minsky/hooks` in up to four processes, started and judged like the shards of the main suite.
Give it part of a file name to run only the files that match, or `--shards=N` for another number
of processes. It always uses the fixed weights in `scripts/ci/test-shard-weights.json` and has no
local cache, so its groups are the same everywhere for the same N. To refresh its weights, take the
median of three hosted `test-forced-tz` runs for every hook file of at least one second in the
"slowest files" tables. Two tests that use the same file outside their own
temporary folder, or of which one imports the other, must run in one process: list them in
`RUN_TOGETHER` in that script.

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
  grounded in the ~130s sequential baseline). A shard exceeding this is killed and treated
  as FAILED; every other still-running shard is aborted too, since the overall run has
  already failed at that point.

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

`run-tests-main-sharded.ts`, `run-tests-mcp-isolated.ts` and `run-tests-gated.ts` pass each
`bun test` process a private `--reporter-outfile` path and read the result from there
(`evaluateReportedRun` in `scripts/run-tests-gated.ts`). Bun writes that JUnit report after
its last test file, and a process that stops early leaves none. A run passes only when:

- the report exists, is complete and counts 0 failures;
- the output contains a completion summary whose test, file and failure counts all match the
  report (with a `-t` filter bun prints only the matching tests, so that count may be lower);
- the process exits 0; and
- for a shard, the report lists every file the shard was given and no others.

The report lists every file bun loaded, including files with no tests or only skipped tests.
Because each process needs its own report, `test:sharded` refuses `--reporter` and
`--reporter-outfile`. To get a report of your own, run
`bun scripts/run-tests-main.ts --reporter=junit --reporter-outfile=<path>`.

`run-tests-gated.ts` reads one case from output: `--changed` selecting no test file, for which
bun writes no report. It accepts that only when the whole output is bun's "nothing to run"
message, which cannot happen once any test file has loaded and run the preload.

Not handled yet: `scripts/run-related-tests.ts` (the pre-commit gate) and
`scripts/run-tests-clock-shifted.ts` still use `evaluateBunTestSummary`, which reads only text.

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

Implementation: `scripts/spawn-with-watchdog.ts`. Wired into `run-tests-gated.ts`,
`run-tests-main.ts`, and `run-tests-mcp-isolated.ts`. `run-tests-main-sharded.ts` already spawns
with `killSignal: "SIGKILL"` and needs nothing.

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

| Runner                                    | Budget | Observed normal runtime |
| ----------------------------------------- | ------ | ----------------------- |
| `run-tests-gated.ts` -> one runner script | 20 min | — (outermost)           |
| `run-tests-main.ts` -> `bun test`         | 15 min | ~103s                   |
| `run-tests-mcp-isolated.ts` -> one file   | 5 min  | seconds                 |

Budgets are ordered **outer > inner** deliberately. The inner watchdog must fire first so the
actual `bun test` leaf is killed by its own runner; if the outer fired first it would kill the
middle process and orphan the leaf — the `PPID 1` orphans that motivated this work. The ordering
is asserted by a test, not just by this table.

### Overriding the budget

```bash
MINSKY_TEST_WATCHDOG_MS=1800000 bun scripts/run-tests-gated.ts   # 30 min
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

## The `./` in `test:components` is load-bearing — do not tidy it away

`package.json`'s `test:components` selects `./src/cockpit/web`. **The leading `./` is not style.**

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
accident of current filenames. `scripts/run-tests-main.ts`'s `toBunTestArgs` prefixes every path
the same way for the same reason.

`package.json` cannot carry a comment, which is why this note exists. The standing guard against
the hole reopening is the test-reachability invariant below (assert every test file is reachable by some suite).

### `--path-ignore-patterns` does NOT take a comma-separated list — repeat the flag

The script also ignores `src/cockpit/web/dist/**`, a gitignored build output the widened selection
would otherwise scan. Getting that right needed a control, because the wrong form **fails
silently**:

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
| `src/cockpit/web/*.test.tsx` top level           | a person, mid-implementation              | the `test:components` selection       |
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
  use — identical to `always()` on a run that is not cancelled), or
  `github.event_name != 'schedule'` (which is TRUE on a pull_request). Counted as coverage.
- **`never-on-pr`** — an expression requiring some other event and never naming `pull_request`,
  like the docker suite's `github.event_name == 'schedule' || (workflow_dispatch && ...)`.
  Contributes nothing.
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
