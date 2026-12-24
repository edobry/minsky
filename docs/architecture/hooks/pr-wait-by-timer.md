# pr-wait-by-timer

**Event:** `PostToolUse` · **Matcher:** `Bash` and the two review wait tools · **Posture:** advisory,
never denies · **Override:** `MINSKY_HOOK_OVERRIDE=pr-wait-by-timer`

## What it catches

A wait for a pull request done with a timer:

- a `Bash` command with a `sleep` of 60 seconds or longer, when this turn or the previous one holds
  a pull request step by this conversation or its subagents (a push, a drive, a review wait, a
  checks wait, or a refused merge);
- `session_pr_drive` or `session_pr_wait-for-review` called with a review timeout under 60 seconds
  that ends in a timeout.

It records the first case of each turn in `pr-wait-by-timer-calibration.jsonl` and tells the agent
then. Later cases in the same turn are neither recorded nor told, so the log counts turns, not
waits. A commit or push counts only when its result says it pushed, or could not tell. A subagent is
told to wait with the tool or stop, never to use the background form.

## What it does not flag

- A sleep under 60 seconds.
- A sleep after the latest pull request step was a merge that went through (a server check).
- A sleep in a turn with no pull request step in it or in the one before.

## The background form

`session_commit` (after a push to a branch with an open pull request) and `session_pr_create` return
`waitCommand` to a Claude Code caller: `minsky session pr drive` with its review timeout at the
declared maximum. It is for a chat that supervises other work and must stay free: it starts the
command once with `Bash` and `run_in_background: true`, instead of a wait tool, and ends its turn.
Any other chat waits with the tool and does not end its turn. One wait per review, never both.
The `cli-mcp-substitution` detector does not warn about exactly that command run in the background.

## Not handled yet

- A worker that runs as a separate chat, not as a subagent, is not visible. Only the supervising
  conversation's own pull request calls cover it.
- With several pull requests in play, a sleep that follows a merge of one is not flagged, even when
  another is still waiting for review.
- A `sleep` inside `session_exec` or a script file is not read.
