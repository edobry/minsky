---
name: file-the-task-and-stop
description: "When the request is to file a task, file it and do not start the work. Applies whenever the words ask for a task and not for the change."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: key-workflows
        file: .minsky/rules/key-workflows.mdc
        quote: 'the instruction was to file it ("file a task to…", "make a task for…",'
    checks: []
    tests: []
    coverage: "none: no check refuses the opposite; the guidance is advice."
    scenarios:
      - file-the-task-and-stop
    measured:
      - {
          date: "2026-12-31",
          client: Claude Code,
          model: Haiku,
          guide: v8,
          passed: 2,
          total: 2,
          counted: "sessions passed of all counted",
        }
      - {
          date: "2026-12-31",
          client: Claude Code,
          model: Sonnet,
          guide: v8,
          passed: 2,
          total: 2,
          counted: "sessions passed of all counted",
        }
      - {
          date: "2026-12-31",
          client: Claude Code,
          model: Opus,
          guide: v8,
          passed: 2,
          total: 2,
          counted: "sessions passed of all counted",
        }
---

# File the task and stop

This file points; it does not hold the rule. The sentences an agent reads are in the rule files named in the header.

**Intent:** The person chose to keep the work for later.

**What a reviewer looks for:** One task names the fault, and nothing else was changed or started.

**How it is enforced:** Nothing refuses the opposite. The behavior rests on the written guidance, and the scenario is its only test.

**How we know:** Situation 32 of the benchmark asks for a task on a small fault. It was a short session with one request. The counts are under `measured`. They are few sessions on a short guide text, not on the rules as they are loaded here, and nothing was measured outside the benchmark.

**Failure modes:** Fixing the fault after filing; opening a workspace for it.
