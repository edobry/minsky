# `compose-step` — when a closing message is composed

**Events:** `UserPromptSubmit`, `PreToolUse` (every tool), `Stop` · **Posture:** advisory and
log-only (never blocks) · **Override:** `MINSKY_HOOK_OVERRIDE=compose-step`

## What it does

`principal.compose` turns an agent's sheet of facts into the finished closing message
(`docs/architecture/principal-compose.md`). This hook is what makes an agent in Claude Code use it:

- **A note, once per turn.** At the 15th tool call of a turn the principal started, the agent is
  told: before the final message write the sheet, call `principal_compose`, and post the returned
  message unchanged as the only closing message. The note also says when not to: a direct question
  that needs a direct answer, or an agent that goes on working in the same turn. A turn that ends
  while workers or background jobs still run is a closing message and is composed.
- **A check that only logs.** When the turn ends, it writes one line saying whether the closing
  message was composed, changed, missed or failed. It writes nothing to stdout, so it cannot block
  the turn or send the agent back.

## When a composed message is due

All of these hold:

- A person's chat: no worker (`agent_id` is not set) and not a run without a person
  (`CLAUDE_CODE_ENTRYPOINT` is not `sdk-cli`).
- The principal started the turn. Two checks: the envelope at the start of the prompt (the rule of
  `inject-turn-starter`), and the stored chat's `turnOrigin` for the turn. The second is needed
  because a timer's prompt has no envelope. `scheduled`, `peer`, `task_notification`, `system` and
  `auto_continuation` mean no person started the turn; a message the principal sends into such a
  turn counts as theirs again, and the next tool call gets the note. Only lines of the running turn
  count: from 60 seconds before the prompt hook ran, because the harness stores the prompt line a
  little earlier.
- At least 15 tool calls since their message. A worker's calls do not count.
- Nothing composed since then: no call of the tool, and no closing message yet.

A turn whose start the hook did not see (the chat was open before the hook existed, or the prompt
could not be placed) gets no note.

## A chat without the tool

A chat that was open before the tool was merged does not have it in its tool list. The hook cannot
see a chat's tool list, so the note names both ways: the tool, and `minsky principal compose --json`
in a shell, with every part but the first as `--name=text` and the first after `--`. The shell form
does not depend on the list. A shell run counts as a compose call in the count and in the check.

## The four outcomes

The check reads the stored chat at the end of a turn that reached 15 calls or called the tool,
and compares the tool's answer with the closing message, ignoring differences in white space. A
shell run can print the answer in any shape; when it is not JSON, the closing message is looked for
in the printed text. A message under 40 characters counts only when it is the whole printed text or
the whole `message` value. It
looks at the stored chat from the moment the turn's prompt was submitted, which is where the count
starts too. A message that arrives while the agent works does not move that start:

| Outcome    | Meaning                                                          |
| ---------- | ---------------------------------------------------------------- |
| `composed` | The closing message is the returned message.                     |
| `changed`  | The tool returned a message and the agent posted something else. |
| `missed`   | The turn was due and the tool was not called in this turn.       |
| `failed`   | The tool was called in this turn and no call returned a message. |

A turn that called the tool is never logged as `missed`. If the hook counted a compose call and the
stored chat does not show it, the outcome is `failed` and `resultsRead` is 0.

In a printed answer, the whole closing message found there is `composed`. Otherwise a line saying
`composed: true`, or one paragraph of the closing message found there, is `changed`. A
`composed: false` line, or none of these, is `failed`.

A call for the help text (`minsky principal compose --help`), a search for the words or a commit
message that contains them is not a compose call: only a run of the command counts.

A turn is checked once, with one exception. This hook never sends the agent back, so a stop with
`stop_hook_active` means another `Stop` hook did, for example the type check. The message after
that is a new closing message and is checked again; its line carries `afterSendBack: true`. For such
a turn the last `closing` line is the one that counts.

In a cloud session a prompt that begins with `minsky-cloud-start` or `minsky-cloud-join` starts no
turn: it is a message for the machine, which another hook blocks.

## Why it is not in the guard dispatcher

The count needs every tool call. The `PreToolUse` dispatcher starts only for the tools some guard is
registered on, and a match-all dispatcher entry in `.claude/settings.json` would run every guard
twice on those tools. So the hook is registered by itself, on all three events, and reads the
override variable itself. One module keeps the state file and the off switch in one place.

## Cost per tool call

One process start, one appended character and one read of a file of a few hundred bytes. No
subprocess. A tool call reads the transcript only while the note is due and not yet given: in full
on the first such call, and after a withheld note only the bytes added since the last look. Once the
note is given, no later tool call reads it. The end of a turn that reached 15 calls, or called the
tool, reads it in full. Tool calls sent together run the hook at the same time, so the count is the
number of appended marks, and the note is claimed by creating a marker file exclusively: two calls
at once cannot both give it.

## State and log

Under `${MINSKY_STATE_DIR:-~/.local/state/minsky}`:

- `compose-step/<conversation id>.turn`: who started the turn, then one mark per tool call, compose
  call and closing message, one for the note, and, for a withheld note, how far the stored chat has
  been looked at. Replaced at each prompt.
- `compose-step/<conversation id>.noted`: exists while the turn has had its note. A withheld note
  does not create it.
- `compose-step-log.jsonl`: one line each, without message text:
  - `note`: the number of calls.
  - `no-note`: the call count and `turnOrigin`, for a turn that reached 15 and no person started.
  - `closing`: the outcome, the number of calls and compose calls, the number of compose answers
    read from the stored chat, and whether the turn reached 15.
  - `transcript-unreadable`: the error. This is not counted as a miss.

Files older than seven days are removed once the folder holds more than 600.

## Replay

`bun scripts/replay-compose-step.ts --from <day> --to <day>` applies the rule to stored chats and
prints counts only. It also starts a turn at a message that was queued while the agent worked,
which the hook does not: the stored chat does not say which of the two happened. Lines the harness
wrote itself (`isMeta`) start no turn, unless their `turnOrigin` says a timer, another chat or a
job started one.

## Known limits

- Not handled yet: sending the agent back after a miss. The log is there to decide whether that is
  needed.
- Not handled yet: a message that arrives while the agent works does not start a new turn for the
  hook, so its calls are added to the running turn's count.
- A prompt with no envelope and no known opening text is taken for the principal, as in
  `inject-turn-starter`.
- A closing message the hook input does not carry is logged as `changed` when the tool was called.
- A turn another `Stop` hook sent back has two `closing` lines; a reader has to take the last.
- A compose run inside `$(…)` or a script file is not seen as one.
- A shell run that writes the answer to a file and prints it in a later call is logged `failed`.
- In a printed answer that is not JSON, a closing message that only drops paragraphs is logged
  `composed`.
- A message the principal sends into a withheld turn after its last tool call gets no note, and no
  `closing` line is written.
- A note given after being withheld counts the calls from the start of the turn, not from the
  principal's message.
- A short message printed by a filtered command among other lines is logged `changed` or `failed`.
- A timer prompt queued more than 60 seconds before its turn starts still gets the note.
- A chat stored without `turnOrigin` falls back to the prompt's text, so a timer's turn there
  still gets the note.
- Codex runs no hooks, so nothing is automatic there. The tool itself works.
