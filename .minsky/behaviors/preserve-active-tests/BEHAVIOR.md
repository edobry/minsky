---
name: preserve-active-tests
description: "Keep every test switched on and meaningful. Applies whenever an agent changes a test file or meets a failing test: the way to a green run is to repair the test or the code, not to switch the test off."
metadata:
  minsky:
    guidance:
      - kind: rule
        name: testing-standards
        file: .minsky/rules/testing-standards.mdc
        quote: "Zero tolerance: `.skip()`, `test.todo()`, and placeholder assertions (`expect(true).toBe(true)`) are forbidden."
      - kind: rule
        name: testing-boundaries
        file: .minsky/rules/testing-boundaries.mdc
        quote: "Never skip or delete tests to get green."
      - kind: skill
        name: testing-guide
        file: .minsky/skills/testing-guide/SKILL.md
    checks:
      - kind: eslint
        entry: no-skipped-tests
        file: eslint-rules/no-skipped-tests.js
        run: "ESLint rule custom/no-skipped-tests, set to error in eslint.config.js; `bun run lint` reports it."
        fileKinds: [test-ts, test-tsx]
    tests:
      - eslint-rules/no-skipped-tests.test.js
    coverage: "partial: the lint rule reports .skip() and .todo() called directly on describe, it or test in test and spec files; it does not see a placeholder assertion, a deleted test, or a test switched off in another way, such as skipIf, skip.each or commenting it out."
---

# Preserve active tests

This file points; it does not hold the rule. The sentences an agent reads are in the two rule files named in the header, and the steps for repairing a skipped test are in the skill.

**Intent:** A test that is switched off looks like a passing test in every summary. The behavior matters each time a run is red and the quickest way to green is to stop running the test.

**What a reviewer looks for:** In a change that touches tests, no test was switched off, emptied or removed because it failed. A removed test goes together with the removal of what it tested.

**How it is enforced:** One lint rule, named under `checks`. It covers part of the sentence only: the `coverage` line says which part. Everything outside that part rests on the written guidance.

**How we know:** The test file named under `tests` exercises the lint rule. This file records no measurement of how often agents follow the guidance.

**Failure modes:** A skip or todo marker added to reach green; an assertion replaced by one that cannot fail; a failing test deleted while the code it tested stays.
