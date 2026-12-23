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

| Option            | Meaning                                                                                |
| ----------------- | -------------------------------------------------------------------------------------- |
| `--processes <n>` | The most programs at once. Default: half the cores, at most 6.                         |
| `--nice <n>`      | Gives way to other work, as `nice -n`. Default 0; the watcher uses 10.                 |
| `--types bun`     | Bun's own type checker with saved results, see below. Default `tsgo`, as CI.           |
| `--base <ref>`    | The branch to compare with. Default `origin/main` here, `main` with `--head`.          |
| `--state <dir>`   | Where its copy, work tree and records are. Default `~/.local/state/minsky/push-check`. |
| `--json <file>`   | Writes the whole result there.                                                         |
| `--first-only`    | Ends after the first verdict. The other tests do not run.                              |

Exit code 0: passed. 1: something fails, and the lines name the check and the file. 2: no result,
for example because a program died; that is never a pass. With `--first-only` the code is never 0
or 1, because the other tests did not run: 3 when the first verdict is a pass, 4 when it is a fail,
2 when there is no result.

A failing test has a line at the moment it fails, the first verdict has one when it is there, and
the output ends with the final verdict and the time of each part. A run on a commit of `main`:

```text
first verdict after 11.8 s: pass (136 test files of step 1, types, lint, format). 659 test files run now for the final verdict.
pass for 68457ff3c after 92.7 s
  first verdict: pass after 11.8 s
  414 test files: 373 reach the change, 41 run always; lint 24, format 28 files
     0.5 s  fetch
     1.0 s  files
     0.0 s  packages
     0.1 s  selection
    10.1 s  first tests UTC (3 programs, 21.8 s together)
     2.7 s  lint
     1.0 s  format
     6.8 s  types (8 programs, 14.7 s together)
    52.7 s  tests UTC (6 programs, 152.1 s together)
    80.9 s  tests Pacific/Kiritimati (3 programs, 145.5 s together)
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
- **A script that a test starts:** the test names the path of the script.
- **A snapshot:** it belongs to the test beside its folder.
- **A known computed import:** the tests of the importing code run when what it can load changes.

On the 50 newest commits of `main` on 2026-12-22, every test ran for 4.

## What it cannot see

- A change far inside what `tests/setup.ts` imports (more than two imports away) that changes what
  the setup does without stopping it from loading.
- A test that puts the path of a document (`.md`, `.mdc`) together from parts and does not look at
  the folder.
- A test that starts a script of `package.json` by its name, when only the script's file changed.
- Anything outside the repository: the clock, the network, other programs.
- Tests that need a database, Docker or their own packages (`tests/integration`, `deploy`, `infra`,
  `evals`), and the build and smoke jobs of CI.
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

A record from before the check had two steps has no `first`. The report counts those apart.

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

So a first verdict from the tests of the first kind would be about ten times smaller. Whether it
would be right often enough is what the trial is to show: every record says how many of its tests
are of that kind, and for each failing test whether it is, and how many imports lie between it and
the change.
