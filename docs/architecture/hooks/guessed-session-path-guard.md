# Guessed-Session-Path Guard

> Detail extracted from `.minsky/rules/hook-files.mdc` — cross-references and worked examples
> for this hook/guard. The compiled rule corpus carries only a terse index entry; this file is the
> durable detail.

A PreToolUse hook on every tool that runs a shell command (`SHELL_COMMAND_TOOL_NAMES`) that scans the
tool's string inputs for absolute paths of the form
`.../state/minsky/sessions/<id>/...` whose directory does not exist on disk,
and denies the call. It also checks the physical spelling of a Clove workspace
under `clove/mounts/<id>/repo`. The [local pilot](../../clove-pilot.md) keeps a
logical link and an ownership record. The guard refuses a missing or unverified
mapping even when a directory with that name exists.

This is the symptom-tier structural fix for the
guessed-session-path class: an agent constructs a plausible `sessionId` (and the
workspace path under it) before `session_start` has returned the real one, then
references it in dependent `cd` / file commands that all fail with raw
`cd: no such file or directory` errors after wasted turns.

**Hook file:** `.claude/hooks/check-guessed-session-path.ts` — the
ADR-028 Phase 1 pilot guard: it runs through the guard-dispatcher framework (see "Guard-
Dispatcher Framework (ADR-028 Phase 1)" above) rather than as its own standalone
`settings.json` registration/process. The file exports both a `run(input, ctx)` pure
function (the dispatcher-compatible entry point, registered in
`.minsky/hooks/registry.ts`'s `GUARD_REGISTRY`) and a standalone `if
(import.meta.main)` block (kept for direct CLI invocation). The behavioral
contract below (detection logic, denial message, override) is identical either way; only the
process that invokes it differs.

**How it works:**

1. Reads `tool_input` and collects every string value (the Bash / session_exec
   `command`, plus any other string args).
2. Matches absolute paths running through `.../state/minsky/sessions/<id>`.
   Relative or non-absolute matches are skipped — they can't be resolved
   reliably from the hook's cwd (fail-open).
   - The id ends at the first character a folder name cannot have: it is read
     from letters, digits, `-`, `_`, `.`, `#` and `%`, with trailing dots
     dropped. So `;`, `&&`, `|`, `)`, a backtick, `>`, a comma or a sentence's
     full stop is not part of it. A placeholder or variable in the id position
     (`<id>`, `$ID`, `*`) has no id to check and is allowed.
   - `$(`, `<(`, `>(`, a redirect, `NAME=` or `--flag=` written against the
     start of the path is set aside before the path is checked. If what remains
     still looks like more than one local path (`A=/x;B=/y`, `--to=host:/x`),
     it is skipped.
   - Absolute paths joined without a space (`cd /x;/x/run.sh`, `/x/bin:/x/lib`,
     `/x/a,/x/b`) are checked one by one.
   - A plain `(` or a backtick is not set aside, so a path written right after
     one is skipped. Notes, specs and PR text often name finished workspaces
     that way. A path later inside a backtick command is still checked.
3. For each distinct match, checks `existsSync` on the session-workspace
   directory. A missing directory is the signature of a guessed/constructed
   id → deny.

**On hit:** the hook denies with `permissionDecision: "deny"` and a diagnostic
naming each nonexistent session path and its `<id>`, instructing the agent to
obtain the real sessionId from the `session_start` result (or `session_dir`)
rather than assembling a path from a guessed id.

**Fail-open posture:** the entire entrypoint is wrapped in try/catch; any error
(including malformed stdin) exits 0 = allow. Only a confirmed absolute
`sessions/<id>/` path whose directory is absent produces a deny.

**Override mechanism:** Set `MINSKY_SKIP_SESSION_PATH_CHECK=1` (or `true` / `yes`)
in your environment to allow a reference to an intentionally-absent session
path (e.g., a just-cleaned-up session). The override emits an audit line to
stdout (non-JSON, so Claude Code's hook-output parser ignores it — matching the
sibling-hook audit convention) naming the env-var value, session id, and ISO
timestamp.

**Env-var registration:** `MINSKY_SKIP_SESSION_PATH_CHECK` is registered in
`HOOK_ONLY_ENV_VARS` at
`packages/domain/src/configuration/sources/environment.ts` per the
`custom/no-unregistered-minsky-env-var` ESLint rule. The override
env-var name's source of truth lives in the hook file as the exported constant
`OVERRIDE_ENV_VAR` so the hook, test, and this rule cannot drift.

**Failure mode guarded against:** the agent batches `session_start` with ~10 dependent
`Bash` / `session_edit_file` calls referencing a guessed session path
(e.g. `f8a1e6d2-…` when the real session is `c49993dd-…`). Every guessed-path call
fails or is cancelled; this guard catches the class at the first call.

**Cross-references:**

- The always-injected "one pipeline step per turn" rule — root tier of
  the same failure family
- The pre-narration / fabricated-outcome detector hook — sibling symptom
- `.claude/hooks/block-git-gh-cli.ts` — PreToolUse deny-class convention this
  hook mirrors
- The `custom/no-unregistered-minsky-env-var` ESLint rule + `HOOK_ONLY_ENV_VARS` (env-var
  registration contract this hook's override env-var conforms to)
