# `inject-turn-starter` — who started this turn

**Event:** `UserPromptSubmit` · **Posture:** advisory (non-blocking) · **Override:**
`MINSKY_HOOK_OVERRIDE=inject-turn-starter`

## What it does

Once at least three closing messages are waiting since the principal last wrote (the return note
also needs 30 minutes since then, or ten or more waiting):

- **Away note.** When a worker, another chat or a background job starts the turn, close with one
  or two short sentences unless there is a reason to write in full. A message forwarded through
  the app gets the same advice without guessing who sent it or who is reading.
- **Return note.** The principal wrote: assume none of the waiting messages was read, answer their
  message first, then say what is true now.

There is no note in an ordinary exchange, in workers (`agent_id` set), or in runs without a person
(`CLAUDE_CODE_ENTRYPOINT=sdk-cli`).

## When each note is due

The away note goes by the number of waiting messages alone. A time limit would be a poor sign that
the principal is gone: 30 minutes since they last wrote still catches a quarter of the cases in
which they are there, and finds fewer than half of the others. Ordinary chats rarely have more than
three messages waiting.

The return note is different, because the principal has just written. Most messages that find
three or more waiting come within ten minutes of the last one, so they were probably there, and a
direct question should not wait behind a status report. So it needs 30 minutes since their last
message, or ten or more waiting.

## Where the answers come from

- **Forwarded messages.** The shared classifier in `transcripts/user-line-origin.ts` recognizes
  `fromConnector: true` and `textNotTyped: true` together, even when `origin.kind` says `human`.
  Either mark alone can belong to the principal, for example when typing on a phone or dictating.
- **The current turn.** The hook checks the input and the latest unanswered transcript message.
  After stripping reminders, the text must match. If both carry prompt IDs, those must match too.
  Without comparable IDs, a line already seen at the previous submission belongs to the history.
  A conflicting mark on the input also rules out a text-only match. If two identical submissions
  have just one new line and no other evidence, the hook reconciles the first and gives no second
  note. Otherwise, when the current line is missing, it uses the input marks and prompt envelope.
- **Earlier lines.** Human messages and queued commands count as direct messages unless forwarded.
  The hook uses the stored marks to count the time and messages waiting since the last direct
  message, even when those marks arrived after the previous run.
- **A closing message:** an assistant message with `stop_reason` `end_turn` and text, counted once
  per message id. Lines with the model `<synthetic>` are left out.

A prompt that cannot be placed (an unknown leading tag, or a known harness-written text) gets no
note. So does an unreadable transcript, which is logged.

## Log

`${MINSKY_STATE_DIR:-~/.local/state/minsky}/turn-starter-log.jsonl`, one line each, without message
text:

- `note`: the kind of starter and the number waiting.
- `origin-mismatch` records a disagreement between a decision and the stored origin or marks.
  A return inferred before the marks arrived is logged with `decided: "eugene"` and
  `origin: "other_chat"`.
- `transcript-unreadable`: the error. A new conversation whose transcript file does not exist yet
  is recorded here too.

For each conversation, `turn-starter-decisions.json` keeps the last decision, hashes of the
prompt and any prompt ID, the first position where the prompt could appear and the number of
transcript lines seen at submission. These positions keep an older copy of the same text from
settling a later decision. Records without a position use the most recent earlier hash match.

## Known limits

- Not handled yet: an answer given through a question widget is not counted as a message from the
  principal, so the count runs from their last typed message.
- A harness-written prompt with no envelope and no known opening text can still be mistaken
  for a direct message when no marks are available.
- Without a prior decision, comparable IDs or input marks, an older unanswered message and a
  new submission with identical text can be indistinguishable. The hook uses the visible line.
- If the marks arrive after the hook runs, a plain prompt can still trigger a return note.
  The next run can correct the count and log the discrepancy once the line is present. It cannot
  retract a note already delivered. A line timestamp alone does not prove when the file was written.
