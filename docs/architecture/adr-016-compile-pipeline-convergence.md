# ADR-016: Compile Pipeline Convergence — One `compile` System, Sunset Legacy `rules compile`

## Status

Accepted (2026-06-03).

## Context

Minsky has **two coexisting compile systems** that don't share a code path:

1. **Legacy `rules compile`** — command at `src/adapters/shared/commands/rules/compile-migrate-commands.ts`, implementation under `packages/domain/src/rules/compile/`. Targets: `agents.md`, `claude.md`, `cursor-rules`, `claude-rules` (path-scoped `.claude/rules/<name>.md` delivery for Claude Code). Unlike `cursor-rules`, which is carried forward by the phase-3 `.cursor/rules/` dedup work below, `claude-rules` is carried forward by phase 1 alongside `agents.md`/`claude.md`, since all three are monolithic/multi-file rule-consuming targets ported together. Reads **flat `.minsky/rules/*.mdc`** files. Writes the **monolithic `CLAUDE.md` / `AGENTS.md`** plus `.cursor/rules/<name>.mdc` and `.claude/rules/<name>.md`.

2. **New `compile`** — command at `src/adapters/shared/commands/compile/compile-commands.ts`, implementation under `packages/domain/src/compile/`. Targets: `claude-skills`, `claude-agents`, `cursor-rules-ts`. Reads **per-artifact definition sources** (`.minsky/skills/<name>/{skill.ts,SKILL.md}`, `.minsky/agents/<name>/agent.ts`, `.minsky/rules/<name>/rule.ts`). Writes `.claude/skills/`, `.claude/agents/`, `.cursor/rules/<name>.mdc`. Pre-commit staleness: `runCompileCheck` in `src/hooks/pre-commit.ts`.

The two overlap and the split is incoherent:

- **Both write `.cursor/rules/*.mdc`** — legacy from flat `.mdc` rule sources, new (`cursor-rules-ts`) from `<name>/rule.ts` sources. The `cursor-rules-ts.ts` header documents this coexistence: "Both may write to `.cursor/rules/` but to different files."
- **Rules are split across two source formats and two pipelines** (~51 flat `.minsky/rules/*.mdc` files when this ADR was written, 54 now, in legacy; `<name>/rule.ts` in new).
- **Skills and agents** live only in the new system.
- **The monolithic `CLAUDE.md` / `AGENTS.md`** generation lives only in legacy.
- **Two pre-commit staleness checks** would both have to run and be maintained.

This dual-system state is a recurring source of confusion (which command regenerates which output?): the new system went for weeks with no staleness guard, and the `rules compile` vs `compile` distinction is non-obvious (`rules compile` with no `--target` does the monolithic compile, NOT the per-rule `.cursor/rules` generation).

## Decision

**Converge onto the new `compile` system as the single compile pipeline, and sunset the legacy `rules compile` system.**

The new `compile` system becomes the one pipeline for all behavioral-artifact compilation — skills, agents, AND rules — across all source formats (TypeScript `<name>/X.ts` and the hybrid markdown/`.mdc` forms per ADR-015) to all targets (per-artifact harness outputs, the monolithic `CLAUDE.md`/`AGENTS.md`, and `.cursor/rules/`). The legacy `rules compile` command and `packages/domain/src/rules/compile/` implementation are deprecated and removed once every legacy target is served by the new system.

This matches the established direction: `.minsky/`-canonical authoring (the earlier TypeScript-first ADR), ADR-015's hybrid (TS-or-markdown) location-canonical policy, and the per-artifact-definition model the new `compile` already implements for skills and agents.

## Consequences

- This is a **multi-phase migration**, tracked as an epic:
  1. New `compile` gains monolithic `claude.md` / `agents.md` targets (byte-parity verified against legacy before switching).
  2. New `compile` handles the ~51 flat `.minsky/rules/*.mdc` rules — preferably via a flat-`.mdc` reader mirroring the hybrid SKILL.md reader, rather than forcing migration to `<name>/rule.ts`.
  3. Deduplicate the `.cursor/rules/` writers (`cursor-rules` + `cursor-rules-ts`) into one.
  4. Consolidate the two pre-commit staleness checks into one.
  5. Remove/deprecate `rules compile`; update CLAUDE.md `§Build & Test` and docs.
- **Until the migration completes, both systems coexist** — the `cursor-rules` / `cursor-rules-ts` dual-write continues (to distinct files). The `rules compile` COMMAND still exists until phase 5.
- Retiring the `rules compile` command is a **contract change** — phase 5 must enumerate consumers (CLAUDE.md `§Build & Test`, `docs/*`, any `scripts/` or `.github/` invocations) per the contract-propagation discipline.

### Phase 4 shipped (2026-09-11)

Phase 4 is complete. `claude.md`, `agents.md` and `claude-rules` run through the new-pipeline `runCompileCheck`, and the legacy `runRulesCompileCheck` and its `rules-compile-check` interceptor entries are gone. `src/hooks/pre-commit.ts` runs exactly ONE compile-staleness step, over all seven targets (`claude-skills`, `cursor-rules-ts`, `claude-agents`, `claude-hooks`, `claude.md`, `agents.md`, `claude-rules`), carrying the `MINSKY_SKIP_SIZE_BUDGET` override. The classifier tests (`src/hooks/compile-check.test.ts`) match the `[compile --check]` marker prefix.
The `claude-agents` source-of-truth drift (excluded from the new staleness check when it was introduced) has been reconciled.

### Amendment (2026-12-30): Pre-commit compile-in-place for untracked outputs

Under [ADR-050](adr-050-generated-files-untracked.md), compiled rules and Claude agent outputs (`/CLAUDE.md`, `/AGENTS.md`, `/.claude/rules/`, `/.claude/agents/`, `/.cursor/rules/*.mdc`) are gitignored and no longer committed to git. `runCompileCheck` in `src/hooks/pre-commit.ts` now splits declared targets into gitignored/untracked targets versus still-tracked targets:

- Before compiling, `assertStagedCompileInputsMatchWorktree` rejects partially staged rule, agent, or `.minsky/config.yaml` inputs (and unstaged sibling rule edits when rules are staged) so unstaged working-tree edits cannot mask a broken or oversized staged source.
- Gitignored, untracked targets are regenerated in place on disk without staging them, then verified with `compile --check` alongside still-tracked targets so unreadable rule sources, aggregate size budgets, per-rule ceilings, and `MINSKY_SKIP_SIZE_BUDGET` remain enforced identically.
- `duplicate-generated-content-check` runs immediately after `compile-check` and scans the freshly generated on-disk `CLAUDE.md` and `AGENTS.md` in the same commit run alongside staged watched outputs.

### Rule-source ambiguity policy (Phase 2)

The new pipeline's rule reader (`packages/domain/src/compile/rule-sources.ts`) discovers two authoring forms under `.minsky/rules/`: a flat `<name>.mdc` file and a `<name>/rule.ts` module. When BOTH exist for the same rule name the source is **ambiguous** and is **skipped with a `log.warn`** (`[compile:cursor-rules-ts] skipping "<name>": ... ambiguous canonical source; keep exactly one format`) rather than silently preferring one format — mirroring the skills-reader policy for a directory that carries both a `skill.ts` and a `SKILL.md`. The same warn-on-skip discipline covers a broken `rule.ts` import, a schema-invalid definition, and a `dirName`≠`rule.name` mismatch: a skipped source is never swallowed silently. The ambiguity case is currently latent: no `rule.ts` sources exist yet (verified: no subdirectories under `.minsky/rules/`). The `cursor-rules-ts` target still EMITS only TS-sourced rules in Phase 2; emitting the flat-`.mdc` rules (and deduplicating against the legacy writer) is Phase 3.

## References

- ADR-015 — hybrid, location-canonical authoring (the flat-`.mdc` reader in phase 2 mirrors the SKILL.md reader)
- Skill-compile source-of-truth umbrella
- RFC: unify compile pipeline + third-party installer (a DISTINCT axis: Minsky-vs-third-party, not legacy-vs-new-compile)
- The earlier TypeScript-first authoring ADR (the `.minsky/`-canonical direction this convergence completes)
