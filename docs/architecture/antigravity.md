# Minsky in Google's Antigravity

What Minsky gives Antigravity (the desktop app and the `agy` command) in a checkout, how it gets
there, and what is missing. Every file named here is written by `minsky compile` and ignored by
git: change the source and compile, never the output.

| What         | File Antigravity reads      | Made by the target  | Source                                                                                                     |
| ------------ | --------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------- |
| Instructions | `.agents/rules/minsky-*.md` | `antigravity-rules` | `.minsky/rules/always-loaded/short.md`: the common part and Antigravity's own                              |
| Checks       | `.agents/hooks.json`        | `antigravity-hooks` | `.claude/settings.json`, `codex-hook-policy.ts`, `antigravity-hook-policy.ts`, `antigravity-own-checks.ts` |
| Skills       | `.agents/skills/`           | `codex-skills`      | `.minsky/skills/`                                                                                          |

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

For hook-based startup and post-compaction delivery instead of static `.agents/rules/` files,
`minsky prime --harness antigravity` reads the same source offline without Postgres:
`--event session-start` emits `{ "injectSteps": [{ "systemMessage": "..." }] }` (failing closed
above 48,000 bytes), and `--event pre-invocation` re-injects once per new `type: "CHECKPOINT"`
entry in `transcriptPath` when `invocationNum === 0`, serialized per scratch directory through
`<artifactDirectoryPath>/scratch/minsky-prime-checkpoint.lock` and
`minsky-prime-checkpoint.json`. See [the short always-loaded text guide](../short-always-loaded-text.md#dynamic-hook-delivery-minsky-prime)
for all three harness modes and flags.

## Memories and rules tied to files

Claude Code does both by itself or in a place Antigravity does not have. Here the translator starts
two scripts of Minsky's own for it, listed in `antigravity-own-checks.ts`. Neither refuses anything.
When one fails the chat goes on as if it had said nothing, and the reason is in Antigravity's log.

**Memories** (`antigravity-memory.ts`). Antigravity has no event for a message of the person.
`PreInvocation` runs before every model call and carries the person's last text, so the translator
keeps its hash in the chat's scratch folder and looks up memories when it changes. The model gets them
as a system message, once. It is the lookup Claude Code chats get (`memory-search.ts`): messages under
50 characters are left out. The chat waits for it, at most five seconds. Helper agents get none, and
neither does the same text sent twice in a row. The other notes Claude Code adds to a message are not
given here.

The local memory lookup log (`memory-search/diagnostics.jsonl` under the Minsky state directory)
records the configured route as `client`. Count `antigravity` and `claude-code` separately. Count
`unknown`, unrecognized values and older rows with no field as unknown, even if the backend or
conversation ID looks familiar. Version 4 describes the lookup behavior and can appear with or
without this field. Include skipped and failed calls when comparing the routes.

Only the Claude prompt command carries `--minsky-claude-entry`. Compiled commands for other clients
omit it. Antigravity labels its own lookup and sends no external measurement. The label establishes
neither caller identity nor what reached the model. Assess whether the memory changed a decision
using separate observations of receipt and action.

**Rules** (`antigravity-file-rules.ts`). After `read_file`, `write_file` and `edit_file` the rules whose
`paths` match the file stand below the result. The choice, the limit of 8,000 characters for a rule and
the switch that turns it off are those of Minsky's own file tools
([scoped-rules-in-file-tool-answers.md](scoped-rules-in-file-tool-answers.md)). What differs:

- A rule comes once per chat, however long it lasts, and again after the chat was condensed. That is
  read from the chat's record (a line of type `CHECKPOINT`). While the record is missing or cannot be read, a rule
  comes again after an hour. A helper agent has a chat of its own.
- A rule of the same name with another text, as in a workspace that changes it, comes as well.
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
   For a check that reads the chat it adds [the chat's record](#the-chats-record).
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
| a note at the end of a turn        | `decision: continue`, once                                   |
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

Antigravity inherits the event and script pairs that Codex selects from Claude's settings.
Registrations for tools unique to Codex stay in Codex. The same script can still run here through
a separate entry in Claude's settings.

`packages/domain/src/compile/targets/antigravity-hook-policy.ts` lists Antigravity's additions
and the reasons for each exclusion. A test checks that every `PreToolUse` entry has an explicit
decision. For other events the compiler lists entries that still need a decision.

A guard of the dispatcher that reads the chat's own record is skipped when there is none. One that
crashes inside the dispatcher is skipped too, as in Claude Code: the dispatcher itself ends well and
reports the crash to guard health.

### The chat's record

Some checks look at what the chat did before: whether a task's spec was read, whether tests ran,
what the closing message says. These run with the record:

| When          | Check                            | What it does                                               |
| ------------- | -------------------------------- | ---------------------------------------------------------- |
| before a call | `check-task-spec-read`           | refuses to advance or start a task whose spec was not read |
| before a call | `dispatch-pretooluse`, 11 guards | advise or record                                           |
| after a call  | `pr-wait-by-timer`               | advises to wait for a review, not for a time               |
| end of a turn | `dispatch-stop`, 11 guards       | look at the closing message; a note sends the chat on once |

The 11 are `duplicate-check-search-provenance`, `duplicate-check-candidate-read`,
`claim-provenance-scan`, `evidence-record-provenance`, `new-surface-design-pass`,
`enumeration-scope-check`, `spec-scope-execution-check`, `cli-mcp-substitution` and the three
`operator-deferral-*-surface*` guards. These stay out although they read a chat: `compose-step`,
`handoff-at-work-boundary`, `record-agent-launch` and `record-subagent-invocation`. The reasons are
in `antigravity-hook-policy.ts`, which also marks the checks that get the record.

For these the translator reads the record Antigravity keeps and writes it down once more as Claude
Code would, in a private temporary folder that is deleted when the checks have ended.
`antigravity-transcript.ts` does that, on top of the reader that storing the chats uses
(`antigravity-steps.ts`). It takes about a millisecond, and 60 for a chat of 7 MB.

- Antigravity names `transcript.jsonl` in the event. It shortens calls and results, so the
  `transcript_full.jsonl` beside it is read. This format is not documented and can change.
- The record has no ids for calls. A result belongs to the call whose place its step number names.
- Opening `skills/<name>/SKILL.md` counts as using the skill, because there is no call for that.
- A helper agent has a record of its own. A check on a helper's call gets that and the main chat's,
  and a check on the main chat's call gets the helpers it started.
- The record does not prove who wrote a prompt: another program can write as the user
  (`agentapi send-message --as-user`). A check that needs the person's own words therefore finds
  none. `handed-back-work-check` stays silent for this reason.
- If a line cannot be read, the check is told that the record is incomplete. The spec-read check
  then refuses unless the read is in the rest.
- If no step can be read, the check runs as if there were no record, and the spec-read check lets
  the call pass. If a helper's main chat cannot be read, the helper's own record still counts. In
  both cases stderr names the reason.

After an update of `agy`, `bun scripts/smoke-antigravity-checks.ts --execute` shows in one short
chat with made-up tasks whether this still works, and the memories and file rules with it.

### A `hooks.json` of your own

`.agents/hooks.json` is one file for everybody's hooks. When a project has its own, the compile
leaves it alone and says so, `minsky setup` reports a failure, and Minsky's checks do not run there.
`minsky compile --target antigravity-hooks --overwrite` adds Minsky's hook to it. Your hooks stay,
also at every later compile, and git keeps tracking the file.

## Stored chats

With `transcriptCapture.antigravity` on, the Cockpit saves Antigravity's chats like Claude Code's:
the lines in `transcript_lines`, the chat in `agent_transcripts` under the harness `antigravity`,
and the turns. It is off by default, because the first pass also stores the chats that are already
there. The setting is read when the Cockpit starts.

```yaml
transcriptCapture:
  antigravity: true
```

`bun scripts/preview-antigravity-import.ts` runs the same pass and only counts: chats, lines, turns
and prompts by folder, the passwords the filter takes out, the chats that would be stored later
because Antigravity's index or the proof of who wrote is missing, and what cannot be read. It stores
nothing and shows no text.

`src/cockpit/antigravity-capture.ts` looks at both stores every 30 seconds, the app's
(`~/.gemini/antigravity`) and the command's (`~/.gemini/antigravity-cli`), and saves what changed.

- A chat of more than a megabyte is saved less often, at least every five minutes: Postgres writes
  its stored transcript anew each time (0.3 seconds for one more line in 7 MB).
- A prompt in the app is held back for a minute, with what follows it, until it is known whether a
  program sent it.
- A chat that Antigravity's index does not have yet, or about which something cannot be read, waits
  for up to ten minutes and is then saved without it.
- A chat that cannot be saved is named once in the Cockpit's log and tried again after five minutes,
  then less and less often. `GET /api/sweeps` shows the pass as failing.
- After a start, each chat is compared once with what is stored. A stored line is known by its raw step and never
  written again; a record that Antigravity rewrote is refused.

What is stored:

- **Names.** A call is stored under Claude Code's name (`Bash`, `Read`, `mcp__minsky__tasks_get`)
  with Antigravity's own beside it. One table serves the checks and the storage:
  `antigravity-tools.ts`.
- **Results** answer their call and say whether it failed. One whose number names no call is a line
  of its own.
- **Folder, title and project** come from Antigravity's index, `conversation_summaries.db`. It is
  read as it lies there and never written. The project is looked up from the folder, so a chat whose
  folder is already deleted has none, and only a search over all projects finds it.
- **Every field of a step is stored**, also ones nobody knows yet, after the password filter.

**Not stored**, because it is not in the record: results so large that Antigravity put them into a
file (`.system_generated/steps/<n>/output.txt`; the line names the file), pictures and other
uploads, the documents a chat wrote into its own folder, and chats on Google's servers.

### Who wrote a prompt

A prompt counts as the person's if no program is known to have written it:

- it is in the desktop app, in a chat that no other chat started;
- the chat began in the app's window, or the prompt is not its first;
- no helper program sent this text to this chat. The app lets only these programs write as the user
  (`agentapi send-message --as-user`), and keeps a file of each message.

One case cannot be told apart: an agent that operates the app's window through screen control types
like the person, and Antigravity's files hold the same record for both. Such a prompt counts as the
person's. Of the first 53, two were typed by a Claude chat during a setup test.

Every other prompt is stored as `unknown`, all of the `agy` command among them: a script and a person
leave the same record there. What a line was stored as does not change later. That a chat began in
the window is read from `trajectory_meta.source` being 1, which is inferred from the chats of one
computer and not documented.

## Limits

- The desktop app runs a project's hooks only after every folder of the project is trusted.
- Antigravity has no event for a condensed chat or for the end of a chat. A new message is noticed
  before the next model call, and only the memory lookup gets it: `compose-step`, which counts from
  it, stays out.
- These tools reach no check: web search, the browser, `schedule`, `run_workflow`, `swarm`,
  `define_subagent` and `send_message`. What a helper agent then does with files, commands and
  Minsky is checked like the main chat's calls.
- `run_command` has no parameter for a folder, and there is no tool of its own for searching in
  files (`agy` 1.6.4), so neither needs a translation.
