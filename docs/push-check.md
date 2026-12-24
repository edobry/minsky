# The quick check for a push

`bun scripts/check-push.ts` answers one question within seconds: what can this change break? It runs
on a machine that is already running, with the repository, the packages and what it learned about
the files in place, and it runs only what the change can reach.

It answers in two steps. A first verdict comes within seconds, from the tests that load a changed
file, the type checks, lint and format. The final verdict comes when every other test that the
change can reach has run too: see [The first verdict](#the-first-verdict).

It gates nothing and posts nothing. `ci.yml` still runs everything for every push, and the
[check before a merge](merge-check.md) still checks a pull request together with the newest `main`.
The quick check is being tried beside them to find out how fast it is and how often it is wrong.

## Use it

```bash
# The files here, with changes that are not committed, against origin/main
bun scripts/check-push.ts

# The first verdict, and nothing after it
bun scripts/check-push.ts --first-only

# A pushed commit, in a work tree of its own that is kept between checks
bun scripts/check-push.ts --head <commit>

# A commit that is merged already, against the one before it
bun scripts/check-push.ts --head <commit> --against <commit>~1
```

With `--head` the check uses the work tree in the state folder, one check at a time. While the
watcher or another check is busy there it refuses, with no result and exit code 2, and names the
process. Wait, or give it a folder of its own with `--state`: the first check there takes longer,
because it fetches the repository and installs the packages. The folder is held by the file
`check.lock` with the number of the process in it. A process that is gone holds nothing; only
after a restart of the machine can another program have got the same number, and then the file
has to be deleted by hand.

| Option            | Meaning                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `--processes <n>` | The most programs at once. Default: half the cores, at most 6.                            |
| `--nice <n>`      | Gives way to other work, as `nice -n`. Default 0; the watcher uses 10.                    |
| `--types bun`     | Bun's own type checker with saved results, see below. Default `tsgo`, as CI.              |
| `--base <ref>`    | The branch to compare with. Default `origin/main` here, `main` with `--head`.             |
| `--state <dir>`   | Where its copy, work tree and records are. Default `~/.local/state/minsky/push-check`.    |
| `--json <file>`   | Writes the whole result there.                                                            |
| `--first-only`    | Ends after the first verdict. The other tests do not run.                                 |
| `--first-with`    | For measuring: `folder-tests`, `second-zone`, both with a comma, or `nothing`. See below. |

Exit code 0: passed. 1: something fails, and the lines name the check and the file. 2: no result,
for example because a program died; that is never a pass. With `--first-only` the code is never 0
or 1, because the other tests did not run: 3 when the first verdict is a pass, 4 when it is a fail,
2 when there is no result.

A failing test has a line at the moment it fails, the first verdict has one when it is there, and
the output ends with the final verdict and the time of each part. A run on a branch that changes
the check itself:

```text
first verdict after 8.4 s: pass (10 test files of step 1, types, lint, format). 160 test files run now for the final verdict.
pass for cc2d5a38c after 28.7 s
  first verdict: pass after 8.4 s
  87 test files: 10 reach the change, 77 run always; lint 18, format 20 files
     0.4 s  fetch
     0.3 s  files
     0.2 s  packages
     0.2 s  selection
     7.3 s  first tests UTC
     2.9 s  lint
     1.3 s  format
     5.8 s  types (8 programs, 18.8 s together)
    17.5 s  other tests UTC (5 programs, 47.0 s together)
    21.7 s  other tests Pacific/Kiritimati (3 programs, 38.8 s together)
```

The first line of a run in which no test loads what changed:

```text
first verdict after 5.7 s: pass (0 test files of step 1, types, lint, format). No test loads what changed, so this is from the type checks, lint and format alone. 154 test files run now for the final verdict.
```

And the lines of a branch whose first verdict was a pass and whose final verdict was a fail, from
tests that reach the change by a file name in quotes (the names are shortened here):

```text
first verdict after 21.4 s: pass (261 test files of step 1, types, lint, format). 1244 test files run now for the final verdict.
failed in step 2 after 33.9 s (UTC): tests/architecture/service-restart-rule.test.ts: a merge that changes only files ...
fail for 4b37bf23e after 111.4 s
  tests tests/architecture/service-restart-rule.test.ts: a merge that changes only files ... (found in step 2 only)
  first verdict: pass after 21.4 s
```

## What it runs

- **Tests:** every test that reaches a changed file, through any number of imports, or by naming
  the file. Also the tests that look at whole folders, such as `tests/architecture`, because no
  import leads from a new file to them. They run in `UTC`. What CI runs in a second zone, its main
  list and the tests of the hooks, runs a second time in `Pacific/Kiritimati`; the suites of the
  web app, of the services and of the lint rules do not.
- **Types:** all projects in full, as CI. `infra` and `deploy/minikube` need packages of their own
  and are left out.
- **Lint and format:** the changed files, or all files when a rule or its configuration changed.

A test that fails is run once more alone, in the zone it failed in. What still fails is looked for
on the commit where the branch left `main`, each test in the zone it failed in here: what fails
there too is a note and not a failure of the push.

A `bun.lock` that does not fit the `package.json` files is a failure, as `bun install
--frozen-lockfile` refuses it in CI. The other checks still run, with packages installed without
the lock.

`--processes` holds for everything the check starts: no more programs than that run at once, also
while failing tests run again and while the base is looked at. The type checker and the linter use
threads of their own inside one program.

It uses the dependency map, the selection of folder tests, the programs and the comparison with the
base of the check before a merge (`scripts/merge-combination/`). Only the question differs: that
check asks what both sides of a merge reach, this one what one side reaches.

To add a kind of check, for example the tests of a folder in another language, add a `Suite` to
`SUITES` in `scripts/push-check/run.ts`, and say in which step it runs: 1 when the first verdict
shall wait for it, 2 otherwise. Its time and its findings then appear like the others.

## The first verdict

The check works in two steps, and no test is left out between them.

- **Step 1** is the tests that load a changed file whenever they run: a chain of `import ... from`
  lines leads from the test to the file, with no other kind of edge on it. They run in `UTC`, the
  nearest to the change first. The type checks, lint and format run beside them.
- **Step 2** is every other selected test: those that reach the change over an `import()` or a
  `require()`, by a file name in quotes or through a known computed import, and the tests that look
  at whole folders. Everything that runs in the second zone is in step 2 as well.

When step 1 is done, the check prints the first verdict with the seconds since its start, and goes
on with step 2. The final verdict covers what it covered when the check had one step.

The first verdict is raw. A failing test has not run again alone yet, and nothing was looked for on
the base. So it can be a fail where the final verdict is a pass, for a test that fails among others
and passes alone, or that fails on the base too. It can also be a pass where the final verdict is a
fail, when only a test of step 2 fails. The records of the trial count both cases.

It says little in two cases, and says so in its line:

- **Every test runs** (see below). Step 1 is still the tests that the map says load a changed
  file, and all the others are in step 2. The map is in doubt then, and so is this choice.
- **No test loads what changed.** Step 1 has no test, and the first verdict is from the type
  checks, lint and format alone.

`--first-only` ends after step 1. Its exit code is 3 for a pass and 4 for a fail, never 0 or 1.

### What step 1 takes

Measured by `bun scripts/push-check-lookback.ts step-one --count 15` on the 15 newest commits of
`main` on 2026-12-23, each against the commit before it, one run for each commit and way. Step 1
ran alone, with `nice`, on a Mac with 16 cores that other work kept busy: its load average was
between 7 and 34 when a run began. On a quiet machine these are upper bounds. Every test ran for 2
of the 15 commits. With `--newest 3b9d49c62` the command begins at the same commit again.

| Step 1                                                        | Test files, middle case | First verdict, middle case | Slowest tenth from |
| ------------------------------------------------------------- | ----------------------- | -------------------------- | ------------------ |
| The tests that load a changed file, in `UTC` (what step 1 is) | 33                      | 9.3 s                      | 57.6 s             |
| The same in both zones                                        | 66                      | 7.3 s                      | 78.0 s             |
| In `UTC`, with the tests of whole folders                     | 84                      | 22.0 s                     | 59.9 s             |
| With the tests of whole folders and in both zones             | 164                     | 26.1 s                     | 86.4 s             |

The second zone stays in step 2, though it costs no time in the middle case: the 9.3 and the 7.3
seconds are from two passes under different load, and the difference between them says nothing.
The reason is another one. With both zones in step 1, the same test files run in the same order
in both zones at the same moment, and a test that uses a fixed path outside its own folder then
fails beside its twin. One test of the hooks does: started twice at the same moment by hand, its
file failed 3 of 3 times, and alone 0 of 3 times. On the one commit of the 15 that reaches it, the
first verdict was a fail in all 4 runs with both zones in step 1, and in none of the 4 runs with
one zone. The first verdict is not repeated alone, so each of those was a wrong "fail".

The tests of whole folders stay in step 2 too: they do not load what changed, and with them the
first verdict of the middle commit came after 22 seconds and not after 9. That is a trade, and it
is open. Of the tests that failed in CI (next section), step 1 would have run 49 of 288 with them
and 31 without, and of the 120 that failed on one branch alone 27 and 18.

`FIRST_STEP` in `scripts/push-check/steps.ts` is the place to change either, and `--first-with`
tries another choice for one run.

### What it would have run of the tests that failed in CI

Two commands look back at CI:

```sh
bun scripts/push-check-lookback.ts collect --logs <folder> --out scripts/push-check/ci-failures-2026-12.json
bun scripts/push-check-lookback.ts failures --from scripts/push-check/ci-failures-2026-12.json
```

`collect` lists the runs of CI on pull requests that failed in the last 14 days, from the public
API of GitHub, and reads the log of every job of theirs that did not succeed. The logs are not
public: it gets them with `minsky forge ci_run_view_log`, which needs the sign-in to GitHub that
Minsky has, one run after the other, and keeps each answer in the folder. It writes one entry for
each failing test of each run. `failures` then selects for each commit as the check would, against
the base the branch had at that push, and says for each test whether step 1 would have run it, in
the zone it failed in. It selects and does not run: whether a test would have failed here as it
did in CI is not known from it.

Collected on 2026-12-23: 241 runs failed since 2026-12-09, and the logs of all 241 were read. In
177 of them a test failed that is no known flake, 297 failing tests in all; a test that failed in
several jobs of one run counts once. 18 more were left out as the two known flakes. For 9 of the
297 there is no answer: they are tests of a file that a test writes and starts `bun test` on, and
CI's log has what that program wrote too. That leaves 288 failing tests of 177 commits.

|                                                             | All 288 | The 120 that failed on one branch alone |
| ----------------------------------------------------------- | ------- | --------------------------------------- |
| Step 1 would have run it                                    | 31      | 18                                      |
| Step 2 runs it                                              | 156     | 72                                      |
| The quick check does not run it for that change in any step | 101     | 30                                      |

The second column is the better measure of what a push check can find. A test that failed on
several branches, as 168 of the 288 did, points at the base branch or at chance, not at the change
of one branch. One test file of that kind is 38 of the 101 in the last line, on 19 branches.

The last line was 102 and 31 until the 31 were looked at one by one (below). One of them led to an
edge that the map lacked; with it, step 2 runs that test.

Why step 1 would not have run the others:

| Why                                                                                    | All | Of one branch |
| -------------------------------------------------------------------------------------- | --- | ------------- |
| A file name in quotes is on the way from the test to the change. Step 2 runs it.       | 55  | 36            |
| It loads a changed file, and failed in the second zone alone. Step 2 runs it there.    | 21  | 21            |
| It looks at whole folders, or every test ran and the map shows no way. Step 2 runs it. | 64  | 13            |
| An `import()` or a `require()` is on that way. Step 2 runs it.                         | 12  | 0             |
| A known computed import is on that way. Step 2 runs it.                                | 4   | 2             |
| The quick check does not run the test for that change at all, in either step.          | 92  | 21            |
| The quick check never runs the tests of its folder, whatever changed.                  | 9   | 9             |

And what other choices for step 1 would have run:

| Step 1                                                        | All 288 | Of the 120 |
| ------------------------------------------------------------- | ------- | ---------- |
| The tests that load a changed file, in `UTC` (what step 1 is) | 31      | 18         |
| The same in both zones                                        | 52      | 39         |
| In `UTC`, with the tests of whole folders                     | 49      | 27         |
| With the tests of whole folders and in both zones             | 71      | 48         |

So in these two weeks step 1 would have run 18 of the 120 tests that failed on one branch alone.
Most of the others reach the change by a file name in quotes, or failed in the second zone alone,
and those are in step 2. The second zone in step 1 would have run 21 more, at the price of the
wrong first verdicts that the section above describes. What the first verdict adds over
waiting for the final one is the type checks, lint and format within seconds, and the tests nearest
to the change. How often it is the final verdict on real pushes is what the trial is to show: its
report counts that.

30 of the 120 the quick check would not have run in either step. That is a limit of the selection,
not of the two steps, and the output of `failures` names each test file with its count.

### Why the quick check would not have run them

Before the edge described below was added, 31 of the 120 were in that last line. Each of the 31 was
looked at on 2026-12-23: the files the branch had changed, the log of the failed job, and the runs
of the commits before and after it on the same branch.

| What was found                                                                      | Tests |
| ----------------------------------------------------------------------------------- | ----- |
| It failed for a reason outside the change                                           | 21    |
| The change broke it, and it lies in a folder whose tests the quick check never runs | 9     |
| The change broke it, and the map had no way from the test to the change             | 1     |

- **21 outside the change.** 17 are from one job in the second zone, on a branch that had changed
  nothing but files of the local cluster: one test ran into its limit of 15 seconds, the 13 tests
  after it in the same file failed within milliseconds, and three tests of two other files failed
  in the same job. The next commit of that branch changed one document and passed. The other 4 are
  single failures. Three are on branches that had not touched the test or what it uses: a
  connection that was cut, a port that two listeners drew, and a port of a stopped server that was
  taken again. The fourth is a health answer that differed between the two zones of one run, on a
  branch that had changed the weights which split the test files over the processes. That change
  could have put the test beside another one. The verdict rests on the next commit, which kept the
  same weights and passed, so it is the least certain of the 21: chance or the order inside the
  process, as far as the kept runs show. No selection finds the other 20, and none should: the
  change did not cause them.
- **9 in folders that are left out.** 7 are tests of `evals/feasibility/vercel`: six failed after
  a change to `bunfig.toml` that switched the random test order on, because they depended on their
  order, and one after a change to the test preload. For both changes every test ran, and these
  were still not among them. 2 are a test of `deploy/minikube` that looks through the folder of
  the Ops commands, after a commit that added one.
- **1 that the map missed.** A fixture read a document under a path it put together: the folder in
  quotes, then a name that only its caller knew. The map follows such a folder now ("Covered by
  the map" below), and step 2 runs that test for that change.

The other 71 of the 102 failed on more than one branch. Of a sample of 30 of them, all 30 failed for
a reason outside the change: 29 are tests that failed in the same days on other branches with
unrelated changes and were repaired on `main` afterwards, and one is a test of a timer that failed
on three branches. The sample is the first 30 of the 71 after a shuffle (Fisher-Yates over the
order of the look-back's output, numbers from mulberry32 with the seed 6227).

So of the tests that the quick check would not have run, the change of the branch had caused 10 of
the 31 that failed on one branch alone, and none of the 30 sampled from the others. 9 of those 10
are a matter of which suites the check runs, 1 was a matter of the map.

## When it runs every test

An import map cannot see everything. Where it cannot be sure, every test runs, and the result says
why. Each rule has a test in `scripts/push-check/selection.test.ts`.

| Change                                                                                 | Why                                                                     |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `bun.lock`, a `package.json`                                                           | The packages, and scripts that tests start by name.                     |
| `bunfig.toml`                                                                          | The settings of the test runner.                                        |
| A `tsconfig` file                                                                      | How imports are resolved.                                               |
| A `.env` file                                                                          | Bun loads it into every test.                                           |
| `tests/setup.ts`, `tests/dom-setup.ts`, what they import, and what those import        | Loaded before every test.                                               |
| A file that is no code and that no code names (except documents and pictures)          | A test may read it under a name that it puts together.                  |
| Code with an `import()` of a computed path that tests reach, and that nobody described | Nobody can tell what it loads. `COMPUTED_IMPORTS` lists the known ones. |

Covered by the map, so the selection holds:

- **A deleted or renamed file:** it counts as changed under its old name. A test that still imports
  or reads it is selected, and fails.
- **A file that a test reads from disk:** the test names its path, or its name alone when it lies
  in the test's folder.
- **A file that the tested code reads:** the code names its path, and its tests follow.
- **A document or data file in a folder that code reads from:** where code puts a path together
  with `join()` or `resolve()`, the parts in quotes that stand one after the other are one folder
  when the part behind them is computed. `join(root, "docs/guides", name)` and
  `join(root, "docs", "guides", name)` both name `docs/guides`. Every file of that folder that is
  no code belongs to the tests of that code. Step 2 runs them. Code in the folder does not: it is
  reached by its imports and by its own path. A folder directly under the root, such as `docs`
  alone, is not followed (see "What it cannot see"). For a changed file of the folder that is no
  document and that no code names by its own path, every test still runs, as the table above
  says.
- **A script that a test starts:** the test names the path of the script.
- **A snapshot:** it belongs to the test beside its folder.
- **A known computed import:** the tests of the importing code run when what it can load changes.

On the 50 newest commits of `main` on 2026-12-22, every test ran for 4.

## What it cannot see

- A change far inside what `tests/setup.ts` imports (more than two imports away) that changes what
  the setup does without stopping it from loading.
- A document (`.md`, `.mdc`) whose path is put together in another way than the one under "Covered
  by the map". The numbers are selected test files over the 89 commits of the look-back for which
  not every test runs; before the rule the median was 340 and the mean 362.8.

  - The folder is one name directly under the root, as in `join(root, "docs", name)`. Too much lies
    below such a folder. With these followed too, the mean was 387.0 and 38 of the 89 commits
    selected more tests, and no failing test of the look-back more was selected.
  - The folder stands in a constant or in a template string, or the parts are joined by hand.
  - The folder is put together with no computed part behind it and is listed or read elsewhere,
    as in `const DIR = join(import.meta.dir, "..", "..", ".github", "workflows")` with
    `readdirSync(DIR)` further down. A test that does this looks at whole folders and runs
    always; other code that does it is not followed.
  - A path in quotes outside `join()` and `resolve()`. With every path in quotes taken for a folder
    that is read, the median was 737.

  The rule that is in has a median of 357 and a mean of 378.8. 17 of the 89 commits select more
  tests with it, 400 files at most, and every test runs for the same 88 commits as before.

- A test that starts a script of `package.json` by its name, when only the script's file changed.
- Anything outside the repository: the clock, the network, other programs. And chance: load on the
  runner, a port drawn twice, the order of the tests. 21 of the 31 tests that failed on one branch
  alone and that the check would not have run were of this kind.
- The tests under `tests/integration`, `evals`, `infra`, `deploy`, `cockpit-android` and
  `cockpit-tray`, and the build and smoke jobs of CI. CI runs each of these suites in a job of its
  own: some need a database, Docker or their own packages, the suites under `evals` their own
  preload. The quick check runs none of them, also when it runs every test, so a change to
  `bunfig.toml` or to the test preload is not tried on them here. 9 of the 31 were of this kind.
- A break that needs the newest `main` to show. That is the check before a merge.

`ci.yml` catches all of these today, later than this check.

## The type check and saved results

A type checker that reuses saved results is only useful when it never passes what a full check
refuses. Planted errors in a small project, results saved from the correct files first (exit code 0
means "no error"):

| Planted                                    | `tsgo` in full | `tsgo --incremental` | `bun check` | `bun check -i` |
| ------------------------------------------ | -------------- | -------------------- | ----------- | -------------- |
| Type of a global in a `.d.ts` file changed | 2              | **0, wrong**         | 1           | 1              |
| `declare global` in a module changed       | 2              | **0, wrong**         | 1           | 1              |
| Signature of an exported function changed  | 2              | 2                    | 1           | 1              |
| Module augmentation changed                | 2              | 2                    | 1           | 1              |
| A file that is still imported was deleted  | 2              | 2                    | 1           | 1              |
| An option in `tsconfig.json` made stricter | 2              | 2                    | 1           | 1              |
| A new file with an error                   | 2              | 2                    | 1           | 1              |
| Nothing                                    | 0              | 0                    | 0           | 0              |

So `tsgo` with saved results is not used anywhere here. The default is `tsgo` in full, which is
what CI runs. `--types bun` uses `bun check --incremental`, which found all seven; whether it
reports exactly what `tsgo` reports for this repository has not been compared, so it is a choice
for a trial and not the default. Its saved results lie in the work tree, where a test of a branch
could write them: one more reason not to gate anything on it.

## The trial beside CI

A watcher looks at the branches of the repository, checks every newly pushed commit, and writes one
record for each. Nothing of it reaches GitHub.

```bash
# Start it. It ends by itself at the time given, 14 days at most.
bun scripts/push-check-watch.ts start --until 2026-12-25T21:00

bun scripts/push-check-watch.ts status
bun scripts/push-check-watch.ts stop
```

It is no service: nothing starts it again after a restart of the machine. Start it again by hand
with the same command; a commit that has a record is never checked again, whatever state the
watcher was in when it went down. `stop` ends the programs of a running check and starts no
further ones; that check leaves no record and runs again after the next start. To remove everything
of the trial, stop it and delete the state folder.

A setting that is no number, or another type checker than the two, is refused before anything
starts.

How it behaves:

- **Which commits:** the newest commit of every branch of `edobry/minsky` except `main`. It reads
  the branches with `git ls-remote`, which lists pull requests of forks under another name
  (`refs/pull/...`), and it takes branches only. What was there at its first look is not checked.
- **One at a time.** A newer commit of a branch takes the place of an older one that still waits;
  the older one gets a record `replaced`. A commit that two branches have is checked once. A push
  that comes and is replaced while a check runs is never seen: the report counts those from the
  runs of `ci.yml`.
- **How it learns of a push:** it asks every 10 seconds (`--poll-seconds`), without a token and
  without GitHub's API, whose limit of 60 requests an hour is shared. A push therefore waits 5
  seconds on average before it is seen; the report gives the measured delay. To reach it at once,
  the tool that pushes can tell it, or GitHub can send a webhook; neither is built.
- **A busy machine:** up to a load average of the number of cores it uses 6 programs
  (`--processes`), above that 2. Above `--max-load` (default 2.5 times the cores, 40 on a Mac with 16) it starts nothing and holds back every commit that waits. One that was held back for 20
  minutes in all (`--patience-minutes`) gets a record `not-run`. The time while the watcher was not
  running does not count. All programs run with `nice 10`. Its type checks take none of the
  machine's places for type checks, which commits wait for: it would then measure their queue.
  What bounds it is its own number of programs. Every record has the load at the first
  sight, at the start and at the end, and how long the commit was held back for the load.
- **What the branch's code sees:** the variables that the check before a merge allows (`PATH`,
  `TMPDIR`, the language settings, Bun's package cache) and an empty home folder in the state
  folder. No secret, no address of a database or a service. That is no sandbox: a program can read
  files of this user by their full path.

### The records

In the state folder (`~/.local/state/minsky/push-check`): `checks.jsonl` with one line for each
commit, `watch.log`, `watch-state.json`, the copy of the repository (`mirror.git`), the work tree
(`tree`) and `facts.json`, what it knows about files by their content.

A line that a crash cut short is left out and counted; `status` and the report say how many.

A record has the branch and commit, when the commit was seen, started and ended, the load at each of
these, how long it was held back, how many programs it was allowed, the verdict, what failed, the
time of every part, the selected test files or the reasons for running every test. For a failing
test it has the number of imports between it and the change (`steps`), and whether the test loads
a changed file whenever it runs (`atLoad`) or reaches it only through an `import()`, a `require()`
or a file name in quotes.

It also has the first verdict (`first`): what it was, after how many milliseconds from the start of
the check, from how many test files, and what it had found. `verdict` is the final one. A failing
test says in which step it was found (`step`). For one that only step 2 found, `edge` says why the
first verdict did not have it:

| `edge`     | The test                                                                       |
| ---------- | ------------------------------------------------------------------------------ |
| `lazy`     | reaches the change over imports of which one is an `import()` or a `require()` |
| `name`     | or code on its way names a file in quotes                                      |
| `computed` | reaches the change through a known computed import                             |
| `none`     | does not reach the change: it runs always, or every test ran                   |
| `load`     | loads a changed file, and failed in a zone that step 1 does not run it in      |

A record from before the check had two steps has no `first`. The report counts those apart. Its
tests are one part for each zone, `tests UTC` for example. With two steps the parts are `first
tests UTC` and `other tests UTC`, so the report never puts the two kinds into one row.

### The report

```bash
bun scripts/push-check-report.ts --fetch-ci
```

`--fetch-ci` asks GitHub once for the runs of `ci.yml` since the trial began, a hundred for each
request and without a token, and keeps them in `ci-runs.json`. The report then says:

- the time from the push to the verdict: middle case, where the slowest tenth begins, and the share
  under 16 seconds, for all commits and by the load of the machine. The time of the push is when
  GitHub made the first run of `ci.yml` for the commit;
- the same for `ci.yml`;
- the time of each part, and how often every test ran;
- how often the first verdict was the final one, the time of both in the middle case and where the
  slowest tenth begins, and every test that only step 2 found, with its edge and its distance;
- how many pushes got no answer because a newer one came first;
- every commit that the quick check passed and `ci.yml` failed, and the reverse, with the link to
  the run. Why they differ has to be read there: the list of runs does not name the failing job.

## Where the seconds go

Measured on a Mac with 16 cores while its load average was 60 to 140, so on a quiet machine these
are upper bounds:

| Part                                 | Before                                  | Now                                                                                        |
| ------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------ |
| Clone, Bun, packages (hosted CI job) | about 20 s for every job                | 0.4 s in the middle case: new files into a kept work tree, packages only when they changed |
| Dependency map                       | 18 to 25 s: 5,700 files read and parsed | 0.2 s in the middle case: facts kept by the content of each file; 4 to 13 s the first time |

What is left is the tests and the type checks themselves. For the 50 newest commits of `main` the
change reached 353 test files in the middle case and 755 in the slowest tenth, and 42 more run
always. That is the largest part by far.

Two kinds of edges make it that large. Of the 353 test files, 36 in the middle case (147 in the
slowest tenth) load a changed file whenever they run: over `import ... from` alone. The others
reach it through an `import()` or a `require()`, which load a file only when their line runs, or
by a file name in quotes, which the test may read or not. The first kind alone is near
what an earlier measurement with `bun test --changed` found for the main suite: 18 test files in
the middle case.

So the check gives a first verdict from the tests of the first kind, and runs the others after it:
see [The first verdict](#the-first-verdict). What both take was measured by running the check, with
`bun scripts/push-check-lookback.ts times --count 50 --newest 3b9d49c62`, on the 50 newest commits
of `main` on 2026-12-23, each against the commit before it, one run for each. The Mac has 16 cores,
the check ran with `nice`, and the load average was between 8 and 23 when a check began, so on a
quiet machine these are upper bounds. `report` prints the table.

|                      | Middle case | Slowest tenth from |
| -------------------- | ----------- | ------------------ |
| To the first verdict | 10.1 s      | 46.9 s             |
| The whole check      | 71.8 s      | 132.0 s            |

In the middle case step 1 had 44 test files and the whole check 467. Every test ran for 3 of the
50 commits. For those the first verdict came after 4, 55 and 74 seconds: step 1 is then the tests
that the map says load a changed file, none for the first and 399 and 210 for the others.

The first verdict was the final one for all 50, and all 50 passed. So these commits say nothing
about how often a pass comes first and a fail after it. The look back at the tests that failed in
CI, in [The first verdict](#the-first-verdict), is about that.
