# Skill Surfaces

Edit Minsky skills in `.minsky/skills/`. In this repository, `minsky compile`
renders them for both Claude Code and Codex. Each client discovers its own copy.

## `.minsky/skills/` — Minsky-authored skills (canonical)

Source of truth for skills authored as part of Minsky itself. Authoring is
**hybrid and location-canonical** per [ADR-015](adr-015-skill-authoring-format-policy.md)
(which amends the
[original TypeScript-first ADR](https://www.notion.so/348937f03cb4811eb4bedb7057217dd3)): a skill source under `.minsky/skills/<name>/`
may be EITHER a TypeScript module (`defineSkill()` in `skill.ts`, type-safe) OR a
markdown source — **canonicity comes from the `.minsky/` location, not the file
format**. Sources compile to harness-specific output under `.claude/skills/`
and `.agents/skills/` via `bun run minsky compile`. (The compile
pipeline reads markdown sources — `.minsky/skills/<name>/SKILL.md` — as well as
`skill.ts`; a directory with BOTH is reported as an ambiguous canonical source
and skipped with a warning. Both authoring formats are in active use.)

The directory listing is the source of truth for which skills exist — run `ls
.minsky/skills/`, or read each skill's frontmatter `description` for its trigger
conditions. The lifecycle-chain subset —
`create-task`, `plan-task`, `implement-task`, `prepare-pr`, `merge-coordination`,
`verify-task` — is the one set named explicitly in `CLAUDE.md` §Skill-chain
semantics, because those skills hand off to each other in a fixed order.

Always checked into git. Edit the source (TypeScript or markdown) under
`.minsky/skills/`, then run `bun run minsky compile` to regenerate the
harness-specific outputs.

### Markdown source format

A markdown skill source is a `.minsky/skills/<name>/SKILL.md` with YAML
frontmatter plus a markdown body. Minimal example:

    ---
    name: my-skill
    description: One-line description of what the skill does and when to use it.
    user-invocable: true
    ---

    # My Skill

    The skill body (markdown).

Frontmatter keys (kebab-case) map to the same `SkillDefinition` fields as
`defineSkill()`:

| Frontmatter key            | SkillDefinition field    | Type                                                            | Default  |
| -------------------------- | ------------------------ | --------------------------------------------------------------- | -------- |
| `name`                     | `name`                   | string (lowercase / digits / hyphens, ≤64; may differ from dir) | required |
| `description`              | `description`            | string                                                          | required |
| `tags`                     | `tags`                   | string[] (a scalar string is normalized to a 1-element array)   | omitted  |
| `user-invocable`           | `userInvocable`          | boolean                                                         | `true`   |
| `disable-model-invocation` | `disableModelInvocation` | boolean                                                         | `false`  |
| `allowed-tools`            | `allowedTools`           | string[] (scalar normalized)                                    | omitted  |

The output folder always keeps the canonical source directory name under
`.minsky/skills/<dir>/` (for both `SKILL.md` and any `references/*.md` files),
even when the frontmatter `name` differs from `<dir>` — the compiler preserves
both without renaming silently.

Additional YAML frontmatter fields in a Markdown source (such as `license`,
`version`, `metadata`, `argument-hint`, `preamble-tier`, `interactive`, and
`triggers`) pass through verbatim into compiled `SKILL.md` outputs, and explicit
core keys (`disable-model-invocation: false`, `tags: []`, `allowed-tools: []`)
are retained when authored in Markdown. Exceptions: prototype-chain keys
(`__proto__`, `constructor`, `prototype`) are ignored, `undefined` values are
omitted, and extra fields cannot overwrite the six validated core keys above.

The markdown body becomes the skill content. Invalid or missing required fields
cause the skill to be **skipped with a warning** (not a silent drop). A directory
containing BOTH `skill.ts` and `SKILL.md` is an ambiguous canonical source and is
skipped with a warning — keep exactly one.

### Vendored community skills (third category)

Distinct from Minsky-authored skills: 14 **vendored community skills** live
under `.minsky/skills/<name>/SKILL.md` alongside a `_VENDORED.md` provenance
marker (upstream source URL, commit SHA when known or vendored date with SHA
explicitly marked unknown when unavailable, local modifications, and refresh
procedure), sourced from upstream repos (e.g. `anthropics/skills`,
`vercel-labs/agent-skills`). These remain
**upstream-canonical** for content — update them by refetching from the
upstream source URL into `.minsky/skills/<name>/SKILL.md`, re-applying any
documented local strip, and running `minsky compile`. Placing vendored sources in `.minsky/skills/` keeps `.claude/skills/` strictly
compile-output-only (0 sourceless orphans, enforced by
`packages/domain/src/compile/skill-source-coverage.test.ts`) and compiles
vendored skills into both `.claude/skills/` and `.agents/skills/` (where
Minsky-managed compiled copies coexist with any unrelated or linked third-party
installations) while preserving arbitrary upstream frontmatter (`license`,
`version`, `metadata`, `triggers`, `argument-hint`) and folder names. The `_VENDORED.md` marker stays beside the source in `.minsky/skills/`
(not emitted into output) and classifies the skill as `[vendored]` for the
listing-description budget (counted in the listing total, exempt from the
owned per-description cap). See ADR-015 for the amended policy.

## Codex project skills in `.agents/skills/`

[Codex discovers skills](https://developers.openai.com/codex/skills/) in
`.agents/skills/` from its working directory up to the repository root.
Git ignores these copies. A fresh clone contributes no skills from this
directory until you compile. Codex still scans other applicable project
directories, `$HOME/.agents/skills`, `/etc/codex/skills` and its bundled
system skills. It does not automatically substitute `.claude/skills/`.
You can open a tracked `.claude/skills/<name>/SKILL.md` directly.

Run `minsky compile` in a fresh checkout
to populate them and again after changing a source. The repository declares
`codex-skills` in its compile target list. The target shares the renderer for
`.claude/skills/`, so both outputs for a Minsky skill have the same contents.
The commit hook checks tracked skills even in a fresh clone. It skips the
ignored Codex target only while both the output and recovery directories
are absent and Git lists no tracked files there. An explicit freshness
check still reports missing outputs.

Keep unrelated skills in place. If the compiler reports a file it cannot
replace, check who owns it. Do not delete the directory to clear a conflict.
The Codex target skips symbolic links in an output path, even with
`--overwrite`, so a linked installation keeps its own files.

In a project that declares this target, the compiler keeps a recovery copy
of each generated entry under `.agents/.minsky-skills/<name>.md`, outside
skill discovery. When a source disappears, `minsky compile --check` flags
the old entry and `minsky compile` removes its `SKILL.md` only if it still
matches the verified copy. The copy retains the original text below its
checksum line. Edited entries, older entries without a copy, references
and other files in the retired folder stay in place.

### Earlier installer

`.agents/skills/` was the destination directory for third-party skills
installed by the `npx skills` tool ([vercel-labs/skills](https://github.com/vercel-labs/skills),
npm `skills` package). The `postinstall: npx skills experimental_install -y`
hook that auto-restored these skills has been removed, based on an audit that found:

- Zero codebase references to any installed skill (the only locked skill,
  `supabase-postgres-best-practices`, was not consumed by any agent surface,
  rule, or configuration in the project)
- The install hook silently errored on some installs
  (`npm error Override without name: _comment_ansi_regex_strip_ansi`)
- Three accidental reverts of `skills-lock.json` in five weeks indicated developer
  friction
- The tool is NOT integrated with Minsky's compile pipeline — it copies skill
  bodies into harness-specific destinations without going through the TypeScript
  source or `bun run minsky compile`

If a future need surfaces for third-party skill installation, the recommended
path is to author the desired skills directly under `.minsky/skills/` so they
flow through the compile pipeline. Re-introducing the `npx skills` postinstall
should require a concrete consumer that justifies the install-time cost.

`.agents/` is kept in `.gitignore` as a defensive measure: if any tool or
manual invocation populates the directory, it will not be committed.

### The Codex eval trial

Codex looks for repository skills in `.agents/skills/`. So the Harbor eval's
Codex Minsky arm (`evals/agent/client.py`) creates that directory inside each
disposable trial checkout. It fills it with a copy of the compiled
`.claude/skills/`, the same set the Claude arm gets. That copy lives only in the
trial. It does not read the checkout's ignored `.agents/` directory.

## Skills in a project Minsky manages

The rules `minsky init` installs tell an agent to run `/plan-task`,
`/implement-task` and so on. `init` therefore installs those skills too: the
ones the shipped rules name, and no others. The list is `SHIPPED_SKILLS` in
`packages/domain/src/skills/shipped-skills.ts`. A test fails when a shipped rule
names a skill that is not on it, and when an entry on it is named by no rule.

What `init` does with them:

- It writes each skill to the project's `.minsky/skills/<name>/` as markdown.
  These are the project's own sources and are committed, like `.minsky/rules/`.
  They are copies of this repository's compiled skills without the
  generated-file banner. Half of the shipped skills are `skill.ts` sources here,
  which another project could not load.
- It compiles them for the harness the project runs under: `.claude/skills/`
  for Claude Code (target `claude-skills`), `.agents/skills/` for Codex (target
  `codex-skills`). Both targets come from one function and write the same
  content. Under any other client the sources are written and `init` says that
  nothing was compiled. Projects that omit `codex-skills` from their target
  list can still run `minsky compile --target codex-skills` explicitly.
- It records a hash of every installed file in `.minsky/shipped-skills.json`.

Changing the set later:

- **Leaving a skill out.** List it under `skills.disabled` in
  `.minsky/config.yaml` and run `minsky init --overwrite`. The source and its
  compiled copies are removed. A skill named by a rule that cannot be turned off
  stays, and `init` says so. An edited file is never deleted: if any file of the
  skill has your edits, all its files stay, the skill stays active, and every
  `minsky init --overwrite` names the edited files until you delete them. The
  run after that removes the rest and the compiled copies.
- **A new Minsky version.** `minsky init --overwrite` replaces a file that
  still has the recorded hash and leaves an edited one alone, naming it. A plain
  `minsky init` on a project that is already set up stops early and changes
  nothing, so the command to repeat is always `minsky init --overwrite`.
- **Editing a skill.** Edit the file under `.minsky/skills/` and run `minsky
compile --target claude-skills` (or `codex-skills`). Once `SKILL.md` differs
  from what Minsky installed, the skill is the project's own and `init` writes
  nothing in its folder: no update, and no reference file put back that you
  deleted. The same holds for a skill of that name the project had before. An
  edit to a reference file alone keeps that file and still updates the others.

Not handled yet:

- Skills are installed but no guard hooks are. The rules that name guards are
  still guidance only in a managed project.
- The shipped skills are written for this repository. They cite its tasks, its
  hooks and its source paths in places where another project has none.

## Quick reference

| Question                              | `.minsky/skills/`                            | `.claude/skills/`                              | `.agents/skills/`                                                            |
| ------------------------------------- | -------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------- |
| Canonical authoring location?         | Yes (Minsky-owned + vendored `_VENDORED.md`) | No (compile output only; 0 sourceless orphans) | No (Minsky compile outputs; unrelated/linked third-party skills may coexist) |
| Compiled by `bun run minsky compile`? | Used as input                                | Yes (`claude-skills`, all 62 skills)           | Yes (`codex-skills`, all 62 skills in this repository)                       |
| Checked into git?                     | Yes                                          | Yes (until untracked)                          | No (gitignored)                                                              |
| Active?                               | Yes                                          | Yes                                            | Yes                                                                          |
| Read by any agent surface?            | Yes (via compiled output)                    | Claude Code                                    | Codex, including staged evals                                                |

## Cross-references

- [ADR-015](adr-015-skill-authoring-format-policy.md) — skill authoring format
  policy: hybrid (TypeScript or markdown), location-canonical; amends the original TS-first stance
  for skills
- [Original TypeScript-first ADR](https://www.notion.so/348937f03cb4811eb4bedb7057217dd3) — the ADR
  for TypeScript-first authoring of behavioral artifacts (skills, rules, agents), amended by ADR-015
  for skills
- The RFC that unifies the compile pipeline and the third-party skill installer (vendored
  community-skill category)
- `docs/architecture/main-workspace-ops.md` — covers the general lock-file-drift deadlock pattern,
  which remains relevant for other lockfiles even though `skills-lock.json` is now gone
