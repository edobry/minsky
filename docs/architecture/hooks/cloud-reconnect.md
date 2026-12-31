# `cloud-reconnect`: asking Claude to reconnect a cloud machine

**Event:** `UserPromptSubmit` (a part of the dispatcher) · **Posture:** advisory, cannot refuse ·
**Override:** `MINSKY_HOOK_OVERRIDE=cloud-reconnect`

## What it does

In a Claude cloud session, at the person's message on a machine that is not connected to the
private Tailnet, it adds the request to call the Minsky connector's tool
`session_tailnet_key` (`cloud-key-tool.md` says what happens to the call). The message itself
passes unchanged. Outside a cloud session it does nothing and loads no network code.

## Why it is here and not in the start hook

A sleeping cloud machine loses its connection, and at the next message it is started anew.
The start hook runs then, but its text often does not reach Claude, and the hook cannot know
it. The text of the message hook was seen to arrive at every wake. So the start hook asks for
nothing, and this part is the one place that does.

## When it says nothing

- The machine is connected. A daemon that runs but is not signed in does not count. Whether one
  runs at all is read from the system's list of open sockets (`/proc/net/unix`), and only then
  is its client asked: without a daemon the client was seen to take more than 2 seconds after
  a wake, which is the case that this part is for.
- Another join holds the lock, or a key is kept for a card and its time is not over.
- Claude was told since this machine started. The note `told-to-connect` in the state folder
  holds the time; the start is now minus the seconds in `/proc/uptime`. Where that cannot be
  read, a note that is there counts. Every join removes the note, and so does a message that
  finds the machine connected, so a later loss is told once more.
- A daemon runs and does not answer within 2 seconds, the check fails, or the note cannot be
  written (the text would come at every message).
- Minsky's own messages: the dispatcher takes them out before any part runs.

## Bounds

- A connection lost while Claude works is noticed at the person's next message.
- A session without the connector, or a conversation older than the tool, finds no tool and
  goes on. `connect-claude.ts resume` connects it.

## Canary

The part is silent outside a cloud session, so under `MINSKY_CANARY_MODE=1` it reads a
machine in memory that is not connected. It reads and writes no file of the computer.
