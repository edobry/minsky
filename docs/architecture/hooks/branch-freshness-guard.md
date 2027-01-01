# Branch Freshness Guard

> Extracted from `.minsky/rules/hook-files.mdc` — full narration, cross-references, and worked
> examples for this hook/guard. The compiled rule corpus carries only a terse index entry; this
> file is the durable detail.

A PreToolUse hook checks `mcp__minsky__session_commit`, `mcp__minsky__session_pr_create` and
`mcp__minsky__session_pr_edit`. It compares the published branch with the default branch. If
both changed the same file, the workspace must account for the incoming change before proceeding.

Minsky compiles `.minsky/hooks/check-branch-fresh.ts` into `.claude/hooks/` and `.codex/hooks/`.
Whether a client runs its copy depends on its registration and trust settings.

**How it works:**

1. Finds the workspace the call names (see "Which folder is checked" below) and detects its
   current HEAD branch.
2. Checks whether `origin/<branch>` exists — if not (fresh branch, not yet pushed), allows silently.
3. Compares `origin/<branch>..origin/main`. If main has no new commits, allows silently.
4. If main IS ahead, asks the question that actually matters: do those commits
   touch anything this branch touches? The branch side is what is pushed, what is committed and
   not pushed, and the working tree (see "Diff-overlap predicate"). No shared file → **allow**,
   with a non-silent line saying the branch is behind but disjoint. For shared files, check for an
   existing integration or try a clean-tree merge as described below. Otherwise block.
5. Block message leads with the reason — the overlapping files (capped at 10), or the failed
   probe on the fail-closed path — then the diverging commit subjects and the remedy.

**Which folder is checked:**

The hook checks, fetches in, writes its marker to, and may merge into one folder: the workspace
that the tool call names. The shell's folder is some other task's workspace, or the main checkout,
as often as not.

| Call                                     | Folder                                         | Automatic merge |
| ---------------------------------------- | ---------------------------------------------- | --------------- |
| `sessionId` is a full id                 | the folder of that name in the sessions folder | yes             |
| `sessionId` is `ws#12` or a partial id   | asked of `minsky session dir`                  | yes             |
| `task` with exactly one workspace        | asked of `minsky session list --task`          | yes             |
| `task` with two or more workspaces       | none: the call is allowed with a note          | never           |
| any of these, but no repository is found | none: the call is allowed with a note          | never           |
| neither field                            | the shell's folder                             | never           |

All three tools take the same two fields, and `sessionId` goes before `task`, as in the tools
themselves. `repo` does not choose the workspace on these tools, so the hook does not read it.

The question to Minsky needs the database, so it has a time limit that counts toward the overall
budget. The limit is the overall budget minus the four git probes that the check reserves before it
starts the comparison (2880 ms at the current host cap). The fetch runs in the same window, so a slow
lookup that still succeeds can leave too little time: the call is then allowed, and the message says
that the check was skipped. A lookup that fails or runs out of time never reads as "fresh": the note
says that freshness was NOT checked, why, and that nothing was merged. The call is allowed rather
than held back, because a wrong id makes the tool itself fail, and a database that is down must not
stop every commit. The fire log records such a run as `crashed`, not `decided`.

A task with two or more workspaces counts as not found. All three tools refuse such a call themselves,
with one message that lists the workspaces. Name the workspace by `sessionId`.

**On block:** review the named overlapping files for a sibling fix that subsumes this work,
then `session_update` (or `git_push` — see "Two states, two remedies" below) and retry.
A clean tree whose merge applies without conflicts is handled inline (see
"Clean-tree auto-merge" below).

**Override mechanism:** Set `MINSKY_SKIP_FRESHNESS=1` in your environment before invoking
the tool:

```bash
MINSKY_SKIP_FRESHNESS=1 minsky session commit ...
```

The override is **logged to session stdout** (tool name, ISO timestamp) for audit.
Use only when you have already reviewed main's new commits and confirmed no overlap.

**When main moves during the commit:** on an allowed `session_commit` the hook writes the commit of
`origin/main` it compared with to `.git/.minsky-freshness-sha` of the checked workspace.
`session_commit` reads it there after the commit and before the push, and fetches. If main has moved
since, it compares files:

- **The files of the push:** everything the push sends, not only the newest commit, measured from the
  same base as the mass-deletion gate. A file that is as main has it is left out: a merge brought it.
- **The files of main:** those changed since the marker, without what the branch already contains.

With no file in both, the push goes on. Otherwise it is refused with `Branch-freshness CAS check
failed`, and the message names up to ten of the files. It is also refused when git cannot answer.
An ordinary call can skip the check when the marker is missing, the fetch fails or the base
cannot be resolved. A prior refusal or an all-files commit over a completed local integration
requires a successful comparison. A failed refresh or missing base stops that push.

**What to do after a refusal:** run `session_update`. It merges main and pushes. The commit is
already made and stays in the workspace. Calling `session_commit` again does not help: a refusal
keeps the commit it compared from in `.git/.minsky-freshness-refused`, and the next call compares from
there, with or without a new commit, until a check passes. The new marker that the hook writes before
that call does not replace it, and neither does a missing marker, a failed fetch or a missing
`origin/main`: the hook also writes no marker when it ran out of time or did not find the workspace.

**Overriding a refusal:** run the commit from a terminal as shown under "Override mechanism". No hook
runs there; the commit tool reads the variable itself, and the refusal ends. Set only for the harness,
the variable reaches the hook but not a Minsky server that runs apart from it. The hook leaves nothing
in the workspace that says why there is no marker, so the refusal stays, and `session_update` is the
way out.

**How often main moves meanwhile:** in the seven days to 2026-12-24, main moved during 257 of 1,790
`session_commit` calls that pushed (from the call to its result, so the push is included). In 20 of
them it changed a file of the commit. The nine refusals in that week, all made when only the commit
id was compared, had no file in common.

**Clean-tree auto-merge:**

Before denying a blocked call that names its workspace, the hook attempts an inline `git merge --no-edit <mainRef>`
when the working tree is fully clean (no staged or unstaged changes — checked via
`git status --porcelain`). This handles the most common production case: origin/main
advances by a handful of commits from sibling-PR work while an agent is mid-task, and the
resulting block is resolved by a plain `session_update` with zero actual conflicts.

- **On a clean merge** (`git merge` exits 0): the merge commit is kept, the tool call is
  ALLOWED to proceed, and a line says that the merge is in the local branch, is **NOT pushed**, that
  `origin/<branch>` is unchanged, and which call publishes it:

  | Call                | What publishes the merge                                              |
  | ------------------- | --------------------------------------------------------------------- |
  | `session_commit`    | its own push (on a clean tree too, as a pending push)                 |
  | `session_pr_create` | it pushes the branch before it opens the pull request                 |
  | `session_pr_edit`   | nothing: it changes only title and body, so the line names `git_push` |

  The line for `session_commit` says to treat the merge as unpushed when the commit is refused or
  the result lacks `pushed: true`; the line for `session_pr_create` says that it may still be
  unpushed when the create fails.

- **When the fetch failed**, the lines that would send the agent to a push say instead that
  `origin/<branch>` may be gone, and to check for a merged or closed pull request first. With a
  fetch that worked, a deleted remote branch has no `origin/<branch>` left (`--prune`), and the hook
  allows silently before any of these lines.

- **The next call** can find main in the local branch while the remote branch still lacks it.
  The hook reports `local merge of origin/main not yet pushed`. A clean tree or disjoint files
  suffice under the existing checks. For pending edits to shared files, see the all-files commit
  below. The message disappears once the remote branch includes the merge.
- **A merge that added no commit** (git answered "Already up to date", or HEAD could not be read) is
  not reported as a new merge: the line is the "not yet pushed" one. A new merge whose commits could
  not be counted is named without a number.
- **The hook never pushes.** It runs inside the check of a tool call, with seconds where a push with
  its pre-push tests takes minutes, and a push from here would go around the mass-deletion gate:
  `session_commit` and `session_update` run that gate before their own pushes, and the hook does
  not.
- **No upstream is needed.** The lines name `origin/<branch>`, and `git_push` names the branch
  itself.
- **On a conflicting merge** (non-zero exit): the merge is immediately aborted
  (`git merge --abort`) and the hook falls back to the standard denial, with an added note
  that an auto-merge was attempted and hit conflicts (listing the conflicted files when
  available). The denial the agent sees is otherwise the plain block path — no
  silent conflict resolution, ever.
- **Not attempted** when the working tree is dirty, the overall hook budget is already
  exhausted, or the freshness comparison never fully ran (missing `branchRef`/`mainRef`).
  In each of these cases the hook behaves as if auto-merge did not exist.

**Why a dirty tree is out of scope, and why "clean tree" does not itself imply "no
conflicts":** `session_commit` calls are usually dirty by construction (there is something to
commit), so this mechanism's practical reach is largest at `session_pr_create` /
`session_pr_edit` time, where the tree is clean by workflow convention. Clean-tree only rules
out the SEPARATE failure mode of local uncommitted edits colliding with the incoming merge —
conflicts BETWEEN COMMIT HISTORIES (origin/main's new commits vs. the branch's own
already-pushed commits) can still occur on a clean tree. That is why the mechanism attempts
the merge and verifies the outcome rather than skipping verification on the assumption that a
clean tree is sufficient.

**Protective property (regression-tested in `check-branch-fresh.test.ts`):** a failed merge
attempt is always aborted before the hook returns, so no `MERGE_HEAD` is ever left behind for
the _next_ hook invocation to misinterpret as an operator-driven mid-merge (which would
silently allow past a still-stale, still-unresolved branch — see the merge-in-progress
behavior under "Behavioral Contract" below). Covered by a real-git integration test with a
genuine line-level conflict.

**Behavioral Contract:**

- **Blocks** when `origin/main` is N commits ahead of `origin/<branch>`, those commits share a file
  with the branch or the comparison failed (see "Diff-overlap predicate"), and no merge resolved it.
  The denial message lists the count, the shared files, the first 10 commit subjects (oneline), and
  instruction to review before continuing.
- **Allows silently** (no stdout, no `additionalContext`) on these four paths — they
  are the "nothing to report" cases:
  - branch even with main
  - fresh branch (no upstream ref yet — typical of a brand-new session's first push)
  - detached HEAD (no current branch to compare against)
  - undetectable default branch (no `origin/main` or `origin/master` to compare to)
- **Allows with audit-line on stderr** when a **merge / rebase / cherry-pick is in
  progress**. Detected by `fs.existsSync` on five git transient-operation
  markers under the **resolved** git directory: `MERGE_HEAD`, `REBASE_HEAD`,
  `rebase-merge/`, `rebase-apply/`, or `CHERRY_PICK_HEAD`. The resolution step
  honours git's `.git`-as-file indirection (`gitdir: <path>` redirect used by
  `git worktree` checkouts and certain submodule layouts), so worktree-based
  session workspaces are covered. The operator is finalising a commit that
  _resolves_ main-ahead-of-branch staleness (not introducing fresh work on a stale
  branch); blocking would create a chicken-and-egg deadlock — the merge commit
  pushed by the resolution is what advances `origin/<branch>` past the staleness
  gap. The reason emits to stderr as
  `[check-branch-fresh] merge-in-progress (.git/<MARKER>) — freshness check skipped`
  so operators see that the hook recognised the merge state. Distinct from the four
  routine silent paths above: those are "nothing to report"; this one IS reported
  via the audit line, mirroring the `MINSKY_SKIP_FRESHNESS=1` override convention.
- **Warnings always surface** even on silent paths. If the pre-check `git fetch`
  failed (network down, auth issue, slow remote), the resulting "comparison may be
  against STALE refs" warning IS emitted regardless of whether the path is silent.
  This carve-out is intentional: silence means "nothing to report"; warnings mean
  "something the operator should know," and operators should always learn about
  staleness even on otherwise-silent allow paths.
- **Input that is not JSON** ends the hook with exit code 1 and no output, which Claude Code treats
  as no decision: the call goes on unchecked.
- **Skipped** paths (budget exhausted, miscellaneous probe failures) emit their
  "freshness check skipped" reason for auditability — these are NOT in the silent
  list because they signal something operationally interesting (the hook ran but
  couldn't complete its check).

**Budget derivation:**

The hook's three timer constants (`OVERALL_BUDGET_MS`, `FETCH_TIMEOUT_MS`,
`GIT_TIMEOUT_MS`) derive at entrypoint time (before `hookStart` capture)
from the host-imposed `timeout` field in `.claude/settings.json` for this
hook's matcher entry. The read is deliberately deferred from module-load
to entrypoint so importing the module has no fs/env side effects (relevant
for tests and any non-entrypoint consumers). Bumping the host cap in
settings.json scales the internal budgets proportionally, with no source
edits required.

Three named ratios encode the design choices:

- `OVERALL_BUDGET_RATIO = 0.6` — overall budget = 60% of host cap.
- `FETCH_TIMEOUT_RATIO = 0.55` — fetch can use 55% of overall budget.
- `GIT_TIMEOUT_RATIO = 0.17` — each local git probe gets ~1/6 of budget.

At the current 15-second host cap the derived values are 9000 / 4950 /
1530 ms (overall / fetch / git). The ratios are a deliberate approximation:
the cost of removing the magic-number coupling between cap and constants.

Each derived value is also clamped to a minimum of 100 ms
(`MIN_DERIVED_BUDGET_MS`) so pathologically small caps cannot zero-out a
per-call budget. The clamp never fires for realistic caps (≥ 5s).

If `.claude/settings.json` cannot be read, parsed, or contains no matching
entry, the hook falls back to the 15-second default and emits a one-line
warning through the operator-warning channel. The shared
`readHostCap(hookFilename, projectDir?, options?)` helper in
`.claude/hooks/types.ts` exposes this pattern for reuse by other hooks
with the same constraint. The `events` option (default
`["PreToolUse"]`) scopes the matcher walk to a specific lifecycle event.
The walker performs exact-or-suffix path-segment matching against the
hook's basename — case-sensitive, separator-normalised so Windows-style
backslash paths in settings.json work cross-platform.

## Diff-overlap predicate

The guard blocks on **diff overlap**, not on **ahead-count** (`origin/<branch>..origin/main`
being non-empty). Ahead-count is a proxy for the question the guard's own rationale states —
"sibling PRs that merged may have already fixed the same bug, making the current work redundant
or conflicting" — and under concurrent-agent load the proxy fires constantly while the underlying
risk stays rare.

**Why the proxy does not work.** The prescribed remedy cycle takes ~205s end-to-end
(`session_update` 114–115s plus `git_push` 91–92s, both pushes hitting their 90s bound). Main
advances every ~2.6 min on average under load, with sub-minute clusters. The precondition is
re-invalidated faster than its own remedy can satisfy it, producing runs of consecutive
`session_commit` denials, none of which touched a file the blocked PR's diff touched.

A second-order effect made it worse: each `session_update` writes a
`Merge remote-tracking branch 'origin/main' into task/mt-XXXX` commit that lands on main with
the PR, inflating every other agent's ahead-count. Complying with the guard generated the load
the guard measured.

**What did NOT change.** GitHub's `requiresStrictStatusChecks` ("Require branches to be up to
date before merging") is enabled on `main` and stays enabled. This guard is an
_additional_, strictly earlier copy of that requirement, applied on every commit rather than
once per merge. Only the copy narrows; the merge-time guarantee is untouched.

**Fail-closed.** `computeDiffOverlap`'s probes return `string[] | null`, and `null` (a non-zero
`git` exit) is NOT "no overlap" — it forces `overlaps: true` with `undetermined` naming the
failed probe, and the block message says so. An empty array is distinct: it means the probe ran
and found nothing. Conflating the two would make every no-op diff fail closed; conflating them
the other way would let a broken probe read as a pass. Budget exhaustion likewise falls back to
the ahead-count block rather than allowing.

**The branch side has three parts.**

- **Pushed:** `computeDiffOverlap` intersects `mainRef...branchRef`, the branch's own diff, with
  `branchRef...mainRef`, main's new changes.
- **Working tree:** at `session_commit` time the edit about to be committed is in no committed range
  yet. It is read from `git status --porcelain -z -uall`, by column, so a first line that begins
  with a space keeps its name whole. A new file in a new folder is listed by itself.
- **Committed, not pushed:** `addPushOverlap` asks `findFilesSharedWithMain`, the function
  `session_commit` asks before it pushes. It counts a file that the push sends, that is the
  branch's own work, and that `origin/main` changed without HEAD containing that change. The hook
  runs it from source (`packages/domain/src/git/push-overlap.ts`), so there is one rule. Its git
  commands go through the hook helper, with an argument array and no shell.

A rename counts under the old and the new name in all three, and on main's side.

A probe that fails or runs out of time in any of the three holds the call back, subject to the
automatic merge (see "Effect on the auto-merge"). In the shared function only git's own "there is
none" (exit 1, nothing on stderr) is an answer; every other failure fails the comparison.

**Not checked:**

- A branch with no `origin/<branch>` yet is allowed without a comparison, and no marker is written,
  so `session_commit` does not compare either.
- A plain `git commit` or `git push`: the hook runs on the three Minsky tools only. In an agent's
  shell another guard (`block-git-gh-cli`) refuses them. In a terminal nothing compares.
- `session_commit` compares again only when main has moved since the marker. A call that this hook
  allows is not checked a second time against the commits main already had.

### Publishing review fixes with an integrated base

A workspace update with `noPush` can integrate main locally and leave pending review fixes.
Review the staged, unstaged and new files together. When every change belongs to this commit,
use the ordinary `session_commit` with the workspace ID, a message and `all: true`. This stages
all files, including new files and deletions. The hook never starts a merge over pending edits.

For this case the hook requires all of the following before accepting an earlier integration.

- The named workspace passed the fetch and both overlap checks. A real shared path was found.
- The local branch, the default branch and the remote destination are unambiguous.
  The fetch and push URLs agree. The remote advertises the same two tips as the tracking refs.
- Both tips are ancestors of the checked-out commit. A new upstream change requires a fresh
  integration before this path can be used, even when that change seems unrelated.
- The two snapshots agree on paths, staging state, staged object IDs and modes, and the bytes
  and modes of pending regular files, including new files. The hook compares contents in memory.
  It refuses links, unreadable files, conflicts and changes on both sides of the index.
- The hook records and reads back the exact base. It marks the push check as required and
  retains the base in the existing `.git/.minsky-freshness-refused` file until comparison succeeds.
  For an integration this file records a required check before the first push. An existing entry
  for a different base stops this path. The check survives cleanup of the per-call marker.

The snapshots cover the proof interval. They do not lock the directory. Keep other writers
out of the workspace until the commit returns and verify the resulting revision.

The hook keeps the earlier refusal for partial, amended and empty commits on this path and for
PR creation and metadata changes. If verification fails, keep the edits local and investigate
the named condition. A separate push would publish the merge without those fixes.

The commit tool still runs its usual checks. A later overlapping change on main can leave a
commit local without publishing it. The existing limits described under “When main moves during
the commit” still apply. Check the push receipt and compare the remote head with the corrected
commit. Reconcile an unconfirmed result before attempting another operation.

### Finding the first reason after a shortened refusal

Keep the edits local. The first line of a refused `session_commit` includes a short code
before any commit subjects or paths. An agent that loses the answer can still check the
existing [decision log](../evaluation-loop-fire-log.md#schema) without calling the guard again.

Use `parseFireLogEntries` from `.minsky/hooks/fire-log.ts` on a bounded set of complete
log lines from the client that saw the refusal. Match the conversation, time,
`check-branch-fresh`, `PreToolUse`, `mcp__minsky__session_commit` and `deny`. Read
`freshnessReason` only when one event matches. A missing record, absent field, `unknown`
or multiple candidates leaves the specific condition unresolved. A later checkout or a
host budget warning cannot recover it.

The code identifies the first obstacle the guard could establish.

- `working-tree-failed` means the initial status probe failed. This check uses Git's exit
  code. It does not establish why Git failed. A successful comparison can still find an
  overlap even if the separate outgoing file comparison fails (`push-check-failed`).
- A skipped history check (`history-skipped`), an inconclusive read (`history-unknown`)
  and a checked upstream tip absent from local history (`main-not-integrated`) require
  different investigations. An early ancestry check that exits one with diagnostic output
  leaves the answer unknown. Only a clean negative establishes a missing upstream tip.
- `deadline-reached` includes the deadline expiring while reading pending bytes in either
  snapshot. An unrelated read failure remains a read failure even if time later runs out.
- The integration proof also requires empty standard error. A code ending in `-warning`
  means Git exited zero with diagnostic output. `status-warning` and `index-warning`
  identify the initial snapshot. `advertisement-warning` identifies the remote listing.
  `main-ancestry-warning` and `topic-ancestry-warning` identify the two history reads.
  `recheck-warning` identifies the repeated snapshot. No warning text enters this field.
- `tip-not-integrated` requires an ancestry check that exited one without diagnostic output.
  `marker-failed` means the required push comparison could not be retained and read back.

A recorded `decided` outcome alone cannot distinguish these cases. Keep the existing
marker files intact. No code grants permission to repeat a refused step.

The isolated comparison uses a file-only origin and the same published tips for one local
merge and two successive local merges. On the original revision `2260e14cf` both complete
histories passed and retained the required comparison. A checkout missing the second update
was refused. That control established the gap in the old log. It cannot identify the reason
for an earlier refusal on another checkout.

### When the published branch is behind

When `origin/main` is ahead of `origin/<branch>` there are two situations, and the block message
distinguishes them:

| State                                  | What happened            | Remedy                                                                 |
| -------------------------------------- | ------------------------ | ---------------------------------------------------------------------- |
| (a) local branch already contains main | the integration is local | Verify an all-files commit as above, or publish a clean reviewed merge |
| (b) local branch does not contain main | main genuinely advanced  | `session_update`                                                       |

`session_update` publishes (a) too: when it finds nothing to merge and the branch holds commits
that `origin/<branch>` lacks, it pushes them and says so in `remoteState`. With `noPush`, with
`dryRun`, or when the branch still lacks commits of the base branch, it only says that the branch
is ahead, and why. The clean-tree auto-merge CREATES state (a),
because it merges local-only.

An update, whether or not it merged, pushes only when both of these hold:

- **The remote has the branch.** It asks the remote, so a tracking ref left over from a deleted
  branch does not count. It never creates a remote branch: `session_commit`, `session_pr_create` and
  `git_push` do. This covers a branch that was never pushed as well as one that was deleted.
- **The branch adds something to the base branch.** A branch with no commit that the base lacks, or
  whose files are all as the base has them (as after a squash merge), is left as it is.

Otherwise, or when either question gets no answer, `remoteState` says what was found. Where the
remote branch does not exist or could not be read, it says to check the pull request before a push.
A workspace
whose pull request is recorded as merged is refused before any of this: an update of it fails.

`git_status` against a session workspace does not tell the two states apart.
`localBranchContainsMain` runs `git merge-base --is-ancestor <mainRef> HEAD` and the message names
the right remedy. Exit 0 is yes, exit 1 is no, and any **other** exit is a real failure returning
`null` — rendering the generic guidance rather than confidently asserting the wrong remedy.

### Effect on the auto-merge

The clean-tree auto-merge runs only when the guard has **positive overlap knowledge** —
`shouldAttemptAutoMerge` requires `overlap.overlaps === true`, which covers a real file overlap and
the `undetermined` probe (a clean merge resolves either). It deliberately does **not** run on the
budget-exhausted deny, where `overlap` is `undefined`: auto-merge WRITES to the branch, and
mutating a branch about which nothing was established is precisely what "narrowed scope" excludes.
That predicate is an exported function rather than an entrypoint conditional so it is testable —
"when do we mutate the branch?" should not live only in unreachable `import.meta.main` code.
Disjoint-file staleness no longer blocks at all, which is strictly better than resolving it by
mutating the branch. What remains is a narrower slot: the files overlap, but
git merges them cleanly, so absorb main and proceed. The protective property is unchanged — a
conflicting merge is aborted and the call denied.
