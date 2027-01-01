# Scoped rules in the answers of the workspace file tools

Claude Code loads a rule in `.claude/rules/` that has `paths` only when its own file tools touch a
matching file, and only in the folder the chat started in. Agents change code in task workspaces
through Minsky's file tools, where no such rule arrives by itself. Codex has no such rules at all.
So the tools' own answers carry them.

## What an agent sees

`session_read_file`, `session_write_file`, `session_edit_file` and `session_search_replace` add a
`scopedRules` field to a successful answer when a rule's `paths` match the file:

```json
{
  "success": true,
  "content": "...the file, unchanged...",
  "scopedRules": {
    "note": "Project rules for files matching the listed paths. ...",
    "rules": [
      {
        "name": "efficient-database-queries",
        "path": ".claude/rules/efficient-database-queries.md",
        "appliesTo": ["packages/domain/src/**"],
        "content": "...the rule's text..."
      }
    ]
  }
}
```

- The file's content and every other field stay exactly as they are. The rules have their own field.
- A rule arrives once per conversation and workspace, and again when it was probably lost (see
  "When a rule comes again"). A second matching file carries nothing.
- A rule longer than 8,000 characters arrives as its name, its first sentence and its path, with a
  note to read it at that path.
- `session_grep_search` names the rules for the files it found, in one sentence each, once. That
  does not use up the full text, which still arrives with the first read or write.
- Rules and their `paths` are read from the workspace's own `.claude/rules/`, the folder Claude Code
  reads. A project without that folder gets the same answers as before.
- A failed call carries no rule.
- Answer and rules together stay within 40,000 characters of text. A rule that does not fit
  arrives as its name, first sentence and path, and whole with the next answer that has room. An
  answer that is itself above 40,000 characters gets nothing added. The bound is the client's:
  Claude Code saves an MCP text result of more than 50,000 characters to a file and shows the
  model only the file's path, so rules that pushed a read over that line would take the file's
  content out of the agent's sight. A fifth is kept free for JSON escaping and for the pointers.

## What is remembered

The server keeps, per conversation and workspace, which rules it has shown, in small JSON files
under `scoped-rules-shown/` in Minsky's state folder. A server restart therefore does not show
everything again. No database table is involved.

- Without a conversation id (a client that sends none), the memory is per workspace and lasts one
  hour.
- Files not written for a day are removed.
- The rule texts of a workspace are kept in the server's memory for five seconds and then dropped.

## When a rule comes again

Nothing in a call says that an agent no longer holds a rule. Claude Code sends the conversation's
id and an id per call; a worker reports its parent chat's id, so the main agent, its workers and
their workers look the same to the server. Three things end the memory:

- **The conversation was condensed.** Claude Code runs the SessionStart hook with the source
  `compact`, and that hook records the conversation, the source and the time in
  `conversation-by-pid/` in Minsky's state folder. The server reads those small files, at most
  once per five seconds, and shows again whatever it showed before that time. No database is read.
- **A worker is started for the workspace.** The function that generates a worker's prompt
  (`generateSubagentPrompt`) tells the delivery so, which covers `session_generate_prompt`,
  `tasks_dispatch`, `tasks_dispatch-recover`, `tasks_prepare-claude-handoff` and the task
  supervisor. Whatever was shown in that workspace, to anyone, is shown again to whoever touches a
  matching file next, which is normally the worker the prompt was made for.
- **One hour has passed.** This is for what the two signals do not cover.

So one agent sees a rule once, and a second time only if it works on matching files for more than
an hour or its conversation is condensed. Counted per pull request, a rule is shown once per
worker that touches a matching file: usually two to four times, each in a different context,
plus once for the main agent if it touches such a file itself.

## The limit and where it comes from

Measured on the 50 pull requests merged before 2026-12-22, taking the changed files of each as
the files of one conversation, against the 18 scoped rules of that day (126,428 characters):

|                                                  | No limit | 8,000 per rule |
| ------------------------------------------------ | -------- | -------------- |
| Rules matching a pull request, median / most     | 12 / 16  | the same       |
| Characters per conversation, median              | 63,097   | 27,427         |
| Characters per conversation, 90th percentile     | 111,417  | 36,629         |
| Characters per conversation, most                | 115,636  | 40,848         |
| Characters with the first read of one file, most | 98,857   | 27,566         |
| Rules that arrive whole                          | 18       | 13             |

The five rules above the limit are between 9,486 and 33,309 characters. One pull request of the
50 matched no rule.

## Turning it off

Create an empty file named `scoped-rule-delivery.off` in Minsky's state folder
(`~/.local/state/minsky/`, or `MINSKY_STATE_DIR`). The file is looked for on every call, so no
restart is needed. Remove it to turn delivery back on.

## Not handled yet

- Nested `CLAUDE.md` files are not delivered.
- A worker launched with a hand-written prompt, in a workspace where its parent or an earlier
  worker was shown a rule, gets that rule only when the hour has passed. Telling workers apart
  exactly needs the worker's id on the call, which only a hook sees today.
- When a worker's own context is condensed, it is not known whether the hook runs. If it does
  not, the hour stands in.
- A condensing is seen while the Claude Code process still holds that conversation. If the
  process ends before a file tool is called again, the hour stands in.
- A client without the hook (Codex, a chat started in another project) has the hour only.
  Antigravity's own file tools bring the rules through a hook of their own, with a memory of their
  own ([antigravity.md](antigravity.md)).
- The five long rules arrive as a pointer only.

## Trial

`evals/instructions/scoped_rule_trial/` runs one small task with a tempting file through these
tools, with delivery on and off, and counts how often the rule is broken. See its `README.md`.
