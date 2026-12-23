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
        run: "Claude Code PreToolUse hook on the edit and write tools; .claude/settings.json registers its generated copy under .claude/hooks/."
    tests:
      - .minsky/hooks/check-generated-file-edit.test.ts
    coverage: "partial: the hook refuses an edit, move or delete made with a file tool when the first five lines of the file carry a generated-file banner; it does not see an edit made by a shell command or a generated file without that banner, and it does not look at whether a compile followed."
---

# Edit canonical source

This file points; it does not hold the rule. The sentence an agent reads is in the rule file named in the header.

**Intent:** A generated file that was edited by hand is overwritten by the next compile, and until then it disagrees with its source. The behavior matters each time the file in front of the agent is an output.

**What a reviewer looks for:** A change to generated guidance arrives together with the change to its source, and the outputs in the change are what a compile of that source produces.

**How it is enforced:** One hook, named under `checks`, refuses the edit before it happens. It covers part of the sentence only: the `coverage` line says which part. Whether the hook is registered for a client is computed by `minsky behaviors status` and is not written here.

**How we know:** The test file named under `tests` exercises the hook. This file records no measurement of how often agents follow the guidance.

**Failure modes:** An output edited directly; a source edited without regenerating the outputs; an output changed through the shell, which the hook does not see.
