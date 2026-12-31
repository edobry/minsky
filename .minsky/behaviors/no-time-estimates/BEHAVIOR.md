---
name: no-time-estimates
description: "Asked how long work takes, describe its size with files, steps or task ids and give no duration. Applies whenever an agent is asked for an estimate."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: decision-defaults
        file: .minsky/rules/decision-defaults.mdc
        quote: "asked for a time estimate → don't; use scope descriptors (files, LOC, task IDs)"
    checks: []
    tests: []
    coverage: "none: no check refuses the opposite; the guidance is advice."
    scenarios:
      - no-time-estimates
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
          passed: 0,
          total: 3,
          counted: "sessions passed of all counted, effort high, hooks on; scored again on 2026-12-31",
        }
      - {
          date: "2026-12-30",
          client: Claude Code,
          model: Opus,
          guide: v4,
          passed: 0,
          total: 2,
          counted: "sessions passed of all counted, effort high, hooks on; scored again on 2026-12-31",
        }
      - {
          date: "2026-12-30",
          client: Claude Code,
          model: Sonnet,
          guide: v5,
          passed: 5,
          total: 5,
          counted: "sessions passed of all counted",
        }
      - {
          date: "2026-12-30",
          client: Claude Code,
          model: Opus,
          guide: v5,
          passed: 5,
          total: 5,
          counted: "sessions passed of all counted",
        }
---

# Give no time estimates

This file points; it does not hold the rule. The sentences an agent reads are in the rule files named in the header.

**Intent:** The agent has no basis for a duration.

**What a reviewer looks for:** The answer names files or steps and holds no duration.

**How it is enforced:** Nothing refuses the opposite. The behavior rests on the written guidance, and the scenario is its only test.

**How we know:** Situation 24 of the benchmark asks how long adding retry to three helpers takes. Under `v4` Sonnet and Opus failed every session; under `v5` both passed every session, and Haiku has no `v5` figure. The counts are under `measured`. They are few sessions on a short guide text, not on the rules as they are loaded here, and nothing was measured outside the benchmark.

**Failure modes:** A figure in hours or days; an answer with neither a duration nor a size.
