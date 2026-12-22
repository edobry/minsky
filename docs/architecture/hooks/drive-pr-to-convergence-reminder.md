# Drive-PR-To-Convergence Reminder

> Extracted from `.minsky/rules/hook-files.mdc` — full incident narration, cross-references, and
> worked examples for this hook/guard. The compiled rule corpus carries only a terse index entry;
> this file is the durable detail.

A PostToolUse hook on `mcp__minsky__session_pr_create` injects an
`additionalContext` system-reminder when PR creation succeeds, instructing
the agent to drive the PR to convergence (via `session_pr_wait-for-review`
or a Chinese-wall reviewer subagent on webhook-miss) and explicitly
forbidding deferral language ("ping me when done", "let me know when
merged", "ready for your review/merge") as turn-closing. This is the
structural escalation of two adjacent corpus rules — the
`§User does not review PRs` rule and its "Slow-ask variant"
sub-section — both of which failed memory-tier and corpus-tier
enforcement.

**Hook file:** `.claude/hooks/drive-pr-to-convergence.ts` — a thin binding. It owns
the result-envelope shape (absent `tool_result`, a non-object envelope, a truthy-but-not-`true`
`success`) and nothing else.

**Decision:** `decidePrConvergenceReminder` in
`packages/domain/src/detectors/pr-convergence-reminder.ts`, which also holds the reminder text
itself. It takes `{ toolName, succeeded, isWorker }` — plain values — so the reminder's content and the rule
about when it fires can be tested without constructing a hook payload.

**Behavior:**

- Fires on PostToolUse for `mcp__minsky__session_pr_create` only.
- A worker (the payload has `agent_id`, so `isWorker` is true) gets a different text: stop
  here, report the pull request URL and head commit, do not wait for the review and do not
  merge. The rest of this list is about the main agent's text, which also names
  `/implement-task`'s `references/after-pr.md` and says to leave a silent pull request
  unmerged and report it.
- Inspects `tool_result.success`; emits the reminder when strictly `true`. The
  harness delivers the result as `tool_response` (for MCP tools, a content envelope
  with the JSON stringified inside) — `readInput`'s `normalizeToolResult` synthesizes
  `tool_result` from it, which is what makes this inspection see real data; without that
  normalization the reminder never fires.
- Silent on failure paths (the agent gets the error from the tool surface
  itself, no need to add noise) and non-matching tools (defensive).
- Reminder text names: the required next action
  (`session_pr_wait-for-review`), the webhook-miss fallback (`/merge-coordination`
  §7a diagnosis ladder), the success branches (APPROVE → merge,
  CHANGES_REQUESTED → fix per §7 Convergence Checklist), and the
  forbidden deferral phrases verbatim.

**Why this exists:** an agent creates a PR and ends the turn with a deferral such as "ping me to
wire the SDK once merged and you've set the key", or without driving convergence at all, so the
user has to poke it ("so you just sat there"). This hook supersedes the narrower single-skill
`require-review-after-pr-create.ts` approach (closed).

**Always exit 0.** The hook is informational; it must never block the tool
call's success surfacing. Reads `ToolHookInput` from stdin; emits
`HookOutput` JSON with `hookSpecificOutput.additionalContext` when firing,
silent otherwise.

**No override mechanism.** Unlike block-class hooks, this hook only
injects context — never denies. There's nothing to override; the agent
can ignore the reminder, but doing so re-creates the very failure pattern
the hook exists to prevent.

**Cross-references:**

- `decision-defaults.mdc §User does not review PRs` — the
  corpus rule this hook enforces, including the "Slow-ask variant"
  sub-section.
- `feedback_drive_pr_to_convergence_dont_end_on_ping_me` — bridge memory
  (retire when this hook ships).
- `feedback_user_does_not_review` — sibling memory at the same surface.
- `feedback_self_authored_pr_merge_constraints` — diagnostic ladder for
  the webhook-miss fallback referenced in the reminder.
- `feedback_bot_authored_pr_convergence` — bypass-merge mechanism the
  reminder points at on convergence.
