---
name: testing-guide
description: >-
  Testing guidance: what to test, where to put tests, how to mock; debugging
  failing tests (bun:test, timeouts, mocks); fixing or removing skipped, todo and
  placeholder tests. Use when writing tests, deciding testing strategy, or asking how to
  test something, when tests fail or are skipped, or when cleaning up the suite.
user-invocable: true
---

# Testing Guide

## Arguments

Optional: what you need to test (e.g., `/testing-guide how to test a new domain service`), a failing test file or error message, or a path to scan for skipped tests. With no argument, apply to the current test failures being discussed; a skipped-test cleanup scans the full test suite.

## Quick decision guide

| Question | Answer |
| --- | --- |
| Where should I put this test? | Co-locate: `packages/domain/src/<module>.test.ts`, `src/adapters/shared/commands/<area>/<command>.test.ts` |
| What should I test? | Domain logic, error handling, integration points — NOT framework internals, CLI output, filesystem |
| Should this need a mock at all? | Not by default. If observing the behavior requires patching a collaborator the code reaches itself (`spyOn` on a module/object import), that's design feedback — extract the decision into a function that returns the observable and inject the collaborator instead. See `testing-standards` §Testable Design before reaching for a mock. |
| How do I mock? | Pass a fake in as a dependency; module mocks are rejected by lint (not checked in `.tsx`). See `bun-test-patterns`; existing helpers are in `test-infrastructure`. |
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

## Requirements

1. **Test commands through handlers** — Test CLI behavior through handlers by default. Reserve end-to-end checks for critical behavior that cannot be covered through handlers. The same holds for MCP tools: test the methods behind them by default.
2. **Inject fakes** — pass them in as dependencies, per `bun-test-patterns`; reuse the helpers in `test-infrastructure`
3. **Zero placeholder tests** — no `expect(true).toBe(true)`, no `.skip()`, no commented-out tests
4. **Run tests after every change** — batch verify with lint, type-check, test
5. **Follow Arrange-Act-Assert** pattern

## Debugging failing tests

### 1. Categorize every failure before fixing any

| Category | Symptoms |
| --- | --- |
| **Timeout/Infinite Loop** | Tests taking >30 seconds, timing out |
| **Variable Naming** | "X is not defined" errors, underscore prefix mismatches |
| **Mock Implementation** | Function signature mismatches, missing methods, `log.cli is not a function` |
| **Property Naming** | `_status` vs `status`, `_session` vs `session` property mismatches |
| **Data Structure** | Mock data not matching test expectations, object spread conflicts |

Fix one category completely before moving to the next, in this order: timeouts, variable and property naming, mocks, data.

### 2. Isolate

- Run the failing file: `bun test --preload ./tests/setup.ts --timeout=15000 <file>`
- Component test: `bun run test:components <part of path>`
- Focus one case with `test.only()` and `bun test --only`, or with `-t <name>`
- Review cleanup procedures in `afterEach`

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
5. Verify the full suite before merge. Before joining a local queue, check which suites the PR workflow runs for this change.
   - Run the affected tests and required local checks, including lint, types and `bun run lint:tests`. Fix failures before pushing. Keep the normal hooks and honor explicit holds. During a hold, use any permitted time to check a reproduction or trace a caller.
   - The pre-push hook runs the same gate as `bun run test:all`. Use the standalone command to diagnose a failure or meet an explicit earlier checkpoint. If that change has already passed, let the hook run without adding another manual run.
   - If CI covers the remaining suites, release duplicate reservations and push when permitted. Confirm each expected suite ran and passed on the current PR head. Investigate missing, skipped or stale results. Restore the job or run the uncovered tests separately on that commit and record the evidence. Wait for coverage, all required checks and approval on that head before merging.
   - Keep local runs for coverage CI omits, explicit local requirements, reproducing a failure on a particular platform or seed, and measuring local performance.

For the full main list locally, use `MINSKY_PREPUSH_FULL_SUITE=1 bun scripts/run-tests-gated.ts`. Run `test:components`, `test:hooks`, `test:integration`, `test:reviewer` and other separate suites as applicable. Never use bare `bun test` or hand-type `bun test <directories>` for a broad run. The gated runner rejects an early exit without a `Ran N tests across M files` line even if the exit code is 0.

Report progress in numbers, per category and overall ("42/45 passing"), and execution time where it was the problem.

## Skipped and placeholder tests

Zero tolerance: every test must pass. Fix it, or delete it if what it tests is gone; never delete it because it fails. Never skip or delete tests to get green. A skipped test is a broken test we're ignoring. It provides zero value and false confidence.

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

**Never claim a test is "too complex to fix."** Identify the specific dependency or setup that is difficult, mock one dependency at a time, and run after each change. Command registry issues: mock the command registry. Setup complexity: proper fixtures and helpers.

**Delete is better than skip.** Every test must pass or the code it tests must not exist. No middle ground. Deleting a whole test file needs approval: `testing-boundaries` §7.

### 4. Verify

- Run the specific test file
- Verify the full suite using the local and CI checks in §Debugging failing tests, step 5
- Confirm zero skipped tests remain

See also `testing-boundaries`, `test-expectations`.
