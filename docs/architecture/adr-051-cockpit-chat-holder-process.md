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

Proposed. It changes a position Eugene accepted, so his answer is recorded here before this is
merged.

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
shim pattern and the one-hour limit. Our holder reads on and drops live detail when its
memory is full, so a missing Cockpit holds the agent up only in one extreme case (see Memory).

## Decision

We will start one holder per driven chat. The Cockpit starts the holder outside its own process
group. The holder leads a new process group, and the agent runs in that group.

**What the holder does.** It passes lines between the agent and the Cockpit. It numbers the lines
in both directions and keeps those the Cockpit has not yet confirmed. It does not interpret them,
with two exceptions the Cockpit gives it at the start: how the line that ends a reply looks, and
which lines it must never drop. It has no database access, no settings and no Minsky domain code.
It lives behind the existing `SpawnFn` / `ProcessLike` seam of `DriverTransport` (ADR-047), so the
page's protocol stays as is.

**Starting.** The order makes sure that no agent runs without a record.

1. The Cockpit saves the drive record with the status "starting", the holder's socket path and a
   random token.
2. It starts the holder. The holder opens its socket and waits. It never starts an agent by itself,
   and exits if no start command comes within a minute.
3. The Cockpit connects, saves the holder's process id and start time, and then sends the start
   command. The holder accepts one start command in its life.
4. The holder starts the agent and reports its process id, which the Cockpit saves too.

The holder's process id is also the id of the group, and it is on record before an agent can exist.
So even if the Cockpit and the holder both crash right after step 3, the next Cockpit finds the
agent through the group. A crash before step 3 leaves at most a holder without an agent, which ends
itself.

If the holder is gone, its start time can no longer be checked. The Cockpit then ends a process of
the group only if it is the recorded agent (process id and start time) or, when the crash came
before step 4, if its command is the one in the start command and it started within the minute after
it. The command's fingerprint and the time are saved in step 3. Once the agent is confirmed this
way, the rest of its group is ended with it. If nothing can be confirmed, the Cockpit ends nothing,
says that a leftover process may still be running and starts no second agent until the user decides.

**Finding it again.** The holder listens on a Unix socket in a folder only the user can open. At
start the Cockpit first tries to reconnect every open drive, those marked "starting" included, and
names the last line it has. The holder sends the rest and says whether it has started an agent.
Only when the holder is confirmed gone may the present path run: end what is left of the group,
resume from the transcript, tell the agent that it was interrupted. This order matters, because the
present path kills the recorded process first.

If a holder is alive but does not answer, the page says so and offers Stop. Stop then works without
the holder: the Cockpit checks by start time and command that the recorded group is still this chat,
sends SIGTERM to the whole group, holder included, then SIGKILL, and reports the chat as stopped only
when the group is gone. Until then no second agent starts. Quit uses the same way.

**One Cockpit at a time.** A holder accepts one connection and belongs to the Cockpit on the port
that started it. A development Cockpit cannot take over a chat while the main one restarts.

**Messages.** Each message has an id. The Cockpit saves the id and its state with the drive before it
hands the message over, so both outlive a restart and a reload of the page. A successful write does
not prove that the agent read the message, so there are three states.

- _Sending_: not known to be written to the agent. After a reconnect to the same holder it is sent
  again, and the holder ignores an id it has already written. If that holder is gone, it counts as
  handed over.
- _Handed over_: written, but not confirmed by the agent. It is never sent again by itself.
- _Received_: the agent has shown that it read it. Claude Code repeats messages back when started
  with `--replay-user-messages`, which its help describes as "for acknowledgment". An ACP agent
  shows it with the first update or the answer to that request.

A receipt that comes while the Cockpit is away waits in the holder like any other line, and the
holder never drops it. The Cockpit confirms it only after saving the new state, so a crash in between
brings the receipt again. If the agent or the holder ends while a message is only handed over, the
Cockpit looks for it in the transcript. If it is not there, the page says that the message may not
have arrived and leaves sending it again to the user.

**Memory.** Unconfirmed lines stay in memory, not on disk: they are useful only while the agent
lives, and no new copy of the chat is left behind. The Cockpit confirms a line after it has saved
what it needs from it, such as the cost of a reply. Costs are stored by line number, so a repeated
line is not counted twice.

The buffer has a size limit. Past it the holder drops the oldest live detail, such as pieces of
text, and never the lines it was told to keep: the end of a reply, receipts, and requests and their
answers. The reply runs on. The page loads the text from the transcript where there is one, and says
that live detail is missing.

The kept lines have a second, larger limit. If they alone reach it with no Cockpit to confirm them,
the holder stops reading. The agent then pauses at its next output and goes on when a Cockpit is
back. Nothing is lost, and this is the only case in which a missing Cockpit holds the agent up.

**ACP chats (Codex and others).** Their client library runs in the Cockpit, counts requests from
zero and keeps open ones in memory, so all of that is lost in a restart. The holder's lines are the
copy that survives.

- The Cockpit confirms lines only up to the oldest request still open, in either direction. So the
  holder always has the request behind every open reply and every open permission question.
- The Cockpit puts a number for the connection in front of each request id it sends. Ids from
  before and after a restart cannot be confused.
- After a reconnect the Cockpit reads those lines. A prompt without an answer is the reply in
  progress. It is not sent again, and its answer ends the reply when it comes.
- A new client library does not know the old requests. A small layer in `AcpTransport`, between the
  holder and the library, owns them. An answer that carries an earlier connection number stops
  there: the layer turns it into the end of the reply. A permission question from before the restart
  goes from the layer to the usual permission handling, and the layer writes the answer with the
  agent's own request id. Everything new goes through the library.
- A permission question without an answer is matched to the ask already filed for it, by drive and
  request id. No second ask is filed, and the answer is written once.
- Lines with a request id are among those the holder never drops, so a full buffer costs detail but
  never the chat.

Claude chats are built first. ACP chats keep today's behaviour until their step is done.

**Secrets.** The start command carries the agent's command, environment and tool settings over the
socket, never as arguments of the holder, because other processes can read arguments.

**Updates.** A holder keeps the code it started with, and a new version applies to new chats. So
there is no handover between holders. The first message names the protocol version. A Cockpit that
no longer speaks it lets the reply finish, ends that holder and resumes with a new one.

**When a chat counts as idle.** Silence alone does not mean idle, since a tool call can be quiet for
long. A chat is idle only after the line that ends a reply, with no message written since.

**Ending the agent.** Always the same steps: close its input and give it time to finish, then
SIGTERM to every other process of the group, then SIGKILL. The holder exits only when it has seen
that they are gone. The time to finish is 3 seconds after Stop, as today. Otherwise it is 10 minutes,
the time Claude Code itself
[allows for background work](https://code.claude.com/docs/en/headless#background-tasks-at-exit)
after its input closes. A program that the agent moved into a group of its own is not reached, as
today.

| What happens                                   | Result                                                                            |
| ---------------------------------------------- | --------------------------------------------------------------------------------- |
| Stop in the chat                               | The agent is ended                                                                |
| Idle for an hour with no known background work | The Cockpit has the agent ended. The next message resumes the chat                |
| Idle for an hour with no Cockpit connected     | The holder ends the agent. Background work that has gone quiet is lost            |
| In a reply with no Cockpit connected           | The agent works on, for at most 24 hours without a Cockpit. Then it is ended      |
| Agent exits                                    | The holder reports it and exits. With no Cockpit it waits up to an hour           |
| Holder crashes                                 | The agent's input closes. The Cockpit ends the agent's group, checks, and resumes |
| Quit in the menu                               | All chats end. If one is in a reply, Quit asks first                              |
| Tray update, restart or crash                  | Chats run on                                                                      |
| Log out or restart of the Mac                  | Everything ends. The present resume path applies                                  |

The 24 hours are a safety limit, chosen and not measured.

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
one hard kill of the server in the middle: nothing lost, nothing doubled, one agent. A kill at each
step of the start: never two agents, never one without a record. An agent that ignores the end of
its input is gone in the end. The same with the real tray. Then one real chat, which also shows how
Claude Code repeats messages back; that option is documented but not tried here.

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
