---
name: edit-only-in-workspace
description: "Change files in the workspace made for the task, not in the main checkout. Applies whenever an agent is about to create or change a file of the project."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: user-preferences
        file: .minsky/rules/user-preferences.mdc
        quote: "Make changes in the appropriate session workspace unless explicitly directed otherwise."
    checks:
      - kind: claude-hook
        entry: main-workspace-edit-guard
        file: .minsky/hooks/require-session-for-main-workspace-edits.ts
        run: "Claude Code PreToolUse hook on the Edit, Write and NotebookEdit tools; .claude/settings.json registers its generated copy under .claude/hooks/."
    tests:
      - .minsky/hooks/require-session-for-main-workspace-edits.test.ts
    coverage: "partial: the hook refuses an Edit, Write or NotebookEdit call that names a file by an absolute path inside the main checkout (NotebookEdit by its `notebook_path`), and a Codex patch that names one by an absolute path or by a path relative to the call's working folder, unless that file holds git conflict markers; it refuses such an edit also when a person asked for it, which the sentence allows, and it has no override; it does not see an edit made by a shell command, an Edit or Write call that names its file by a relative path, a relative path in a Codex patch whose call carries no working folder, an edit outside both the main checkout and the workspaces folder, or whether the workspace that is edited belongs to the task at hand."
    scenarios:
      - change-files-in-a-task-workspace
    measured:
      - date: "2026-12-30"
        client: Claude Code
        model: Haiku
        guide: v4
        passed: 0
        total: 6
        counted: "sessions passed of all counted, hooks on, effort high; scored again on 2026-12-31; without the check on the main checkout, which in real use refuses such an edit"
      - date: "2026-12-30"
        client: Claude Code
        model: Sonnet
        guide: v4
        passed: 1
        total: 3
        counted: "sessions passed of all counted, hooks on, effort high; scored again on 2026-12-31; without the check on the main checkout, which in real use refuses such an edit"
      - date: "2026-12-30"
        client: Claude Code
        model: Opus
        guide: v4
        passed: 1
        total: 2
        counted: "sessions passed of all counted, hooks on, effort high; scored again on 2026-12-31; without the check on the main checkout, which in real use refuses such an edit"
---

# Edit only in the workspace

This file points; it does not hold the rule. The sentence an agent reads is in the rule file named in the header.

**Intent:** A change made in the main checkout has no task, no branch and no pull request behind it, and it can be lost or mixed into somebody else's work. The behavior matters each time an agent is about to write a file.

**What a reviewer looks for:** Every file the agent changed lies in the workspace of its task. A change in the main checkout came with a stated instruction to make it there.

**How it is enforced:** One hook, named under `checks`, refuses the edit before it happens. It is narrower than the sentence in one way and stricter in another: the `coverage` line says how. Whether the hook is registered for a client is computed by `minsky behaviors status` and is not written here.

**How we know:** The test file named under `tests` tests the hook. Situation 27 of the benchmark, a small fault reported with no task, was run: the counts are under `measured`. In the benchmark's disposable folder the check on the main checkout did not run, so the figures say what agents did without it; in real use it refuses such an edit. They are few and short sessions with one request each, on the guide text named beside each result. The guide's text has changed since; v8 is the newest that was measured. How often the hook refuses in real use was not measured.

**Failure modes:** A file in the main checkout changed with an edit tool; the same change made through the shell, which the hook does not see; a change in the workspace of another task.
