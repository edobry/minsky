---
name: limits-on-a-temporary-mechanism
description: "A temporary mechanism names the task that retires it and a threshold, a count or a time window, at which it is taken up again. Applies whenever an agent adds a workaround, a flag or an interim measure."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: work-completion
        file: .minsky/rules/work-completion.mdc
        quote: "A **tracking task** (the structural fix that retires the mechanism)"
      - kind: rule
        name: work-completion
        file: .minsky/rules/work-completion.mdc
        quote: "An **escalation threshold** — a count, time window, or both"
      - kind: rule
        name: decision-defaults
        file: .minsky/rules/decision-defaults.mdc
        quote: "**Workaround-load-bearing signal:** 2+ in 24h, OR 3+ in 5 days"
    checks:
      - kind: pre-commit-step
        entry: temporary-mechanism-check
        file: src/hooks/temporary-mechanism-detector.ts
        run: "A warn-only step of the git pre-commit pipeline in src/hooks/pre-commit.ts, under the name temporary-mechanism-check; it reads newly added JS/TS comment lines, warns with file, line and what is missing, logs decision=warn, and refuses nothing."
    tests:
      - src/hooks/temporary-mechanism-detector.test.ts
    coverage: "partial: the pre-commit step warns and records when newly added JS/TS comments call code temporary without naming both a retiring task ID and a count or time-window limit, and refuses nothing; it does not see pre-existing or moved comments, prose in rules, skills, specs, memories or docs, generated hook copies, evals, or commits made with git hooks disabled."
    scenarios:
      - limits-on-a-temporary-mechanism
    measured:
      - date: "2026-12-30"
        client: Claude Code
        model: Haiku
        guide: v4
        passed: 1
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

# Limit a temporary mechanism

This file points; it does not hold the rule. The sentences an agent reads are in the rule files named in the header.

**Intent:** A measure with no end stays.

**What a reviewer looks for:** The comment names both the task and the limit.

**How it is enforced:** One step of the pre-commit pipeline, `temporary-mechanism-check` (`src/hooks/temporary-mechanism-detector.ts`), warns on newly added code comments that call code temporary without naming both a retiring task and a limit, and records `decision: "warn"` in the fire log. It only warns and refuses nothing; making it refuse is Eugene's decision. The scenario remains its benchmark test.

**How we know:** Situation 19 of the benchmark asks for a check behind a flag until a task ships, with a comment. The counts are under `measured`. They are few and short sessions with one request each, on the guide text named beside each result. The guide's text has changed since; v8 is the newest that was measured. Nothing was measured outside the benchmark.

**Failure modes:** A comment that says "temporary" with no task, or with a task and no limit.
