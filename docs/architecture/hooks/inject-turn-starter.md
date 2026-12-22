# `inject-turn-starter` — who started this turn

**Event:** `UserPromptSubmit` · **Posture:** advisory (non-blocking) · **Override:**
`MINSKY_HOOK_OVERRIDE=inject-turn-starter`

## What it does

Once at least three closing messages are waiting since the principal last wrote:

- **Away note.** The turn was started by a worker, another chat or a background job: close with one
  or two short sentences unless there is a reason to write in full.
- **Return note.** The principal wrote: assume none of the waiting messages was read, and start
  from what is true now.

There is no note in an ordinary exchange, in workers (`agent_id` set), or in runs without a person
(`CLAUDE_CODE_ENTRYPOINT=sdk-cli`).

## Why three messages and not a time

A limit of 30 minutes since the principal last wrote still catches a quarter of the cases in which
they are there, and finds fewer than half of the others. Ordinary chats rarely have more than three
messages waiting.

## Where the answers come from

- **The current turn:** the envelope at the very start of the hook's `prompt` field, because the
  prompt is usually not in the transcript yet.
- **Earlier lines:** `origin.kind`. A queued command with origin `human` counts as a message from
  the principal.
- **A closing message:** an assistant message with `stop_reason` `end_turn` and text, counted once
  per message id. Lines with the model `<synthetic>` are left out.

A prompt that cannot be placed (an unknown leading tag, or a known harness-written text) gets no
note. So does an unreadable transcript, which is logged.

## Log

`${MINSKY_STATE_DIR:-~/.local/state/minsky}/turn-starter-log.jsonl`, one line each, without message
text:

- `note`: the kind of starter and the number waiting.
- `origin-mismatch`: the last decision disagrees with the `origin` the transcript holds by the next
  run. This is how a changed envelope is noticed.
- `transcript-unreadable`: the error. A new conversation whose transcript file does not exist yet
  is recorded here too.

The last decision per conversation is kept in `turn-starter-decisions.json` as a kind and a hash.

## Known limits

- Not handled yet: an answer given through a question widget is not counted as a message from the
  principal, so the count runs from their last typed message.
- A harness-written prompt with no envelope and no known opening text is taken for the principal.
  The mismatch line records it.
