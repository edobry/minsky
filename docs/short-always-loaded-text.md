# The short always-loaded text

Every conversation loads `CLAUDE.md` (Claude) or `AGENTS.md` (Codex) before it does anything. By
default both are assembled from the always-loaded rules. A project setting can replace one or both with a
short text written by hand. The setting is off unless the project turns it on.

## The setting

In the committed `.minsky/config.yaml`:

```yaml
compile:
  shortText: true
```

| `compile.shortText` | Codex (`AGENTS.md`) | Claude (`CLAUDE.md`) | Extra files in `.claude/rules/`                                          |
| ------------------- | ------------------- | -------------------- | ------------------------------------------------------------------------ |
| absent or `false`   | long                | long                 | none                                                                     |
| `codex`             | short               | long                 | none                                                                     |
| `true`              | short               | short                | the rules in `.minsky/rules/always-loaded/switch.yaml`, with file scopes |

Other values stop compilation. The setting does not change which targets a project selects.
With `codex`, the [workspace file tools](session-workspace-tools.md#rules-that-apply-to-a-file)
use the caller's client to choose rules. Claude keeps its usual compiled rules. A Codex caller
with the generated short guide gets matching Markdown rules from the selected sources, including
the extra file scopes in `switch.yaml`. Changing the setting does not replace a stale guide.
Run `minsky compile` and check delivery on a matching file before relying on it.

Codex's native file tools and the shell attach no rules. Before using them, read the rules for
the job in section 8 of the short guide. Also read every rule whose pattern in
`.minsky/rules/always-loaded/switch.yaml` matches the path, even for a read. For example,
`scripts/verify-compile-parity.ts` matches both `code-style` and `operational-safety-dry-run-first`.
Open each rule with `rules_get` or at `.minsky/rules/<name>.mdc`. Follow pointers to the full text.

## The source

The short text is one file, `.minsky/rules/always-loaded/short.md`, in three marked parts: one
common to both platforms, one for Claude and one for Codex. Each platform's text must stay within
32,768 bytes, which is what Codex reads of an `AGENTS.md` by default.

## The drift check

No compile copies a rule change into the short text. To catch a change that was not carried over,
`.minsky/rules/always-loaded/compared.json` holds a hash of every always-loaded rule as it was when
the short text was last compared with it. A test fails when a rule's hash differs, when a rule is
not listed, or when a listed rule is no longer always-loaded. It runs whether the setting is on or
off.

When it fails:

1. Compare the rule it names with `short.md`, and change the short text if it needs it. If it does
   not, say why in the pull request.
2. Store the new hash from the failure message in `compared.json`.

## Switching it on

1. Set `compile.shortText` in `.minsky/config.yaml` to `codex` for Codex alone or `true` for both.
2. Run `minsky compile`.
3. Commit the setting with the regenerated guide or guides and any changes under `.claude/rules/`.

The older `minsky rules compile` command refuses `--target agents.md` in either short mode.
With `true` it also refuses `--target claude.md` and `--target claude-rules`. These restrictions
apply in every mode, including checks. Use `minsky compile` for these targets.

## Going back

1. Remove the key from `.minsky/config.yaml`, or set it to `false`.
2. Run `minsky compile`. It writes the long files again and removes the scoped files it had added.
3. Commit the result, including the removed files.

Going back increases the size of each guide that was short. If the pull request that
goes back also changes a file under `.minsky/rules/` (a revert of the whole switch may), the merge
gate asks for a `Size-budget justification:` line in the pull request body.

## Dynamic hook delivery (`minsky prime`)

In addition to compiling static files (`CLAUDE.md`, `AGENTS.md`, `.agents/rules/minsky-*.md`),
`minsky prime` reads `.minsky/rules/always-loaded/short.md` directly and prints harness-formatted
hook JSON for `SessionStart` and compaction-recovery hooks. It skips DI container initialization
and runs offline without Postgres.

```sh
minsky prime --harness claude --part 1/4   # through 4/4 for the current guide
minsky prime --harness codex
minsky prime --harness antigravity --event session-start
minsky prime --harness antigravity --event pre-invocation
```

Harness behavior and operational limits:

- **Claude Code (`--harness claude`):** emits
  `{ "hookSpecificOutput": { "hookEventName": "SessionStart", "additionalContext": "..." } }`.
  Claude Code spills a single `SessionStart` payload over 10,000 characters to a file, so default
  JSON mode fails closed when the assembled text exceeds `--max-chars` (default `10000`) and names
  the required `--part <k>/<n>` range (`1/4` through `4/4` for the current source). Section-boundary
  splitting prefixes each chunk with `<!-- Minsky instructions (Part k/n) -->` and fails closed if
  any single `## ` section exceeds the budget or if `<n>` does not match the actual part count.
  Pass `--format text` for raw inspection. Does not read stdin.
- **Codex (`--harness codex`):** emits the same `hookSpecificOutput` JSON shape (pair with
  `additionalContextLimit: 10000` in the Codex hook configuration so the full guide stays inline).
  Reads optional hook stdin JSON (`{ "source": "..." }`) with a 250 ms idle guard against open
  inherited pipes; when `source === "resume"`, emits `{}` so resumed conversations do not double
  instruction tokens.
- **Antigravity (`--harness antigravity`):**
  - `--event session-start` (default) emits `{ "injectSteps": [{ "systemMessage": "..." }] }`, fails
    closed above 48,000 bytes, and does not read stdin.
  - `--event pre-invocation` reads optional hook stdin JSON
    (`{ "transcriptPath", "artifactDirectoryPath", "invocationNum" }`, with the same 250 ms idle
    guard) and returns `{}` unless `invocationNum === 0` and a new `type: "CHECKPOINT"` entry has
    appeared in `transcriptPath`. Checkpoint comparison and persistence are serialized per scratch
    directory via `<artifactDirectoryPath>/scratch/minsky-prime-checkpoint.lock` and stored
    atomically in `<artifactDirectoryPath>/scratch/minsky-prime-checkpoint.json` so concurrent calls
    emit at most once per compaction.

## Limits

- A scoped file left committed after switching off is not reported by CI's `minsky compile --check`
  step, because CI compiles first and that removes the file from the checkout. The test suite does
  report it: `declared-targets.test.ts` compares a fresh compile with the files git tracks, and
  names the extra one.
- Not handled yet: `scripts/verify-compile-parity.ts`, run by hand, calls the older command, so it
  stops with that command's refusal while the setting is on and prints no report.
