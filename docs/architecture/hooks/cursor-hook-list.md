# The Grok Build / Cursor hook list

`minsky compile --target cursor-hooks` writes the Agents Window hook list from
Claude's `.claude/settings.json`.

| File                                 | What it is                                               |
| ------------------------------------ | -------------------------------------------------------- |
| `.cursor/hooks.json`                 | Grok matcher groups (`version: 1`, camelCase events)     |
| `.cursor/hooks/grok-hook-adapter.ts` | Translates Grok stdin/stdout to the Claude hook contract |
| `.cursor/hooks.withheld.md`          | Claude events Grok does not run                          |

Claude matchers that name `Bash` also match `Shell` and `run_terminal_command`.
Minsky MCP matchers also match the unprefixed tool name and `MCP:<tool>`.

When `scripts/supervisor-handover/grok-mail/deliver.sh` exists in the workspace,
`postToolUse` and `stop` also run that script directly (native Grok stdin and
stdout, not the Claude adapter). That injects unread supervisor-handover mail
as `additional_context` / `additionalContext` or `followup_message`. The mailbox
lives under `GROK_MAIL_ROOT`, or `~/.local/share/minsky/supervisor-handover/grok-mail`
when that variable is unset. Projects without the script do not get those two
entries.

Grok runs matcher groups in `.cursor/hooks.json` with the default
`[features] cursor_hook_entries` off. Cursor's own entries, written without a
`hooks` list, load only when that flag is on. Compile writes matcher groups so
native listing does not need a user-config change. Claude compatibility still
loads `.claude` hooks. `grok inspect --json` is the check for which source
actually loaded. Cursor itself does not run matcher groups from `hooks.json`.

`minsky config doctor` reports whether `.cursor/hooks.json` is present and names
`block-git-gh-cli`. `grok inspect` lists the loaded hooks.

Vendor format: https://docs.grok.com/build/agents-window/hooks.md
