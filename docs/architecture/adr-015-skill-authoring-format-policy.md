# ADR-015: Skill Authoring Format Policy — Hybrid (TypeScript or Markdown), Location-Canonical

## Status

Accepted (2026-06-03). Narrows the earlier **TypeScript-first** decision ("TypeScript-first authoring for skills, rules, and agents"; Notion ADR https://www.notion.so/348937f03cb4811eb4bedb7057217dd3) for **skills** to "TS-or-MD, location-canonical." TypeScript remains a first-class, recommended option; it is not mandatory.

## Context

Minsky skills compile from canonical sources in `.minsky/skills/<name>/` to harness outputs at `.claude/skills/<name>/SKILL.md` and `.agents/skills/<name>/SKILL.md`. Skills come in **three authoring patterns**. Historical counts below are those when this ADR was decided (2026-06-02); as of the 2026-12-29 amendment below, `.claude/skills/` holds **0** sourceless orphans and `.minsky/skills/` holds 62 skills total — 9 `skill.ts` and 53 `SKILL.md` directories (39 Minsky-owned + 14 vendored with `_VENDORED.md`), plus 3 `references/*.md` files:

1. **TypeScript-sourced skills** (7) — `.minsky/skills/<name>/skill.ts` (via `defineSkill`), type-safe and schema-validated, compiling to SKILL.md.
2. **Markdown-only skills** (~43 at decision time) — had been written by hand directly as `.claude/skills/<name>/SKILL.md`, inside the harness-OUTPUT directory, with no `.minsky/` source. That is the situation this ADR corrects: such skills belong under `.minsky/skills/` as markdown sources (see Consequences), and prose skills need markdown support because forcing them into TypeScript has no functional payoff.
3. **Vendored community skills** (~12 at decision time; 14 as of 2026-12-29) — originally installed from upstream into `.claude/skills/<name>/` with a `_VENDORED.md` provenance marker; amended on 2026-12-29 to live under `.minsky/skills/<name>/SKILL.md` with `_VENDORED.md` alongside (see Decision and Amendment below). External installs (such as third-party skills installed outside this repository's `.minsky/skills/`) remain separate.

The earlier ADR committed to TypeScript-first authoring across skills/rules/agents. Two forces pull against a TS-only mandate for skills:

- **Empirical:** 43 of the skills were authored as markdown and work fine; forcing them to TS is a large mechanical migration with no functional payoff for skills that are pure prose.
- **Principal position:** canonicity comes from **location** (`.minsky/`), not from file format. `.claude/skills/` is a harness-output directory, not an authoring directory.

The compile pipeline reads both forms: `packages/domain/src/compile/targets/claude-skills.ts` discovers a skill directory when it contains a `skill.ts` or a `SKILL.md`, importing the TS module in the first case and parsing the markdown source in the second.

## Decision

**Skill authoring is HYBRID.** A canonical skill source lives under `.minsky/skills/<name>/` and may be EITHER:

- a **TypeScript** module (`skill.ts` via `defineSkill`) — type-safe, schema-validated, recommended for skills with structured metadata; OR
- a **markdown** source (`SKILL.md` / `content.md` + minimal metadata) — plain-text editable, appropriate for prose-dominant skills.

**Canonicity is by location, not format:** any source under `.minsky/skills/<name>/` is canonical. `.claude/skills/` is strictly compile-output-only (0 sourceless orphans, enforced by `packages/domain/src/compile/skill-source-coverage.test.ts`). Under `.agents/skills/`, Minsky-managed entries compiled from `.minsky/skills/` are also compile outputs, never canonical sources, while unrelated or linked third-party installations may coexist there untouched by Minsky's compiler.

**Repository-vendored community skills (amended 2026-12-29; supersedes the original 2026-06-03 `.claude/skills/` location exception):** community skills tracked in this repository live under `.minsky/skills/<name>/SKILL.md` alongside a `_VENDORED.md` provenance marker and compile to `.claude/skills/` and `.agents/skills/` like any other source (preserving arbitrary upstream YAML frontmatter and canonical directory names). Their **content** remains **upstream-canonical** — update them by refetching from the upstream source URL into `.minsky/skills/<name>/SKILL.md`, re-applying any documented local modifications in `_VENDORED.md`, and running `minsky compile`. `_VENDORED.md` stays beside the source (not emitted to outputs) and classifies the skill as `[vendored]` for the listing-description budget. By contrast, **external third-party installs** placed outside `.minsky/skills/` (for example user-level installs or external CLI installs in separate directories) are not authored under `.minsky/` and are not managed by Minsky's compile pipeline.

_(Historical note — superseded 2026-12-29: the original 2026-06-03 decision left repository-vendored skills directly in `.claude/skills/<name>/` without a `.minsky/skills/` source. That location exception was superseded once the compile pipeline preserved arbitrary frontmatter and folder names and `.claude/skills/` had to become 100% regenerable for `ask#9976`.)_

TypeScript stays first-class and recommended (type-safety + validation); markdown is an equally-canonical alternative. The decision does NOT force-migrate either the TS-sourced skills or the markdown skills.

## Consequences

- The compile pipeline needs a **markdown-source reader** alongside the TypeScript one; it has one, and preserves arbitrary upstream frontmatter and source folder names (PR #5023).
- All repository skills — both Minsky-owned markdown skills and repository-vendored skills (marked with `_VENDORED.md`) — live under `.minsky/skills/`, leaving `.claude/skills/` with 0 sourceless orphans. _(Supersedes the original 2026-06-03 consequence that excluded repository-vendored skills from `.minsky/skills/`.)_
- When both `skill.ts` and a markdown source exist for one skill, precedence must be defined; an ambiguous canonical source is an error/warn, not a silent pick.
- Manifest-based generalization of vendored skill management beyond per-directory `_VENDORED.md` markers remains a separate follow-up.
- The legacy `rules compile` vs new `compile` two-systems convergence question is separate; see ADR-016.
- `.minsky/rules/skill-authoring.mdc` documents the canonical authoring workflow that follows from this decision.

## References

- Skill-compile source-of-truth umbrella (compile-hardening and drift reconciliation preceded this decision)
- The earlier TypeScript-first authoring ADR (Notion, linked in Status)
- RFC: unify compile pipeline + third-party skill installer (vendored category)
- ADR-016 — two-compile-systems convergence (legacy `rules compile` vs new `compile`)

## Amendment (2026-12-29) — Vendored skills move under `.minsky/skills/<name>/` with `_VENDORED.md`

The principal's decision on `ask#9976` (`generate-at-setup`: stop committing compiled output trees) requires `.claude/skills/` to be 100% regenerable from `.minsky/skills/` with zero sourceless orphans. Leaving vendored skills hand-placed only in `.claude/skills/` would lose their only copy once `.claude/skills/` is untracked.

This amendment updates the vendored-skill location exception now that the skill compiler preserves arbitrary YAML frontmatter and canonical source directory names (PR #5023):

- **Location:** all 14 vendored community skills live under `.minsky/skills/<name>/SKILL.md` alongside a `_VENDORED.md` provenance marker (and the 2 previously sourceless hand-written reference files live under `.minsky/skills/<name>/references/`). `.claude/skills/` holds **0** sourceless orphans (62 compiled skills + 3 compiled reference files, enforced by `packages/domain/src/compile/skill-source-coverage.test.ts`).
- **Provenance and refresh:** content remains **upstream-canonical**. `_VENDORED.md` stays beside the source in `.minsky/skills/` (never emitted into `.claude/skills/` or `.agents/skills/`), records the upstream URL and commit SHA when known (or the vendored date with commit SHA explicitly marked unknown when unavailable at initial vendoring) plus any local modifications, and instructs updating `.minsky/skills/<name>/SKILL.md` followed by `minsky compile`.
- **Listing-budget classification:** `VENDORED_SKILL_MARKER` (`_VENDORED.md`) classifies the skill as `[vendored]` (`owned: false`) in both `claude-skills` compile and `scripts/skill-listing-budget.ts` — still counted toward the 18,500-char listing total, exempt from the 400-char owned description cap.
- **Future generalization:** manifest-based vendored skill management beyond per-directory `_VENDORED.md` markers remains a separate follow-up.
