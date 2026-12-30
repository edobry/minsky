# ADR-015: Skill Authoring Format Policy — Hybrid (TypeScript or Markdown), Location-Canonical

## Status

Accepted (2026-06-03). Narrows the earlier **TypeScript-first** decision ("TypeScript-first authoring for skills, rules, and agents"; Notion ADR https://www.notion.so/348937f03cb4811eb4bedb7057217dd3) for **skills** to "TS-or-MD, location-canonical." TypeScript remains a first-class, recommended option; it is not mandatory.

## Context

Minsky skills compile from canonical sources in `.minsky/skills/<name>/` to harness outputs at `.claude/skills/<name>/SKILL.md` and `.agents/skills/<name>/SKILL.md`. Skills come in **three authoring patterns**. Historical counts below are those when this ADR was decided (2026-06-02); as of the 2026-12-29 amendment below, `.claude/skills/` holds **0** sourceless orphans and `.minsky/skills/` holds 62 skills total — 9 `skill.ts` and 53 `SKILL.md` directories (39 Minsky-owned + 14 vendored with `_VENDORED.md`), plus 3 `references/*.md` files:

1. **TypeScript-sourced skills** (7) — `.minsky/skills/<name>/skill.ts` (via `defineSkill`), type-safe and schema-validated, compiling to SKILL.md.
2. **Markdown-only skills** (~43 at decision time) — had been written by hand directly as `.claude/skills/<name>/SKILL.md`, inside the harness-OUTPUT directory, with no `.minsky/` source. That is the situation this ADR corrects: such skills belong under `.minsky/skills/` as markdown sources (see Consequences), and prose skills need markdown support because forcing them into TypeScript has no functional payoff.
3. **Vendored community skills** (~12) — installed from upstream into `.claude/skills/<name>/` with a `_VENDORED.md` provenance marker (upstream-canonical); a separate `skills` CLI (skills.sh) installer path lands third-party skills in `.agents/skills/`.

The earlier ADR committed to TypeScript-first authoring across skills/rules/agents. Two forces pull against a TS-only mandate for skills:

- **Empirical:** 43 of the skills were authored as markdown and work fine; forcing them to TS is a large mechanical migration with no functional payoff for skills that are pure prose.
- **Principal position:** canonicity comes from **location** (`.minsky/`), not from file format. `.claude/skills/` is a harness-output directory, not an authoring directory.

The compile pipeline reads both forms: `packages/domain/src/compile/targets/claude-skills.ts` discovers a skill directory when it contains a `skill.ts` or a `SKILL.md`, importing the TS module in the first case and parsing the markdown source in the second.

## Decision

**Skill authoring is HYBRID.** A canonical skill source lives under `.minsky/skills/<name>/` and may be EITHER:

- a **TypeScript** module (`skill.ts` via `defineSkill`) — type-safe, schema-validated, recommended for skills with structured metadata; OR
- a **markdown** source (`SKILL.md` / `content.md` + minimal metadata) — plain-text editable, appropriate for prose-dominant skills.

**Canonicity is by location, not format:** any source under `.minsky/skills/<name>/` is canonical; `.claude/skills/<name>/SKILL.md` is ALWAYS a compile output, never the canonical source.

**Exception — vendored community skills:** skills installed from upstream (marked by `_VENDORED.md`, or installed via the `skills` CLI into `.agents/skills/`) are **upstream-canonical** — they are NOT authored under `.minsky/` and are NOT compiled from it. Their source of truth is the upstream repo (update by refetching from the source URL). Unified handling of vendored skills across the compile pipeline and the third-party installer is an open RFC.

TypeScript stays first-class and recommended (type-safety + validation); markdown is an equally-canonical alternative. The decision does NOT force-migrate either the TS-sourced skills or the markdown skills.

## Consequences

- The compile pipeline needs a **markdown-source reader** alongside the TypeScript one; it has one.
- Markdown-only skills are backfilled as markdown sources under `.minsky/skills/`, EXCLUDING vendored skills (backfilling those would falsely claim authorship and break refetch-update).
- When both `skill.ts` and a markdown source exist for one skill, precedence must be defined; an ambiguous canonical source is an error/warn, not a silent pick.
- Vendored-skill source-of-truth and the compile/installer unification remain open (the RFC above).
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
- **Provenance and refresh:** content remains **upstream-canonical**. `_VENDORED.md` stays beside the source in `.minsky/skills/` (never emitted into `.claude/skills/` or `.agents/skills/`), records the upstream URL/SHA and any local strip, and instructs updating `.minsky/skills/<name>/SKILL.md` followed by `minsky compile`.
- **Listing-budget classification:** `VENDORED_SKILL_MARKER` (`_VENDORED.md`) classifies the skill as `[vendored]` (`owned: false`) in both `claude-skills` compile and `scripts/skill-listing-budget.ts` — still counted toward the 18,500-char listing total, exempt from the 400-char owned description cap.
- **Future generalization:** manifest-based vendored skill management beyond per-directory `_VENDORED.md` markers remains a separate follow-up.
