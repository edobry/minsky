# typecheck-on-stop

Source: `.minsky/hooks/typecheck-on-stop.ts`, with `.minsky/hooks/typecheck-proof.ts`.
Registered on **Stop** and **SubagentStop**.

At the end of every turn the hook type-checks each project root that was edited in the turn
and, when none was, the current folder. A root with type errors blocks the stop (exit 2). The
same error set three times in a row ends the turn as UNRESOLVED instead of blocking again.

Local edit and stop hooks, pre-commit and `validate.typecheck` run a full
`tsgo --noEmit --checkers 2` per selected project. The limit applies inside each process.
A pass from a different set of checker arguments cannot satisfy the hook. CI keeps the
compiler defaults, as do the root `typecheck:*` scripts even when run locally. CI runs
those scripts directly and its coverage check reads the projects from their commands.

## A pass is reused while the tree is the same

A full check costs 1 to 2 GB and several seconds, and most turns end in a checkout that
nobody has touched since it last passed. So a pass is stored, and the checker is not started
again until something that can change its result has changed.

- **Proof.** One file per root in `<state dir>/typecheck-proofs/` (the state dir is
  `~/.local/state/minsky`, or `MINSKY_STATE_DIR`). It holds the fingerprint of the last tree
  that passed. It is outside the repository and shared by every chat and worker on the
  machine.
- **Only a pass is stored.** A failure, a timeout, and a missing or damaged proof all lead to
  a check.
- **Before and after.** The fingerprint is taken before the check and again after it. A proof
  is written only when the two are equal, so a file that changes during the check leaves no
  proof for a state that was not checked. For files git lists as changed or new, the stat is
  compared as well, which also catches a change that was undone before the check ended.
- **No fingerprint, no proof.** When git is missing, slow (3 seconds per command), not a
  repository, or a file cannot be read, the hook checks as it always did and stores nothing.
  It still takes the lock described below, so such checks run one after the other. When the
  state folder cannot be written there is no lock either, and the check simply runs.

### What the fingerprint covers

| Input                                    | How it is seen                                                                                             |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Unchanged tracked files                  | The commit id (`git rev-parse HEAD`). This includes tsconfig files, `package.json` files and the lockfile. |
| Changed, deleted, renamed, unmerged, new | `git status --porcelain=v2 --untracked-files=all`, plus a SHA-256 of each such file's content.             |
| Installed packages                       | Each ignored `node_modules`: name, inode, modification time and size of every package directory.           |
| Ignored source files                     | Listed by `--ignored=matching`; single files by content, files inside ignored directories by stat.         |
| …but only where the checker looks        | An ignored directory is walked only if the root `tsconfig.json` can take files from it (below).            |
| The checker                              | Real path, stat and package version of the binary, and its arguments.                                      |

Only sources (`.ts`, `.tsx`, `.js`, `.jsx` and their `m`/`c` forms), `.json` and lockfiles
count among changed and new files; the checker reads nothing else, so a new log file or note
does not cost a check.

Changed files are hashed, not compared by size and time, so an edit that keeps both is seen.
For unchanged tracked files git's own comparison applies: it also compares the inode change
time, which a program cannot set, and re-reads any file as young as the index.

**Ignored directories and `include`.** Build output and nested checkouts are ignored, large
and rewritten often, and the checker never reads them. So an ignored directory is walked only
when an `include` entry of the root `tsconfig.json` can match a file below it and no
wildcard-free `exclude` entry covers it. A tsconfig with `files` and no `include` reaches no
directory; one with neither reaches all. When the tsconfig cannot be read for this (it uses
`extends` or a `${…}` variable), every ignored directory counts. A file outside `include`
enters the program only when a program file imports it, and tracked code that passes in CI
cannot import from an ignored directory: a fresh clone does not have it.

Both git commands are read-only and run with `--no-optional-locks`: they neither wait for
the index lock nor take it.

Not covered, and why it does not matter here:

- A file edited in place inside a package directory. Only an installer writes there, and it
  adds, removes or replaces whole directories, which changes their entry. On macOS bun
  clones each package directory in one step; where an installer fills a directory file by
  file, a proof taken in that instant could describe a half-installed package.
- Ignored `.json` files. A program that passes in CI cannot import a file that a fresh clone
  does not have.
- Files marked `assume-unchanged` or `skip-worktree`: git is told not to look at them.
- An unchanged tracked file that is altered and restored while the checker runs (a stash
  and pop inside those seconds). Git lists it neither before nor after.
- More than 5,000 changed files, or more than 20,000 entries inside ignored directories
  that `include` reaches: no fingerprint is made and the check runs every time. The run
  log then carries the reason in `note`.

### Many turns ending at once

A lock file beside the proof makes one process check while the others wait for its proof,
polling every 200 ms. A waiter passes only on a proof whose fingerprint equals its own. It
stops waiting when the holder's process is gone, when the time the holder wrote into its
own lock has passed (its check limit plus 15 seconds for the fingerprints around it), or
when its own wait limit is reached: 20 seconds, and less or nothing when several roots still
have to be checked within the hook's 60 seconds. It then takes the lock or checks without it.

The waiter checks the fingerprint again before accepting a result that arrived during
the wait. Only a caller that still needs the compiler asks for one of the machine's
[two shared places](../../development-workflow.md#type-checks-share-the-machine).
The stop hook shares one deadline between the proof and machine waits. The checker
still gets its 15 seconds after admission. If the wait budget runs out or the folder
is unavailable, the hook runs the full check and records why it ran without a place.

The lock only saves work. Nothing passes because of it. When two processes replace a dead
holder in the same instant, both may check; the result is still right.

### Seeing it work

Each root of each run writes one line to `<state dir>/typecheck-runs.jsonl`:

```
{"timestamp":"…","hook":"typecheck-on-stop","event":"Stop","root":"…","outcome":"proof","proofWritten":false,"waitedMs":0,"durationMs":41}
```

`outcome` is `proof` (reused at once), `proof-after-wait` (another process checked),
`checked-pass`, `checked-fail` or `checked-timeout`. `waitedMs` is the time spent waiting
for another proof. A local compiler launch adds `waitedForPlaceMs` for machine admission
and `ranWithoutPlace` when applicable (`wait-limit`, `no-folder` or `not-limited`).
`durationMs` covers the whole root, fingerprint included. `note` says why no proof was used or stored when one could have been. Starts of the checker are the `checked-*` lines:

```
grep -c '"outcome":"checked-' ~/.local/state/minsky/typecheck-runs.jsonl
grep -c '"outcome":"proof' ~/.local/state/minsky/typecheck-runs.jsonl
```

The file is moved to `typecheck-runs.jsonl.1` when it passes 5 MB.

`typecheck-on-edit` can wait for a machine place within its 30-second hook budget.
It never waits for a proof. A pass after the last edit of a turn lets Stop reuse it.
