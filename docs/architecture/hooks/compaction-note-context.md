# `compaction-note-context` — goal, limits and the person's words after a compaction

**Event:** `SessionStart` with `source: compact` · **Posture:** advisory (non-blocking) ·
**Override:** `MINSKY_HOOK_OVERRIDE=compaction-note-context`

## What it does

A compaction replaces a chat's history with a summary that a model writes. The summary keeps what
the work is about. It loses what exists nowhere else: what the person said in their own words, and
what must not happen.

Right after every compaction, automatic or by hand, `session-start.ts` calls this module, and the
chat is handed a text as start context. No model writes it. It is put together from two files:

- the chat's **note for compactions** (`/smart-compact`), when it keeps one;
- the chat's **own file**, which holds everything the person typed, also from before the compaction.

Every other start (`startup`, `resume`, `clear`, a fork) gets nothing, and the module is not loaded.

## What the text holds

With a note, in this order:

1. That a hook wrote it, that no model did, and that it permits nothing new.
2. The note's path, its `Main goal:` line, and the main goal set for the chat
   (`tasks main-goal set`): a task, none, or not looked up, with the reason.
3. What to do first: run the note script with `state`, compare "Running" and "Timers" with what
   really runs, then go on with "Next" unless "Limits" or "Waiting for the person" says to stop or
   to wait.
4. Since when "Goal and current priority" and "Limits" stand unchanged, and that a newer message of
   the person wins over both.
5. "Limits", whole.
6. "Goal and current priority".
7. The lines of the direction the main-goal task serves, in the person's words.
8. What the person typed since the note was last saved, newest first.
9. "Waiting for the person", "Next", "Open requests", "Approvals", "Directions", as far as room is
   left.
10. Which sections are empty, and what did not fit.

Without a note: what the person typed in the chat, newest first, with the time, and the command
that starts a note. A note that cannot be read is named with the reason, and the typed messages are
shown.

Words of other chats, of workers and of hooks are never shown as the person's.

## Size

Claude Code passes on at most 10,000 characters of one hook's text. Of a longer one it passes on the
first 2,000 and a file path that the chat is not asked to read. So:

- The text is at most 9,500 bytes. It is counted in bytes, of which there are never fewer than
  characters.
- Items 1 to 3 stand within the first 2,000 characters: long titles and goal lines are cut there.
- "Limits" is shown whole or not at all. Limits in part would read as all of them. When they cannot
  fit, the text says so within the first 2,000 characters, with their size, and step 1 prints them.
- A goal that is too long keeps its start and says where it was cut.
- A typed message longer than 1,500 characters is cut, with the command that prints it whole.
- Every other section is whole or left out, and what is left out is named with its size.

## The main goal set for the chat

The mark names a chat by its name, so the lookup reads the list of running chats first. A chat
without a name there has no mark, and the database is not opened. With a name: one query for the
marked tasks, then the direction lines of the task.

The lookup has five seconds. Measured on one machine with a local database it took under 0.2
seconds. With a database that is slow to reach, the text says "not looked up" and gives the reason;
"none" is said only when the lookup ran and found no open task with the chat's mark.

If the note's goal section does not name the task, the text says that the two goals may differ. It
does not decide which one holds.

## Log

`${MINSKY_STATE_DIR:-~/.local/state/minsky}/compaction-note-log.jsonl`, one line per compaction,
without any of the words:

- `at`, `chat`, `kind` (`note`, `no-note`, `unreadable-note`, `failed`);
- `bytes` of the text, `leftOut` (the names of what did not fit), `ms`;
- `mainGoal` (`task`, `none`, `not-looked-up`);
- `goal` and `limits`: a short hash of each section, to tell at the next compaction whether it
  changed;
- `reason`, when the chat's file or the main goal could not be read, or when it failed.

The line "unchanged since" in the text comes from these hashes: it goes back to the first in the
unbroken row of the chat's latest compactions that saw the same text.

## Failure

It never blocks a start and never throws. A chat file that cannot be read costs only the typed
messages; the note is still shown. Anything else that fails hands the chat nothing, as before this
hook existed, and leaves a `failed` line with the reason.

## Checking it

```bash
bun scripts/verify-compaction-note-context.ts
```

starts the hook program against made-up chats in a temporary home folder: only a compaction gets
text, a note of more than 200 KB and a chat file of 80 MB stay within the size limit, and the log
gets its lines. With `--chat <id>` it puts the text together for a real chat, writes nothing, and
prints sizes, kinds and ids only.

## Known limits

- Nothing makes the chat follow the text. It is start context, not a gate.
- Not handled yet: nothing counts how often a chat goes on correctly after a compaction with this
  text compared with before it.
- The "unchanged since" line knows only compactions that happened after this hook was installed.
- The log is not trimmed. A line is about 300 bytes.
- A chat whose file is larger than a JavaScript string can hold gets no typed messages; the text
  says that the file could not be read.
