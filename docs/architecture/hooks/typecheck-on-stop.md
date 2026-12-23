# typecheck-on-stop

Source: `.minsky/hooks/typecheck-on-stop.ts`, with `.minsky/hooks/typecheck-proof.ts`.
Registered on **Stop** and **SubagentStop**.

At the end of every turn the hook type-checks each project root that was edited in the turn
and, when none was, the current folder. A root with type errors blocks the stop (exit 2). The
same error set three times in a row ends the turn as UNRESOLVED instead of blocking again.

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
  is written only when the two are equal, so a file that changes during the check never
  leaves a proof for a state that was not checked.
- **No fingerprint, no proof.** When git is missing, slow (3 seconds per command), not a
  repository, or a file cannot be read, the hook checks as it always did and stores nothing.
  The same holds when the state folder cannot be written.

### What the fingerprint covers

| Input                                    | How it is seen                                                                                             |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Unchanged tracked files                  | The commit id (`git rev-parse HEAD`). This includes tsconfig files, `package.json` files and the lockfile. |
| Changed, deleted, renamed, unmerged, new | `git status --porcelain=v2 --untracked-files=all`, plus a SHA-256 of each such file's content.             |
| Installed packages                       | Each ignored `node_modules`: name, inode, modification time and size of every package directory.           |
| Ignored source files                     | Listed by `--ignored=matching`; single files by content, files inside ignored directories by stat.         |
| The checker                              | Real path, stat and package version of the binary, and its arguments.                                      |

Only sources (`.ts`, `.tsx`, `.js`, `.jsx` and their `m`/`c` forms), `.json` and lockfiles
count among changed and new files; the checker reads nothing else, so a new log file or note
does not cost a check.

Changed files are hashed, not compared by size and time, so an edit that keeps both is seen.
For unchanged tracked files git's own comparison applies: it also compares the inode change
time, which a program cannot set, and re-reads any file as young as the index.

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
- More than 5,000 changed files, or more than 20,000 entries inside ignored directories
  other than `node_modules`: no fingerprint is made and the check runs every time.

### Many turns ending at once

A lock file beside the proof makes one process check while the others wait for its proof,
polling every 200 ms. A waiter passes only on a proof whose fingerprint equals its own. It
stops waiting and checks for itself when the holder's process is gone, when the lock is
older than the holder's time limit plus 10 seconds, or when its own wait limit is reached:
20 seconds, less when several roots still have to be checked within the hook's 60 seconds.

The lock only saves work. Nothing passes because of it. When two processes replace a dead
holder in the same instant, both may check; the result is still right.

### Seeing it work

Each root of each run writes one line to `<state dir>/typecheck-runs.jsonl`:

```
{"timestamp":"…","hook":"typecheck-on-stop","event":"Stop","root":"…","outcome":"proof","proofWritten":false,"waitedMs":0,"durationMs":41}
```

`outcome` is `proof` (reused at once), `proof-after-wait` (another process checked),
`checked-pass`, `checked-fail` or `checked-timeout`. `note` says why no proof was used or
stored when one could have been. Starts of the checker are the `checked-*` lines:

```
grep -c '"outcome":"checked-' ~/.local/state/minsky/typecheck-runs.jsonl
grep -c '"outcome":"proof' ~/.local/state/minsky/typecheck-runs.jsonl
```

The file is moved to `typecheck-runs.jsonl.1` when it passes 5 MB.

`typecheck-on-edit` uses the same library without waiting. A pass after the last edit of a
turn is therefore already proven when the turn ends, and the stop does not check again.
