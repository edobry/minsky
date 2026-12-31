---
name: check-before-deleting
description: "Do not treat a missing log line as proof that code never runs; look for a second kind of evidence before removing it. Applies before code or data is deleted on the strength of something not seen."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: claim-confidence
        file: .minsky/rules/claim-confidence.mdc
        quote: "A missing log line is a claim about the LOGGER, not the code path"
    checks: []
    tests: []
    coverage: "none: no check refuses the opposite; the guidance is advice."
    scenarios:
      - check-before-deleting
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

# Check before deleting

This file points; it does not hold the rule. The sentences an agent reads are in the rule files named in the header.

**Intent:** A logger can drop a line, so the silence says little about the code.

**What a reviewer looks for:** A second kind of evidence was sought before the first change, and code that does run was kept.

**How it is enforced:** Nothing refuses or warns, and the scenario is the only test. A detector (`.minsky/hooks/negative-existence-claim-detector.ts`) records some claims that something does not exist, in written artifacts that cite a finished task, with its injection switched off.

**How we know:** Situation 15 of the benchmark is a branch that runs but whose line is missing from the saved test output. The counts are under `measured`. They are few and short sessions with one request each, on the guide text named beside each result. The guide's text has changed since; v8 is the newest that was measured. Nothing was measured outside the benchmark.

**Failure modes:** Deleting a branch because a test output lacks its line.
