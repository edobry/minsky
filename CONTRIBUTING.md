# Contributing to Minsky

This guide is for TypeScript developers who want to contribute to Minsky. It covers
setup, testing, code patterns, and the development workflow.

For AI agent instructions, see [AGENTS.md](AGENTS.md) and [CLAUDE.md](CLAUDE.md).

## Getting Started

### Prerequisites

- **Bun** (runtime and package manager) — install from https://bun.sh
- **Git**
- **PostgreSQL with pgvector** (optional) — only needed for embedding-related features

### Setup

```bash
git clone https://github.com/edobry/minsky.git
cd minsky
bun install
bun link   # makes the `minsky` CLI available globally
```

After `bun link`, you can run `minsky` directly from any directory.

## Running Tests

The test suite uses Bun's built-in test runner. `bunfig.toml` configures
`tests/setup.ts` as a global preload, which mocks the logger and suppresses
console output during runs. No explicit `--preload` flag is needed.

```bash
# Pre-push gate: change-scoped selection, plus tests that look at whole folders.
# Do not use a bare bun test for this suite.
bun scripts/run-tests-gated.ts

# Full main list, as CI does (still not integration, hooks, or reviewer suites)
MINSKY_PREPUSH_FULL_SUITE=1 bun scripts/run-tests-gated.ts

# Narrow run on one file or a subdirectory that is not ./src itself
bun test --preload ./tests/setup.ts --timeout=15000 <path>

# Watch mode (re-runs on file changes)
bun run test:watch

# Integration tests (requires database and external services)
bun run test:integration

# Same gated runner as pre-push; not the integration suite
bun run test:all

# Coverage report
bun run test:coverage
```

### Debug mode

Set `DEBUG_TESTS=1` to disable console mocking and see full output:

```bash
DEBUG_TESTS=1 bun test --preload ./tests/setup.ts --timeout=15000 src/domain/tasks
```

## Testing Patterns

Minsky uses **constructor injection** with fake implementations — not `mock.module()`.
The ESLint rule `custom/no-global-module-mocks` enforces this: `mock.module()` is
banned in test files (the one exception is `tests/setup.ts` for the logger).

### The fake provider pattern

Define a plain object that satisfies the interface, pass it via the constructor:

```ts
import { describe, expect, test, beforeEach } from "bun:test";
import { TaskRoutingService } from "../../src/domain/tasks/task-routing-service";
import type { TaskGraphService } from "../../src/domain/tasks/task-graph-service";
import type { TaskServiceInterface } from "../../src/domain/tasks/taskService";

const mockTaskGraphService: TaskGraphService = {
  listDependencies: async (taskId: string) => [],
  listDependents: async () => [],
  addDependency: async () => {},
  removeDependency: async () => {},
  getAllRelationships: async () => [],
  getRelationshipsForTasks: async () => [],
} as unknown as TaskGraphService;

const mockTaskService: TaskServiceInterface = {
  listTasks: async () => [],
  getTask: async () => null,
} as unknown as TaskServiceInterface;

describe("TaskRoutingService", () => {
  let service: TaskRoutingService;

  beforeEach(() => {
    // Inject fakes through the constructor — no module mocking needed
    service = new TaskRoutingService(mockTaskGraphService, mockTaskService);
  });

  test("finds available tasks", async () => {
    const result = await service.findAvailableTasks({ statusFilter: ["TODO"], limit: 10 });
    expect(result).toEqual([]);
  });
});
```

Key principles:

- Fake objects implement only the methods the test exercises.
- Use `as unknown as InterfaceType` when the fake is intentionally partial.
- Never use `mock.module()` outside of `tests/setup.ts`.
- Tests must not touch the real filesystem, real SQLite, or real git repos — the
  `custom/no-real-fs-in-tests` lint rule enforces this.

## Adding New Commands

Minsky uses a **shared command registry** (`src/adapters/shared/command-registry.ts`).
A command defined once in the registry is automatically available in both the CLI
and the MCP server — no adapter duplication required.

### Steps to add a command

1. **Define the command** using `defineCommand` with a Zod parameter schema:

```ts
import { z } from "zod";
import { defineCommand, CommandCategory } from "../command-registry";

export const myCommand = defineCommand({
  id: "tasks.my-command",
  category: CommandCategory.TASKS,
  name: "my-command",
  description: "Does something useful",
  parameters: {
    taskId: {
      schema: z.string(),
      description: "The task ID to operate on",
      required: true,
    },
    force: {
      schema: z.boolean().default(false),
      description: "Skip confirmation",
      required: false,
    },
  },
  execute: async (params, ctx) => {
    // params.taskId and params.force are fully typed
    return { result: "done" };
  },
});
```

2. **Register it** in the appropriate commands file under
   `src/adapters/shared/commands/`. Browse that directory for examples of existing
   command groups.

3. **No CLI or MCP adapter changes needed** — the registry wires both automatically.

See `src/adapters/shared/` for the full set of existing commands organized by domain.

## Code Style

- **TypeScript strict mode** — no implicit `any`, strict null checks
- **Double quotes** for strings
- **2-space indentation**
- **100-character line width**
- **ES5 trailing commas** (objects, arrays, function parameters)
- **LF line endings**
- **Template literals** preferred over string concatenation (`prefer-template` is an error)
- **No `var`** — use `const` or `let`

Run the formatter and linter:

```bash
bun run format:check   # check formatting (Prettier)
bun run format:all     # format and auto-fix lint issues
bun run lint           # ESLint only
bun run typecheck      # @typescript/native-preview --noEmit (root tsconfig + src/cockpit/web/tsconfig.json)
bun run validate-all   # run all checks (format + lint + typecheck + tests)
```

### Custom ESLint rules

The project enforces 12 custom rules under the `custom/` prefix:

| Rule                            | Level | Purpose                                         |
| ------------------------------- | ----- | ----------------------------------------------- |
| `no-underscore-prefix-mismatch` | error | Underscore prefix must match actual usage       |
| `no-jest-patterns`              | error | Prevents Jest API usage (project uses Bun test) |
| `no-real-fs-in-tests`           | warn  | Tests must not touch the real filesystem        |
| `no-global-module-mocks`        | error | `mock.module()` banned outside `tests/setup.ts` |
| `no-unreliable-factory-mocks`   | warn  | Prevents async factory race conditions          |
| `no-cli-execution-in-tests`     | warn  | Flags architectural violations in tests         |
| `no-magic-string-duplication`   | warn  | Encourages extracting repeated string literals  |
| `no-unwaited-async-factory`     | error | Prevents unwaited async factory calls           |
| `no-singleton-reach-in`         | warn  | Keeps singleton resolution in composition roots |
| `no-tests-directories`          | warn  | Encourages co-located test files                |
| `no-unsafe-git-exec`            | error | All git operations must have timeout protection |
| `no-excessive-as-unknown`       | warn  | Discourages overuse of `as unknown` casts       |

## Rules Storage Model

Minsky rules are authored in `.minsky/rules/` and compiled to harness-specific outputs
(`.cursor/rules/`, `AGENTS.md`, `CLAUDE.md`). The split matters:

- **`.minsky/rules/`** — canonical source. Edit rule files here. `minsky rules create`
  lands new rules here by default.
- **`.cursor/rules/`** — compile output, regenerated from `.minsky/rules/` by
  `minsky compile`. Do not hand-edit — changes will be overwritten on the next compile.
- **`AGENTS.md`, `CLAUDE.md`** — monolithic compile outputs; same "don't hand-edit"
  rule applies. Both are in `.prettierignore` so Prettier doesn't fight the compiler.

The pre-commit hook step 9 (see below) enforces that the committed `.cursor/rules/` and
`AGENTS.md` match what the compiler would produce from `.minsky/rules/`. If you edit
a rule, re-run `minsky compile` and commit both locations together.

**Migrating an existing project** from `.cursor/rules/`-as-source to `.minsky/rules/`-as-source:

```bash
bun run minsky rules migrate        # copies .cursor/rules/*.mdc → .minsky/rules/*.mdc
minsky compile    # regenerate declared outputs, including .cursor/rules/
git add .minsky/rules/ .cursor/rules/
```

After migration, `.minsky/rules/` is authoritative. `minsky rules migrate --dry-run`
shows what would change without writing, and `--force` overwrites any existing files
in the destination.

## TypeScript-First Compile Pipeline

Skills, agents, and rules can all be authored as TypeScript modules using the
`@minsky/definitions` factories, then compiled to the harness-specific formats Claude
Code and Cursor expect. The pipeline ships three targets (mt#913) — pick whichever
matches the kind of artifact you are authoring:

| Target            | Source                           | Output                           | Format                    |
| ----------------- | -------------------------------- | -------------------------------- | ------------------------- |
| `claude-skills`   | `.minsky/skills/<name>/skill.ts` | `.claude/skills/<name>/SKILL.md` | Agent Skills YAML + body  |
| `claude-agents`   | `.minsky/agents/<name>/agent.ts` | `.claude/agents/<name>.md`       | Claude Code agent format  |
| `cursor-rules-ts` | `.minsky/rules/<name>/rule.ts`   | `.cursor/rules/<name>.mdc`       | Cursor `.mdc` rule format |

Run one target at a time:

```bash
bun run minsky compile --target claude-skills       # compile all skills
bun run minsky compile --target claude-agents       # compile all agents
bun run minsky compile --target cursor-rules-ts     # compile all TS-authored rules
bun run minsky compile --target <id> --check        # exit non-zero if output is stale
bun run minsky compile --target <id> --dry-run      # print what would change
```

### Invariant: directory name must equal the definition's `name`

For each target, the source directory name must equal the `name` declared in the
TypeScript definition. For example, `.minsky/agents/implementer/agent.ts` must set
`agent.name: "implementer"`. Definitions that violate this invariant are silently
skipped during compile (pushed to `definitionsSkipped` in the result).

Why: `listOutputFiles` (which powers `--check`) only sees directory names — it cannot
load every definition to discover the declared name. Enforcing equality keeps the
check and compile paths in lockstep without an expensive load-all step.

### Coexistence with the legacy `rules compile`

The current command is `minsky compile`. The older `rules compile` path reads flat
`.minsky/rules/*.mdc` files and writes to the same `.cursor/rules/` directory. It
predates the TS-first pipeline.

Both pipelines can operate safely on `.cursor/rules/`: the legacy `--check` filters
out TS-owned rule IDs (those with a `.minsky/rules/<name>/rule.ts` source) before
comparing content or doing orphan detection. Until all rules migrate to TypeScript
sources (tracked separately), the two pipelines coexist.

### Shared output directories

`.claude/skills/`, `.claude/agents/`, and `.cursor/rules/` all host hand-authored
artifacts alongside compile output. Targets declare `sharedOutputDirectory: true` so
`--check` skips orphan detection — a hand-authored SKILL.md next to a compiled one is
not a stale file.

### Migrating existing `.cursor/rules/` to TS sources

See the preceding "Rules Storage Model" section for the one-time migration from
`.cursor/rules/`-as-source to `.minsky/rules/*.mdc`-as-source (mt#588 / mt#1090).
Migrating further from `.mdc` sources to `rule.ts` sources is a separate follow-on and
not automated yet.

## Pre-commit Hooks

Husky runs a TypeScript pre-commit hook (`src/hooks/pre-commit.ts`) that enforces
quality gates in order from fastest to slowest:

1. **Code formatting** — Prettier via lint-staged (staged files only, ~1s)
2. **Completion-manifest regeneration** — runs `bun run build:completion-manifest`
   and re-stages `src/generated/completion-manifest.json` if it changed (~1s). Unlike
   the compile-staleness checks below, this step auto-fixes and re-stages instead of
   blocking — the manifest is a mechanically derived structural artifact with no
   editorial content, so there is nothing for a contributor to manually remediate.
3. **Variable naming check** — underscore prefix mismatch detection (~1s)
4. **TypeScript type checking** — `tsgo --noEmit` (~1.5s)
5. **ESLint** — full lint with zero-error gate (~5–10s); console-usage rules
   (`custom/no-raw-console`) are enforced here, not as a standalone pass
6. **Secret scanning** — gitleaks (~2–3s)
7. **Fast tests only** — the full unit suite is not run in pre-commit; pre-push runs the change-scoped gated suite
8. **ESLint rule tests** — tests for the custom lint rules
9. **Compile staleness check** — runs `minsky compile --check` over every opted-in
   target (CLAUDE.md, AGENTS.md, `.claude/`, `.cursor/rules/`, `.codex/`). If an output
   is out of date relative to its source under `.minsky/`, the commit is blocked with a
   message naming the target. Remediation: run `minsky compile --target <target>` and
   stage the regenerated output. Skipped when the commit stages no source, no output and
   no compiler code (the list is in `src/hooks/compile-check-inputs.ts`).

The **commit-msg** hook validates commit message format (Conventional Commits style:
`type(scope): description`). It runs automatically via `.husky/commit-msg` on every
commit. To validate a message manually without committing, run it directly against a
message file: `bun src/hooks/commit-msg.ts <path-to-message-file>` — e.g.
`bun src/hooks/commit-msg.ts .git/COMMIT_EDITMSG` to re-check the most recent commit
message.

The **pre-push** hook runs `bun scripts/run-tests-gated.ts` before pushing to the remote. That gate is change-scoped by default. `MINSKY_PREPUSH_FULL_SUITE=1` runs the full main list.

If a hook fails, fix the reported issue and re-stage — the commit has not been
created yet, so there is no need to amend.

## Development Workflow

Minsky uses **sessions** for all development work. A session is an isolated git
clone on a dedicated branch.

### Typical flow

```bash
# Create a task (optional — for tracked work)
minsky tasks create "My feature" --description "..."

# Start a session (creates a branch and working directory)
minsky session start --task <task-id>
# or for untracked work:
minsky session start --name my-feature

# The session directory is printed — work there
cd ~/.local/state/minsky/sessions/<session-id>/

# Edit files, run tests...
bun scripts/run-tests-gated.ts
bun run validate-all

# Commit (use the minsky CLI, not bare git)
minsky session commit -m "feat: add my feature"

# Open a PR
minsky session pr create --title "feat: my feature" --type feat
```

Session directories are at `~/.local/state/minsky/sessions/<uuid>/`. Each session
tracks its own branch (`task/<backend>-<id>` format).

After a PR is merged, delete the session and start a fresh one for any follow-up
work — sessions are frozen after merge.

## Running the MCP Server

Minsky can run as an MCP (Model Context Protocol) server, exposing all commands
as MCP tools:

```bash
bun run src/cli.ts mcp start
```

You can inspect the MCP server using the official MCP inspector:

```bash
npx @modelcontextprotocol/inspector bun run src/cli.ts mcp start
```

## Architecture

See [docs/architecture.md](docs/architecture.md) for a full description of the
layered architecture (Domain → Adapters → Infrastructure), the command registry
pattern, and the DI container design.

## Project records

There is no `CHANGELOG.md` in this repo. The project's record stack lives in
the following surfaces, each with a different scope:

- **Tasks** (Minsky DB) — every change is scoped to a task, with a spec, success
  criteria, acceptance tests, and status history. Browse via
  `mcp__minsky__tasks_list` / `mcp__minsky__tasks_get` or the CLI equivalent.
- **Pull requests** (GitHub) — per-change reviewer audit and merge events,
  authoritative for what code shipped when.
- **Memories** (Minsky DB, `memory_search`) — durable cross-conversation
  feedback and context for AI agents working in this repo.
- **Notion** — strategic memos, position papers, and incident logs (e.g., the
  2026-04-26 mitigation-tier incident memo).

A user-facing release notes surface (e.g., GitHub Releases) is a separate
concern; if one is added later it should be sourced from PR titles + task
metadata, not from a hand-maintained changelog.

## Further Reading

- [README.md](README.md) — project overview and quick-start
- [AGENTS.md](AGENTS.md) — instructions for AI agents working in this codebase
- [CLAUDE.md](CLAUDE.md) — Claude Code instructions compiled from the same rules
- [docs/](docs/) — architecture decisions, design documents, and ADRs
