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
    coverage: "partial: the hook refuses an Edit or Write call that names a file by an absolute path inside the main checkout, and a Codex patch that names one by an absolute path or by a path relative to the call's working folder, unless that file holds git conflict markers; it refuses such an edit also when a person asked for it, which the sentence allows, and it has no override; it does not see a NotebookEdit call, for which it is registered but which names its file in `notebook_path` while the hook reads only `file_path`, an edit made by a shell command, an Edit or Write call that names its file by a relative path, a relative path in a Codex patch whose call carries no working folder, an edit outside both the main checkout and the workspaces folder, or whether the workspace that is edited belongs to the task at hand."
---

# Edit only in the workspace

This file points; it does not hold the rule. The sentence an agent reads is in the rule file named in the header.

**Intent:** A change made in the main checkout has no task, no branch and no pull request behind it, and it can be lost or mixed into somebody else's work. The behavior matters each time an agent is about to write a file.

**What a reviewer looks for:** Every file the agent changed lies in the workspace of its task. A change in the main checkout came with a stated instruction to make it there.

**How it is enforced:** One hook, named under `checks`, refuses the edit before it happens. It is narrower than the sentence in one way and stricter in another: the `coverage` line says how. Whether the hook is registered for a client is computed by `minsky behaviors status` and is not written here.

**How we know:** The test file named under `tests` tests the hook. Nothing was measured: no run is recorded here that shows how often agents follow the guidance, or how often the hook refuses.

**Failure modes:** A file in the main checkout changed with an edit tool; the same change made through the shell, which the hook does not see; a change in the workspace of another task.
