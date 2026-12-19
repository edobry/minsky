# Codex hook runtime: what Minsky's hook contract survives

Measured 2026-12-18 against **Codex CLI 0.177.4** (`codex exec`), plus the vendor hooks page
`https://developers.openai.com/codex/hooks.md`, which redirects to
`https://learn.chatgpt.com/docs/hooks.md` and was retrieved the same day. Codex's hook surface changes between releases, so treat every
row below as true of that version. Re-run the method at the bottom before relying on it for a
later one.

## Bottom line

Minsky's hook contract mostly holds under Codex. The payload is JSON on stdin; denial works by exit 2,
a deny JSON, or the legacy `decision: "block"`; and `additionalContext` reaches the model on every event
tested. Four differences break Minsky hooks that *fire* correctly:

1. **A Stop block is silently ignored when the reason is only on stdout.** Exit 2 with
   `{"decision":"block",...}` on stdout and nothing on stderr ends the turn, and Codex reports
   nothing. The reason must go to stderr with exit 2, or as JSON with exit 0.
   `typecheck-on-stop.ts` already writes both; an older compiled copy did not.
2. **SessionEnd hooks are capped at 3 seconds and killed after that.** Codex logs
   `clamping SessionEnd hook timeout to 3s` and terminates the process. Minsky registers
   SessionEnd hooks with 45s, 25s, 25s and 5s budgets (transcript ingest, guard-event ingest,
   work-package claim release, run-state recording); under Codex they get 3s.
3. **No `agent_id` on tool events.** Codex reports subagent tool calls under the parent's
   `session_id`. `agent_id` exists only on `SubagentStart`/`SubagentStop`. About 20 Minsky hooks
   branch on `agent_id` to tell a subagent from the main agent: the subagent merge blocks, the
   dispatch-intent write gate, and several detectors. Under Codex they treat every call as the main agent's.
4. **`apply_patch` carries no path field.** File edits arrive as `tool_name: "apply_patch"` with
   only `tool_input.command` (the patch text). Any hook reading `tool_input.file_path` sees
   nothing. `edited-file-paths.ts` parses the patch headers; a hook that does not use it is blind
   to Codex edits.

Claude-only events are not merely inert: **an unknown event name is a configuration error.**
`hooks.StopFailure` passed through `-c` made `codex exec` exit 1 with `unknown configuration
field`. (Through a project `hooks.json` this was not measured; see Bounds.)

## Corrections to earlier claims

Three claims about Codex hooks were circulating in this repository's planning records. All three are
stale against 0.177.4:

| Claim | Status |
| --- | --- |
| `PreToolUse` intercepts Bash only; `apply_patch`, MCP and other tools do not fire it | **False.** The vendor page's tool-coverage table lists PreToolUse and PostToolUse for shell, unified exec, `apply_patch` (matchable as `apply_patch`, `Edit`, `Write`), model-called MCP tools, and other local function tools. Hosted tools (`WebSearch`) and direct MCP-App calls do not fire. `apply_patch` was live-verified under an `Edit\|Write` matcher. |
| The hook engine is under development and opt-in via `[features].codex_hooks = true` | **False.** "Hooks are enabled by default." The feature key is `hooks`; `codex_hooks` is a deprecated alias. |
| Codex's event set (`UserPromptSubmit`, `PermissionRequest`, `SubagentStart`, …) diverges from Claude's (`SessionEnd`, `SubagentStop`, `Stop`) | **False.** Codex documents `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PreCompact`, `PostCompact`, `SubagentStart`, `SubagentStop`, `Stop`, `Interrupt`, `PreModelRequest`, `PostModelRequest`. Every event Minsky registers except `StopFailure` exists. |

## Capability table

The rows cover every event and matcher class Minsky's `.claude/settings.json` registers. Key:
**live** = observed in a Codex run; **doc** = vendor page only, not run; **—** = not applicable.

| Minsky event / matcher | Fires under Codex | Deny / block | `additionalContext` reaches model | Payload compatible |
| --- | --- | --- | --- | --- |
| `SessionStart` | yes (live) | — | yes (live) | yes: `source`, `model`, `permission_mode` |
| `UserPromptSubmit` | yes (live) | doc: `decision:"block"` or exit 2 | yes (live) | yes: `prompt` |
| `PreToolUse` `Bash` | yes (live) | yes (live): exit 2 + stderr, deny JSON, legacy `decision:"block"`; reason shown to model | yes (live) | yes: `tool_input.command` |
| `PreToolUse` `Edit\|Write` | yes (live), as `tool_name: "apply_patch"` | yes (live), same three shapes | doc | **partial**: no `file_path`; paths only inside the patch text |
| `PreToolUse` `mcp__*` | doc | doc | doc | doc: arguments object as `tool_input` |
| `PreToolUse` `Agent` | doc: `spawn_agent` matches `Agent` | doc | doc | unknown: Codex's spawn arguments are not Claude's `subagent_type`/`prompt` |
| `PreToolUse` `Read`, `Skill` | **no** (live negative control) | — | — | — |
| `PreToolUse` `AskUserQuestion`, `*` | not measured | — | — | — |
| `PostToolUse` `Bash` | yes (live) | doc: `decision:"block"` replaces the tool result; cannot undo | yes (live) | **partial**: `tool_response` is a plain string, not an object |
| `PostToolUse` `Edit\|Write` | yes (live), as `apply_patch` | doc, as above | doc | **partial**: no path field; `tool_response` is a string (`Exit code: 0 … A a.txt`) |
| `PostToolUse` `mcp__*` | doc | doc | doc | doc: "MCP tools send the MCP call result" |
| `PermissionRequest` | doc | doc | doc | doc |
| `Stop` | yes (live) | **shape-dependent** (live): JSON with exit 0 → continues; exit 2 + stderr → continues; JSON on stdout + exit 2 + empty stderr → **silently ignored** | — | yes: `stop_hook_active`, `last_assistant_message` |
| `SubagentStop` | doc | doc (same shapes as Stop) | — | doc: carries `agent_id`, `agent_type` |
| `PreCompact` / `PostCompact` | doc | — | doc | doc |
| `SessionEnd` | yes (live) | — | — | yes: `reason` (always `other`). **Timeout clamped to 3s** (live) |
| `StopFailure` | **not a Codex event**; rejected as config | — | — | — |

### Exit codes

Measured on PreToolUse (Bash and `apply_patch`) and Stop:

- **exit 0, no output**: success, the call proceeds.
- **exit 1**: non-blocking. The call ran, and the model saw nothing from the hook.
- **exit 2**: blocking. The **stderr** text is the reason, shown to the model as
  `Command blocked by PreToolUse hook: <reason>`. On Stop, the reason becomes the continuation
  prompt. Without stderr text, Stop does not continue, and nothing reports why.
- **JSON with exit 0**: `hookSpecificOutput.permissionDecision: "deny"` (PreToolUse) and the
  legacy `decision: "block"` both block. On PreToolUse, `permissionDecision: "ask"`, `continue`,
  `stopReason` and `suppressOutput` are documented as unsupported: Codex marks the hook failed
  and **lets the call through**. No Minsky guard emits `ask` today.

### Payload field diff

Fields Minsky hooks read, against what the captured Codex payloads carry:

| Field | Minsky readers | Codex |
| --- | --- | --- |
| `session_id`, `cwd`, `transcript_path`, `hook_event_name`, `tool_name`, `tool_use_id` | most hooks | present |
| `tool_input.command` | Bash guards | present (Bash and `apply_patch`) |
| `tool_input.file_path` / `path` | edit guards, typecheck | **absent** for `apply_patch` |
| `tool_result` (normalized from `tool_response`) | ~11 PostToolUse hooks | `tool_response` present; a **plain string** for Bash and `apply_patch`, so normalization to an object yields nothing |
| `agent_id` | ~20 hooks | **absent** on tool events; present only on `SubagentStart`/`SubagentStop` |
| `stop_hook_active`, `last_assistant_message` | Stop hooks | present |
| `reason` | SessionEnd hooks | present |
| `permission_mode`, `model`, `turn_id`, `tool_target_is_remote` | none | Codex extensions |

## How Codex loads hooks, which matters for any test

- Project hooks (`.codex/hooks.json`) load only from a **trusted** project layer. Passing
  `-c projects."<path>".trust_level="trusted"` does not grant it: `codex exec` printed
  `Untrusted project-local configuration is disabled` and ran no project hooks. `--trust`
  persists trust into the user config.
- Hooks are trusted per definition hash. `--dangerously-bypass-hook-trust` skips that for one
  invocation.
- User-layer hooks can be supplied per run as `-c hooks.<Event>=[{matcher="…",hooks=[{type="command",command="…"}]}]`.
  An unknown event name fails the whole run.

## Method

Each run used a scratch directory, a probe script registered as the hook command, and
`codex exec --json --ephemeral --dangerously-bypass-hook-trust --skip-git-repo-check -s
workspace-write`, with hooks injected through `-c hooks.*` and stdin redirected from
`/dev/null` (otherwise `codex exec` waits on stdin). The probe writes its stdin to a file, then
acts according to a mode argument:

- **capture**: exit 0, no output. Used for the payload diff and the negative controls.
- **ctx**: emit `hookSpecificOutput.additionalContext` carrying a unique codeword, and ask the
  model to repeat every codeword it was given. Each codeword it repeats is a delivered injection.
- **by-command**: block or allow according to a marker in `tool_input.command`
  (`EXIT2`, `DENYJSON`, `LEGACYBLOCK`, `EXIT1`, none). The prompt asks for one `touch` or
  `apply_patch` per marker. Which files exist afterwards shows which calls ran.
- **Stop shapes**: block once (skipped when `stop_hook_active` is true) with the reason "create
  `stop_continued.txt`", in each output shape. Whether the file exists afterwards shows whether
  the turn continued.

Each blocking test has its own positive and negative case. `Read` and `Skill` matchers were
registered beside `Bash` and `Edit|Write` in the same run and stayed silent while the others
fired, so the probe could fail.

## Bounds

- Only `codex exec` was measured. Interactive Codex was not run.
- No MCP server was configured, so every `mcp__*` row is documentation only.
- Subagent events and `agent_id` were not exercised live. The absence on tool events is read
  from the captured main-thread payloads and the vendor page ("Subagent hooks use the parent
  session id").
- `PermissionRequest`, `PreCompact`, `PostCompact`, `SubagentStop`, and PostToolUse blocking were
  not run.
- Whether a project `hooks.json` naming an unknown event fails or is ignored was not measured,
  because project-layer hooks needed persisted trust.
