# The Grok Build / Cursor hook list

`minsky compile --target cursor-hooks` writes the Agents Window hook list from
Claude's `.claude/settings.json`.

| File                                 | What it is                                                  |
| ------------------------------------ | ----------------------------------------------------------- |
| `.cursor/hooks.json`                 | Native Agents Window hooks (`version: 1`, camelCase events) |
| `.cursor/hooks/grok-hook-adapter.ts` | Translates Grok stdin/stdout to the Claude hook contract    |
| `.cursor/hooks.withheld.md`          | Claude events Grok does not run                             |

Claude matchers that name `Bash` also match `Shell`. Minsky MCP matchers also
match the unprefixed tool name and `MCP:<tool>`.

When `scripts/supervisor-handover/grok-mail/deliver.sh` exists in the workspace,
`postToolUse` and `stop` also run that script directly (native Grok stdin and
stdout, not the Claude adapter). That injects unread supervisor-handover mail
as `additional_context` or `followup_message`. The mailbox lives under
`GROK_MAIL_ROOT`, or `~/.local/share/minsky/supervisor-handover/grok-mail` when
that variable is unset. Projects without the script do not get those two
entries.

Grok loads `.cursor/hooks.json` only when `[features] cursor_hook_entries` is
on. When that feature is off, `grok inspect` lists Claude hooks from
`.claude/settings.json` and records skip errors for the native list. Claude
compatibility still loads `.claude` hooks. `grok inspect --json` is the check
for which source actually loaded. Enabling the feature is a Grok user-config
change, not a compile change.

`minsky config doctor` reports whether `.cursor/hooks.json` is present and names
`block-git-gh-cli`. `grok inspect` lists the loaded hooks.

Vendor format: https://docs.grok.com/build/agents-window/hooks.md
