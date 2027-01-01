# ADR-050: Generated Harness Outputs Are Untracked Build Artifacts

**Minsky's compiled harness instruction and agent outputs live on disk as gitignored build artifacts generated from `.minsky/`, never as tracked files in git.**

- `.minsky/` is the sole tracked source of truth; root `/CLAUDE.md`, `/AGENTS.md`, `/.claude/rules/`, `/.claude/agents/`, and `/.cursor/rules/*.mdc` are gitignored and generated locally.
- Commits touching rule or agent sources carry only the `.minsky/` diff; pre-commit rejects partially staged rule/agent inputs, compiles untracked targets on disk without staging them, enforces size budgets and broken-source checks, and scans freshly compiled `CLAUDE.md`/`AGENTS.md` for duplicate blocks.
- Fresh clones, session workspaces, worktrees, and CI jobs materialize generated outputs automatically via `bun install` (`prepare`), git movement hooks, workspace creation, and the runtime `ensure-compiled` SessionStart hook.
- Hand-authored configuration and nested documentation (`src/cockpit/CLAUDE.md`, `cockpit-tray/CLAUDE.md`, `.cursor/rules/README.md`, `.cursor/mcp.json`, `.claude/settings.json`) remain tracked; `.claude/skills/`, `.codex/`, and `.claude/hooks/` follow in subsequent rollout steps.
- Accepting this ADR adopts the untracked build-artifact model for all Minsky-compiled harness outputs (reversing the earlier tracked-output convention, which had no prior ADR).

## Status

Accepted (2026-12-30). Authorized by operator decision on `ask#9976` (2026-08-24) and confirmed by operator direction on 2026-12-23.

## Context

Previously, Minsky tracked compiled harness outputs (`CLAUDE.md`, `AGENTS.md`, `.claude/rules/`, `.claude/agents/`, `.cursor/rules/*.mdc`, `.claude/skills/`, `.codex/`, `.claude/hooks/`) directly in git alongside their canonical sources under `.minsky/`. No prior ADR recorded that convention; it emerged organically during early rules-compiler adoption before automated materialization hooks existed.

Tracking compiled outputs in git caused recurring friction across parallel agent sessions:

1. **Merge conflicts on generated files.** Concurrent PRs editing distinct `.minsky/rules/*.mdc` sources collided on monolithic `CLAUDE.md` and `AGENTS.md`, requiring mechanical conflict resolution and recompilation.
2. **Diff noise and review overhead.** Single-line edits in `.minsky/rules/` generated multi-file diffs across `CLAUDE.md`, `AGENTS.md`, `.claude/rules/`, and `.cursor/rules/`, obscuring the source change in PRs and commits.
3. **Stale-output churn.** Any compiler formatting or ordering change touched dozens of committed files, and hand-edits to tracked outputs created source/derivative tangles.

Before untracking outputs, the prerequisite materialization and safety pipeline was put in place:

- Explicit declared targets (`compile.targets` in `.minsky/config.yaml`) so bare `minsky compile` populates the full output set on a fresh checkout.
- Automatic compile triggers in `package.json` `prepare` (`bun install`), git hooks (`post-checkout`, `post-merge`, `post-rewrite`), `session_start`, and the SessionStart `ensure-compiled` guard.
- `.worktreeinclude` listing generated paths for worktree copy-through where supported.
- Fail-closed broken-source handling during compile checks and banner-marked obsolete-profile cleanup for `.claude/rules/`, `.cursor/rules/`, and `.claude/agents/`.
- Pre-commit compile-in-place with staged-vs-working-tree consistency enforcement and post-compile duplicate-content scanning (see ADR-016 amendment).

## Decision

Stop tracking Minsky-compiled harness outputs in git and ignore them via anchored `.gitignore` entries, rolling out in ordered stages:

### Untracked in this stage (rules and Claude agents)

- `/CLAUDE.md` (repo root only)
- `/AGENTS.md` (repo root only)
- `/.claude/rules/`
- `/.claude/agents/`
- `/.cursor/rules/*.mdc`

### Scheduled for subsequent untracking stages

- `.claude/skills/` (once all vendored skills have canonical `.minsky/skills/` sources under ADR-015)
- `.codex/` outputs (`.codex/agents/`, `.codex/hooks/`, `.codex/hooks.json`, `.codex/hooks.withheld.md`)
- `.claude/hooks/`

### Permanently tracked (hand-authored or runtime-imported)

- `.minsky/**` (canonical sources)
- `src/cockpit/CLAUDE.md` and `cockpit-tray/CLAUDE.md` (nested hand-authored subsystem guides)
- `.cursor/rules/README.md` (hand-authored documentation)
- `.cursor/mcp.json` and `.claude/settings.json` (hand-authored harness configuration)
- `src/generated/**` (code-imported runtime artifacts, outside harness instruction delivery)

## Consequences

- **Cleaner commits and fewer merge conflicts.** Rule and agent PRs modify only `.minsky/rules/` or `.minsky/agents/`; concurrent rule PRs no longer conflict on `CLAUDE.md` or `AGENTS.md`.
- **Pre-commit compiles untracked targets on disk without staging them.** Developers and agents edit `.minsky/` sources and commit directly; pre-commit rejects partially staged rule/agent inputs (so unstaged edits cannot mask a broken or oversized staged source), compiles ignored targets in place, runs `--check` across all targets (enforcing size budgets and unreadable-source checks), and scans the freshly compiled `CLAUDE.md`/`AGENTS.md` for duplicate blocks.
- **Silent hand-edit loss on ignored outputs.** Because gitignored outputs produce no `git diff`, a direct edit to `CLAUDE.md` or `.claude/agents/*.md` is overwritten silently on the next compile. The `check-generated-file-edit` PreToolUse hook remains active and warns explicitly about this silent-loss risk.
- **Obsolete profile cleanup is mandatory.** Because git no longer deletes removed outputs on checkout or branch switch, `claude-agents` joins `claude-rules` and `cursor-rules-ts` in retiring obsolete banner-marked outputs during clean compiles while leaving hand-authored files intact.

## Known Limits

- **Clone-only cloud chats without install.** A cloud chat environment that clones the repository without running `bun install` (`prepare`) or executing SessionStart hooks will not have gitignored `CLAUDE.md`, `AGENTS.md`, `.claude/rules/`, or `.claude/agents/` materialized on disk. Accepted per operator direction (2026-12-23): cloud chats are not part of the active workflow.
- **Desktop-app worktree inheritance.** `.worktreeinclude` is committed to support worktree file inheritance, but desktop-app automatic worktree creation was not observed live prior to cutover; if a desktop worktree omits ignored files, `ensure-compiled` on SessionStart or `bun install` regenerates them on first run.

## References

- `ask#9976` (2026-08-24) and 2026-12-23 operator direction authorizing untracking generated outputs
- [ADR-015](adr-015-skill-authoring-format-policy.md) — hybrid, location-canonical authoring under `.minsky/`
- [ADR-016](adr-016-compile-pipeline-convergence.md) — single `compile` pipeline and pre-commit compile-in-place amendment
- [Generated File Edit Guard](hooks/generated-file-edit-guard.md) — PreToolUse protection against direct edits to generated outputs
- [Ensure Compiled Hook](hooks/ensure-compiled.md) — SessionStart materialization fallback
