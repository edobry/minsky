# Enhanced PR Workflow

This document describes the workflow for creating and merging pull requests using Minsky's enhanced PR workflow commands.

## Overview

The enhanced PR workflow offers a streamlined approach to creating and merging pull requests. The workflow includes the following steps:

1. Create a PR summary to review changes (`git summary`)
2. Create a PR/changeset (`session pr create`, `session changeset create`, or `session cs create`)
3. Approve and merge the prepared PR (`session pr approve` or `git merge-pr`)

This workflow is designed to minimize merge conflicts and ensure that merges occur via fast-forward only, resulting in a cleaner, more linear commit history.

## Performance Optimizations

### PR State Caching (Task #275)

The PR workflow includes intelligent caching to optimize performance:

- **PR Branch Existence**: Session records cache PR branch existence status to avoid redundant git operations
- **Cache Validity**: 5-minute staleness threshold balances performance with data freshness
- **Graceful Fallback**: Automatically falls back to git operations when cache is missing or stale
- **Performance Impact**: Eliminates 2-3 git operations per approval (60-70% reduction in race conditions)

**Implementation Details:**

- PR state is stored in the `prState` field of session records
- Cache includes branch name, existence status, and timestamp metadata
- Automatically updated on PR creation and merge operations
- Backward compatible with existing sessions

## Commands

### `git summary`

Generates a formatted PR description based on the changes in your branch.

```bash
minsky git summary [options]
```

**Options:**

- `--repo <path>`: Path to the repository (defaults to current directory)
- `--branch <branch>`: Base branch to compare against (defaults to main/master)
- `--debug`: Enable debug output
- `--session <session>`: Session to create PR for
- `--json`: Output as JSON

**Example:**

```bash
minsky git summary --session my-feature
```

This will generate a formatted PR description with:

- Summary of changes
- List of commits
- List of changed files
- Task ID (if associated with a session)

The command will also automatically update the task status to "IN_REVIEW" if a task is associated with the session.

### `session pr`

Creates a PR/changeset for a session. Multiple command aliases available.

```bash
minsky session pr [session-name] [options]
```

**Options:**

- `--task <taskId>`: Task ID to match (if not providing session name)
- `--title <title>`: PR title (if not provided, will be generated)
- `--body <body>`: PR body (if not provided, will be generated)
- `--base-branch <branch>`: Base branch for PR (defaults to main)
- `--debug`: Enable debug output
- `--no-status-update`: Skip updating task status
- `--skip-conflict-check` skips the trial merge during the update before PR creation.

**Conflict checks during updates**

By default, `minsky session update` and the update inside `minsky session pr create`
stop before the real merge if the conflict prediction cannot run. Pass
`--skip-conflict-check` to either command (or `skipConflictCheck: true` to
`session_update` or `session_pr_create`) to let Git attempt the merge directly.

Git can still report conflicts. The command then stops with a merge in progress
in the workspace. Check `git status`, resolve and commit the affected files or
abort the merge, and check for stashed work before retrying.

`minsky session update --dry-run` still predicts conflicts even when you pass
`--skip-conflict-check`. It never attempts the real merge.

**Example:**

```bash
minsky session pr my-feature --title "Add new feature X"
```

This command:

1. Creates a new branch from the base branch (typically main)
2. Uses the current git branch for naming the PR branch (format: `pr/<branch-name>`)
3. Pushes the PR branch to the remote repository
4. Updates the task status to IN-REVIEW (if associated with a task)

### `git prepare-pr`

Creates a PR branch with a pre-created merge commit that is ready for fast-forward merge.

```bash
minsky git prepare-pr [options]
```

**Options:**

- `--repo <path>`: Path to the repository
- `--base-branch <branch>`: Base branch for PR (defaults to main)
- `--title <title>`: PR title (if not provided, will be generated)
- `--body <body>`: PR body (if not provided, will be generated)
- `--debug`: Enable debug output
- `--session <session>`: Session to create PR for

**Example:**

```bash
minsky git prepare-pr --session my-feature --title "Add new feature X"
```

This command:

1. Creates a new branch from the base branch (typically main)
2. Uses the current git branch for naming the PR branch (format: `pr/<branch-name>`)
3. Pushes the PR branch to the remote repository

The naming convention for PR branches is `pr/<branch-name>`.

### `git merge-pr`

Merges a previously prepared PR branch using fast-forward merge.

```bash
minsky git merge-pr [options]
```

**Options:**

- `--repo <path>`: Path to the repository
- `--pr-branch <branch>`: PR branch to merge (required)
- `--base-branch <branch>`: Base branch to merge into (defaults to main)
- `--session <session>`: Session the PR branch is for

**Example:**

```bash
minsky git merge-pr --pr-branch pr/my-feature
```

This command:

1. Switches to the base branch (main)
2. Merges the PR branch with `--ff-only`
3. Pushes the updated base branch to the remote
4. Deletes the PR branch locally and remotely

### `session pr approve`

A high-level command that combines PR merging with task status updates.

```bash
minsky session pr approve [options]
```

**Options:**

- `<session>`: Name of the session to approve (positional argument)
- `--task <taskId>`: Task ID associated with the session
- `--repo <path>`: Repository path

**Example:**

```bash
minsky session pr approve my-feature
```

This command:

1. Identifies the PR branch for the session
2. Merges it using fast-forward only
3. Updates the task status to "DONE" via the configured task backend
4. Records merge metadata (commit hash, date, author) when applicable

Note: Persistence and any commits are handled by the task backend (e.g., Markdown or GitHub Issues). The session workflow does not perform git commits for task updates.

### When a merge finishes the last step of a goal

On a successful `session_pr_merge`, check the result for two optional fields.
`goalsWithoutSteps` lists the ID and message for each marked goal that this merge
left open without another open task below it. The CLI prints each message.
If the check fails or times out, `goalCheckError` says the result is unknown.
An unavailable check cannot tell you whether the goal has more steps.

Neither field changes merge success or the outcome of task and workspace updates.
See [Standing goals](standing-goals.md) for what counts as an open step.

## Recovering a push after a lost reply

Use `minsky git status --session <workspace> --push-evidence`, or `git_status` with
`pushEvidence: true` and the workspace repository path. Run it on the machine with that
clone. It reads the current branch, local commit, origin and push records without starting
a push. You cannot combine it with `--repair-lock`.

Check the branch and local commit against the attempt first. A handover can move either one.
`activity: running` means another owner still holds the push. Wait for it to finish even if
the commit is visible. `idle` describes the local marker only. `unknown` means ownership
could not be checked. The last attempt must match both the commit and the destination.
An older record without a destination cannot establish a match. Missing evidence does
not establish that a push failed.

A claimed push uses the resolved destination for the duration of the command. Configure
credentials separately from the remote URL. If the remote changes during a push, check
both destinations before retrying. The pre-push hook checks the branch, commit and clean
working tree before and after running tests. Keep that checkout dedicated to the push.
Those checks cannot detect a change that is undone between observations.

| Remote state | What the read established                                                                                                                      |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `matches`    | The branch points to the local commit. Do not push again.                                                                                      |
| `absent`     | Origin returned no such branch.                                                                                                                |
| `different`  | Compare the two commits before deciding whether the branch can advance.                                                                        |
| `unknown`    | The check failed, ownership changed during the probe, or the fetch and push destinations could not be verified as the same single destination. |

Repeat the read after a transition. Resolve unknown ownership or destination before any
write. For an idle, confirmed pending push, check the original caller and any hook failure
before using the normal clean-worktree commit resume. A push result cannot tell you whether
a pull request exists. Check the workspace PR and search the forge by head branch separately
before considering another create request.

## Error Codes

The PR workflow commands use specific exit codes to indicate common failure conditions:

- `2`: Dirty work-tree (uncommitted changes)
- `3`: Remote base branch is outdated
- `4`: Merge conflicts

## Use Cases

### Standard Workflow

1. Create a session and make your changes:

   ```bash
   minsky session start my-feature --task "#123"
   # make your changes
   git add .
   git commit -m "Implement feature X"
   git push
   ```

2. Prepare a PR branch:

   ```bash
   # Create PR for current session:
   minsky session pr create --title "Feature implementation" --type feat
   # Or using changeset terminology:
   minsky session changeset create --title "Feature implementation" --type feat
   ```

3. Review the PR and when ready to merge:
   ```bash
   minsky session pr approve
   ```

### Manual Workflow

If you prefer more control:

1. Generate a PR summary:

   ```bash
   minsky git summary --session my-feature
   ```

2. Manually create a PR branch:

   ```bash
   minsky git prepare-pr --session my-feature --title "Custom PR title"
   ```

3. Manually merge when ready:

   ```bash
   minsky git merge-pr --pr-branch pr/my-feature
   ```

4. Update task status:

   ```bash
   minsky tasks status set "#123" "DONE"
   ```

   If the task has open boxes, the command is refused and lists them. Repeat it with
   `--accounting "rest=delivered: <where>"`; see "Closing by hand: open boxes" in
   `docs/task-kinds.md`.

## Benefits

- **Clean History**: Ensures a linear commit history with meaningful merge commits
- **Reduced Conflicts**: Conflicts are resolved during PR branch preparation, not during merging
- **Consistent Process**: Standardizes the PR workflow across all projects
- **Task Integration**: Automatically updates task status; persistence/commits are performed by the task backend

## Merge method policy

**Always `merge_method=merge`. Never `squash`. Never `rebase`.**

Minsky preserves merge commits for the linear-history-with-meaningful-merge-commits pattern above. Squash-merges erase the PR branch history, invalidate review-evidence links, and collapse multi-commit fix iterations into a single rewritten commit. That loses information about how a change evolved — information the `minsky-reviewer[bot]` calibration work, the session timeline, and post-merge audits all depend on.

### Normal path

`mcp__minsky__session_pr_merge` uses `merge_method=merge` by default. The CLI enforces the policy transparently; you don't have to remember it.

### One merge at a time

Merges into a branch take turns, and each is checked together with the newest commit of that branch
before it lands. [The check before a merge](./merge-check.md) says what a refusal means.

### Reviewer approval on edobry/minsky main

The merge client reads the latest decision by `minsky-reviewer[bot]` before each ordinary
merge attempt. The bot identity, original commit in the bot's first-line marker, and
GitHub's review commit must all match. GitHub can move a review to another commit when
a push preserves the diff. Earlier approvals without a marker require a fresh review.
Check delivery and in-flight work before requesting one. GitHub also receives
that commit as the merge request's `sha` precondition. A concurrent push invalidates the request.
Before each attempt, including a permission retry, the client rereads the destination
repository, base branch, open state and head. A change stops the merge. For protected
targets it then reads the posted review decision as the final API read before the merge.
This catches a withdrawal while the destination read was in flight.

GitHub's [merge endpoint](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request)
can pin the head SHA. It cannot atomically pin the base branch or review decision.
A retarget after the destination read or a withdrawal after the review read can still
race the request. GitHub evaluates the destination's rules for non-exempt callers.
The client checks apply even when the local hook is absent. Existing explicit, audited
exceptions remain separate from ordinary merges and do not change GitHub protection.

The reviewer App publishes `minsky-reviewer/approval` separately from its findings.
GitHub accepts neutral and skipped required checks, so only a verified approval yields
success here. The worker, signed review events and open-PR sweeper read GitHub's posted
reviews. Every open PR targeting main at the same commit must qualify because GitHub
attaches checks to a commit. A dismissal can take time to propagate, especially during
an outage. Always read the review again before merging. The administrator exemption
remains enabled. It grants no additional authority to an agent.

**Rollout.** Verify the [reviewer App](../services/reviewer/README.md#setup-one-time)
already has `checks: write` on this repository. Stop if the grant is missing.
Deploy the reviewer and verify its health commit. Require `SWEEPER_ENABLED=true`
and confirm the running service reports `sweeper.started` with owner `edobry` and
repo `minsky`. Check `SWEEPER_REPO_OWNER` and `SWEEPER_REPO_NAME` if the target differs.
Without a working sweep a missed event could leave a green check indefinitely.

Require a successful post-deployment `sweeper.cycle_end` for this repository.
Check for read and publication errors, then compare App 3470137's approval check
on every open main PR head with the latest decision by bot user 278512143.
Verify a real positive. Stop on missing, ambiguous or contradictory results.
Preview with `bun scripts/set-branch-protection.ts`. The script is read-only.
It rejects `--apply` and `--execute` even after activation, so a concurrent rollback
cannot be undone by a full replacement. Before activation, verify denial and success
with a non-admin caller on isolated temporary branches using only synthetic commits.
Remove the branches after verification. The owner accepted asynchronous reconciliation
for direct GitHub merges. Minsky must still reread the decision immediately before merging.
For a check-only change,
use GitHub's [status check protection endpoint](https://docs.github.com/en/rest/branches/branch-protection#update-status-check-protection)
to add only the approval check with its App ID to the live checks. Preserve strict mode,
existing App bindings and all unrelated protection. Re-read protection, verify
`enforce_admins.enabled` is false and run `bun scripts/set-branch-protection.ts --check`.

**Rollback.** Read current protection again. Remove only that context and App ID pair
from the live checks, preserving concurrent additions. Verify the remaining settings
before rolling back the publisher through a reviewed PR. Recheck service health.

### The default-branch standard

The rules above are this repository's. Every other GitHub repository of a Minsky project gets
its default branch protected too, from one written standard
(`packages/domain/src/doctor/default-branch-standard.ts`). The standard has three parts, by what
the repository is:

| The repository           | Gets                                                                                                       |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| any                      | no force pushes, no deletion of the default branch                                                         |
| uses pull requests       | a required pull request, stale approvals dismissed, and its own checks required with the branch up to date |
| is followed by a cluster | signed commits required, and the rules applied to administrators too                                       |

A repository's own check names are never copied from another repository: a required check that
no job produces blocks every pull request. Administrators stay exempt everywhere else, as here,
unless the repository declares otherwise. More than the standard is never reported.

**Declaring what a repository is.** In the project's `.minsky/config.yaml`:

```yaml
repository:
  defaultBranchProtection:
    pullRequests: true
    requiredChecks: ["build"]
    clusterFollows: false
    # adminsExempt: false
    # notProtectedReason: "why the branch is not at the standard, when that is a decision"
```

A key that is not one of these five (a misspelling such as `clusterFollow`), or
`requiredChecks` without `pullRequests: true`, is reported and the branch is not judged: a
declaration that cannot be understood must not turn into a lower standard.

**Checking.** `minsky config doctor` runs the check "Default Branch Protection" for the project
it is pointed at, with the configured `github.token`. A branch with no rule, or less than the
standard, is an error; with a recorded `notProtectedReason` it is a warning that shows the
reason. A read that failed is a warning, never a pass. So is "no rule" answered to a token that
is not an administrator of the repository: whether GitHub shows such a token every rule was not
verified, so its "no rule" is not believed.

**Previewing and applying.** From a Minsky checkout:

```bash
bun scripts/protect-default-branch.ts OWNER/NAME --pull-requests --require-check build
bun scripts/protect-default-branch.ts OWNER/NAME --pull-requests --require-check build --execute
```

The first line changes nothing. `--execute` writes, reads the rule again and reports what is
live. Other flags: `--cluster`, `--admins-exempt`, `--enforce-admins`, `--json`,
`--token-source <env|gh|config>`. Without a repository it takes the project that holds the
current directory, when its origin is on github.com, and that project's declaration, read from
the top of the checkout (so a subdirectory works). It writes with a token of an administrator of
the repository (by default the one `gh` is signed in with) and never prints it.

| Exit code | Meaning                                                                                                                                                     |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0         | the default branch meets the standard                                                                                                                       |
| 1         | it differs: the output lists what would be set                                                                                                              |
| 2         | could not be determined (no token, the repository was not readable, it has no commit yet, it has rule sets, or the project's declaration could not be used) |
| 3         | GitHub refuses this on the current plan                                                                                                                     |
| 4         | applying failed                                                                                                                                             |
| 64        | wrong arguments, or no repository named outside a GitHub checkout                                                                                           |

Exit 3 is GitHub's own answer for a private repository on a plan without branch rules. It is
not "unprotected" and the command cannot fix it: the choice between a paid plan, a public
repository and leaving it is the owner's. Record the outcome under `notProtectedReason`.

When a rule already exists, `--execute` sends only the parts that differ and leaves the rest of
the rule alone. Two things it does not write, and says so in the preview as well:

- a rule whose pattern is not exactly the default branch's name (`*`, `ma*`). Such a rule
  covers other branches, and changing it would change them. Change it in the repository's branch
  settings, or add a rule for the default branch alone there.
- a required check, when the rule's existing checks are bound to an App the read cannot name.
  Add that check in the repository's branch settings.

With `--json` these are in `left`, and the outcome of the write is in `apply`.

**At creation.** After a GitHub MCP `create_repository` call or a `gh repo create` command
(every one in the command, also when its output is sent elsewhere), the
[`new-repository-branch-protection`](architecture/hooks/new-repository-branch-protection.md) hook
tells the agent this command with the new repository's name.

`scripts/set-branch-protection.ts` is not part of this. It stays the read-only audit of this
repository's own rule, for the reasons given under Rollout above.

Not handled yet: no schedule runs the check across all projects; repository rule sets are seen
but not compared or written; a repository created on the website or by a fork triggers nothing.

### Bypass path (reviewer-bot deadlocks)

A silent reviewer is not waived: the pull request stays open and the chat reports it. The
audited force-bypass path covers the specific blocking reviews handled by that decision. A
local hook grant affects only the hook. None of these exceptions can issue a successful
App check or waive GitHub protection. A non-exempt caller still needs every required
check for direct merges. A direct push has no separate approval path and remains subject
to GitHub's branch rules. Administrator credentials are exempt at GitHub, including
for direct pushes. Do not switch identities to evade a denial.

Only use a direct merge when a separately authorized exception applies and the caller
is eligible at GitHub. Verify the commit and audit record first.

```bash
gh api -X PUT repos/OWNER/REPO/pulls/N/merge \
  -f sha="<verified current PR head>" \
  -f merge_method=merge \
  -f commit_title="<PR title> (#N)"
```

The `merge_method=merge` value is non-negotiable — the `block-git-gh-cli` PreToolUse hook blocks `gh api PUT .../pulls/N/merge` invocations that use any other value, or that omit `merge_method` entirely (ambiguous intent). If the hook rejects your invocation, retry with `-f merge_method=merge`.

The hook exists because three squash-merges landed on main on 2026-04-24 despite the policy being cited in every one of those bypass commit messages — memory lost to muscle memory. Structure enforces what policy alone could not.
