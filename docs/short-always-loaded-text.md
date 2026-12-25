# The short always-loaded text

Every conversation loads `CLAUDE.md` (Claude) or `AGENTS.md` (Codex) before it does anything. By
default both are assembled from the always-loaded rules. A project setting replaces them with a
short text written by hand. The setting is off unless the project turns it on.

## The setting

In the committed `.minsky/config.yaml`:

```yaml
compile:
  shortText: true
```

Absent or `false` is off. Any other value stops the compile with an error.

With the setting on:

- `CLAUDE.md` and `AGENTS.md` hold the short text.
- The rules listed in `.minsky/rules/always-loaded/switch.yaml` get file scopes and are written
  under `.claude/rules/`, so they load with the files they are about. The rule files do not change.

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

1. Set `compile.shortText: true` in `.minsky/config.yaml`.
2. Run `minsky compile`.
3. Commit the config with the regenerated `CLAUDE.md`, `AGENTS.md` and the new files under
   `.claude/rules/`.

The older `minsky rules compile` command does not know the short text or the file scopes. While the
setting is on it refuses `--target claude.md`, `--target agents.md` and `--target claude-rules`, in
every mode, and names the command to use instead.

## Going back

1. Remove the key from `.minsky/config.yaml`, or set it to `false`.
2. Run `minsky compile`. It writes the long files again and removes the scoped files it had added.
3. Commit the result, including the removed files.

Going back makes the always-loaded text grow by about 80,000 characters. If the pull request that
goes back also changes a file under `.minsky/rules/` (a revert of the whole switch may), the merge
gate asks for a `Size-budget justification:` line in the pull request body.

## Limits

- A scoped file left committed after switching off is not reported by CI's `minsky compile --check`
  step, because CI compiles first and that removes the file from the checkout. The test suite does
  report it: `declared-targets.test.ts` compares a fresh compile with the files git tracks, and
  names the extra one.
- Not handled yet: `scripts/verify-compile-parity.ts`, run by hand, calls the older command, so it
  stops with that command's refusal while the setting is on and prints no report.
