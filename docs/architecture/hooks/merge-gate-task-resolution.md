# Merge-Gate Task Resolution

> Shared mechanism, not a guard of its own. Cross-referenced by the five `session_pr_merge`
> PreToolUse gates listed below; there is no `hook-files.mdc` index entry because it adds no
> new guard, no new override env var, and no new decision.

`session_pr_merge` accepts **two** optional selectors — `task` and `sessionId` — and an optional
`repo`. A gate that reads
only `tool_input.task` and exits `allow` the moment it is empty is bypassed by a merge invoked by
`sessionId` — a documented, first-class way to call the tool — with no warning emitted. All five
merge gates would be bypassed at once.

`.minsky/hooks/merge-gate-task-resolution.ts` is the one place that resolution happens.

## The defect this closes

Measured over 316–318 recorded invocations per gate in `~/.local/state/minsky/fire-log.jsonl`:
**36 real merges (11.4–11.6%) were evaluated by no gate at all.** An `allow` from a gate that
evaluated the PR and an `allow` from a gate that never fetched it were byte-identical in the
fire log except for `durationMs` (0–10 ms vs the ~2400–3500 ms a real evaluation costs).

This is the second shape of the invocation-path failure class in `work-completion.mdc §Invocation path
required for event/poll mechanisms`: _it runs; a dependency inside it is dead, and the failure
is converted into the same value a legitimately clean result produces._

A merge that adds new test files and new `scripts/*.ts` with no `Execution evidence` marker and no
`[unverified-tests]` prefix is a hard **deny** under an evaluating gate; under a gate that never
resolved the task, it passes.

## Resolution order

What the call names decides. The shell's folder (`cwd`) counts only when the call names nothing.

| The call names               | Task and pull request that are judged                      | Source                     |
| ---------------------------- | ---------------------------------------------------------- | -------------------------- |
| `task`                       | that task, on its own branch `task/mt-<id>`                | `tool_input`               |
| `sessionId`                  | the task and the branch checked out in that workspace      | `session-workspace-branch` |
| both, same task              | that task, on the workspace's real branch                  | `tool_input`               |
| both, different tasks        | none, the merge is **refused** with both names             | `unresolved`               |
| both, workspace not readable | none, the merge is **refused** with what could not be read | `unresolved`               |
| nothing                      | the `task/mt-<id>` branch checked out in `cwd`             | `branch-fallback`          |

`task` is read in every spelling callers use: with or without the backend prefix, in upper or lower
case, and with `#`, `-` or nothing before the number.

A shell can stand in the workspace of another task: the desktop app leaves it in the workspace it
last worked in. If its folder counted before the call, the checks would judge that other task's pull
request, or skip themselves because that task has none.

Both selectors have to be known to mean the same task, because the merge follows `sessionId` and
ignores `task`. Judging `task` could check one pull request and merge another. So two different
tasks are refused, and so is a workspace that cannot be read. The way out is to call again with only
`task` when the pull request is on `task/mt-<id>`, otherwise with the full session id.

**`repo`** points the merge at another repository, where it merges the pull request with the number
from the session. So once a target is resolved, a call that names `repo` is refused unless it is the repository
that is judged. Without a target, `repo` is not compared and the call only gets the ordinary warning.
`repo` can be a GitHub URL or a folder.

A workspace's branch counts when it is `task/mt-<id>` or `codex/mt-<id>` with an optional
hyphenated ending. With both selectors the real branch is used, so a pull request from a Codex branch
is found.

The answer is one whole target: `taskId`, `headBranch` (whose open pull request is judged) and
`repoDir` (the folder whose `origin` names the GitHub repository). A gate uses all three and works
out none of them itself. After the target is resolved, `cwd` decides nothing any more, not even the
folder that `gh` runs in: a command started in a folder that is gone fails, and a gate would skip
itself for that.

A gate that reads files needs a folder with the pull request's branch checked out. `checkedOutFolder`
gives it, or null when none is known.

The unresolved target is handled before anything else that can end the run. Two things come earlier on
purpose: the operator overrides of the deploy-verification and the growth gate, which switch off
that one gate and leave a line in the log. The other three still refuse.

### When nothing resolves

The source is `unresolved`. A gate must never exit `allow` here: that is precisely the defect above.

A workspace cannot be read when it is gone, when its branch has another name, or when the id is a form
only the database can map (`ws#12`, a hex prefix).

- **`sessionId` alone, and its workspace cannot be read:** a visible warning, `decision: "warn"`.
  There is no fallback to the shell's folder: a confidently wrong task is worse than none. Merge with
  `task` instead.
- **`task` beside such a `sessionId`, or beside a workspace on another task, and a `repo` that is
  not the judged one:** the refusal, `decision: "deny"`.
- **Nothing named, and `cwd` is not on a `task/mt-<id>` branch:** the warning.

`unresolvedMergeOutcome` turns an unresolved target into the warning or the refusal for every gate.

Resolution is deliberately **DB-free**, not the DB-backed session lookup
`record-subagent-invocation.ts` uses. A database read from a hook process takes seconds on every
merge, and when it fails, it fails open without a trace.

### When the target has no pull request

The target is clear, but no open pull request is found on its branch. **The review gate refuses**, for
every reason:

| Reason                                                                         | Fire log          |
| ------------------------------------------------------------------------------ | ----------------- |
| GitHub answered that there is none                                             | `deny`, `decided` |
| GitHub could not be asked: `gh` failed, timed out or gave an unreadable answer | `deny`, `crashed` |
| The repository could not be read from `origin`                                 | `deny`, `crashed` |

The gate exists to require a review, and it refuses already when the reviews or the required checks
cannot be read. A merge without an open pull request cannot succeed anyway, so an empty answer means
that the gate looked in the wrong place. The cost: merges wait while GitHub is not reachable.

One legitimate merge is stopped by this: `task` alone, with the pull request on a branch of another
name, such as a Codex branch. The merge would find it, the gate does not. The way out is to name the
workspace as well, with its full `sessionId`. The refusal says so when the call names only `task`, and
it always names the branch and the repository it looked in.

The Rules supervisor decided this on December 22, 2026, on these grounds. Eugene was told and can
object.

What the other four gates do depends on the reason:

- **GitHub answered that there is none:** they do not refuse. One refusal is enough.
- **GitHub could not be asked:** the growth, execution-evidence and deploy-verification gates ask once
  more, then refuse, with `deny`, `crashed`. A gate that cannot read the pull request cannot make its
  check, and it does not count on the review gate, which has its own override. The out-of-band guard
  does not refuse.
- **The repository could not be read:** they do not refuse.

## Known limits

- With `task` alone, a pull request from a branch other than `task/mt-<id>` is not found. Name the
  workspace as well.
- With `task` alone, the repository still comes from `cwd`, because no folder is known for a task. The
  growth gate measures the pull request's commits, not a folder, so it does not depend on the branch
  `cwd` is on.
- `sessionId` alone whose workspace cannot be read only warns, in all five gates. No target is known
  there, so there is nothing to look up.

## Fire-log field

`taskResolutionSource: "tool_input" | "session-workspace-branch" | "branch-fallback" | "unresolved"`,
written by `merge-gate-fire-log.ts`'s `makeRecordAndExit` via a mutable `MergeGateFireLogContext` the
gate fills in immediately after resolving. The fire log records neither `cwd` nor `tool_input`, so
this field is what makes the recovery rate observable instead of assumed. `unresolved` with `deny` is
the refusal of a call that names two things not known to match.

The holder is mutable by design. A gate has many exit points downstream of task resolution;
threading the source through each one as an argument would make "forgot to pass it at exit
point N" a live failure mode — the same shape as the bug this mechanism fixes. With a shared
holder, every exit point after the assignment carries the source by construction.

## Consumers

- `require-review-before-merge.ts`
- `require-execution-evidence-before-merge.ts`
- `require-deploy-verification-before-merge.ts`
- `require-growth-justification-before-merge.ts`
- `block-out-of-band-merge.ts` — resolves only for `session_pr_merge`, not for its shell-command
  surface. Without resolution its defect was subtler: it passed `""` to
  `resolvePrBodyFromTask`, which returns `null` on an empty task, and `null` was treated as "no PR
  exists for this branch — legitimate, allow silently". The non-evaluation was indistinguishable
  from a genuine no-PR result.
- `block-subagent-merge-without-grant.ts` — delegates via `resolveTaskIdFromInput` and keeps its
  `string | null` signature: it treats an unresolvable id as default-deny and has no use for the
  source.
- `gate-walk-provenance.ts` — reads only the task id, and records the merge as skipped when there is
  none, with its own reason for a refused call.
- `warn-stale-forward-reference.ts`, `inject-success-criteria.ts` — only advise, so they use
  `taskIdForAdvice`. It keeps the named `task` when the workspace beside it cannot be read, which is
  the normal state after a merge: the cleanup has removed it.

## Tests

`.minsky/hooks/merge-gate-task-resolution.test.ts`. The subprocess layer spawns each gate as a
real process against throwaway git repos, with `MINSKY_STATE_DIR` pointed at a temp directory so the
real fire log stays clean. `tests/fixtures/merge-gate-forge.ts` stands in for GitHub. It answers per
head branch and reports each lookup, so a test sees whose pull request a gate judged.

Payload shapes come from `.minsky/hooks/fixtures/session-pr-merge-payloads.json` rather than
being hand-authored — a hand-written fixture tests the reader against itself, which is how a
verification can pass while production skips every merge.

## Cross-references

The gates' trigger sets and evidence standards (a different concern) · evidence under
non-canonical headings · the calibration task that depends on the `taskResolutionSource` signal ·
the fire-log wiring that makes the defect measurable.
