# ADR-051: A small holder process keeps each Cockpit chat's agent running through a Cockpit restart

**The call: every chat driven from the Cockpit gets its own small holder process, which owns the agent process and its pipes, so the Cockpit can restart or crash while the agent works on and then reconnect to it.**

- A reply in progress runs on through a restart. The page catches up on what it missed.
- A message sent around a restart arrives once, or the page says that it may not have arrived.
- Each running chat costs one more process, about 35 MB in a test.
- Idle chats no longer end by accident at the next restart, so they need an explicit limit: one hour.
- Quit in the menu ends the chats, and asks first if one is in the middle of a reply.
- This changes one position of the accepted RFC on conversation-first drive. The rest of it stands.

Accepting this record means agreeing with the call and these consequences.

## Status

Proposed

## Context

The agent process behind a chat is a child of the Cockpit server. When the tray restarts the
server it signals the server's whole process group, so the agent dies with it. The tray restarts
the server for new code. Its log shows between 15 and 94 Cockpit restarts per day (UTC) from
24 to 30 December 2026. It waits at most 60 seconds for a reply to finish. After a longer reply
is cut off, the chat resumes from the saved transcript, but the reply is lost, a tool call may be
half done, and the agent is told that it was interrupted.

### The accepted position this changes

The RFC "Conversation-first drive" (accepted 2026-07-22) says in position 2:
"Restart-resilience is reconciliation, not process preservation." It gave two reasons.

1. _Keeping the process would "replicate state an external source of truth already owns"._ That
   holds for the conversation, which the transcript saves. It does not hold for a running reply:
   the transcript cannot continue a tool call, a subagent or a half-written answer.
2. _Detaching the child is a trap, because its pipes die with the parent._ That is right for a
   detached agent. Here the holder has the pipes, and the holder is not the process that restarts.

The second point was tested on 2026-12-30 with a stand-in agent on macOS under Bun. A detached
holder kept it running while the server's process group got first SIGTERM, then SIGKILL. All 163
lines arrived, none twice. A message sent twice was delivered once. The test did not use the real
tray, a real Claude process or ACP.

The RFC's other positions stay: the conversation is the durable thing, resume from the transcript
remains the way back when the process is gone, and only one process may drive a conversation.

### How others solve it

containerd puts a shim process between its service and the containers, and "reconnects to shims"
when it starts ([runtime v2](https://containerd.io/docs/2.3/runtime-v2/)). Docker warns about the
weak point when its service is down for long: "A full log blocks containers from logging more data"
([live restore](https://docs.docker.com/engine/daemon/live-restore/)). Claude Code runs its own
background work under a supervisor and may stop a process that has been idle and unattached for an
hour ([agent view](https://code.claude.com/docs/en/agent-view#the-supervisor-process)). We take the
shim pattern and the one-hour limit. Our holder always reads the agent's output, so a missing
Cockpit cannot block the agent.

## Decision

We will start one holder per driven chat. The Cockpit starts the holder outside its own process
group, and the holder starts the agent.

**What the holder does.** It passes lines between the agent and the Cockpit, numbers the agent's
lines, and remembers those the Cockpit has not yet confirmed. It does not understand them. It has
no database access, no settings and no Minsky domain code. It lives behind the existing
`SpawnFn` / `ProcessLike` seam of `DriverTransport` (ADR-047), so the page's protocol stays as is.

**How the Cockpit finds it again.** The holder listens on a Unix socket in a folder only the user
can open. The drive record stores the socket, a random token, and the holder's and agent's process
ids with their start times. At start the Cockpit first tries to reconnect every open drive, and
names the last line it has. The holder sends the rest. Only when the holder is confirmed gone may
the present path run: end a leftover agent, resume from the transcript, tell the agent that it was
interrupted. This order matters, because the present path kills the recorded process first. If a
holder is alive but does not answer, the page says so and offers Stop. No second agent starts.

**One Cockpit at a time.** A holder accepts one connection and belongs to the Cockpit on the port
that started it. A development Cockpit cannot take over a chat while the main one restarts.

**Messages.** The page gives each message an id and shows it as sent only when the holder has
written it to the agent. After a reconnect the page sends unconfirmed messages again, and the
holder ignores an id it has already written. If the holder is gone, the page says that the message
may not have arrived and leaves sending it again to the user.

**Memory.** Unconfirmed lines stay in memory, not on disk: they are useful only while the agent
lives, and no new copy of the chat is left behind. The Cockpit confirms a line after it has saved
what it needs from it, such as the cost of a reply. Costs are stored by line number, so a repeated
line is not counted twice. The buffer has a size limit. Past it the oldest lines are dropped, and
the page loads the history from the transcript and says that live detail is missing.

**Secrets.** The holder gets the agent's command, environment and tool settings through a pipe,
never as arguments, because other processes can read arguments.

**Updates.** A holder keeps the code it started with, and a new version applies to new chats. So
there is no handover between holders. The first message names the protocol version. A Cockpit that
no longer speaks it lets the reply finish, ends that holder and resumes with a new one.

**Ending.**

| What happens                                                         | Result                                                                  |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Stop in the chat                                                     | As today: the agent may finish, then it is ended. The holder exits      |
| Chat idle for an hour: no reply, no output, no known background work | The Cockpit ends it. The next message resumes it                        |
| No Cockpit connected and no line either way for an hour              | The holder closes the agent's input, so it finishes and exits           |
| Agent exits                                                          | The holder reports it and exits. With no Cockpit it waits up to an hour |
| Holder crashes                                                       | The agent's input closes. The Cockpit ends what is left and resumes     |
| Quit in the menu                                                     | All chats end. If one is in a reply, Quit asks first                    |
| Tray update, restart or crash                                        | Chats run on                                                            |
| Log out or restart of the Mac                                        | Everything ends. The present resume path applies                        |

**Order of work.** Claude chats come first. ACP chats (Codex and others) follow as a second step
and keep today's behaviour until then. Their client library runs in the Cockpit, counts requests
from zero and keeps open ones in memory. A new Cockpit therefore has to continue the count and
match answers and permission requests that were open before the restart.

## Consequences

**Easier.** The Cockpit can restart as often as it needs to. The wait before a restart becomes a
courtesy instead of a protection. A Cockpit crash costs no work.

**Harder.** There is one more kind of process to watch and one more protocol to keep compatible.
The Cockpit must list its holders and agents, or leftovers go unseen. Every change to the holder
has to stay small, since old ones keep running.

**Side effects to handle.**

- Restarts have so far cleared idle chats. The one-hour limit replaces that.
- A chat keeps the tool settings it started with. Until now a restart refreshed them.
- macOS may name another app in a permission prompt once the Cockpit that started the holder is
  gone. Not tested.

**Checks before this ships.** A stand-in agent that writes for ten minutes, with two restarts and
one hard kill of the server in the middle: nothing lost, nothing doubled, one agent. The same with
the real tray. Quit, Stop and the idle limit leave no process behind. Then one real chat.

### Covers

Restarts of the Cockpit for new code or by hand, and crashes of its server.

### Does not cover

- A restart of the Mac, or a crash of the agent or the holder: resume from the transcript.
- Restarts of the Minsky server, which cut off a tool call inside a chat: its own wait covers them.
- Conversations started in another app.

## Alternatives considered

- **Resume only, as today.** Simplest, and enough if restarts were rare. It loses the running reply.
- **Only wait longer before a restart.** A useful first relief, and planned. It cannot cover a crash,
  and a long reply holds back new code.
- **One shared service for all chats.** One process instead of many. But its own update or crash
  would cut off every chat, which moves the problem instead of solving it.
- **No holder: the agent writes to a file and reads from a named pipe.** Fewer processes. But nothing
  sees the exit, drops a repeated message or cleans up, and a copy of the chat stays on disk.
- **tmux or Zellij.** They keep terminals alive. The Cockpit needs the structured stream, not a
  screen. They stay an option for a terminal inside the page.
- **Claude Code's own supervisor.** ADR-047 turned it down as our supervisor: Claude only, with an
  undocumented socket. Its current documentation describes replying in its own view or a terminal,
  not a structured way in for another program.

## Cross-references

- ADR-014 (the tray owns the local services), ADR-023 (Cockpit delivery), ADR-038 (two services, one
  supervisor), ADR-047 (driver transports)
- RFC [Conversation-first drive](https://app.notion.com/p/3a5937f03cb4814c990fc1e3174b33e0), position
  2 to be amended when this record is accepted
- Draft RFC [Persistent interactive runtime boundary](https://app.notion.com/p/3cf937f03cb48116a08ac267ed4798ef),
  about terminals
- `src/cockpit/driver-transport.ts`, `src/cockpit/driven-session-launch.ts`,
  `cockpit-tray/src-tauri/src/supervisor.rs`
