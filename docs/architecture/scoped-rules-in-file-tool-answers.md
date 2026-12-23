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
- A rule arrives once per conversation and workspace. A second matching file carries nothing.
- A rule longer than 8,000 characters arrives as its name, its first sentence and its path, with a
  note to read it at that path.
- `session_grep_search` names the rules for the files it found, in one sentence each, once. That
  does not use up the full text, which still arrives with the first read or write.
- Rules and their `paths` are read from the workspace's own `.claude/rules/`, the folder Claude Code
  reads. A project without that folder gets the same answers as before.
- A failed call carries no rule. An answer with more than 400,000 characters of text carries none
  either; the rules come with the next answer.

## What is remembered

The server keeps, per conversation and workspace, which rules it has shown, in small JSON files
under `scoped-rules-shown/` in Minsky's state folder. A server restart therefore does not show
everything again. No database table is involved.

- A known conversation is shown a rule again after four hours. The server cannot see that a
  conversation was condensed, and a worker reports its parent chat's id, so the memory has to end
  by itself.
- Without a conversation id (a client that sends none), the memory is per workspace and lasts one
  hour.
- Files not written for a day are removed.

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
- A worker and its parent chat share one conversation id, so a rule shown to one of them in a
  workspace is not shown to the other in the same workspace within four hours.
- Condensing a conversation is not recognized; the four-hour limit stands in for it.
- The five long rules arrive as a pointer only.

## Trial

`evals/instructions/scoped_rule_trial/` runs one small task with a tempting file through these
tools, with delivery on and off, and counts how often the rule is broken. See its `README.md`.
