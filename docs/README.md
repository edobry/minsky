# Minsky documentation

Implementation and operational reference for Minsky — the exocortex / principal substrate the top-level [README](../README.md) describes. Strategic memos, position papers, and incident records live in Notion (Minsky workspace); per-task history lives in the Minsky task DB and GitHub PRs. This directory is the code-adjacent layer: setup, configuration, migration, ops, testing patterns, architecture references.

For the brand foundation (locked myth, cultural code, vocabulary), see the [`minsky-brand`](../.claude/skills/minsky-brand/SKILL.md) skill. For operational tokens (typography, color, motion, contrast), see [`brand-system.md`](./brand-system.md). For the documentation taxonomy that places each artifact in its slot (ADR / RFC / position paper / engineering guide / architecture reference / etc.), see [`CLAUDE.md §Documentation Taxonomy`](../CLAUDE.md#documentation-taxonomy).

## Getting Started

- [**Main README**](../README.md) — project overview, installation, and basic usage
- [**CONTRIBUTING.md**](../CONTRIBUTING.md) — TypeScript dev setup, testing, and the project record stack
- [**AGENTS.md**](../AGENTS.md) — instructions for AI agents working in this codebase
- [**CLAUDE.md**](../CLAUDE.md) — Claude Code instructions compiled from the same rules
- [**Grok Build and Cursor setup**](../README.md#setting-up-grok-build-or-cursor) — rules, skills, MCP, memory search, and folder trust
- [**Local shared MCP daemon**](./local-mcp-daemon.md) — Cursor and Grok Build shim, trust, and desktop approval
- [**Disk space of `node_modules`**](./bun-optimization-setup.md) — how Bun shares packages between workspaces, and why the defaults stay

## Core Concepts

- [**Domain Concepts**](../packages/domain/src/concepts.md) — Core Minsky concepts (Repository, Session, Workspace)
- [**Theory of Operation**](./theory-of-operation.md) — How cybernetic theory maps to code modules (VSM, environmental pre-delegation)
- [**Architecture Overview**](./architecture.md) — System architecture, command registry, persistence, DI

## Feature Documentation

### Session Management

- [**Persistence Migration Guide**](./sessiondb-migration-guide.md) — Postgres schema migrations and restoring session data from a JSON backup
- [**Persistence Troubleshooting Guide**](./sessiondb-troubleshooting.md) — Diagnosing and resolving Postgres persistence issues
- [**Postgres Persistence Configuration**](./persistence-configuration.md) — Pool sizing, retry policy, and graceful shutdown for the Postgres backend

### Task Management

- [**Multi-Backend User Guide**](./multi-backend-user-guide.md) — Complete guide to the multi-backend task system
- [**Multi-Backend Quick Reference**](./multi-backend-quick-reference.md) — Command reference and cheat sheet
- [**Tasks Dependencies**](./tasks-dependencies.md) — Task dependency model and CLI
- [**Main Goals That Stand Still**](./standing-goals.md) — The mark that makes a task a chat's main goal, and the check whether it moves (`tasks main-goal`)
- [**Direction Lists**](./direction-lines.md) — The list of what the principal wants in an area, and the lines of it that the task commands show an agent (`tasks direction`)
- [**Standing Pointings**](./standing-pointings.md) — Saved-query pointings and the capped, unordered candidate set (`tasks pointings`)
- [**Computed Autonomy Class**](./autonomy-class.md) — principal-gated / pull-only / contained, computed never stored; the consumer-side default-deny in `tasks_available`

### MCP Integration

- [**Shared Command Registry**](./architecture.md#1-shared-command-registry) — How CLI and MCP interfaces share the same command definitions
- [**MCP Server**](../CONTRIBUTING.md#running-the-mcp-server) — How to start and inspect the MCP server locally
- [**MCP Schema Composition Guide**](./mcp-schema-composition-guide.md) — Schema patterns for MCP tools
- [**MCP Error Codes**](./mcp-error-codes.md) — Structured `error.data.code` values and how `session.pr.merge` classifies failures

### Git Workflows

- [**PR Workflow**](./pr-workflow.md) — Pull request preparation and approval workflows
- [**The check before a merge**](./merge-check.md) — why a merge was refused, what to do, and how to switch the check off

### Configuration

- [**Configuration Guide**](./configuration-guide.md) — Configuration overview
- [**Short Always-Loaded Text**](./short-always-loaded-text.md) — The `compile.shortText` setting: how to switch it on and back
- [**Configuration Validation Guide**](./configuration-validation-guide.md) — Validation patterns
- [**Repository Configuration**](./repository-configuration.md) — Repository backend configuration
- [**Packs**](./packs.md) — The provisional `packs` setting and the table of what Minsky ships into a project
- [**GitHub App Bot Setup**](./github-app-bot-setup.md) — Configure GitHub App bot identity (`minsky-ai[bot]`) for automated PR reviews
- [**GitHub Issues Backend Guide**](./github-issues-backend-guide.md) — GitHub Issues task backend setup

## Architecture & Development

### Development Workflow

- [**Development Workflow**](./development-workflow.md) — Pre-commit hooks, testing, and quality gates

### Testing

For all testing decisions (where to put tests, how to mock, what to test) see the
`testing-guide` skill (`.claude/skills/testing-guide/SKILL.md`). Mocking utilities
live in `src/utils/test-utils/`. Architecture-level docs:

- [**Test Architecture Documentation**](./test-architecture-documentation.md) — Architecture of the test infrastructure

### Architecture (subdirectory)

- [`docs/architecture/`](./architecture/) — ADRs and architecture deep-dives.

## Migrations

- [**Domain Schema Architecture**](./domain-schema-architecture.md) — Domain schema design

## Conventions

- [**ASCII-Only Code Symbols**](#) — see CLAUDE.md (project-wide ASCII rule)
- [**Variable Naming Guide**](./VARIABLE_NAMING_GUIDE.md) — Variable naming conventions
- [**`as unknown` Prevention**](./as-unknown-prevention-guidelines.md) — Guidelines against unsafe `as unknown` casts
- [**Logging**](./logging.md) — Logging configuration and patterns

## Operations

- [**Deploy Minsky to Railway**](./deploy-minsky-railway.md) — Railway deploy procedure for hosted Minsky MCP
- [**Previewing local capacity history**](./conductor-history.md) — Dry-run report of Codex quota coverage and Claude consumption from local files
- [**Dispatch ledger**](./conductor-dispatch-ledger.md) — opt-in local record of dispatch decisions and outcomes, with the pre-routing baseline
- [**Capacity assessment**](./conductor-capacity.md) — on-demand local check of provider usage allowances (`capacity.assess`) and its limits
- [**Worker recommendation**](./conductor-recommend.md) — advisory account and model recommendation for a proposed worker (`capacity.recommend`), its ranking and evidence limits
- [**Claude worker handoff**](./conductor-handoff.md) — prepare-only handoff of a task from Codex to a Claude worker (`tasks.prepare-claude-handoff`)

## Reference

### Command Categories

- **Session Management**: `minsky session start|list|get|delete|dir|update|pr|approve`
- **Task Management**: `minsky tasks list|get|create|status|spec|migrate`
- **Git Operations**: `minsky git clone|branch|summary|prepare-pr`
- **Rules Management**: `minsky rules list|get|create|update|search|delete`
- **Configuration**: `minsky config list|show`
- **Project Setup**: `minsky init`
- **MCP Server**: `minsky mcp start`

### Rules a new project receives

`minsky init` installs two kinds of rule and tells you which is which:

- **Base** rules are not declinable — Minsky's own workflows depend on them.
- **Optional** rules are installed too, and you can turn any of them off. `init` lists them with
  a one-line description each, on stdout and in the MCP tool result.

Declining is per-rule and reversible at any time:

```bash
minsky rules disable --id <id>   # or: minsky rules enable --id <id>
minsky compile              # regenerates .claude/rules, .cursor/rules, AGENTS.md
```

For scripted or CI onboarding, decide at init time instead — this writes the same config the
commands above write:

```bash
minsky init --backend minsky --disable json-parsing,git-safety
```

Optional rules stay installed until you remove them, so a project nobody reviews keeps the full
set. `minsky rules config` shows what is currently selected.

### Which files to commit

The sources under `.minsky/` (the config, the rules, the skills) are the project's own and are
committed. The files Minsky generates from them for your harness (in `.claude/rules/`,
`.claude/skills/`, `.cursor/rules/` and the like) are not: `minsky init` writes one marked block
into `.gitignore` that names each of them, and they are regenerated on each machine with
`minsky compile` (after editing a source, after a pull) or `minsky setup` (after a fresh clone).
A file you wrote yourself in one of those folders is yours and is not ignored.
`.minsky/config.local.yaml` holds one machine's settings and is not meant to be committed. Both
commands print the lists; the project README has the details under "What to commit".

### Backend Types

- **Task Backends**: `minsky`, `github-issues`
- **Repository Backends**: `local`, `remote`, `github`
- **Session Storage Backends**: `postgres` only; SQLite is not supported (see [ADR-018](./architecture/adr-018-domain-persistence-pattern.md))

### Key File Locations

- **Main Configuration**: `.minsky/config.yaml`
- **Task Specs**: stored in the Minsky task DB (browse via `mcp__minsky__tasks_*`)
- **Rules Directory**: `.minsky/rules/` (source). `.cursor/rules/` is generated output.
- **Session Storage**: `~/.local/state/minsky/sessions/`
- **AI Agent Memory**: Minsky DB (`memory_search`); not `~/.claude/projects/.../memory/`

## Contributing to Documentation

When updating documentation:

- Keep examples runnable against the current codebase. If a doc claims a tool/utility exists, verify it does.
- Update cross-references when moving content; search the repo for the old path before deleting or renaming a doc.
- Prefer linking from this index over duplicating content in multiple places.
- Per-machine, ephemeral, or task-specific documentation does not belong here — that lives in tasks (DB), PRs (GitHub), or memories.
