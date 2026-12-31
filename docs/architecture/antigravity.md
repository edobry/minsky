# Minsky in Google's Antigravity

What Minsky gives Antigravity (the desktop app and the `agy` command) in a checkout, how it gets
there, and what is missing. Every file named here is written by `minsky compile` and ignored by
git: change the source and compile, never the output.

| What         | File Antigravity reads      | Made by the target  | Source                                                                        |
| ------------ | --------------------------- | ------------------- | ----------------------------------------------------------------------------- |
| Instructions | `.agents/rules/minsky-*.md` | `antigravity-rules` | the common part of `.minsky/rules/always-loaded/short.md`                     |
| Checks       | `.agents/hooks.json`        | `antigravity-hooks` | `.claude/settings.json`, `codex-hook-policy.ts`, `antigravity-hook-policy.ts` |
| Skills       | `.agents/skills/`           | `codex-skills`      | `.minsky/skills/`                                                             |

Minsky's tool server is set up per person, in `~/.gemini/config/mcp_config.json`, through
`minsky mcp shim`.

A project turns the first two on by naming the targets under `compile.targets` in
`.minsky/config.yaml`. `antigravity-hooks` needs `codex-hooks` beside it, because it runs the
script copies in `.codex/hooks/`.

## Instructions

[Antigravity](https://antigravity.google/docs/rules) cuts a rules file at 24,000 bytes and replaces
the largest files by pointers once all of them pass 20,000 tokens. It drops a file without a valid
`trigger` and does not say so. The target therefore cuts the text between sections, gives each file
`trigger: always_on`, and fails the compile when a section or the whole does not fit.

Antigravity also loads `AGENTS.md`, cut at the same size. No setting prevents that, so part of the
text is there twice. The budget of the target leaves room for it.

## Checks

`.agents/hooks.json` starts one program for each event, from the `.agents/` folder:

1. `minsky-hook.sh` finds Bun, starts the translator, and ends it before Antigravity's own limit.
2. `.codex/hooks/antigravity-bridge.ts` translates the event into Claude Code's names and fields.
3. It runs the scripts that `.agents/minsky-hooks.json` names for that call, side by side.
4. It turns their answers into Antigravity's.

| Antigravity                                 | Seen by a check as                                    |
| ------------------------------------------- | ----------------------------------------------------- |
| `run_command`                               | `Bash`                                                |
| `read_file`, `write_file`, `edit_file`      | `Read`, `Write`, `Edit`                               |
| `call_mcp_tool`                             | `mcp__<server>__<tool>`                               |
| `ask_question`, `invoke_subagent`           | `AskUserQuestion`, `Agent`                            |
| a helper agent's call or end                | the same with `agent_id`; its end is a `SubagentStop` |
| `Stop` after a cancelled or broken-off turn | nothing: a cancelled chat is never told to go on      |

| A check's answer           | What Antigravity gets                                        |
| -------------------------- | ------------------------------------------------------------ |
| refuses the call           | `decision: deny` with the check's text                       |
| wants the person to decide | `decision: ask`                                              |
| a note before a call       | added to that call's result, because there is no other place |
| a note after a call        | added to the result                                          |
| blocks the end of the turn | `decision: continue`                                         |
| text at chat start         | a system message                                             |

### When a check fails

[Antigravity](https://antigravity.google/docs/hooks) goes on without a hook that crashes, runs out
of time or prints no valid answer. For a check before a call that would be a hole, so here a fault
refuses that one call and names the check. Two commands pass a fault, so that a broken checkout can
be repaired from the chat: `bun install` and `bun run src/cli.ts compile`, each alone. They do not
pass a refusal. On every other event a fault changes nothing and is written to stderr.

To switch the checks off in one checkout, set `"enabled": false` next to `"SessionStart"` in
`.agents/hooks.json`. The next compile switches them on again.

### Which checks run

An entry turned on for Codex in `codex-hook-policy.ts` runs in Antigravity as well, for all of
Claude's tool names. `antigravity-hook-policy.ts`, next to it, adds the guard dispatcher and lists
what is left out, with the reason.

## Limits

- The desktop app runs a project's hooks only after every folder of the project is trusted.
- A check that reads the chat's own record cannot run: no reader for Antigravity's exists yet.
- `.agents/hooks.json` is one file. When a project has its own, the compile leaves it alone and says
  so, and Minsky's checks do not run there.
- Antigravity's own search on the web and its browser reach no check.
