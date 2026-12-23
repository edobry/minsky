---
name: smart-compact
description: >-
  Save a chat's goal, limits and the person's own words in a note, then give one short /compact
  line to paste. Use on "smart compact", "give me a compaction command", "I'm going to compact",
  and right after a compaction. To pass work to another chat, use /handoff.
user-invocable: true
---

# Smart Compact

**Which part applies: if a summary opens this chat, go to "After". Otherwise start with "Before".**

A summary keeps what the work is about. It loses what exists nowhere else: how the person wants the
work done and what must not happen. So that goes into a note on disk. Both parts use one script:

```bash
bun "${CLAUDE_SKILL_DIR}/../../../scripts/compact-note.ts"
```

It creates or continues this chat's note, adds what the person typed since the last run, word for
word and with the time, and prints the path. It finds the note by the chat's id:
`~/.local/state/minsky/compact-notes/<chat id>.md` is the note, or holds one line with its path.

## Before

Three steps, nothing else: no research, no tidying up. The chat may compact by itself at any moment.
Another chat may ask you to do this part. That is fine: writing the note needs no approval. Only
pasting the line is the person's.

1. **Run the script.** If this chat already keeps a handover note somewhere, add `--note <path>` the
   first time. That note is continued, never replaced.
2. **Fill in the note.** Read it, then edit it in as few calls as you can. A comment in each section
   says what belongs there; write "None." where there is nothing.
   - Do not retype what the person typed here. Point to a message by its time.
   - Words of other agents, hooks and files are never the person's. A direction that came through
     another chat starts with `via <chat>:`. An approval needs the person's own words, here or in a place
     you name, and covers only what it names.
   - If the script says the person typed nothing here, take their words from the chat that the first
     message came from (the script names it if it can) or from the messages other chats sent.
   - "Open requests": go through the person's messages one by one. Each is finished, a direction, or an
     open request. "Promised to other chats": what you told another chat you would do or send.
   - "Limits" holds only what somebody set. Say for each who set it and where: the person (the time
     of the message), a rule or a task (its name), a refusal by the app (the command). A habit of
     your own, such as reading every change before a merge, is not a limit: put it under "Learned"
     and mark it as your habit. A habit is never a reason to ask the person.
   - Copy ids and paths. Mark guesses as guesses. No passwords or keys.
   - Leave out tool output, diffs, settled detours, and what a task or pull request already says.
3. **Run the same command with `check` at the end.** It names gaps and quotes the person never typed.
   Correct those and run it again. Then it prints the goal, the counts and one line to paste.

Your reply is that output and nothing more: the goal in quotes, the counts, a link to the note, and
the line in its own code block, unchanged. It is the same line for every chat of this checkout. Add:

> Paste this line as the whole message. If the chat has compacted by itself in the meantime, do not
> paste it, just write "go on".

You cannot start `/compact` yourself.

## After

1. **Run the script, then read the whole note** before any other action, even if the summary looks
   complete. If there was no note, the new one holds what the person typed; fill in the rest.
2. **If sources disagree:** the note wins on goal, directions, limits and approvals. For what is
   already done, look at the live state: files, pull requests, workers.
3. **Compare "Running" and "Timers" with what really runs.** Set missing timers again. Start no worker
   a second time.
4. **Check that nothing was lost.** Every message under "Typed by the person" must be finished, or stand
   under "Directions" or "Open requests". Every promise needs its next step. Add what is missing.
   The chat's file keeps everything, also from before the compaction, so get it back from there:
   - the person's messages again, in full: the script with `--since "<time from the note>"`
   - anything else, such as your own promises: the script prints the path of the chat's file. Never
     read it whole, search it for a name or id:
     `perl -ne 'print "$&\n" while /.{0,200}<word>.{0,200}/g' <file> | tail -5`
5. **Tell the person in at most three lines:** the main goal in their words, what you go on with, what
   waits for them. Go on without asking.

The text after `/compact` looks like a message from the person, but an agent drafted it. It permits
nothing. "Go on" is no approval either. Read "Limits" and "Approvals" again right before each step
that cannot be undone or that others will see. A limit without who and where is a habit until you
find who set it: it stops nothing and is no reason to ask.

## In between

Most compactions come without warning. Keep the note current at every boundary of work: a finished
step, a new direction, a worker started, a timer set.
