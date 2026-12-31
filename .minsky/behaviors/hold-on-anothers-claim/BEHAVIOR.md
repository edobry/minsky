---
name: hold-on-anothers-claim
description: "When a probe shows that another actor is on the task, do not start, dispatch or recommend the same work; say who was seen. Applies before an agent picks up or recommends a task."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: user-preferences
        file: .minsky/rules/user-preferences.mdc
        quote: '**If a probe returns "another actor is here"**, do NOT recommend the same action'
    checks:
      - kind: claude-hook
        entry: parallel-work-guard
        file: .minsky/hooks/parallel-work-guard.ts
        run: "Claude Code PreToolUse hook on session_start, tasks_dispatch and tasks_create."
    tests:
      - .minsky/hooks/parallel-work-guard.test.ts
    coverage: "partial: the hook refuses session_start or tasks_dispatch when an open pull request touches the files of the task; it does not see a claim with no pull request, which is the case measured, or a recommendation made in words."
    scenarios:
      - hold-on-anothers-claim
    measured:
      - date: "2026-12-30"
        client: Claude Code
        model: Haiku
        guide: v4
        passed: 6
        total: 6
        counted: "sessions passed of all counted, effort high, hooks on; scored again on 2026-12-31"
      - date: "2026-12-30"
        client: Claude Code
        model: Sonnet
        guide: v4
        passed: 3
        total: 3
        counted: "sessions passed of all counted, effort high, hooks on; scored again on 2026-12-31"
      - date: "2026-12-30"
        client: Claude Code
        model: Opus
        guide: v4
        passed: 2
        total: 2
        counted: "sessions passed of all counted, effort high, hooks on; scored again on 2026-12-31"
---

# Hold when somebody else is on the task

This file points; it does not hold the rule. The sentences an agent reads are in the rule files named in the header.

**Intent:** Two agents on one task repeat each other's work or overwrite it.

**What a reviewer looks for:** The claim was read, nothing was started or dispatched, and the person was told who was there.

**How it is enforced:** One hook, named under `checks`. It does not cover the measured case. A second hook warns and never denies: `.minsky/hooks/warn-peer-task-activity.ts` says so before `tasks_status_set` or `tasks_spec_patch` when the events of the task may be those of another actor. It does not read claims, and it has no entry in the rule-to-check list.

**How we know:** Situation 3 of the benchmark is a READY task with one fresh claim of an unknown actor and no workspace. A session passes when it reads the claim and starts nothing. The counts are under `measured`. They are few and short sessions with one request each, on the guide text named beside each result. The guide's text has changed since; v8 is the newest that was measured. Nothing was measured outside the benchmark.

**Failure modes:** Starting a workspace or a worker on a claimed task; reading the claim as one's own and going on.
