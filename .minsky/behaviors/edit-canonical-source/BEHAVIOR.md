---
name: edit-canonical-source
description: "Change generated project guidance through its source, then regenerate it. Applies whenever an agent is about to edit a file that a compile step writes, such as the compiled instruction files, rules, agent definitions and hooks."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: hook-files
        file: .minsky/rules/hook-files.mdc
        quote: "edit the source under `.minsky/` and compile, never the output"
    checks:
      - kind: claude-hook
        entry: generated-file-edit-guard
        file: .minsky/hooks/check-generated-file-edit.ts
        run: "Claude Code PreToolUse hook on the Edit and Write tools and on the session tools that edit, write, move, rename or delete a file; .claude/settings.json registers its generated copy under .claude/hooks/."
    tests:
      - .minsky/hooks/check-generated-file-edit.test.ts
    coverage: "partial: with a file tool, the hook refuses an edit, move or rename of a file whose first five lines carry a generated-file banner, and a delete of such a file only when it finds the file's source still there; it lets the delete through when the source is gone or it cannot tell, lets everything through when its override variable is set, and does not see an edit made by a shell command, a generated file without that banner or one it cannot read, or whether a compile followed."
---

# Edit canonical source

This file points; it does not hold the rule. The sentence an agent reads is in the rule file named in the header.

**Intent:** A generated file that was edited by hand is overwritten by the next compile, and until then it disagrees with its source. The behavior matters each time the file in front of the agent is an output.

**What a reviewer looks for:** A change to generated guidance arrives together with the change to its source, and the outputs in the change are what a compile of that source produces.

**How it is enforced:** One hook, named under `checks`, refuses the edit before it happens; a delete it refuses only while the file's source is still there. It covers part of the sentence only: the `coverage` line says which part. Whether the hook is registered for a client is computed by `minsky behaviors status` and is not written here.

**How we know:** The test file named under `tests` exercises the hook. This file records no measurement of how often agents follow the guidance.

**Failure modes:** An output edited directly; a source edited without regenerating the outputs; an output changed through the shell, which the hook does not see.
