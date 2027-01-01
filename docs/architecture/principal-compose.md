# The composing step: `principal.compose`

After a longer piece of work, the message the principal gets is written as a step of its own. The
agent that did the work fills in a sheet of facts. A writer that did not do the work, and sees
only the sheet and the last messages, writes the message. The agent posts that text unchanged as
its closing message.

The principal compared four ways of writing a closing message on eight real pieces of work and
picked this one in each of the four cases they were shown.

## What is built

The tool and the writer, and in Claude Code the hook that makes agents use them
([`hooks/compose-step.md`](hooks/compose-step.md)): it counts the tool calls of a turn, gives the
agent one note when a composed message is due, and logs at the end of the turn whether the message
was composed, changed, missed or failed. The check only logs; it does not send the agent back.

Not built yet:

- sending the agent back after a miss
- showing the composed message first in the Cockpit
- anything automatic under Codex, which runs none of the hooks

## The tool

`principal.compose` (MCP: `principal_compose`, CLI: `minsky principal compose`).

On the command line the first part is the argument and the others are options:
`minsky principal compose --json --true-now=… --decisions=… -- "<asked>"`. Write each option as
`--name=text` and put `--` before the argument, because a text that starts with `-` is otherwise
read as an option.

| Parameter        | Part of the sheet                                                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `asked`          | 1. What Eugene last asked or wanted, in their words.                                                                                                       |
| `trueNow`        | 2. What is true now (facts, with numbers and links that matter).                                                                                           |
| `decisions`      | 3. Decisions made for Eugene, each with its reason, and what else was possible.                                                                            |
| `needed`         | 4. What is needed from Eugene, with choices.                                                                                                               |
| `problems`       | 5. What went wrong, what is not checked, what is still open.                                                                                               |
| `words`          | 6. Words Eugene may not know, each with a plain explanation.                                                                                               |
| `lastMessages`   | The last messages between the principal and the agent. The last 6000 characters are used.                                                                  |
| `conversationId` | Optional. The chat the message is for. Assistant lines in `lastMessages` are checked against visible transcript text from this chat, and the id is logged. |

All six parts are required; an empty part is written as "None".

On success the result carries `composed: true`, `message`, `seconds`, `inputTokens`,
`outputTokens` and `model` (the model the CLI says it ran). When `lastMessages` contains
assistant entries, the result also carries `lastMessagesCheck`: `evidence` is `checked` or
`unavailable`, and `withheldAssistantPositions` lists the 1-based entries that were not given
to the writer. The withheld text is not copied into the result or into a warning. MCP debug
logging omits the raw `lastMessages` body; the compose event log carries only metadata.

On any failure the result carries `composed: false`, a `reason`, a `detail`, `seconds` and the
error text `Not composed (<reason>: <detail>). Post your own message.` It also carries
`inputTokens`, `outputTokens` and `model` when the CLI reported them before the run failed (a run
can use tokens and still return nothing), and null for each otherwise. The reasons:

| Reason            | Meaning                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| `timeout`         | No answer within 45 seconds. The run is killed.                                                           |
| `cancelled`       | The caller gave up on the call. The run is killed, or not started.                                        |
| `could-not-start` | The `claude` CLI is not installed, or no working directory.                                               |
| `cli-failed`      | The CLI reported an error or exited with a non-zero code, for example a usage limit or a missing sign-in. |
| `bad-output`      | The CLI's output was not the expected JSON.                                                               |
| `empty-message`   | The writer returned no text.                                                                              |

There is no second attempt and no other writer. The agent's own message is the fallback.

The tool call in the chat's record is what marks the message after it as the composed one.

## The writer

The server starts the unmodified `claude` CLI in print mode:

```
claude -p --model claude-opus-5-6 --system-prompt <instructions> --tools "" \
  --strict-mcp-config --disable-slash-commands --setting-sources "" \
  --no-session-persistence --output-format json
```

The instructions (`packages/domain/src/principal/compose-instructions.ts`), the model and these
arguments are the ones that were compared. A change to any of them makes a writer nobody has
compared with anything, so a test pins the instructions by their SHA-256 and the arguments by
value.

The sheet and the last messages go in on standard input. The run's directory is an empty
temporary one, removed afterwards.

### Billing

The run uses whatever account the `claude` CLI on the machine is signed in to. It is meant for a
machine signed in to a Claude subscription.

No metered key is passed to the run through its environment. The child's environment is an
allowlist: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `TMPDIR`,
`XDG_CONFIG_HOME`, `CLAUDE_CONFIG_DIR` and `CLAUDE_CODE_OAUTH_TOKEN`. `ANTHROPIC_API_KEY` and
every other provider variable are left out, and no settings file is read. The server's own model
calls are not used, because they run on a metered key.

Not checked: which account the CLI's stored sign-in bills. The run inherits `HOME` and the CLI's
configuration directory, which is where that sign-in lives. If the machine were signed in with
an account billed by use, the run would be billed there.

On a subscription the run counts against its limits like any other use of it.

### It cannot start itself again, and it leaves no chat

- Without settings sources, no hook runs in the child.
- Without MCP servers and built-in tools, the child cannot call `principal.compose` or anything
  else.
- With `--no-session-persistence` no transcript is written, so the run does not appear among
  the principal's chats.

## The log

The writer emits one line per call, at info level, with the message `principal.compose`. Whether
it is written anywhere depends on the process:

- A long-running server writes it to its diagnostic output.
- A one-shot CLI call (`minsky principal compose`) discards it, as it does every diagnostic line.
  The result of the call carries the same figures.

So this line is not a dependable record of failures. A record that later work can count on has
to be stored some other way; that is not built.

| Field          | Content                                      |
| -------------- | -------------------------------------------- |
| `at`           | When the call started.                       |
| `chat`         | `conversationId`, or null.                   |
| `result`       | `composed`, or the failure reason.           |
| `seconds`      | From the start of the call to its answer.    |
| `inputTokens`  | Input tokens including cached ones, or null. |
| `outputTokens` | Output tokens, or null.                      |
| `model`        | The model the CLI says it ran, or null.      |

This line carries no part of the sheet, of the last messages or of the composed message.

That holds for this line only. When the server's log level is debug, the MCP layer logs every
tool call's arguments, and it masks them by key name. None of this tool's parameter names are
masked, so at debug level the whole sheet and the last messages are written to the server's log.
At the default level (info) they are not.

## Limits

- It works only where the server runs on a machine with the `claude` CLI installed and signed
  in. Elsewhere every call answers `could-not-start` or `cli-failed`. The hosted server is such a
  place: its image has no `claude` CLI, and it still lists the tool.
- The writer can only use what is on the sheet. What the agent leaves off the sheet is lost.
- The agent may change the returned text before posting it. In Claude Code the `compose-step` hook
  logs that as `changed`; nothing prevents it.
- If the server is down, there is no step.
