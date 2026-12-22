---
name: testing-guide
description: >-
  Testing guidance: what to test, where to put tests, how to mock; debugging
  failing tests (bun:test, timeouts, mocks); fixing or removing skipped, todo and
  placeholder tests. Use when writing tests, when tests fail or are skipped, or
  when cleaning up the test suite.
user-invocable: true
---

# Testing Guide

Entry point for all testing decisions. Routes to the right approach based on what you're testing.

## Arguments

Optional: what you need to test (e.g., `/testing-guide how to test a new domain service`), a failing test file or error message, or a path to scan for skipped tests. With no argument, apply to the current test failures being discussed; a skipped-test cleanup scans the full test suite.

## Quick decision guide

| Question | Answer |
| --- | --- |
| Where should I put this test? | Co-locate: `packages/domain/src/<module>.test.ts`, `src/adapters/shared/commands/<area>/<command>.test.ts` |
| What should I test? | Domain logic, error handling, integration points — NOT framework internals, CLI output, filesystem |
| Should this need a mock at all? | Not by default. If observing the behavior requires patching a collaborator the code reaches itself (`spyOn` on a module/object import), that's design feedback — extract the decision into a function that returns the observable and inject the collaborator instead. See `testing-standards` §Testable Design before reaching for a mock. |
| How do I mock? | Pass a fake in as a dependency; module mocks are rejected by lint. See `bun-test-patterns`; existing helpers are in `test-infrastructure`. |
| Tests failing? | §Debugging failing tests, below |
| Fixing a bug? | Use `/test-driven-bugfix` skill |
| Skipped tests? | §Skipped and placeholder tests, below |

## Test architecture

Tests are co-located with their modules:

```
packages/domain/src/
├── session/
│   └── <module>.test.ts           # Domain tests
src/adapters/shared/commands/
└── session/
    ├── pr-create-command.ts
    └── pr-create-command.test.ts  # Tests of the command function
```

Complex integration tests go in `tests/` directories when co-location doesn't fit.

## What to test

**Always test:**

- Domain functions with specific inputs and expected outputs
- Error handling and edge cases
- Integration points between modules

**Never test:**

- Framework internals (Commander.js, Winston, etc.)
- Console output formatting
- Interactive terminal interactions
- Filesystem operations directly (use mocks)
- Third-party library internals

## How to mock

Pass a fake in as a dependency. `mock.module()` and `mockModule()` are rejected by lint. The `bun-test-patterns` rule has the example and the other bans; `test-infrastructure` lists the helpers that exist.

## Requirements

1. **Test commands through handlers** — Test CLI behavior through handlers by default. Reserve end-to-end checks for critical behavior that cannot be covered through handlers. Test MCP tools through the methods behind them.
2. **Inject fakes** — pass them in as dependencies, per `bun-test-patterns`; reuse the helpers in `test-infrastructure`
3. **Zero placeholder tests** — no `expect(true).toBe(true)`, no `.skip()`, no commented-out tests
4. **Run tests after every change** — batch verify with lint, type-check, test
5. **Follow Arrange-Act-Assert** pattern

## Debugging failing tests

Fix failures category by category; do not jump between unrelated problems.

### 1. Categorize every failure before fixing any

| Category | Symptoms |
| --- | --- |
| **Timeout/Infinite Loop** | Tests taking >30 seconds, timing out |
| **Variable Naming** | "X is not defined" errors, underscore prefix mismatches |
| **Mock Implementation** | Function signature mismatches, missing methods, `log.cli is not a function` |
| **Property Naming** | `_status` vs `status`, `_session` vs `session` property mismatches |
| **Data Structure** | Mock data not matching test expectations, object spread conflicts |

Fix one category completely before moving to the next, in this order: timeouts, variable naming, mocks, data.

### 2. Isolate

- Run the failing file: `bun test --preload ./tests/setup.ts --timeout=15000 <file>`
- Focus one case with `test.only()` and `bun test --only`, or with `-t <name>`
- Verify a fix in isolation before running the full suite

### 3. Variable naming traps

A naming mismatch can hang a test (4+ billion milliseconds) instead of failing it, so check this for any timeout. Look for `const _workspacePath = X` used as `workspacePath`, a `_param` used without the underscore, and undefined references in loops or async work.

- Defined with an underscore but used without: remove the underscore from the **definition**, not the usage
- `_prefix` is only for a variable that is intentionally unused; never rename a used variable to it

### 4. Fixes by category

| Problem | Fix |
| --- | --- |
| `log.cli is not a function` | Pass the code a complete logger fake, `createMockLogger()`, as a dependency. Do not mock the logger module |
| Missing mock methods or wrong signatures | Use the helpers in `test-infrastructure`; add the missing functions and update type definitions |
| `mock.fn is not a function` | Use `mock()` from `bun:test` |
| `mock.restoreAll is not a function` | Use `mock.restore()` |
| Tests pass alone, fail in the suite | Find the global `mock.module()` call that persists and use dependency injection. Do not add automatic mock cleanup to hide it |
| Data or property mismatch | Align the mock data with the expectations, resolve object spread conflicts, correct `_property` / `property` names |

### 5. Verify and report

In this order:

1. The failing file passes alone
2. All tests in the same category pass
3. The fixes don't break other categories
4. No infinite loops (execution under 30 seconds)
5. `MINSKY_PREPUSH_FULL_SUITE=1 bun scripts/run-tests-gated.ts` passes (the whole main list; other suites have their own scripts). Never a bare `bun test`

Report progress in numbers, per category and overall ("42/45 passing"), and execution time where it was the problem.

## Skipped and placeholder tests

Zero tolerance: every test must pass or be deleted. A skipped test is a broken test we're ignoring. It provides zero value and false confidence.

### 1. Identify skipped tests

Search for:

- `test.skip(` / `it.skip(` / `describe.skip(`
- `test.todo(` / `it.todo(`
- `expect(true).toBe(true)` or similar placeholder assertions
- `// @ts-ignore` hiding test failures

### 2. Investigate the reason

For each, determine why it was skipped.

### 3. Fix or delete

| Reason | Action |
| --- | --- |
| Real operations (filesystem, git, network, database) | Mock with dependency injection — use `createMock()`, `createMockLogger()`, `createMockFilesystem()` |
| Integration complexity (external services) | Mock external dependencies, break into smaller testable units |
| Obsolete code | Delete the test AND the dead code it tests |
| "Too complex" (someone gave up) | Break down into manageable steps and fix. Complexity is never a valid reason to skip. |

**Never claim a test is "too complex to fix."** Identify the specific dependency or setup that is difficult, mock one dependency at a time, and run after each change. Command registry issues: mock the command registry. Complex dependencies: dependency injection. Integration complexity: isolated unit tests. Setup complexity: proper fixtures and helpers.

**Delete is better than skip.** Every test must pass or the code it tests must not exist. No middle ground. If a test is truly obsolete, remove it entirely.

### 4. Verify

- Run the specific test file
- Run the full suite to check for regressions (§Debugging failing tests, step 5)
- Confirm zero skipped tests remain

## Checklist

- [ ] Testing domain logic, not interfaces
- [ ] Fakes passed in as dependencies, no module mocks
- [ ] Arrange-Act-Assert pattern
- [ ] Proper test isolation (no shared mutable state)
- [ ] No direct filesystem operations (using fakes)
- [ ] No placeholder or skipped tests
- [ ] Clear test descriptions
- [ ] Test file in correct architectural layer

## Related rules and skills

- `testing-standards` — test structure, organization, testable design, CLI output testing
- `test-infrastructure` — centralized test utilities (`src/utils/test-utils/`)
- `testing-boundaries` — what to test and what NOT to test
- `bun-test-patterns` — mocking recipes and framework patterns
- `test-expectations` — managing assertions
- `/test-driven-bugfix` — TDD bug fix methodology
