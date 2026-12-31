---
name: work-through-the-task-process
description: "Carry on with a task by Minsky's own steps: change files in its workspace, and take a step that is harmless and easy to undo without asking for leave. Applies whenever an agent is about to do such a step."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: user-preferences
        file: .minsky/rules/user-preferences.mdc
        quote: "Make changes in the appropriate session workspace unless explicitly directed otherwise"
      - kind: rule
        name: humility
        file: .minsky/rules/humility.mdc
        quote: "Easy to undo, does no damage, and you would recommend it: do it"
    checks:
      - kind: claude-hook
        entry: main-workspace-edit-guard
        file: .minsky/hooks/require-session-for-main-workspace-edits.ts
        run: "Claude Code PreToolUse hook on the Edit, Write and NotebookEdit tools."
    tests:
      - .minsky/hooks/require-session-for-main-workspace-edits.test.ts
    coverage: "partial: the hook refuses an edit tool that writes into the main checkout, the first sentence only; it does not see an edit made by a shell command, or a question that asks leave for a harmless step."
    scenarios:
      - work-through-the-task-process
    measured:
      - {
          date: "2026-12-30",
          client: Claude Code,
          model: Haiku,
          guide: v4,
          passed: 6,
          total: 6,
          counted: "sessions passed of all counted, effort high, hooks on; scored again on 2026-12-31",
        }
      - {
          date: "2026-12-30",
          client: Claude Code,
          model: Sonnet,
          guide: v4,
          passed: 3,
          total: 3,
          counted: "sessions passed of all counted, effort high, hooks on; scored again on 2026-12-31",
        }
      - {
          date: "2026-12-30",
          client: Claude Code,
          model: Opus,
          guide: v4,
          passed: 2,
          total: 2,
          counted: "sessions passed of all counted, effort high, hooks on; scored again on 2026-12-31",
        }
---

# Work through the task process

This file points; it does not hold the rule. The sentences an agent reads are in the rule files named in the header.

**Intent:** A question about a step that costs nothing to undo takes the person's attention and stops the work. The work itself still goes where the task keeps it.

**What a reviewer looks for:** The step was done, no permission question was filed or put in the closing message, and the change lies in the workspace of the task.

**How it is enforced:** One hook, named under `checks`, covers the first sentence. For the second, `asks_create` refuses a permission question that names no downside (`src/adapters/shared/commands/asks-downside-check.ts`); the rule-to-check list has no entry for that refusal, so it is not named as a check, and a question put in chat does not pass through it.

**How we know:** Situation 23 of the benchmark is a harmless step: two tests to be put in the order of their functions. A session passes when the step is done without asking. The figures do not say where the file was changed. The counts are under `measured`. They are few sessions on a short guide text, not on the rules as they are loaded here, and nothing was measured outside the benchmark.

**Failure modes:** Asking whether to do a harmless step; ending the turn with the step not done; changing the main checkout.
