# Test Environment Variables

## Overview

This document describes all environment variables that affect test behavior, console output, and system configuration in the Minsky project.

## Core Test Environment Variables

### `NODE_ENV`

- **Purpose**: Indicates the current environment
- **Test Value**: `"test"`
- **Set By**: Global test setup (`tests/setup.ts`)
- **Impact**: Enables test-specific behavior across the application

### `MINSKY_LOG_LEVEL`

- **Purpose**: A configuration setting (`logger.level`)
- **Test Value**: `"error"`
- **Set By**: Global test setup (`tests/setup.ts`)
- **Impact**: Code that reads the configuration sees `error`. It does not change what the logger
  writes, which `LOGLEVEL` does

### `LOGLEVEL`

- **Purpose**: The minimum level that the shared logger writes
- **Values**: `debug`, `info` (default), `warn`, `error`
- **Set By**: The caller. The preload leaves it as it is
- **Impact**: With `DEBUG_TESTS=1`, `LOGLEVEL=debug` also shows `log.debug` output

### `MINSKY_LOG_MODE`

- **Purpose**: Controls log output format
- **Test Value**: `"STRUCTURED"`
- **Set By**: Global test setup (`tests/setup.ts`)
- **Impact**: Forces structured JSON logging for consistency

## Console Mocking Control

### `DEBUG_TESTS`

- **Purpose**: Disables console mocking for debugging
- **Values**: `"1"` (enabled) or unset (disabled)
- **Usage**: `DEBUG_TESTS=1 bun test [file]`
- **Impact**:
  - When set: `console.*` output and the shared logger's `info`, `warn` and `error` lines are
    visible. `log.debug` needs `LOGLEVEL=debug` as well
  - When unset: Clean test output, all console calls mocked

### `DEBUG`

- **Purpose**: Alternative debug flag (Node.js convention)
- **Values**: `"1"` (enabled) or unset (disabled)
- **Usage**: `DEBUG=1 bun test [file]`
- **Impact**: Same as `DEBUG_TESTS=1`

## Test Type Control

### `RUN_INTEGRATION_TESTS`

- **Purpose**: Enables integration test execution
- **Values**: `"1"` (enabled) or unset (disabled)
- **Usage**: `RUN_INTEGRATION_TESTS=1 bun test`
- **Impact**: Includes integration tests in test run

### `AGENT`

- **Purpose**: Indicates tests are running in CI/agent mode
- **Values**: `"1"` (enabled) or unset (disabled)
- **Usage**: Used in pre-commit hooks and CI
- **Impact**: May enable additional strict checking

### `CI`

- **Purpose**: Standard CI environment indicator
- **Values**: `"true"` (CI environment) or unset (local)
- **Set By**: CI systems (GitHub Actions, etc.)
- **Impact**: Enables stricter validation and different timeouts

## Package.json Script Environment Variables

### Standard Test Commands

```bash
# Clean test runs (console mocked)
bun run test           # Unit tests only
bun run test:unit      # Unit tests only
bun run test:integration  # Integration tests (RUN_INTEGRATION_TESTS=1)
bun run test:all       # Pre-push gate: the diff's tests and the whole-folder tests
```

### Debug Commands

```bash
# Debug test runs (console visible)
bun run test:debug                 # DEBUG_TESTS=1 unit tests
bun run test:debug:integration     # DEBUG_TESTS=1 integration tests
```

### Quality Monitoring

```bash
# Quality analysis (no special environment variables)
bun run test:quality    # Generate quality report
bun run test:flaky      # Show flaky tests
bun run test:slow       # Show slow tests
```

### Console Linting

Console-usage linting was migrated from a standalone script to the ESLint
custom rule `custom/no-raw-console`. Run it via the normal lint
pipeline; there is no separate `lint:console` command anymore.

```bash
bunx eslint .                       # Reports all rule violations, including raw console.*
bunx eslint --rule "custom/no-raw-console: error" .   # Run just the no-raw-console rule
```

## Direct Environment Variable Usage

### Individual Test Files

```bash
# Debug specific test file
DEBUG_TESTS=1 bun test src/domain/task-service.test.ts

# Run integration test with debug
DEBUG_TESTS=1 RUN_INTEGRATION_TESTS=1 bun test tests/integration/
```

### Multiple Variables

```bash
# Maximum visibility for debugging
DEBUG_TESTS=1 LOGLEVEL=debug bun test [file]

# CI-like strict mode
AGENT=1 CI=true bun test --timeout=10000 --bail
```

## Test Behavior Matrix

| Environment             | `console.*` and shared logger output | Integration Tests |
| ----------------------- | ------------------------------------ | ----------------- |
| Default                 | Silenced                             | Excluded          |
| DEBUG_TESTS=1           | Visible                              | Excluded          |
| RUN_INTEGRATION_TESTS=1 | Silenced                             | Included          |
| CI=true                 | Silenced                             | Excluded          |
| AGENT=1                 | Silenced                             | Excluded          |

## Debug Scenarios

### Debugging Test Failures

```bash
# See all console output and logs
DEBUG_TESTS=1 bun test failing-test.test.ts

# See only specific test with maximum verbosity
DEBUG_TESTS=1 LOGLEVEL=debug bun test failing-test.test.ts --timeout=60000
```

### Debugging Integration Tests

```bash
# Full integration test with console output
DEBUG_TESTS=1 RUN_INTEGRATION_TESTS=1 bun test tests/integration/

# Single integration test with debugging
DEBUG_TESTS=1 RUN_INTEGRATION_TESTS=1 bun test tests/integration/cli.test.ts
```

## Pre-commit Hook Environment

The pre-commit hook uses these environment variables:

```bash
# Tests run with agent mode but clean output
AGENT=1 bun test --preload ./tests/setup.ts --timeout=15000 --bail

# Console linting runs as the `custom/no-raw-console` ESLint rule,
# exercised in the normal ESLint pre-commit pass; no separate command.
```

## Common Debugging Patterns

### Pattern 1: Silent Test Debug

```bash
# Test runs with mocked console but visible test framework output
bun test specific-test.test.ts
```

### Pattern 2: Full Visibility Debug

```bash
# Everything visible - console, logs, test output
DEBUG_TESTS=1 LOGLEVEL=debug bun test specific-test.test.ts
```

### Pattern 3: CI Simulation

```bash
# Test as CI would run
CI=true AGENT=1 bun test --timeout=10000 --bail
```

## Troubleshooting

### Tests Not Showing Console Output

**Problem**: `console.log()` calls in tests aren't visible

**Solution**: Use debug mode:

```bash
DEBUG_TESTS=1 bun test your-test.test.ts
```

### Logger Not Working in Tests

**Problem**: Logger calls don't appear in test output

**Solution**: Check environment variables:

```bash
# For real logger output, debug lines included
DEBUG_TESTS=1 LOGLEVEL=debug bun test your-test.test.ts

# For mock logger verification
import { wasMessageLogged } from './tests/setup';
expect(wasMessageLogged("Expected message", "info")).toBeTrue();
```

### Integration Tests Not Running

**Problem**: Integration tests are skipped

**Solution**: Enable integration test flag:

```bash
RUN_INTEGRATION_TESTS=1 bun test
# or
bun run test:integration
```

### Console Linting Failures

**Problem**: Pre-commit fails on console usage

**Solution**: Use appropriate logging.

The `custom/no-raw-console` ESLint rule flags raw `console.{log,info,warn,error,debug,...}`
calls. Replace each violation with the structured logger (`log.info(...)`, `log.error(...)`, etc.).
For tests, use the mock logger utilities under `tests/utils/`.

```bash
# Check violations against the entire repo
bunx eslint .

# Auto-fix where `log` is in scope (console.log → log.info, etc.)
bunx eslint --fix .
```

## Best Practices

### Development

1. **Use debug mode for troubleshooting**: `DEBUG_TESTS=1` when investigating test failures
2. **Check quality regularly**: `bun run test:quality` to monitor test health
3. **Validate console usage**: `bunx eslint .` before committing (the `custom/no-raw-console` rule fires on raw `console.*` calls)

### CI/CD

1. **Use standard test commands**: Let package.json scripts handle environment variables
2. **Enable strict checking**: Use `--fail-on-error` flags in CI
3. **Monitor quality trends**: Track flaky and slow tests over time

### Testing

1. **Prefer clean output**: Use default test commands for regular development
2. **Debug with visibility**: Use `DEBUG_TESTS=1` only when needed
3. **Test logging behavior**: Use mock logger utilities to verify logging

## Environment Variable Precedence

A value that the caller sets does not always reach a test. `tests/setup.ts` decides:

- **Always set by the preload**, whatever the caller set: `NODE_ENV=test`, `MINSKY_LOG_LEVEL=error`,
  `MINSKY_LOG_MODE=STRUCTURED`.
- **Always replaced**: `HOME` and `XDG_CONFIG_HOME`, with empty folders.
- **Removed**, even when the caller set them: variables that configure this machine (settings,
  databases, transcript folders, credentials), and every variable that a `.env` file in the checkout
  or the working folder defines. The preload prints the names of the latter.
- **Kept if the caller set them**: `MINSKY_STATE_DIR` and `XDG_STATE_HOME`.
- **Passed through**: the variables that steer a run, such as `DEBUG_TESTS`, `RUN_INTEGRATION_TESTS`
  and `MINSKY_ALLOW_TEST_DB`, and the test database variables `INTEGRATION_POSTGRES_URL`,
  `SUPABASE_INTEGRATION_BRANCH_URL` and `TEST_DATABASE_URL`.

## Integration with Tools

### IDE/Editor Integration

- Set environment variables in run configurations
- Use debug scripts for better IDE debugging experience

### Continuous Integration

- CI systems automatically set `CI=true`
- Use package.json scripts to ensure consistent environment

### Pre-commit Hooks

- Uses `AGENT=1` for stricter validation
- Runs console linting in strict mode

This environment variable system provides fine-grained control over test behavior while maintaining clean, noise-free output by default.
