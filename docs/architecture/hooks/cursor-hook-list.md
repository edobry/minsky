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

`postToolUse` and `stop` also run
`scripts/supervisor-handover/grok-mail/deliver.sh` directly (native Grok stdin
and stdout, not the Claude adapter). That injects unread supervisor-handover
mail as `additional_context` or `followup_message`.

`minsky config doctor` reports whether `.cursor/hooks.json` is present and names
`block-git-gh-cli`. `grok inspect` lists the loaded hooks.

Vendor format: https://docs.grok.com/build/agents-window/hooks.md
