# The check before a merge

`session_pr_merge` (`minsky session pr merge`) lets one merge at a time into a base branch. When the
base branch has commits that the pull request does not have, it first checks both together. A
combination that fails does not land.

Two pull requests can each be green and still break `main` together: one brings a lint rule and the
other a file that the rule refuses, or one changes a function and the other tests how it was. The
checks of a pull request in CI cannot see that, because they ran before the other one landed.

## When a merge is refused

Nothing was merged in any of these cases, and the turn goes to the next merge at once.

| The message says                                               | What it means                                                                                                                                      | What to do                                                                                                                                                                 |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PR #1 would break main`                                       | The named tests, types, lint or format fail with both sides together, and not on `main` alone. It also names the commits on `main` that take part. | Bring `main` into the branch (`session_update`), repair it there, push, merge again when the checks are green.                                                             |
| `has no result`                                                | The check could not run or took too long. That is not a pass.                                                                                      | Try again. If it stays, bring `main` into the branch: a branch that has all of `main` needs no check. If no merge gets through, a person can switch the check off (below). |
| `the turn of this one did not come within 10 minutes`          | Other merges were in front. The message names the first.                                                                                           | Ask for the merge again.                                                                                                                                                   |
| `The Minsky server restarts for new code`                      | The server waits for its running calls and takes no more merges that would have to wait.                                                           | Ask again in about a minute.                                                                                                                                               |
| `got a new commit after this merge was asked for`              | Somebody pushed to the pull request. The review and the checks are about the older commit, and only that one may be merged.                        | Ask for the merge again when the new commit has its review and its checks.                                                                                                 |
| `goes into ... now`                                            | The base branch of the pull request was changed meanwhile.                                                                                         | Ask for the merge again.                                                                                                                                                   |
| `main got new commits during both checks`                      | Somebody merges without taking turns: in GitHub's web page, with `gh`, or with an older Minsky.                                                    | Ask for the merge again.                                                                                                                                                   |
| `The merge lock was lost` or `did not give out the merge lock` | The connection to the database broke.                                                                                                              | Ask for the merge again. If it stays, look at the database.                                                                                                                |

A result can also carry notes that did not stop the merge: a test that failed once and passed when it
ran again alone, or something that fails on `main` already. In the second case `main` is broken, and
not by this pull request.

## Switch the check off

A person does this when the check itself is at fault and stops good merges. It takes effect with the
next merge, on every Minsky process of this user, without a restart:

```bash
minsky config set merge.combinationCheck.enabled false
```

Merges still run one after another, and all other gates stay. To switch it on again:

```bash
minsky config unset merge.combinationCheck.enabled
```

To switch it off for everybody, set `enabled: false` in `.minsky/config.yaml` on `main`.

## Configuration

```yaml
# .minsky/config.yaml
merge:
  combinationCheck:
    command: "bun scripts/check-merge-combination.ts"
    timeoutSeconds: 360 # 240 when left out, at most 420
```

- Without a `command` there is no check, and merges only take turns.
- The file is read from the newest commit of the base branch, not from the pull request and not from
  the folder a server was started in. So a pull request cannot change the check it has to pass, and
  a change of these settings counts from the merge after the one that brings it.
- The user's own configuration file wins over it and is read again for each merge.

### Your own command

The command runs in a temporary folder with the combined files. There are no packages in it yet.

| Exit code     | Meaning                                                  |
| ------------- | -------------------------------------------------------- |
| 0             | passed                                                   |
| 1             | the combination fails                                    |
| anything else | no result: the merge is refused, and the message says so |

It gets these variables:

| Variable                 | Content                                                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `MERGE_CHECK_MERGE_BASE` | the newest commit that both sides have                                                                                          |
| `MERGE_CHECK_BASE`       | the newest commit of the base branch                                                                                            |
| `MERGE_CHECK_HEAD`       | the head commit of the pull request                                                                                             |
| `MERGE_CHECK_RESULT`     | a file that it may write: JSON with `failures` (`check`, `what`, `details`, `baseCommits`), `notes`, or `problem` for no result |

Otherwise it sees `PATH`, `SHELL`, `TMPDIR`, the language settings, Bun's package cache, and an empty
home folder. It runs code of the pull request, so nothing of the server's environment reaches it.
That is no sandbox: like the commands of `session_exec`, it can read files of this user by their
full path.

## What this repository checks

`scripts/check-merge-combination.ts` runs what can only fail now that both sides are together:

- **Types:** all projects except `infra` and `deploy/minikube`, which need packages of their own. The
  result has a note when either side touches one of these. Together they take about ten seconds.
- **Lint and format:** the files that either side changed, or all files when a rule changed.
- **Tests:** those that reach a change of both sides, through any number of imports or by naming a
  file. Also all tests that look at whole folders, such as `tests/architecture`, because no import
  leads from a new file to them.

What fails is repeated alone, and then looked for on `main` alone.

It does not run tests that need a database, Docker or packages of their own (`tests/integration`,
`deploy`, `infra`, `evals`), and it does not build or start anything. CI on `main` still does.

A check takes 40 to 60 seconds on a Mac with a load of 10 to 20, and about three minutes at a load of 65. To try two commits by hand, in a clone that has both:

```bash
bun scripts/check-merge-combination.ts --base <commit of main> --head <commit of the branch>
```

## Limits

- A merge waits at most 10 minutes for its turn, and may hold the turn for 8 minutes with all checks.
- Merges outside of this path do not take turns: GitHub's web page, `gh`, `gh api`, other tools.
  After a green check the base is read once more, and the check repeated when it moved. A merge in
  the seconds after that is not noticed, because GitHub cannot tie a merge to a commit of the base.
  They are few as a rule, and up to about 20 while GitHub works out whether the pull request can be
  merged.
- An installation that was set up without a database has turns within one process only. The result
  and the record then say `lock: process-only`. When a database is set up and cannot be used, the
  merge is refused.
- The lock is in the database that Minsky uses. Servers and command lines on different databases do
  not see each other.

## The record

Each merge that asked for a turn leaves one line in `merge-turns.jsonl` in Minsky's state folder
(`~/.local/state/minsky`), also when it was refused: how long it waited, whether a check was needed,
how long that took, what came out.

```bash
cd ~/.local/state/minsky
# How merges ended. "combination-fails" are breaks that main never saw.
jq -r .outcome merge-turns.jsonl | sort | uniq -c
# Seconds of waiting and of checking, in the middle and at the worst.
jq -s 'map(.waitedMs / 1000) | sort | {middle: .[length / 2 | floor], most: .[-1]}' merge-turns.jsonl
jq -s 'map(.check.durationMs // 0 | . / 1000) | sort | {middle: .[length / 2 | floor], most: .[-1]}' merge-turns.jsonl
```
