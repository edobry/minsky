# Guessed-Session-Path Guard

> Detail extracted from `.minsky/rules/hook-files.mdc` — cross-references and worked examples
> for this hook/guard. The compiled rule corpus carries only a terse index entry; this file is the
> durable detail.

This PreToolUse hook checks absolute workspace paths supplied to shell tools in
`SHELL_COMMAND_TOOL_NAMES`. A [local Clove workspace](../../clove-pilot.md) has a
logical link, a physical checkout and an ownership record. The guard checks both
spellings against the workspace root used at startup. An existing directory
alone does not prove that the worker owns it.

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
2. Matches the configured `minsky/sessions/<id>` and
   `minsky/clove/mounts/<id>/repo` under the runtime state directory, including a
   custom `XDG_STATE_HOME`. A separate `MINSKY_STATE_DIR` for hook state does not
   move the workspaces. The older absolute `.../state/minsky/sessions/<id>`
   form is still recognized. An unrelated directory named `minsky/sessions`
   elsewhere in a project has no effect.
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
3. Resolves each distinct reference. A verified mount maps to its logical
   workspace. When a path is missing, the guard checks the logical name for an
   existing reservation. An interruption can leave an owner record before the
   link or checkout exists. Both spellings then lead to recovery guidance.

**On hit** the hook returns `permissionDecision: "deny"`. For an absent directory,
read the workspace ID and path from `session_start` or `session_dir`. For an
unverified allocation, keep the copy and follow the
[ownership and recovery checks](../../clove-pilot.md#ownership-and-recovery).
An ownership failure can occur even when the directory exists.
A completed release leaves a receipt. When it matches the workspace and the
logical link, mountpoint and backing clone are gone, both old names stay
unusable. Use `session_dir` to locate the current checkout. There is no
allocation to recover at the released path.

**Error handling** lets the tool proceed if the hook cannot parse its input or
its outer handler throws. A missing directory or an unverified mapping is a
normal denial.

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
