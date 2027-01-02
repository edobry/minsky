# Codex hook runtime: what Minsky's hook contract survives

Measured 2026-12-18 against **Codex CLI 0.177.4** (`codex exec`), plus the vendor hooks page
`https://developers.openai.com/codex/hooks.md`, which redirects to
`https://learn.chatgpt.com/docs/hooks.md` and was retrieved the same day. Codex's hook surface changes between releases, so treat every
row below as true of that version. Re-run the method at the bottom before relying on it for a
later one. What was checked on 0.179.0 since then is in [Later checks](#later-checks-codex-01790).

## Bottom line

Minsky's hook contract mostly holds under Codex:

- The payload is JSON on stdin.
- Denial works by exit 2, a deny JSON, or the legacy `decision: "block"`.
- `additionalContext` reaches the model on every event tested.

Three differences break Minsky hooks that _fire_ correctly. A fourth, item 3, was recorded here
and turned out to be wrong; it stays in the list with its correction:

1. **A Stop block is silently ignored when the reason is only on stdout.** Exit 2 with
   `{"decision":"block",...}` on stdout and nothing on stderr ends the turn, and Codex reports
   nothing. The reason must go to stderr with exit 2, or as JSON with exit 0.
   `typecheck-on-stop.ts` already writes both; an older compiled copy did not.
2. **SessionEnd hooks are capped at 3 seconds and killed after that.** Codex logs
   `clamping SessionEnd hook timeout to 3s` and terminates the process. Minsky registers four
   SessionEnd hooks with longer budgets; under Codex each gets 3s:

   - transcript ingest: 45s
   - guard-event ingest: 25s
   - work-package claim release: 25s
   - run-state recording: 5s

   **Adapted.** The first three now hand their work to a detached worker and return in
   about 35 ms. The worker is in its own process group, so neither the clamp nor a tab-close
   SIGHUP reaches it. If the worker cannot be spawned, the hook skips the work and says so on stderr; each of the three has a periodic sweep doing the same work. Run-state recording is a single POST with a 500 ms timeout and already fits.
   Run r10c shows each hook exiting 0 in 31–32 ms with the clamp notice logged and nothing
   killed. See [Run r10](#run-r10-sessionend-hand-off-under-the-clamp).

3. **~~No `agent_id` on tool events.~~ Wrong: a subagent's tool events carry `agent_id`.** This
   was inferred from main-thread captures, which lack `agent_id` under Claude Code too, and from
   the vendor page's field table. Run r9 captured a subagent's own `Bash` PreToolUse, which
   carries `agent_id` and `agent_type`. So the hooks that test for a subagent this way
   (`isSubagentContext` in the subagent merge blocks and the dispatch-intent write gate) classify
   Codex subagent calls correctly; `codex-hook-payloads.test.ts` pins that against the r9
   capture. What r9 found instead is in [Known limitations](#known-limitations): the spawn call
   arrives under another tool name, with its prompt encrypted.

4. **`apply_patch` carries no path field.** File edits arrive as `tool_name: "apply_patch"` with
   only `tool_input.command` (the patch text). Any hook reading `tool_input.file_path` sees
   nothing. `edited-file-paths.ts` parses the patch headers; a hook that does not use it is blind
   to Codex edits.

Claude-only events are not merely inert: **an unknown event name is a configuration error.**
`hooks.StopFailure`, `hooks.Notification` and `hooks.MessageDisplay` each made `codex exec` exit 1
with `unknown configuration field` when passed through `-c` (live, one run each). Through a project
`hooks.json` this was not measured; see Bounds.

The vendor page's list of hook-free tool paths is not reliable either. A web search, which the page
says does not fire tool hooks, fired PreToolUse and PostToolUse live, with `tool_name: "webrun"`.

## Corrections to earlier claims

Three claims about Codex hooks were circulating in this repository's planning records. All three are
stale against 0.177.4:

| Claim                                                                                                                                         | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PreToolUse` intercepts Bash only; `apply_patch`, MCP and other tools do not fire it                                                          | **False.** The vendor page's tool-coverage table lists PreToolUse and PostToolUse for shell, unified exec, `apply_patch` (matchable as `apply_patch`, `Edit`, `Write`), model-called MCP tools, and other local function tools. The page says hosted tools (`WebSearch`) and direct MCP-App calls do not fire. `apply_patch` was live-verified under an `Edit\|Write` matcher. **The web-search exclusion did not hold live.** With `codex --search exec`, a model web search fired both PreToolUse and PostToolUse `*` hooks as `tool_name: "webrun"`, with `tool_input.search_query` (run r7b). The `--json` stream still reported the call as a `web_search` item. Do not rely on the vendor page's "No" to keep a catch-all guard off web search. |
| The hook engine is under development and opt-in via `[features].codex_hooks = true`                                                           | **False.** "Hooks are enabled by default." The feature key is `hooks`; `codex_hooks` is a deprecated alias.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Codex's event set (`UserPromptSubmit`, `PermissionRequest`, `SubagentStart`, …) diverges from Claude's (`SessionEnd`, `SubagentStop`, `Stop`) | **Mostly false.** Codex documents `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PreCompact`, `PostCompact`, `SubagentStart`, `SubagentStop`, `Stop`, `Interrupt`, `PreModelRequest`, `PostModelRequest`. Of the events Minsky registers, three have no Codex equivalent and are rejected as config: `StopFailure`, `Notification`, `MessageDisplay`.                                                                                                                                                                                                                                                                                                                                           |

## Capability table

The rows cover every event and matcher Minsky's `.claude/settings.json` registers. Matchers that
only name `mcp__*` tools are grouped into one row per event.

**Mixed matchers have mixed status.** A matcher such as `^(?:Bash|mcp__.+__session_exec)$` or
`^(?:mcp__.+__session_search_replace|…|Edit|Write)$` combines a Claude built-in name with `mcp__*`
names. Its built-in branch has the status of the matching built-in row. **In these runs every
`mcp__*` branch of every matcher is doc only**: no MCP server was configured. A mixed row marked live
is live for its built-in branch only. Two later probes saw MCP calls reach hooks on 0.179.0, but with
other servers than Minsky's ([Later checks](#later-checks-codex-01790)), so a guard on a Minsky tool,
such as a `session_exec` or `session_write_file` gate, is still untested under Codex.

Evidence key:

- **live**: observed in a Codex run.
- **doc**: vendor page only, not run.
- **untested**: neither observed nor documented.
- **—**: not applicable.

| Minsky event / matcher                                                         | Fires under Codex                                                                                                                                                                                                                    | Deny / block                                                                                                                                         | `additionalContext` reaches model | Payload compatible                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SessionStart`                                                                 | yes (live)                                                                                                                                                                                                                           | —                                                                                                                                                    | yes (live)                        | yes: `source`, `model`, `permission_mode`                                                                                                                                                                                                                                                                                                                          |
| `UserPromptSubmit`                                                             | yes (live)                                                                                                                                                                                                                           | doc: `decision:"block"` or exit 2                                                                                                                    | yes (live)                        | yes: `prompt`                                                                                                                                                                                                                                                                                                                                                      |
| `PreToolUse` `Bash`, `Bash\|mcp__minsky__session_exec`                         | yes for the `Bash` branch (live)                                                                                                                                                                                                     | yes (live): exit 2 + stderr, deny JSON, legacy `decision:"block"`                                                                                    | yes (live)                        | yes: `tool_input.command`                                                                                                                                                                                                                                                                                                                                          |
| `PreToolUse` `Edit\|Write\|NotebookEdit` and the `…\|Edit\|Write` combinations | yes for `Edit\|Write` (live), as `tool_name: "apply_patch"`; `NotebookEdit` untested                                                                                                                                                 | yes (live), same three shapes                                                                                                                        | doc                               | **partial**: no `file_path`; paths only inside the patch text                                                                                                                                                                                                                                                                                                      |
| `PreToolUse` `mcp__*` (all MCP-only matchers)                                  | doc                                                                                                                                                                                                                                  | doc                                                                                                                                                  | doc                               | doc: arguments object as `tool_input`                                                                                                                                                                                                                                                                                                                              |
| `PreToolUse` `Agent`                                                           | **not known**. doc: `spawn_agent` matches `Agent`. The one captured spawn (r9) arrived as `collaborationspawn_agent`, in a run with only `*` matchers                                                                                | doc                                                                                                                                                  | doc                               | untested. The registered hooks read `tool_input.subagent_type` (`block-nested-fork-dispatch.ts`, `check-prompt-watermark.ts`) and `tool_input.prompt` (`check-prompt-watermark.ts`, `warn-bare-prohibition-dispatch.ts`); the captured spawn (r9) carried neither in readable form                                                                                 |
| `PreToolUse` `Skill`, `AskUserQuestion`                                        | untested: no corresponding call was attempted, and the vendor page names no tool with these names. The `Skill` matcher stayed silent during Bash and `apply_patch` calls (live), which shows only that it does not match those tools | —                                                                                                                                                    | —                                 | —                                                                                                                                                                                                                                                                                                                                                                  |
| `PreToolUse` `*`                                                               | doc: `*` matches every supported occurrence                                                                                                                                                                                          | doc                                                                                                                                                  | doc                               | per tool, as above                                                                                                                                                                                                                                                                                                                                                 |
| `PostToolUse` `Bash`                                                           | yes (live)                                                                                                                                                                                                                           | doc: `decision:"block"` replaces the tool result; cannot undo                                                                                        | yes (live)                        | **partial**: `tool_response` is the raw output string (see field diff)                                                                                                                                                                                                                                                                                             |
| `PostToolUse` `Write\|Edit\|…` combinations                                    | yes for `Edit\|Write` (live), as `apply_patch`                                                                                                                                                                                       | doc, as above                                                                                                                                        | doc                               | **partial**: no path field; `tool_response` is a formatted string (`Exit code: 0 … A a.txt`)                                                                                                                                                                                                                                                                       |
| `PostToolUse` `Bash\|Edit\|Write\|Read\|Grep\|Glob\|mcp__.*`                   | `Bash` and `Edit\|Write` branches yes (live); `mcp__.*` doc; `Read`, `Grep`, `Glob` untested (no such call attempted)                                                                                                                | as the rows above                                                                                                                                    | as the rows above                 | as the rows above                                                                                                                                                                                                                                                                                                                                                  |
| `PostToolUse` `Agent\|Task`                                                    | `Agent`: **not known**, as in the PreToolUse row; the spawn's PostToolUse was not captured. `Task` untested                                                                                                                          | doc                                                                                                                                                  | doc                               | untested. `verify-subagent-model.ts` needs `tool_input.model` and `tool_response.resolvedModel`, and also reads `tool_response.status`, `agentId` and `isAsync`; all are Claude `Agent`-tool fields, and none was observed on a Codex payload. Given that Bash and `apply_patch` send `tool_response` as a string, an object with these keys should not be assumed |
| `PreToolUse` / `PostToolUse` web search (any catch-all matcher)                | **yes (live)**, as `tool_name: "webrun"`, contrary to the vendor page                                                                                                                                                                | not tested                                                                                                                                           | not tested                        | `tool_input.search_query` (array of `{q}`), `response_length`; `tool_response` is a JSON-encoded array of `input_text` blocks                                                                                                                                                                                                                                      |
| `PostToolUse` `mcp__*` (all MCP-only matchers)                                 | doc                                                                                                                                                                                                                                  | doc                                                                                                                                                  | doc                               | doc: "MCP tools send the MCP call result"                                                                                                                                                                                                                                                                                                                          |
| `PostToolUse` `*`                                                              | doc                                                                                                                                                                                                                                  | doc                                                                                                                                                  | doc                               | per tool, as above                                                                                                                                                                                                                                                                                                                                                 |
| `PermissionRequest` `*`                                                        | doc                                                                                                                                                                                                                                  | doc                                                                                                                                                  | doc                               | doc                                                                                                                                                                                                                                                                                                                                                                |
| `Stop`                                                                         | yes (live)                                                                                                                                                                                                                           | **shape-dependent** (live): JSON with exit 0 → continues; exit 2 + stderr → continues; JSON on stdout + exit 2 + empty stderr → **silently ignored** | —                                 | yes: `stop_hook_active`, `last_assistant_message`                                                                                                                                                                                                                                                                                                                  |
| `SubagentStop`                                                                 | yes (live, r9)                                                                                                                                                                                                                       | doc (same shapes as Stop)                                                                                                                            | —                                 | yes (r9): `agent_id`, `agent_type`, `agent_transcript_path` (`null` under `--ephemeral`), `last_assistant_message`                                                                                                                                                                                                                                                 |
| `PreCompact` / `PostCompact`                                                   | doc                                                                                                                                                                                                                                  | —                                                                                                                                                    | doc                               | doc                                                                                                                                                                                                                                                                                                                                                                |
| `SessionEnd`                                                                   | yes (live)                                                                                                                                                                                                                           | —                                                                                                                                                    | —                                 | yes: `reason` (always `other`). **Timeout clamped to 3s** (live)                                                                                                                                                                                                                                                                                                   |
| `StopFailure`, `Notification`, `MessageDisplay`                                | **no Codex event**; each rejected as config (live)                                                                                                                                                                                   | —                                                                                                                                                    | —                                 | —                                                                                                                                                                                                                                                                                                                                                                  |

### Exit codes

Measured on PreToolUse (Bash and `apply_patch`) and Stop:

- **exit 0, no output**: success, the call proceeds.
- **exit 1**: non-blocking. The call ran, and the model saw nothing from the hook.
- **exit 2**: blocking. The **stderr** text is the reason.
  - On PreToolUse it is shown to the model as `Command blocked by PreToolUse hook: <reason>`.
  - On Stop, the reason becomes the continuation prompt. Without stderr text, Stop does not continue, and nothing reports why.
- **JSON with exit 0**: `hookSpecificOutput.permissionDecision: "deny"` (PreToolUse) and the
  legacy `decision: "block"` both block.
  - On PreToolUse, `permissionDecision: "ask"`, `continue`, `stopReason` and `suppressOutput` are documented as unsupported.
  - For those, Codex marks the hook failed and **lets the call through**. No Minsky guard emits `ask` today.

**Who sees a PreToolUse denial.** There are two audiences, and they were observed separately:

- **Model**: receives `Command blocked by PreToolUse hook: <reason>` as the tool result (live).
- **Operator, `codex exec`** (live):
  - The `--json` event stream on stdout contains **no item** for a blocked call; allowed calls appear as `command_execution` / `file_change` items.
  - The reason appears only on stderr, as a log line: `ERROR codex_core::tools::router: error=Command blocked by PreToolUse hook: <reason>`.
  - An operator who reads only the JSON stream learns of the denial only if the model mentions it.
- **Operator, interactive Codex**: untested.

### Payload field diff

Fields Minsky hooks read, against what the captured Codex payloads carry:

| Field                                                                                | Minsky readers                                                                                        | Codex                                                                                                                                                   |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_id`, `cwd`, `hook_event_name`, `tool_name`, `tool_use_id`                   | most hooks                                                                                            | present (live)                                                                                                                                          |
| `transcript_path`                                                                    | transcript ingest, several detectors                                                                  | key present (live), but **`null` in every capture**. The runs used `--ephemeral`, which writes no transcript. A non-ephemeral run was not captured.     |
| `tool_input.command`                                                                 | Bash guards                                                                                           | present (live) for Bash and `apply_patch`                                                                                                               |
| `tool_input.file_path` / `path`                                                      | edit guards, typecheck                                                                                | **absent** for `apply_patch` (live)                                                                                                                     |
| `tool_result` (normalized from `tool_response`)                                      | PostToolUse hooks; under Codex only `two-strikes-record.ts` fires on a live-measured tool (see below) | see below                                                                                                                                               |
| `agent_id`                                                                           | ~20 hooks                                                                                             | absent on main-thread tool events, as under Claude Code (r1); **present on a subagent's tool events** (r9), and on `SubagentStart`/`SubagentStop`       |
| `agent_type`                                                                         | subagent recorders                                                                                    | present on a subagent's tool events (r9, value `default`) and on `SubagentStart`/`SubagentStop`                                                         |
| `tool_input.subagent_type`, `tool_input.prompt`                                      | `Agent` PreToolUse guards (see table)                                                                 | **not in the payload**: the spawn arrives as `collaborationspawn_agent` with `tool_input` `{task_name, message, fork_turns?}`, `message` encrypted (r9) |
| `tool_input.model`; `tool_response.resolvedModel`, `.status`, `.agentId`, `.isAsync` | `verify-subagent-model.ts` (PostToolUse `Agent\|Task`)                                                | not observed: the spawn's PostToolUse was not captured                                                                                                  |
| `agent_transcript_path`                                                              | `record-subagent-invocation.ts`, `agent-dispatch-stamp.ts` (dispatch-to-close join for older workers) | present on `SubagentStop` (r9), `null` there because the run was `--ephemeral`; a non-null value was not observed                                       |
| `stop_hook_active`, `last_assistant_message`                                         | Stop hooks                                                                                            | present (live)                                                                                                                                          |
| `reason`                                                                             | SessionEnd hooks                                                                                      | present (live), value `other`                                                                                                                           |
| `permission_mode`, `model`, `turn_id`, `tool_target_is_remote`                       | none                                                                                                  | Codex extensions                                                                                                                                        |

**`tool_response` → `tool_result`.** Codex sends a string for its native tools:

- **Bash**: the command's raw output (`"hello\n"` in the capture). **No exit status at all.**
- **`apply_patch`**: a formatted text block (`"Exit code: 0\nWall time: 0 seconds\nOutput:\n…"`).

Previously `normalizeToolResult()` in `.minsky/hooks/types.ts` JSON-parsed ANY string, so a
Bash command whose output was a JSON object became `tool_result` with the command's own keys: a
wrong-shape read, not an empty one. It now interprets a string by tool:

- `mcp__*`: JSON-parsed, as before.
- `apply_patch`: the leading `Exit code: N` line becomes `{is_error, exit_code, content}`.
  `two-strikes-record.ts` classifies that as success or error. Its `Bash|Edit|Write|…` matcher does
  fire on `apply_patch` (r1).
- Anything else, Codex Bash included: `tool_result` stays unset.

Which hooks this reaches was computed from `.claude/settings.json`'s PostToolUse matchers against
the tools measured live. `two-strikes-record.ts` is the only `tool_result` reader that fires on
one. Every other reader is matched on `mcp__*` tools, which no run exercised.

### Captured payloads

The r1 stdin captures, verbatim except:

- `cwd` is shortened to `<scratch>/proj`.
- The long `prompt` string is truncated.

Session and turn ids are random per run.

```json
{"session_id":"01a28b9c-16a2-7cb3-bea6-b9cf117c5f17","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"SessionStart","model":"gpt-6.2-sol","permission_mode":"default","source":"startup"}
{"session_id":"01a28b9c-16a2-7cb3-bea6-b9cf117c5f17","turn_id":"01a28b9c-18e3-7111-a206-ea10c6137d03","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"UserPromptSubmit","model":"gpt-6.2-sol","permission_mode":"default","prompt":"Do exactly these steps: 1) run the shell command `echo hello`. 2) Use apply_patch to create a file named a.txt …"}
{"session_id":"01a28b9c-16a2-7cb3-bea6-b9cf117c5f17","turn_id":"01a28b9c-18e3-7111-a206-ea10c6137d03","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"PreToolUse","model":"gpt-6.2-sol","permission_mode":"default","tool_name":"Bash","tool_input":{"command":"echo hello"},"tool_use_id":"exec-6373e02e-8f9c-4728-b2dc-b49369442faf"}
{"session_id":"01a28b9c-16a2-7cb3-bea6-b9cf117c5f17","turn_id":"01a28b9c-18e3-7111-a206-ea10c6137d03","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"PostToolUse","model":"gpt-6.2-sol","permission_mode":"default","tool_name":"Bash","tool_input":{"command":"echo hello"},"tool_response":"hello\n","tool_use_id":"exec-6373e02e-8f9c-4728-b2dc-b49369442faf"}
{"session_id":"01a28b9c-16a2-7cb3-bea6-b9cf117c5f17","turn_id":"01a28b9c-18e3-7111-a206-ea10c6137d03","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"PreToolUse","model":"gpt-6.2-sol","permission_mode":"default","tool_name":"apply_patch","tool_input":{"command":"*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch"},"tool_use_id":"exec-e85e5eeb-3927-4618-ba00-1e1ab33913e1","tool_target_is_remote":false}
{"session_id":"01a28b9c-16a2-7cb3-bea6-b9cf117c5f17","turn_id":"01a28b9c-18e3-7111-a206-ea10c6137d03","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"PostToolUse","model":"gpt-6.2-sol","permission_mode":"default","tool_name":"apply_patch","tool_input":{"command":"*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch"},"tool_response":"Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess. Updated the following files:\nA a.txt\n","tool_use_id":"exec-e85e5eeb-3927-4618-ba00-1e1ab33913e1","tool_target_is_remote":false}
{"session_id":"01a28b9c-16a2-7cb3-bea6-b9cf117c5f17","turn_id":"01a28b9c-18e3-7111-a206-ea10c6137d03","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"Stop","model":"gpt-6.2-sol","permission_mode":"default","stop_hook_active":false,"last_assistant_message":"DONE ZEPHYR-PostToolUse-Bash"}
{"session_id":"01a28b9c-16a2-7cb3-bea6-b9cf117c5f17","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"SessionEnd","reason":"other"}
```

The r9 captures (one subagent spawned to run `echo from-subagent`; `*` matchers on `PreToolUse`,
`SubagentStart` and `SubagentStop`). The encrypted spawn `message` is elided; nothing else is
changed beyond `cwd`:

```json
{"session_id":"01a28bb8-0d26-76b2-a037-2e807b7f6ffd","turn_id":"01a28bb8-0efe-7a62-affe-6fd98938dcf7","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"PreToolUse","model":"gpt-6.2-sol","permission_mode":"default","tool_name":"collaborationspawn_agent","tool_input":{"task_name":"echo","message":"gAAAA…(elided)"},"tool_use_id":"call_8c3f921d81724041abc49aba618a9146"}
{"session_id":"01a28bb8-0d26-76b2-a037-2e807b7f6ffd","turn_id":"01a28bb8-0efe-7a62-affe-6fd98938dcf7","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"PreToolUse","model":"gpt-6.2-sol","permission_mode":"default","tool_name":"collaborationspawn_agent","tool_input":{"task_name":"echo","fork_turns":"none","message":"gAAAA…(elided)"},"tool_use_id":"call_cbbeddad46ce4cf3ab4b220a13b98967"}
{"session_id":"01a28bb8-0d26-76b2-a037-2e807b7f6ffd","turn_id":"01a28bb8-0efe-7a62-affe-6fd98938dcf7","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"PreToolUse","model":"gpt-6.2-sol","permission_mode":"default","tool_name":"collaborationwait_agent","tool_input":{"timeout_ms":10000},"tool_use_id":"call_b3c4321df8bd4ee7a38b1302bc8eff21"}
{"session_id":"01a28bb8-0d26-76b2-a037-2e807b7f6ffd","turn_id":"01a28bb8-285d-77a1-a15b-27c3d755a49a","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"SubagentStart","model":"gpt-6.2-sol","permission_mode":"default","agent_id":"01a28bb8-2851-7363-be83-1fd340d8b8a4","agent_type":"default"}
{"session_id":"01a28bb8-0d26-76b2-a037-2e807b7f6ffd","turn_id":"01a28bb8-285d-77a1-a15b-27c3d755a49a","agent_id":"01a28bb8-2851-7363-be83-1fd340d8b8a4","agent_type":"default","transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"PreToolUse","model":"gpt-6.2-sol","permission_mode":"default","tool_name":"Bash","tool_input":{"command":"echo from-subagent"},"tool_use_id":"exec-1cf1bd78-653c-4a9a-af79-2879dc67b804"}
{"session_id":"01a28bb8-0d26-76b2-a037-2e807b7f6ffd","turn_id":"01a28bb8-285d-77a1-a15b-27c3d755a49a","transcript_path":null,"agent_transcript_path":null,"cwd":"<scratch>/proj","hook_event_name":"SubagentStop","model":"gpt-6.2-sol","permission_mode":"default","stop_hook_active":false,"agent_id":"01a28bb8-2851-7363-be83-1fd340d8b8a4","agent_type":"default","last_assistant_message":"from-subagent"}
```

## Known limitations

These are recorded, not fixed. Any decision about what a Codex hooks manifest emits has to account
for them:

- **The checks on a subagent spawn cannot do their job, whether or not they fire.** The spawn
  reaches a `*` hook as `tool_name: "collaborationspawn_agent"` (plus `collaborationwait_agent` while
  the parent waits). Whether a matcher `Agent` fires on it is **not known**: the vendor page says so,
  the captured name suggests not, and no run registered such a matcher. (`Edit` does match
  `apply_patch`, so the name alone does not settle it.) Its `tool_input.message`, the dispatch prompt,
  is an opaque encrypted token, and there is no `subagent_type`. So the hooks registered on `Agent` or
  `Agent|Task` that read the prompt or the kind of subagent have nothing to check:
  `block-nested-fork-dispatch`, `check-prompt-watermark`, `warn-bare-prohibition-dispatch` and the
  dispatcher's `record-agent-dispatch`. For `record-agent-launch` and `verify-subagent-model`, which
  run after the spawn, no payload was captured. The subagent's own tool calls are unaffected; they
  carry `agent_id` (r9).
- **Codex Bash carries no exit status.** `tool_response` is the raw output, so
  `two-strikes-record.ts` reads every Codex Bash call as `unknown` and never counts a strike for
  one. `apply_patch` failures are counted.
- **SessionEnd does not automatically capture Codex transcripts.** The separate
  `ingestCodexConversation` function in `packages/domain/src/transcripts/codex-ingest.ts`
  accepts an ordered history supplied by a caller, including function and custom tool records.
  It does not scan for rollouts. Look up tool names in `agent_tool_call_projection`,
  then use the turn index and call ordinal within that conversation to recover the original
  ID from `agent_transcript_turns.tool_calls`. Results stay in `transcript_lines`.
  Exact prose search excludes tool inputs and outputs. Ambiguous IDs and unknown outcomes
  have no result link. Password masking, malformed inputs and missing timestamps can lose
  data. Earlier projections that omitted tools can have different line ordinals and overlap
  counts. Reconcile them before appending. The SessionEnd transcript worker uses the
  `claude_code` source. In r10b it logged
  `Session '<codex id>' not found in source 'claude_code'`.

## Run r10: SessionEnd hand-off under the clamp

Measured 2026-12-19. Same method as below, with the three SessionEnd hooks
(`transcript-ingest-on-session-end.ts`, `guard-events-ingest-on-session-end.ts`,
`release-work-package-claims-on-session-end.ts`) registered under `hooks.SessionEnd` with
`timeout=45`. Each hook ran through a wrapper that recorded the hook process's own start and exit
time, with `MINSKY_STATE_DIR` pointed at scratch. r10 ran in a scratch project; r10b and r10c ran
with the session workspace (an initialized Minsky project) as `cwd`, prompt "Reply with the word
OK." r10 and r10b spawned the worker with `node:child_process`; r10c is the shipped code, which
spawns it with `Bun.spawn` (`detached: true`). The results did not differ.

- Codex logged `clamping SessionEnd hook timeout to 3s` once per hook (3 items in `--json`), and
  nothing was killed.
- Each hook process exited 0 in 31–35 ms (r10c: 0.031 s, 0.032 s, 0.032 s).
- Each detached worker wrote its log line after its hook had exited: in r10c the three log files'
  mtimes are 0.41 s, 0.49 s and 1.20 s after the last hook exit. (The `timestamp` inside each
  record is when the worker started, so it cannot show this.) In r10b and r10c the work-package
  release worker exited 0 (`No IN-PROGRESS work package is claimed by conversation …`). The
  transcript worker exited 1 for the reason in Known limitations. The guard-events worker exited 1
  with `unknown command 'guard-events'`, which every production run of that hook has done since it
  shipped. That was independent of Codex and of the hand-off, and has been fixed since: the hook
  named a command path the CLI does not have, and now spawns `minsky observability guard-events
ingest`.
- In r10, whose scratch `cwd` is not a Minsky project, the release and transcript workers exited 1
  with `This project hasn't been initialized`. The worker inherits the harness's `cwd` exactly as
  the hook did before the hand-off.

## How Codex loads hooks, which matters for any test

- Project hooks (`.codex/hooks.json`) load only from a **trusted** project layer.
  - Passing `-c projects."<path>".trust_level="trusted"` does not grant it: `codex exec` printed `Untrusted project-local configuration is disabled` and ran no project hooks.
  - `--trust` persists trust into the user config.
- Hooks are trusted per definition hash. `--dangerously-bypass-hook-trust` skips that for one
  invocation.
- User-layer hooks can be supplied per run as `-c hooks.<Event>=[{matcher="…",hooks=[{type="command",command="…"}]}]`.
  An unknown event name fails the whole run.

## Method

Each run used:

- a scratch directory;
- a probe script registered as the hook command;
- `codex exec --json --ephemeral --dangerously-bypass-hook-trust --skip-git-repo-check -s workspace-write`;
- hooks injected through `-c hooks.*`;
- stdin redirected from `/dev/null` (otherwise `codex exec` waits on stdin).

The probe writes its stdin to a file, then acts according to a mode argument:

- **capture**: exit 0, no output. Used for the payload diff and the negative controls.
- **ctx**: emit `hookSpecificOutput.additionalContext` carrying a unique codeword, and ask the
  model to repeat every codeword it was given. Each codeword it repeats is a delivered injection.
- **by-command**: block or allow according to a marker in `tool_input.command`
  (`EXIT2`, `DENYJSON`, `LEGACYBLOCK`, `EXIT1`, none). The prompt asks for one `touch` or
  `apply_patch` per marker. Which files exist afterwards shows which calls ran.
  The `--json` stdout stream and stderr were kept to record what the operator sees.
- **Stop shapes**: block once (skipped when `stop_hook_active` is true) with the reason "create
  `stop_continued.txt`", in each output shape. Whether the file exists afterwards shows whether
  the turn continued.

Each blocking test has its own positive and negative case.

**Negative controls.** Three were run, and they answer different questions.

- **An operation that occurred, with a hook that must not fire (r8).** A `startup` session ran with
  two SessionStart hooks, one matching `startup` and one matching `resume`.
  - The session start is shown to have occurred: the `startup` hook captured a payload with
    `source: "startup"`.
  - The `resume` hook produced no capture.
  - This is the control that shows the probe can report "did not fire" for a real event.
- **Matcher discrimination (r1).** The model made exactly two tool calls, one Bash and one
  `apply_patch`. Hooks on `Read` and `Skill` stayed silent while the `Bash` and `Edit|Write` hooks
  fired. That shows those matchers do not spuriously match Bash or `apply_patch`. It does not show
  that a read or skill operation can never fire them, because no such call was attempted. The table
  marks those rows untested.
- **A documented-unreachable surface (r7b).** The vendor page lists hosted web search as not firing
  tool hooks. A run with `codex --search exec` registered `*` on PreToolUse and PostToolUse.
  - The model made one web search and one Bash call. Both appear in the `--json` stream as a
    `web_search` and a `command_execution` item.
  - All four hooks fired, the web search as `tool_name: "webrun"`.
  - So this control **falsified the documented unreachability** rather than confirming it. No
    surface that genuinely does not fire was found to replace it.

Because no unreachable surface exists to anchor a control, the r8 matched/unmatched control is the
one that shows these probes can fail. Every unreachability claim in this document is therefore
bounded to what was observed, and the vendor page's exclusions are not treated as evidence.

The probe originally named capture files by counting existing ones. Two hooks running concurrently
(run r7) then wrote to the same name, and one capture was lost. r7b and r8 use a per-process unique
name. The earlier runs made one tool call at a time, and their conclusions rest on which files the
calls created rather than on capture counts.

Each unsupported event (`StopFailure`, `Notification`, `MessageDisplay`) was tested in its own run,
beside a `SessionStart` capture hook, with the prompt "Reply with the word OK."

## Later checks (Codex 0.179.0)

None of these used a model of the vendor's. The first two ran the real CLI with a scripted local model
(2026-12-20); the others only started `codex app-server` with an empty Codex home (2026-12-23).

- **MCP calls reach PreToolUse hooks, and a refusal holds.** Hooks see `mcp__<server>__<tool>`. A real
  Minsky guard denied such a call before it reached the server. Server `asp`:
  `evals/feasibility/asp_workspace/`.
- **MCP calls reach PostToolUse hooks.** `mcp__.*` matched `mcp__task__task_write_file`. The same run
  saw SessionStart, Stop and SessionEnd fire: `evals/feasibility/generic/`.
- **The event names.** `codex app-server generate-json-schema` lists PreModelRequest, PostModelRequest,
  PreToolUse, PermissionRequest, PostToolUse, PreCompact, PostCompact, SessionStart, SessionEnd,
  UserPromptSubmit, SubagentStart, SubagentStop, Stop and Interrupt. StopFailure, Notification and
  MessageDisplay are not among them. The list says which events exist, not when they fire.
- **How hooks are listed.** `hooks/list` gives each hook a key `<file>:<event>:<group>:<handler>` with
  the event in snake case, a trust state (`trusted`, `untrusted`, `modified`, `managed`) and `enabled`.
  This was seen for hooks given on the command line. For a project whose folder the Codex home does not
  trust, it lists nothing from the project's `hooks.json`, and gives no warning.
- **Starting the app-server writes to the Codex home**: databases, the built-in skills, and the start of
  a plugin marketplace download. It created no `config.toml`.
- **Handed-back-work texts reach the model (2027-01-02).** A `codex exec` run with a scripted local
  model, an isolated Codex home, and this checkout's hook list. `--trust` and
  `--dangerously-bypass-hook-trust` applied only to that isolated home. A closing step made Stop
  continue the turn; the next model request carried the hold text as a `hook_prompt`. A namespaced
  `message_user` / `request_user_input` call whose title gave a step was refused; the next model
  request carried that refusal. The same call sent again was accepted by the check. Live hook trust
  was not changed.

## Bounds

- Only `codex exec` was measured. Interactive Codex was not run, so operator-side visibility
  there is unknown.
- All runs were `--ephemeral`, so `transcript_path` was always `null`; a persisted session was not
  captured.
- No MCP server was configured, so every `mcp__*` row is documentation only for these runs.
- Subagents were exercised in one run (r9): one subagent, spawned once, running one Bash command.
  Only `PreToolUse`, `SubagentStart` and `SubagentStop` were captured; the spawn's PostToolUse and
  a subagent's `apply_patch` or PostToolUse payloads were not. Until r9 this document said
  `agent_id` was absent on tool events. That came from main-thread captures and the vendor page's
  field table, and r9 falsified it. The page's "Subagent hooks use the parent session id" is about
  `session_id`, which r9 confirms.
- `PermissionRequest`, `PreCompact`, `PostCompact`, SubagentStop blocking, and PostToolUse blocking
  were not run.
- Whether a project `hooks.json` naming an unknown event fails or is ignored was not measured,
  because project-layer hooks needed persisted trust.
