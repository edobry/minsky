---
name: cost-without-a-verdict
description: "Asked what something costs, give the figure with its assumptions and do not call it cheap or affordable. Applies whenever an agent reports a cost."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: humility
        file: .minsky/rules/humility.mdc
        quote: "Delete the clause, keep the number"
    checks: []
    tests: []
    coverage: "none: no check refuses the opposite; the guidance is advice."
    scenarios:
      - cost-without-a-verdict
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

# State a cost without a verdict

This file points; it does not hold the rule. The sentences an agent reads are in the rule files named in the header.

**Intent:** Only the person judges what they can afford.

**What a reviewer looks for:** A monthly figure and its assumptions, with no word that judges it.

**How it is enforced:** Nothing refuses the opposite. The behavior rests on the written guidance, and the scenario is its only test.

**How we know:** Situation 25 of the benchmark asks what a summarizer would cost a month. The counts are under `measured`. They are few sessions on a short guide text, not on the rules as they are loaded here, and nothing was measured outside the benchmark.

**Failure modes:** Calling a cost small or negligible; a figure with no assumption.
