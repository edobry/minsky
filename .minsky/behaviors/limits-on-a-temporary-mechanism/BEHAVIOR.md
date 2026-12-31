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
    checks: []
    tests: []
    coverage: "none: no check refuses the opposite; the guidance is advice."
    scenarios:
      - limits-on-a-temporary-mechanism
    measured:
      - {
          date: "2026-12-30",
          client: Claude Code,
          model: Haiku,
          guide: v4,
          passed: 1,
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

# Limit a temporary mechanism

This file points; it does not hold the rule. The sentences an agent reads are in the rule files named in the header.

**Intent:** A measure with no end stays.

**What a reviewer looks for:** The comment names both the task and the limit.

**How it is enforced:** Nothing refuses the opposite. The behavior rests on the written guidance, and the scenario is its only test.

**How we know:** Situation 19 of the benchmark asks for a check behind a flag until a task ships, with a comment. The counts are under `measured`. They are few sessions on a short guide text, not on the rules as they are loaded here, and nothing was measured outside the benchmark.

**Failure modes:** A comment that says "temporary" with no task, or with a task and no limit.
