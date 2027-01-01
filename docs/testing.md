# Testing Guide

## Test Suites

Minsky has separate test suites to ensure fast, reliable development while maintaining comprehensive testing coverage.

### Unit Tests (Default)

**Command**: `bun run test:unit` or `bun run test`

- **Purpose**: Tests that run in isolation with mocked dependencies
- **Speed**: ~2 minutes for the full suite; a single file is sub-second
- **Dependencies**: No external APIs, no real filesystem operations
- **CI/Pre-commit**: **Not** the full suite at commit time. Three tiers, deliberately:
  pre-commit runs only the tests _related to the staged files_
  (`scripts/run-related-tests.ts`); `.husky/pre-push` runs the truncation-safe gate
  (`scripts/run-tests-gated.ts`), which selects tests from the branch's diff and adds the tests that look at whole folders; CI is authoritative. A ~4-minute per-commit gate is the
  documented "slow hook → developers `--no-verify` it" anti-pattern, which is why it was moved.
- **Coverage**: Core business logic, utilities, mocked integrations
- **Failure tolerance**: 0% — any failing test blocks the tier it runs in

**Examples**:

```bash
bun run test           # Main unit list
bun run test:unit      # Gated runner: the diff's tests and the whole-folder tests
bun run test:watch     # Watch mode for development
bun run test:coverage  # With coverage reporting
```

### Ops startup and shutdown

Run `bun run test:ops`. The run prints which Postgres path it used.

- **macOS.** A disposable Docker container from the local `postgres:17` image,
  with a CPU and memory cap, its data in memory and a 127.0.0.1 port that Docker
  chooses. It needs a running Docker and no PostgreSQL install. If Docker or the
  image is missing, the run fails; it never skips and never starts a server on
  the Mac itself. Run `docker pull postgres:17` once if the image is missing.
- **Linux CI runners.** A private cluster from the runner's installed server
  tools, listening only on a Unix socket. Run as a non-root user with those
  tools on `PATH` (`PATH="$(pg_config --bindir):$PATH" bun run test:ops`).

In CI, the first part of the main suite (`test-unit-part`) runs these checks in a
step of its own, so the `test-unit` check covers them. Each run creates and removes its own private database. No database
URL or credentials are needed.
Setup failures fail the run. The tests check HTTP health, disabled loops and
immediate SIGTERM after readiness.

The three `scripts/smoke-capacity-{calibration,sampler,subscriptions}.sh` rehearsals
use the same container helper (`scripts/lib/throwaway-postgres.ts`). They need
macOS, Bun, Docker and the `psql` client on `PATH`.

### Integration Tests

Run the integration suite with `bun run test:integration`. Requirements vary by file.

The GitHub API and GitHub Issues backend suites run offline. They send Octokit requests to
in-memory fixtures and check issue cleanup, label persistence, status transitions and error
handling. They need no GitHub token, network connection or test repository. They cannot verify
live connectivity or repository permissions.

Run just the two offline GitHub suites with this command.

```bash
bun test --preload ./tests/setup.ts --timeout=30000 \
  tests/integration/github-api.integration.test.ts \
  tests/integration/github-issues-backend.integration.test.ts
```

On matching pull requests and manual runs, `.github/workflows/integration-tests.yml` runs both
files in its GitHub API step without a repository token. It runs the Morph edit test in a separate
credential-free step of the same job, and the Postgres suites after them. A failure in one step does
not stop the others. The Docker suite runs nightly. This workflow is informational and separate from
pre-commit and the required build check.

The Morph test uses a synthetic key and a server on `127.0.0.1`. It checks configuration, service
construction and the production edit path offline. It needs no Morph account or API key and does
not check live provider availability. To run it on its own, use the same command as CI.

```bash
RUN_INTEGRATION_TESTS=1 bun test --preload ./tests/setup.ts --timeout=30000 \
  tests/integration/session-edit-file-cursor-parity.integration.test.ts
```

### Docker/testcontainer Integration Tests

**Command**: `bun run test:integration:docker`

A subset of the integration tests start a real Postgres container through `testcontainers` rather
than talking to a hosted service. They are selected by **filename suffix**, not by directory:

```
tests/integration/*.testcontainer.integration.test.ts
```

**That suffix is the entire selection mechanism, and it is the thing to get right.** A file ending
in plain `.integration.test.ts` is picked up by `test:integration` instead, which does not set
`RUN_TESTCONTAINER_TESTS` and assumes no Docker daemon — so its container never starts. Nothing
reports this: the file runs, its testcontainer guard skips, the suite is green, and the test reads
as coverage while providing none. Give the file the full `.testcontainer.integration.test.ts`
suffix, or it is silently not a container test.

Both env flags are required; `test:integration:docker` sets both:

```bash
RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1
```

**Where it runs.** The `docker-suite` job in `.github/workflows/integration-tests.yml` — nightly on
a `17 7 * * *` schedule, plus a `workflow_dispatch` that opts in explicitly. It never runs on a pull
request, so it gates no merge. A failure turns the workflow run red, and on `main` the `main-watch`
workflow files or updates an issue for it.

**The repo-wide reachability check does not cover this tree.** The repo-wide check reports test files
that no configured suite would execute, but its scope explicitly excludes `tests/integration` —
"reached on purpose by a different path, not a hole." A mis-suffixed file is therefore invisible to
it as well. This naming convention is precisely what keeps that carve-out true, which is why it is
written down here rather than left to be inferred from `package.json`.

### All Tests

**Command**: `bun run test:all`

- **Purpose**: The same gated runner as the pre-push hook. It runs the main-list tests that the
  branch's diff selects and the ones that look at whole folders, not every test.
- **Whole main list**: `MINSKY_PREPUSH_FULL_SUITE=1 bun run test:all`
- **Not included**: integration, component, hook and Reviewer tests, which have their own scripts.

## Test Architecture

### Dependency Injection

All tests use **explicit dependency injection** instead of global mocks:

```typescript
// ✅ GOOD: Explicit DI
const mockFs = createMockFilesystem();
const result = await someFunction(input, { filesystem: mockFs });

// ❌ BAD: Global mocking
mock.module("fs", () => mockFs);
```

### Real vs Mock APIs

| Test Type   | Filesystem | GitHub API | AI APIs  | Database |
| ----------- | ---------- | ---------- | -------- | -------- |
| Unit        | Mock       | Mock       | Mock     | Mock     |
| Integration | Mock       | In-memory  | Loopback | Mock     |

### Pre-commit Hook Integration

The enhanced pre-commit hook system includes multiple validation layers:

#### 1. **Code Formatting** (Automatic)

- Prettier automatically formats all staged files
- Prevents commits with syntax errors
- Ensures consistent code style

#### 2. **Related-Test Gate** (Quality Gate)

- Maps the staged files to the tests related to them (`scripts/find-related-tests.ts`) and runs
  **only those** (`scripts/run-related-tests.ts`) — not the full suite
- Fail-closed: reuses `evaluateReportedRun` from `scripts/run-tests-gated.ts`, so a run that
  left no JUnit report of its own counts as a failure rather than a pass
- **Blocks the commit** if a related test fails
- A wider, change-scoped run follows one tier later, in `.husky/pre-push`, because a
  ~4-minute per-commit gate gets bypassed wholesale. The related-tests tier at commit time closes
  the zero-signal-at-commit-time gap that move would otherwise leave.

#### 3. **Code Quality** (ESLint)

- Enforces coding standards and best practices
- Runs custom rules for project-specific patterns
- Identifies potential bugs and anti-patterns

#### 4. **Tooling Validation**

- Tests custom ESLint rules against fixtures
- Ensures development tools work correctly
- Separate from application tests

#### 5. **Secret Scanning**

- Scans for accidentally committed credentials
- Prevents security vulnerabilities
- Blocks commits containing sensitive data

**Benefits**:

- ✅ Fast feedback — scoped to the staged files, not the whole suite
- ✅ No API rate limiting or network issues blocking commits
- ✅ No external service dependencies for development
- ✅ Comprehensive quality validation
- ✅ Security protection

## Common Commands

```bash
# Development (most common)
bun scripts/run-tests-gated.ts  # Broad run: the diff's tests and the whole-folder tests
bun run test:watch         # Watch mode for TDD

# Before major releases
MINSKY_PREPUSH_FULL_SUITE=1 bun run test:all  # The whole main list

# Debugging specific issues
bun run test:integration   # Just the integration tests
bun test path/to/specific.test.ts  # Single test file
```

## Tests may not reach a live database

A test run that loads `tests/setup.ts` is cut off from this machine's settings. It gets an empty
home folder, and the preload removes the variables that lead to a configuration, a database,
transcripts or a provider key, along with everything that a `.env` file defines. So a test does not
find the database that this machine is configured for. A run that needs a database names it in
`INTEGRATION_POSTGRES_URL`, `SUPABASE_INTEGRATION_BRANCH_URL` or `TEST_DATABASE_URL`, which are
kept.

This matters because module state and configuration are shared across every file in one `bun test`
process. Before the isolation, a test that initialized configuration could reach the production
database, and one did: it wrote 31 rows into production tables across four test runs before it was
caught.

As a second line, `createCachedSqlDbGetter` (`src/cockpit/db-providers.ts`) refuses to resolve a database
when **all** of these hold:

- the getter was built **without** a `getProvider` seam (i.e. it resolves the real provider), and
- `NODE_ENV === "test"`, and
- `MINSKY_ALLOW_TEST_DB` is unset or empty.

It throws `TestEnvironmentDbAccessError` **before** contacting the provider, so no
connection is attempted and no connect-time side effect can occur.

### If you hit this error

The message names the two ways out. In order of preference:

1. **Inject a fake** through whichever seam the code under test offers — `getProvider` on
   the getter itself, or a route-level seam such as `overrideProjectRoutes: { getDb: async () => null }`
   / `orchestrateResume`. This is almost always the right answer: a test that reaches a real
   database is not hermetic regardless of which database it reaches.
2. **Opt in** with `MINSKY_ALLOW_TEST_DB=1` — only for a test that genuinely exercises a real
   **local** database. This is an explicit, deliberate escape hatch, not a way to silence the
   error. An empty value (`MINSKY_ALLOW_TEST_DB=`) does not count as consent, so a stray
   export cannot disable the guard by accident.

Note the guard covers the cockpit's cached getters. Code reaching persistence by another
path is not covered by it — hermeticity there is still the test author's responsibility.

## Troubleshooting

### Pending timers or children

A line such as `[test-leak] example.test.ts interval=1 timeout=0 child=1` is advisory.
It does not change the exit code. The preload observed a pending interval and child
after allowing two event-loop turns for cleanup. This can be short-lived work.

Start with the named file. Check that teardown clears timers, stops retries, and
awaits child exit even when an assertion fails. The preload attributes a timer chain
to the file that started it. Other asynchronous callbacks can appear under the file
running when they scheduled work. See [what the check can miss](testing-patterns.md#pending-work-between-test-files).

### "Integration tests failing"

- For the Morph edit test, check that the process can listen on `127.0.0.1` and that the edit
  preserves the existing method and adds the new one. Local Morph credentials have no effect.
- For the two offline GitHub suites, check the synthetic responses and the failed assertion.
- A test run has no provider keys, because the preload removes them.

### "Unit tests slow"

1. While iterating, run only the file you are working on
   (`bun test --preload ./tests/setup.ts --timeout=15000 <path>`), not the gated run
2. Check for accidental real API calls in unit tests
3. Verify proper dependency injection usage

### "Pre-commit hook taking too long"

**Expected shape**: the related-test tier is scoped to your staged files, so its duration scales
with what you staged rather than with the size of the suite. It is designed to stay well under the
60–90s threshold at which developers start reaching for `--no-verify`.

If taking longer:

1. Check if integration tests are accidentally running (should never happen)
2. Check how many files you staged — a wide-reaching change maps to many related tests
3. Verify test performance hasn't degraded
4. Report as a bug if it consistently approaches the 60–90s threshold above; that is the point at
   which the tier stops doing its job

### "Pre-commit hook failing"

**Code formatting failures**:

- Fix syntax errors in staged files
- Run `bun run format` manually to identify issues

**Test failures**:

- The hook reports which related tests it ran; re-run just those to iterate
- Fix failing tests before committing — zero tolerance for failures
- Note this tier only runs tests related to your staged files. A commit that passes here can still
  fail a wider run at `.husky/pre-push` or in CI.

**Linting failures**:

- Run `bun run lint` to see specific issues
- Use `bun run lint:fix` for auto-fixable problems
- Manually address remaining code quality issues

**Secret scanning failures**:

- Remove accidentally committed credentials
- Use placeholder values in documentation: `sk-proj-xxx...xxxxx`
- Never commit real API keys or sensitive data

## Adding New Tests

### Unit Test

- Place in `src/**/*.test.ts`
- Use dependency injection for all external dependencies
- Mock all APIs, filesystem, database operations
- Should run in <100ms typically

### Integration Test

- Place in `tests/integration/**/*.integration.test.ts`
- **Needs a real Postgres container?** Use the full `*.testcontainer.integration.test.ts` suffix.
  That suffix is what `test:integration:docker` selects on, and a file without it never gets a
  container — it runs under `test:integration` and skips silently. See
  [Docker/testcontainer Integration Tests](#dockertestcontainer-integration-tests).
- Can use real APIs with proper error handling
- Must handle API failures gracefully (skip if credentials missing)
- Document any required environment setup
