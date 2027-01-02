# Development workflow & quality gates

The hooks, gates, and feedback loops that shape how code gets written in this repo. Pre-commit catches formatting and type errors before they leave the editor; pre-push runs the broader checks before code reaches the remote; CI is the third gate before merge. Each layer routes the cheaper decisions to the substrate and surfaces only what requires human judgement — the same routing principle the top-level [README](../README.md) §"Attention as the scarce resource" names. When a hook denies an action, its message names the rule and the override mechanism; that is the system-speaks register the hooks themselves implement.

## Overview

Quality gates run in sequence; each layer serves a distinct purpose. The earliest layer (pre-commit) catches the fastest issues; the latest layer (CI) catches the cross-cutting ones. Cost scales with depth: a pre-commit failure is a 2-second loop, a CI failure is a 5-minute loop, a post-merge regression is a 24-hour loop. The gates are ordered to make the cheap failures unmissable so the expensive ones are rare.

## Pre-Commit Hook Architecture

### Multi-Layered Validation System

The pre-commit hooks run in a specific sequence, with each layer serving a distinct purpose:

```
┌─────────────────────────────────────────────────────────────┐
│                    Git Commit Initiated                     │
└─────────────────────┬───────────────────────────────────────┘
                      │
┌─────────────────────▼───────────────────────────────────────┐
│           1. 🎨 Code Formatting (Prettier)                  │
│  • Formats all staged files automatically                   │
│  • Validates syntax and prevents syntax errors              │
│  • Ensures consistent code style                            │
└─────────────────────┬───────────────────────────────────────┘
                      │ ✅ Formatting successful
┌─────────────────────▼───────────────────────────────────────┐
│           2. 🧪 Fast checks only — NOT the full suite       │
│  • The full unit suite is NOT run in pre-commit             │
│  • ~8300 tests ≈ 4.3 min: the "slow hook → --no-verify →    │
│    worse than no hook" anti-pattern; it would also false-  │
│    pass (120s timeout < honest suite; it can stop early)    │
│  • Change-scoped in pre-push, all in CI (see §2 below)      │
└─────────────────────┬───────────────────────────────────────┘
                      │ ✅ Fast checks passing
┌─────────────────────▼───────────────────────────────────────┐
│           3. 🔍 ESLint Code Quality                          │
│  • Identifies code quality issues                           │
│  • Enforces project coding standards                        │
│  • Runs custom rules for best practices                     │
└─────────────────────┬───────────────────────────────────────┘
                      │ ✅ Linting successful
┌─────────────────────▼───────────────────────────────────────┐
│           4. 🔧 ESLint Rule Tooling Tests                   │
│  • Validates custom ESLint rules                            │
│  • Tests rule fixtures and behavior                         │
│  • Ensures development tooling quality                      │
└─────────────────────┬───────────────────────────────────────┘
                      │ ✅ Tooling tests passed
┌─────────────────────▼───────────────────────────────────────┐
│           5. 🔒 Secret Scanning (Gitleaks)                  │
│  • Scans for accidentally committed credentials             │
│  • Detects API keys, tokens, and sensitive data             │
│  • Blocks commits containing secrets                        │
└─────────────────────┬───────────────────────────────────────┘
                      │ ✅ No secrets detected
┌─────────────────────▼───────────────────────────────────────┐
│                 ✅ Commit Successful                         │
└─────────────────────────────────────────────────────────────┘
```

### Implementation Details

#### 1. Code Formatting Layer

**Purpose**: Ensure consistent code style and prevent syntax errors

**Technology**: Prettier with project-specific configuration

Prettier covers `.ts`, `.tsx`, `.js`, `.json` and `.md` files.

**Behavior**:

- Automatically formats matching staged files
- Validates syntax during formatting
- Fails if syntax errors prevent formatting
- Changes are applied before commit

The staged file patterns live in [`.lintstagedrc.json`](../.lintstagedrc.json). The repository-wide commands in [`package.json`](../package.json) use the same [Prettier configuration](../.prettierrc.json).

Keep the staged patterns disjoint. lint-staged runs the groups in parallel, with ESLint fixes before Prettier for TypeScript and JavaScript. Prettier 3.5.3 normally deletes the default cache on an uncached write. `format:staged` passes `--cache-location` without enabling caching so parallel writers leave the `format:check` cache alone. After upgrading Prettier or changing these commands, run `bun scripts/verify-staged-formatting.ts` to check this behavior in a temporary Git repository.

```bash
bun run format:check  # Check formatting without rewriting files
bun run format        # Apply Prettier fixes
bun run format:all    # Apply Prettier fixes, then ESLint fixes
```

#### 2. Test tiering — change-scoped at pre-push, unscoped in CI

**Purpose**: Catch failing tests before code is shared, without taxing every commit.

The full unit suite (~8300 tests, ~4.3 min) is deliberately NOT run in pre-commit.
Running it on every commit is the well-documented "slow hook → developers
`--no-verify` it → worse than no hook" anti-pattern; a pre-commit full-suite
step would also false-pass (a 120s `execAsync` timeout is shorter than the
honest suite, and a broad `bun test` can stop early — exit 0, no completion
summary; see `docs/testing-patterns.md`). The suite
is placed by cost, following common practice for large suites:

- **Pre-commit** — fast static checks (format, type check, ESLint, secret scan,
  repo-integrity guards) plus the niche ESLint-rule tooling tests. No full suite.
  The type check always covers the root and Cockpit web projects. It also covers
  scripts, hooks (`.minsky/{hooks,skills,agents}`) or a package when the commit
  stages a file of theirs. A change in `src/` that breaks a script or a hook is
  not caught at commit time; CI catches it, as it does `services/`, `infra` and
  `deploy`.
  Each checker process first takes one of the places for type checks that the
  whole machine shares, see "Type checks share the machine" below.
- **Pre-push** (`.husky/pre-push` → `scripts/run-tests-gated.ts`) — the local test
  gate, run less often (before code is shared). Runs tests from the list CI runs
  (`scripts/run-tests-main.ts`) and judges the run **fail-closed** by its own report, so
  a run that ends early can never pass. Escape hatch: `MINSKY_SKIP_PREPUSH_TESTS=1` (CI stays the
  authoritative gate and cannot be skipped this way).

  **Change-scoped, in two steps.** First, the main suite is selected with bun's
  `--changed=<merge-base with origin/main>` rather than run whole. The time of this step grows
  with the diff. Selection is graph-derived — bun walks the import graph and
  picks every test file transitively depending on a changed file, not just
  filename-matched siblings.

  **Then the tests that look at whole folders.** No import leads from a new file to a test that
  lists its folder: a new workflow file selected nothing, and the test that requires
  `main-watch.yml` to name every workflow failed only in CI. So a second step runs every such
  test that bun did not pick, for any change, by the rule of the quick check for pushes
  (`runsAlways` in `scripts/merge-combination/selection.ts`). This step costs about the same for
  every push, however small the diff. When the first step fails, the second is not run, and the
  gate says so.

  Its measured cost: the rule picked 75 of 1689 test files, which took 48 seconds together on a
  busy Mac, so a typical push takes about that much longer. Over 50 commits of main the median
  push went from 14.5 test files to 86.5. Running only the tests of the changed folder would have
  made it 54, but 29 of the 75 do not say in their text which folder they read.

  Two properties worth knowing:

  - **It still fails closed.** A truncated run emits no completion summary and is
    rejected exactly as before; a selection that legitimately matches nothing prints
    "No affected tests" and goes on to the folder tests _explicitly_. Those are different code paths on
    purpose — a gate that cannot fail is not a gate.
  - **Everything fails toward the full suite.** Three branches run unscoped: the merge base
    cannot be resolved (no upstream ref, shallow clone), the changed-file list cannot be
    read, or `MINSKY_PREPUSH_FULL_SUITE=1` is set (see `planRun`). A full run also fails when
    a file of the list did not run.

  **Hooks tests are CI-only, and always have been.** `.minsky/hooks/**` is not in
  `run-tests-main.ts`'s `ROOTS`, so the pre-push gate has never run them — CI's
  `test:hooks` step is their gate. Change-scoping does not alter this, but it is worth
  stating explicitly because bun's own discovery _also_ skips dot-directories, so bun's
  selection picks no hooks test for a second, independent reason. A hooks-only push still runs
  the second step: the main list's tests that look at whole folders.

- **CI** (`.github/workflows/ci.yml`) — the authoritative full suite (main + hooks), with
  the same fail-closed gate.

```bash
# Reproduce the checks selected by the pre-push hook
bun run test:all

# Run the whole main suite regardless of the diff
MINSKY_PREPUSH_FULL_SUITE=1 bun run test:all

# Watch mode for development
bun run test:watch
```

#### 3. ESLint Code Quality Layer

**Purpose**: Enforce coding standards and catch potential issues

**Technology**: ESLint with custom rules and TypeScript integration

**Scope**: All TypeScript and JavaScript files

**Custom Rules**:

- `no-real-fs-in-tests`: Prevents real filesystem operations in tests
- `no-jest-patterns`: Enforces Bun test patterns over Jest
- `no-excessive-as-unknown`: Prevents unsafe type casting
- `no-magic-string-duplication`: Reduces hardcoded string duplication

```bash
# Manual execution
bun run lint

# With auto-fix
bun run lint:fix
```

#### 4. ESLint Rule Tooling Layer

**Purpose**: Validate development tooling quality

**Technology**: Dedicated test suite for ESLint rules

**Scope**: Custom ESLint rules and their fixtures

**Behavior**:

- Tests custom ESLint rules against fixtures
- Validates rule behavior and accuracy
- Runs separately from application tests
- Ensures tooling reliability

**Files tested**:

- `src/eslint-rules/__fixtures__/pathological-fs-usage.js`
- `src/eslint-rules/__fixtures__/good-fs-usage.js`
- `src/eslint-rules/fixtures-test.test.js`

```bash
# Manual execution
bun test eslint-rules/fixtures-test.test.js --timeout=5000
```

#### 5. Secret Scanning Layer

**Purpose**: Prevent credential leaks and security vulnerabilities

**Technology**: Gitleaks secret detection

**Scope**: All staged files and content

**Protected Secrets**:

- OpenAI API Keys (`sk-proj-`, `sk-`)
- GitHub Personal Access Tokens (`github_pat_`, `ghp_`)
- Anthropic API Keys (`sk-ant-`)
- AWS Access Keys (`AKIA`, `ASIA`)
- Google/GCP API Keys (`AIza`)
- Slack Bot Tokens (`xoxb-`)
- NPM Tokens (`npm_`)
- Private Keys (SSH, SSL, etc.)
- Basic Auth credentials in URLs

```bash
# Manual execution
bun run secrets:scan

# Scan staged files only
gitleaks protect --staged --source .
```

## Development Commands

### Core Development Commands

```bash
# Setup (one-time)
git clone https://github.com/edobry/minsky.git
cd minsky
bun install
brew install gitleaks  # macOS

# Daily development
bun run test:all          # Run the pre-push checks for this diff
bun run test:components   # Run Cockpit web tests
bun run typecheck         # Check the root and Cockpit web projects
bun lint:tests            # Run the CI placeholder check
bun run test:integration  # Run integration tests (manual)
bun run lint              # Check code quality
bun run lint:fix          # Fix auto-fixable issues
bun run format            # Format code
bun run secrets:scan      # Check for secrets

# Watch mode for active development
bun run test:watch        # Watch unit tests
```

### Checking a native TypeScript upgrade

Run this diagnostic when evaluating a new native TypeScript compiler. Use the first command
for the installed binary or the second for a trusted candidate.

```bash
bun scripts/verify-incremental-typecheck.ts
bun scripts/verify-incremental-typecheck.ts --compiler /path/to/native/tsc
```

The probe uses disposable projects and reserves a slot when local limits apply. Each starts clean,
introduces a type error and repairs it. At every step the probe compares the exit code and
complete compiler output from a fresh check, a separate empty cache and a reused cache.

On 27 December 2026 UTC, both upstream reports were open. TypeScript labeled the
[change in module resolution](https://github.com/microsoft/TypeScript/issues/65954) a bug
and the [augmentation through a re-export](https://github.com/microsoft/TypeScript/issues/64386)
“Needs Investigation”. Native TypeScript 7.1.2 missed the assignment error in both cases
and when a package exchanged two export targets. It caught the errors in the direct
import, direct augmentation and global declaration controls.

| Exit | Meaning                                                                                        |
| ---- | ---------------------------------------------------------------------------------------------- |
| 0    | All cases agreed, including the expected errors and repairs.                                   |
| 1    | A cached check disagreed with the fresh check. Keep incremental checking off.                  |
| 2    | The probe could not establish a valid comparison. Check the compiler, fixture and diagnostics. |

A zero exit is a reason to repeat the broader project and diagnostic comparisons on the
candidate, including dependency and configuration changes, then measure the cost on real
edits. It does not enable reuse. The probe is separate from normal edit, commit and CI
checks. A prior clean run can still hide an error when an import changes meaning.

### Commit Workflow

```bash
# Make your changes
git add .

# Commit triggers automatic validation
git commit -m "feat: add new feature"

# If any step fails, fix and try again
# All validations must pass for commit to succeed
```

### Bypassing Hooks (Emergency Only)

```bash
# Skip all pre-commit hooks (NOT RECOMMENDED)
git commit --no-verify -m "emergency commit"

# Better: Fix the specific issue
bun run format    # Fix formatting
bun run test:all  # Verify test fixes
bun run lint      # Check linting
```

## Test Organization

### Test Types and Execution

```
Test Categories:
├── Unit Tests (change-scoped at pre-push, whole in CI)
│   ├── Domain Logic Tests
│   ├── Adapter Tests (CLI, MCP)
│   ├── Utility Tests
│   └── Mock/DI Tests
├── Integration Tests (Manual)
│   ├── AI Service Tests
│   ├── GitHub API Tests
│   └── End-to-end Workflows
└── ESLint Rule Tests (Pre-commit)
    ├── Rule Validation
    └── Fixture Testing
```

### Test Configuration

**Unit Tests** (`bun run test:all` selects tests based on the diff):

- Run `MINSKY_PREPUSH_FULL_SUITE=1 bun run test:all` for the full main suite
- Mock all external dependencies
- No real filesystem operations
- No real network requests
- Runs at **pre-push** (`bun scripts/run-tests-gated.ts` — truncation-safe + fail-closed) and **CI** (authoritative)

**Integration Tests** (`bun run test:integration`):

- Slower execution (variable)
- May hit real APIs
- Controlled by `RUN_INTEGRATION_TESTS` environment variable
- Run manually only

**ESLint Rule Tests**:

- Validates custom ESLint rules
- Uses fixture files for testing
- Separate from application tests

## Error Handling and Troubleshooting

### Common Issues and Solutions

#### Formatting Failures

**Symptom**: Pre-commit fails at formatting step

**Common Causes**:

- Syntax errors in JavaScript/TypeScript files
- Invalid JSON files
- Corrupted file content

**Solutions**:

```bash
# Check formatting and locate syntax errors
bun run prettier --check "**/*.{ts,tsx,js,json,md}"

# Fix syntax errors manually
# Then retry commit
```

#### Test Failures

**Symptom**: Pre-push (or CI) fails at the test step (pre-push runs the tests the branch's diff selects, and the tests that look at whole folders)

**Common Causes**:

- Broken tests due to code changes
- Mock configuration issues
- Timing issues in tests

**Solutions**:

```bash
# Reproduce the exact pre-push gate locally (truncation-safe, fail-closed)
bun scripts/run-tests-gated.ts

# Run a specific test file
bun test path/to/specific.test.ts

# Fix failing tests, then retry the push.
# To push past a known flake/WIP: MINSKY_SKIP_PREPUSH_TESTS=1 (CI still runs the full suite)
```

#### Linting Failures

**Symptom**: Pre-commit fails at ESLint step

**Common Causes**:

- Code quality violations
- Custom rule violations
- Type errors

**Solutions**:

```bash
# See specific linting errors
bun run lint

# Auto-fix fixable issues
bun run lint:fix

# Manually fix remaining issues
# Then retry commit
```

#### Secret Detection

**Symptom**: Pre-commit fails at secret scanning step

**Common Causes**:

- Accidentally committed API keys
- Hardcoded credentials in code
- Sensitive data in test files

**Solutions**:

```bash
# See what secrets were detected
gitleaks protect --staged --source .

# Remove secrets from staged files
# Use placeholder values: sk-proj-xxx...xxxxx
# Then retry commit
```

### Performance Optimization

The pre-commit hooks are optimized for fast execution:

- **Full unit suite deferred**: pre-commit runs no full unit suite; pre-push runs what the
  branch's diff selects and the tests that look at whole folders, and CI runs the main list whole
- **Incremental linting**: Only staged files are linted
- **Fast static checks**: type-check + lint + repo-integrity guards, not the ~4.3-min suite
- **Smart caching**: Leverages Bun's caching capabilities

**Typical execution times**:

- Code formatting: < 1 second
- TypeScript type check: a few seconds, plus up to two minutes of waiting for a
  place when other workspaces check at the same time
- ESLint validation: a few seconds
- ESLint rule tests: < 1 second
- Secret scanning: < 1 second
- Full unit suite: NOT run here — pre-push runs a change-scoped selection, CI runs it whole

**Total pre-commit time**: seconds, not minutes, on a machine that is otherwise
idle (the full suite no longer runs at commit time). On a machine where many
workspaces commit at once the type check can wait up to two minutes for a place.

### Choosing the TypeScript compiler

Run `bun install --frozen-lockfile` at the repository root. The root `typescript`
dependency supplies the JavaScript API and `.bin/tsc` for tools on TypeScript 5.
The private `packages/tsgo` workspace pins the stable native CLI separately.
Check its version with `./node_modules/.bin/tsgo --version`.

The package scripts, coverage check and merge checks use that local `tsgo` entry.
Validation and pre-commit resolve the workspace's official launcher. They reuse
a pass only with a recognized launcher and resolver and the same native binary.
The edit and stop hooks run the installed platform binary directly. Local checks
use two checker workers per process. The raw package scripts and CI keep the
compiler defaults.

### Type checks share the machine

A type check takes 1 to 2 GB of memory. Edit and stop hooks, pre-commit and
`validate typecheck` share two compiler places across local workspaces by
default. A deadline or an unavailable folder can cause a check to run without
a place. Direct `typecheck:*` scripts and CI (`CI=true` or `CI=1`) run outside
this pool. Merge checks have their own limit because every merge waits for them.

- **Local reuse.** Validation records successful root and Cockpit web checks in
  `~/.local/state/minsky/typecheck-results`. It uses the native checker's list
  of files and resolution trace. Validation and pre-commit can reuse those results
  in the same checkout when the compiler, flags, project settings, installed
  packages, module search paths and source inputs (including ignored files) match.
  The checker must resolve the same interpreter throughout validation and reuse.
  Validation launches the verified wrapper with the selected interpreter's
  absolute path and keeps the environment intact. Reuse requires the pinned
  wrapper and resolver with a native system, Homebrew, nvm or fnm installation.
  For fnm the resolved binary must be under the account home's
  `.local/share/fnm/node-versions/vX.Y.Z/installation/bin` directory.
  After waiting for a machine place, validation rechecks the launcher and flags
  immediately before starting the compiler. A change to the launcher, its execute
  permission, the search path or the flags means a normal check with no saved result.
  Shims and unrecognized layouts use the ordinary command. A missing `PATH`,
  an empty or relative entry, or custom runtime or library loading turns off
  reuse. A match needs no checker process or machine place. Changed
  inputs, incomplete evidence, unsupported projects and unavailable storage
  mean a full check.
  Pre-commit never collects an inventory. On a miss it runs the ordinary command.
  Other projects and CI run in full whenever selected.
- **Waiting.** A check can first wait for another check of the same project to
  finish and then, if it still needs to run, for a place on this machine. Both
  waits share a single deadline across projects, 120 seconds from the start of
  the commit step or 300 seconds from the start of validation. A check that still
  has no place at the deadline runs anyway and says so. The hook reports waits
  of a second or more, including waits that end in a reused pass. Validation sums
  both waits in `waitedForPlaceMs` and lists projects that ran after a wait
  timeout or an unavailable machine folder in `ranWithoutPlace`. The commit
  hook's 60-second check limit starts after waiting.
- **Edit and stop.** A proof hit uses no place. Stop shares one deadline between
  both waits. Edit tries once for a free place. If the pool is full, edit runs
  immediately without a place and can exceed the configured limit. This keeps
  the 30-second harness window available for diagnostics across all edited roots.
  The [hook log](architecture/hooks/typecheck-on-stop.md) records this fallback
  and distinguishes machine waits from waits for a proof.
- **The number of places.** The default is two. To change it for a machine, write
  the number into the file `~/.local/state/minsky/machine-slots/typecheck/limit`
  (`0` turns the limit off):

  ```bash
  mkdir -p ~/.local/state/minsky/machine-slots/typecheck
  echo 3 > ~/.local/state/minsky/machine-slots/typecheck/limit
  ```

  The folder is under the home folder that the system's user database names, not
  under `$HOME`, so a process with an isolated `HOME` shares the same places.

- **A process that died** holds no place: the places are locks of the operating
  system on the `place-<n>.db` files in that folder. The files can be deleted
  while no check runs.
- **`session commit`** allows its commit phase 12 minutes by default
  (`commitTimeoutMs`), which includes the wait.

### Full-workspace lint runs

Local `bun run lint`, `lint:strict`, `lint:fix` and staged ESLint checks use Bun.
The scripts keep ESLint's default Node launcher in CI and for explicit parallel
runs such as `bun run lint:strict --concurrency 4` or `--concurrency auto`.
The merge check also keeps its existing launcher.

For `minsky tools validate lint` and MCP `validate_lint`, a project opts in to
Bun by starting `workflows.lint.jsonCommand` with `bunx --bun eslint`, as in
this checkout's `minsky.json`. Validation follows directory symlinks and looks
for the nearest project config up to the Git root. A nested package can inherit
the choice and still lint only its own directory. Validation builds its own
argument list and ignores the rest of the configured command. Without that
prefix, or in CI, it keeps the default launcher.

`minsky tools validate lint` (MCP `validate_lint`), `bun run lint`, `lint:strict` and
`lint:fix` share one ESLint place across local workspaces. Type checks keep their
own places. To set the number of lint jobs, use the same limit-file convention
at `~/.local/state/minsky/machine-slots/lint/limit` (zero disables the limit).
A local merge that needs to lint the whole repository shares this limit. Once
the merge is waiting, it gets the next free place ahead of ordinary waiters.
Running checks finish normally. A waiting merge holds a shared read lock. If
an ordinary job is checking that lock, the merge tries the next priority file
before it sleeps. Ordinary jobs check the priority files after reserving a
place and give it back if a merge is waiting. The merge releases priority as
soon as it gets a place, so other places remain usable. An unavailable priority
file causes a warning and leaves the ordinary limit in force. The merge still
checks a fresh tree with its own ESLint command and logs the wait separately.

Scoped merge checks, checks against the base branch alone, the separate push
checker, CI, staged-file hooks and direct ESLint invocations are outside this pool.

After 300 seconds waiting, or if the place files cannot be used, lint runs anyway.
The lint script reports this on stderr and the merge check records it in its log.
Validation returns `waitedForPlaceMs` and, when applicable, `ranWithoutPlace` or
`priorityUnavailable`. A client with a shorter deadline may stop waiting before
lint finishes. The [merge check](merge-check.md) includes this wait in its own
deadline. An incomplete check cannot approve a merge.

#### Reusing clean results locally

`bun run lint`, `bun run lint:strict` and full-workspace validation use the
checkout's own ESLint config and store results in `.cache/minsky-eslint/`.
ESLint still discovers the files on each run. A hit requires the same path, text,
rule and config sources, environment registry, installed tool dependencies,
runtime and applicable Prettier and EditorConfig settings. Timestamps do not
decide a hit.

ESLint always rechecks active import rules, so removing a target or changing a
package declaration can still produce an error in an unchanged file. A visible
warning or error, an inline rule setting or an unrecognized directive also
requires a fresh check.

For a file that mentions `eslint`, the cache uses the comments ESLint parsed.
If there are no directives or only supported disable and enable comments, a
local check with verified formatting can reuse the full result. The snapshot
keeps suppressed messages, locations, justifications, fixes and suggestions
together. These can contain source text. The file is private to the local
user, ignored by Git and excluded from the root Docker build context.

During those checks, ESLint can reuse a clean `prettier/prettier` result on its
own. All other rules still run. A formatter finding, even a suppressed one, must
be recomputed with its location and fix. Explicit formatter rule options,
executable Prettier configs and external formatter plugins require a fresh check.
This cache is separate from the one used by `format:check`.

A successful run replaces the snapshot atomically after checking the shared
inputs and directory settings again. A concurrent write may cost a cache hit.
An unreadable or damaged cache costs a fresh check.

Run `bun run lint --no-cache` to bypass reuse. Delete `.cache/minsky-eslint/`
to start cold. Local commands reject the native `--cache` flag because it can
miss changes outside the file. CI keeps its own cache and invalidates files
covered by import checks on every run. `lint:fix`, custom configs, subdirectories
without this checkout's config and older checkouts use ordinary ESLint. When
adding a rule that reads another file, include that input in
`eslint-rules/lint-inputs.js` or
exclude its scope from reuse in `eslint-rules/lint-cache.js`.

## Configuration Files

### Pre-commit Hook Configuration

- **`.husky/pre-commit`**: Main pre-commit script
- **`package.json`**: Test and script definitions
- **`.prettierrc.json`**: Code formatting configuration
- **`.lintstagedrc.json`**: Staged file patterns and commands
- **`eslint.config.js`**: Linting rules and configuration
- **`.gitleaks.toml`**: Secret scanning configuration

### Local test quality check

Run `bun lint:tests` from the repository root to reproduce CI's **Prevent Placeholder Tests** check. It scans tracked and untracked, non-ignored `.test.ts`, `.test.tsx` and `.test.js` files for placeholder assertions and comments. Each match includes the file and line number.

## Benefits and Impact

### Development Experience

- **Automatic Formatting**: No manual formatting work required
- **Fast Feedback**: Issues caught within seconds of commit attempt
- **Consistent Quality**: Same standards enforced for all contributors
- **Error Prevention**: Catches issues before they reach CI/CD

### Code Quality

- **Zero Test Failures**: 100% test passing requirement
- **Consistent Style**: Uniform code formatting
- **Security**: Prevents credential leaks
- **Best Practices**: Custom rules enforce project patterns

### Team Collaboration

- **Predictable Quality**: All committed code meets standards
- **Reduced Review Time**: Quality issues caught before review
- **Consistent Experience**: Same workflow for all developers
- **Documentation**: Well-documented process and troubleshooting

## Future Enhancements

### Planned Improvements

- **Incremental Testing**: Run only tests affected by changes
- **Performance Monitoring**: Track pre-commit execution times
- **Custom Rule Expansion**: Additional project-specific ESLint rules
- **Integration Test Gates**: Selective integration test execution

### Configuration Options

Future releases may include:

- Configurable hook severity levels
- Per-project hook customization
- Performance profiling and optimization
- Enhanced error reporting and guidance

## Contributing to Development Workflow

When modifying the development workflow:

1. **Test Changes Thoroughly**: Ensure hooks work across different scenarios
2. **Maintain Performance**: Keep execution time under 10 seconds
3. **Document Changes**: Update this guide and README
4. **Backwards Compatibility**: Ensure existing workflows continue working
5. **Error Handling**: Provide clear error messages and solutions

For questions about the development workflow or suggestions for improvements, please open an issue or contribute improvements via pull request.
