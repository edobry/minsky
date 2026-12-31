# Minsky in Google's Antigravity

What Minsky gives Antigravity (the desktop app and the `agy` command) in a checkout, how it gets
there, and what is missing. Every file named here is written by `minsky compile` and ignored by
git: change the source and compile, never the output.

| What         | File Antigravity reads      | Made by the target  | Source                                                                        |
| ------------ | --------------------------- | ------------------- | ----------------------------------------------------------------------------- |
| Instructions | `.agents/rules/minsky-*.md` | `antigravity-rules` | `.minsky/rules/always-loaded/short.md`: the common part and Antigravity's own |
| Checks       | `.agents/hooks.json`        | `antigravity-hooks` | `.claude/settings.json`, `codex-hook-policy.ts`, `antigravity-hook-policy.ts` |
| Skills       | `.agents/skills/`           | `codex-skills`      | `.minsky/skills/`                                                             |

Minsky's tool server is set up per person, in `~/.gemini/config/mcp_config.json`, through
`minsky mcp shim`.

A project turns the first two on by naming the targets under `compile.targets` in
`.minsky/config.yaml`. `antigravity-hooks` needs `claude-hooks` beside it, because it runs the
script copies in `.claude/hooks/`.

## Instructions

[Antigravity](https://antigravity.google/docs/rules) cuts a rules file at 24,000 bytes and replaces
the largest files by pointers once all of them pass 20,000 tokens. It drops a file without a valid
`trigger` and does not say so. The target therefore cuts the text between sections, gives each file
`trigger: always_on`, and fails the compile when a section or the whole does not fit.

Antigravity also loads `AGENTS.md`, cut at the same size. No setting prevents that, so part of the
text is there twice. The budget of the target leaves room for it.

The source may have a part between `<!-- ANTIGRAVITY START -->` and `<!-- ANTIGRAVITY END -->`, at its
end. Only this target writes it. It is for what no check enforces here and what works differently.

## Memories and rules tied to files

Claude Code does both by itself or in a place Antigravity does not have. Here the translator starts
two scripts of Minsky's own for it, listed in `antigravity-own-checks.ts`. Neither refuses anything,
and when one fails the chat goes on as if it had said nothing.

**Memories** (`antigravity-memory.ts`). Antigravity has no event for a message of the person.
`PreInvocation` runs before every model call and carries the person's last text, so the translator
keeps its hash in the chat's scratch folder and looks up memories when it changes. The model gets them
as a system message, once. It is the lookup Claude Code chats get (`memory-search.ts`): messages under
50 characters are left out. The chat waits for it, at most five seconds. Helper agents get none, and
neither does the same text sent twice in a row. The other notes Claude Code adds to a message are not
given here.

**Rules** (`antigravity-file-rules.ts`). After `read_file`, `write_file` and `edit_file` the rules whose
`paths` match the file stand below the result. The choice, the limit of 8,000 characters for a rule and
the switch that turns it off are those of Minsky's own file tools
([scoped-rules-in-file-tool-answers.md](scoped-rules-in-file-tool-answers.md)). What differs:

- A rule comes once per chat, however long it lasts, and again after the chat was condensed. That is
  read from the chat's record (a line of type `CHECKPOINT`). A helper agent has a chat of its own.
- What came through Minsky's tools is not known here, so such a rule can come a second time.
- Rules are taken from the project the hooks belong to and from Minsky's workspaces only. A rule is an
  instruction, and another checkout must not give any.
- Where a workspace has no `.claude/rules/` yet, a note says so once and names the command that
  writes them. The hook does not start it.

Antigravity documents rules of its own for files (`trigger: glob`). In `agy` 1.6.4 they did not load
after its file tools, tried twice, so Minsky does not write any.

Measured on 31 December 2026 on one Mac, median of 6 to 12 runs, as time added:

| When                                             | Added time                 |
| ------------------------------------------------ | -------------------------- |
| a new message, looked up                         | 0.8 seconds, at most 1.1   |
| a new message too short to look up               | 0.07 seconds               |
| every further model call                         | 0.03 seconds               |
| a call of `read_file`, `write_file`, `edit_file` | 0.08 seconds, rules or not |

## Checks

`.agents/hooks.json` starts one program for each event, from the `.agents/` folder:

1. `minsky-hook.sh` finds Bun, starts the translator, and ends it before Antigravity's own limit.
2. `.claude/hooks/antigravity-bridge.ts` translates the event into Claude Code's names and fields.
3. It runs the scripts that `.agents/minsky-hooks.json` names for that call, side by side.
4. It turns their answers into Antigravity's.

| Antigravity                                 | Seen by a check as                                    |
| ------------------------------------------- | ----------------------------------------------------- |
| `run_command`                               | `Bash`                                                |
| `read_file`, `write_file`, `edit_file`      | `Read`, `Write`, `Edit`                               |
| `call_mcp_tool`                             | `mcp__<server>__<tool>`                               |
| `ask_question`, `invoke_subagent`           | `AskUserQuestion`, `Agent`                            |
| `PreInvocation` with a new message          | `UserPromptSubmit`                                    |
| a helper agent's call or end                | the same with `agent_id`; its end is a `SubagentStop` |
| `Stop` after a cancelled or broken-off turn | nothing: a cancelled chat is never told to go on      |

| A check's answer                   | What Antigravity gets                                        |
| ---------------------------------- | ------------------------------------------------------------ |
| refuses the call                   | `decision: deny` with the check's text                       |
| wants the person to decide         | `decision: ask`                                              |
| a note before a call               | added to that call's result, because there is no other place |
| a note after a call                | added to the result                                          |
| blocks the end of the turn         | `decision: continue`                                         |
| text at chat start or on a message | a system message                                             |

### When a check fails

[Antigravity](https://antigravity.google/docs/hooks) goes on without a hook that crashes, runs out
of time or prints no valid answer. For a check before a call that would be a hole, so here a fault
refuses that one call and says what failed: a check, the translator, its list or the starter.

Two commands pass every such fault, so that a broken checkout can be repaired from the chat:
`bun install` and `bun run src/cli.ts compile`, each by itself. They do not pass a refusal. On every
other event a fault changes nothing and is written to stderr. The one fault nothing here can answer
is a missing `minsky-hook.sh`: Antigravity then lets every call through.

To switch the checks off in one checkout, set `"enabled": false` next to `"SessionStart"` in
`.agents/hooks.json`. The next compile switches them on again.

### Which checks run

The choice is made in `antigravity-hook-policy.ts`, in `packages/domain/src/compile/targets/`. The
scripts turned on for Codex run here too, others are added for Antigravity, and what does not run
is listed there with its reason. Every entry for a call (`PreToolUse`) needs a choice: a test fails
for a new one without. For the other events the compile names what is undecided.

A guard of the dispatcher that reads the chat's own record is skipped when there is none, as here.
One that crashes inside the dispatcher is skipped too, as in Claude Code: the dispatcher itself ends
well and reports the crash to guard health.

### A `hooks.json` of your own

`.agents/hooks.json` is one file for everybody's hooks. When a project has its own, the compile
leaves it alone and says so, `minsky setup` reports a failure, and Minsky's checks do not run there.
`minsky compile --target antigravity-hooks --overwrite` adds Minsky's hook to it. Your hooks stay,
also at every later compile, and git keeps tracking the file.

## Limits

- The desktop app runs a project's hooks only after every folder of the project is trusted.
- A check that reads the chat's own record cannot run: no reader for Antigravity's exists yet.
- Antigravity has no event for a condensed chat or for the end of a chat.
- These tools reach no check: web search, the browser, `schedule`, `run_workflow`, `swarm`,
  `define_subagent` and `send_message`. What a helper agent then does with files, commands and
  Minsky is checked like the main chat's calls.
- `run_command` has no parameter for a folder, and there is no tool of its own for searching in
  files (`agy` 1.6.4), so neither needs a translation.
