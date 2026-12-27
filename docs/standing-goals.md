# Main goals that stand still

A long-lived chat can be busy all day while the one thing it exists for does not move. The
checks for idle chats cannot see this, because the chat is not idle. This check looks at the
goal, not at the chat.

Once an hour the Cockpit looks at every marked goal. A goal that has stood still for three
hours while its chat is busy: the chat is told, once. Two hours after the message, or after the
chat's last answer to it, the goal is one line on the list on the Cockpit's first page, with
what the chat did since, until it moves. An open question below a goal is on that list at once.
Nobody's phone rings.

The Main goals card shows the whole Cockpit instance. Selecting a project leaves the same
goals, counts and notes on the card. A label explains this while a project is selected.

The time on the card is when the hourly check last assessed progress. The card checks open
questions for those goals when you open Home, when you return to the tab and every minute
while the page is active. Answered questions leave the list and new ones appear on the next
successful read. If the questions cannot be checked, the card says so and keeps the
progress report. Reading the card sends no messages.

## Marking a main goal

A chat marks one task as its main goal, by the name the chat carries in the app:

```
minsky tasks main-goal set <task> "<chat name>"
minsky tasks main-goal clear <task>
minsky tasks main-goal list
```

The mark is the tag `main-goal:<chat name>` on the task. A chat has one main goal: setting a
new one takes the mark off the earlier task, and the answer names that task. The new mark is
written first. If the old one then cannot be taken off, the error says that both tasks carry it,
and the same command again repairs it. A task that is DONE or CLOSED cannot be marked.

If two running chats share the name, Minsky sends the goal message to neither.
The goal stays on the usual reporting schedule. Give the intended chat a
distinct name and set the mark with that name to make the destination clear.

After a successful `set`, including a repeat, the reply can suggest a narrower
goal. It counts groups of open work connected by recorded parent or dependency
links below the marked task. Sharing the marked task alone does not join two
groups. For example, two branches count as one group if a task in one depends
on a task in the other. A blocked task still counts as open.

The suggestion describes the links on file. A missing link can make related
work look separate. The mark stays where you put it, even if the check times
out or cannot read the whole graph. In the structured reply, `advisory` gives
the number of groups, a candidate task and the message. If the check could
not finish, `advisoryUnavailable: true` means the grouping is unknown.

The steps of a goal are the tasks below it that could be started themselves. An umbrella, a
work package and a task with an open child task are never started themselves: their open child
tasks are the steps, at every depth. Work on such a task in between counts for the goal. Work
on a task that is not below the goal does not count for it.

What holds a task in between holds every step below it: if it is blocked, waits for another
task, has an open ask, is filed for later, or its chat said what it waits for, its steps wait
too. A step that is being worked on still moves.

One look reads at most 250 tasks below all goals together, the smallest goals first. A goal
that does not fit reads as "could not look", by itself, with the number of its tasks; the
other goals are judged as usual. Between hourly checks, the card applies the same limit
to open descendants when it reads questions. If a goal outgrows the limit, the card says
it could not check that goal's questions and keeps the other goals' results.

The exit code is 0 only if every marked goal was read. It is 1 if a look failed as a whole and
2 if a look worked but a goal in it could not be read: too many tasks below it, or a task below
it that could not be read. The goal is named. A replay counts such goals and uses the same
codes.

## When the last step merges

The chat that calls `session_pr_merge` can learn about a missing next task before
the hourly check. If the merge finishes the last open task below a marked goal
and the goal itself stays open, the reply names it in `goalsWithoutSteps`.
A blocked task still counts as open, even under a closed parent.

The check compares the task just before the merge with its state afterward.
This excludes tasks already done and catches a webhook that finishes the task
before the merge command updates it. A manual completion during that same
interval can look like a webhook completion.

If the read fails or times out, `goalCheckError` means the check could not tell
whether work remains. Neither message changes the merge result, moves the mark
or starts another task. The hourly check continues as usual.

## What the check says

```
bun scripts/standing-goals.ts            # the marked goals now
bun scripts/standing-goals.ts --json
```

For every marked goal it prints one of:

| State                            | Meaning                                                                                                                                                                                                                                                                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| moves                            | In the last hour a worker ran on an open child task, or its workspace was used, or a workspace was started for it. A pull request opened for it counts for two hours.                                                                                                                            |
| stands still                     | Child tasks could start and none of them moves. It names them and says since when.                                                                                                                                                                                                               |
| stands still, no open child task | The goal is open and has no open child task: its steps are only text, or it is done and nobody closed it.                                                                                                                                                                                        |
| waits                            | Every open child task waits: for an open ask, for something its chat said it waits for (twelve hours), or because it is blocked or filed for later. A goal that is BLOCKED itself waits whatever its steps could do, and so does a goal without open child tasks that has an open ask on itself. |
| could not look                   | A read failed. This is never shown as "all fine".                                                                                                                                                                                                                                                |

A goal that stood still for three hours is overdue. With one hour, more than a third of the
reports in a replay of three days were about work that came back by itself within the hour.
The chat "would be told" when the goal is overdue and the chat is busy: tool calls of the chat
or its workers in at least three five-minute stretches of the last hour. A worker of the chat
that has not reported its end makes the chat busy for its first hour only.

Under a step it names, the dry run shows when the step was last edited and claimed, marked as
not counted as work.

## Telling the chat, and the list

The look runs in the Cockpit every hour, by day too and without a sign-off. It reads the
database and the list of running chats, so it does not depend on the chat it looks at. The
hourly watch of the night calls the same look, so a night without a Cockpit is looked at too.
A test run of that watch with `--only` does not look at the main goals and so tells no chat,
unless `--only main-goals` names this look as well.

**The chat is told once per standstill.** The message names up to three steps that could
start and says when the goal goes on the list. The message and the list put steps that
depend directly on the last task closed under the goal first. If several tasks closed at
that time, all of them count. Within that group and then among the remaining steps, the
newest filings come first. A missing filing date sorts last in its group. Task ID breaks ties.

Once the check sends a notice, it keeps the original time and the IDs of the steps it
named. Work on another task under the same goal cannot restart the clock. If a step is
later split into smaller tasks, work on one of those tasks counts for the named step.

The chat can answer in three ways.

- Start a named step. For a goal with no open child task, file the next one.
- Record a wait. File an ask on the task that waits, or set it BLOCKED and give the reason
  on a line beginning with `Blocked:` in its spec. An ask that closes before the next
  hourly look still counts as an answer.
- Explain why other work goes first. Put the exact `Priority <notice time>:` prefix
  supplied by the hook and the reason on one line at the top of the goal spec. The next
  look shows the reason on the list. Starting a named step clears that line.

Claude receives the message with a Minsky tool result. A Codex supervisor receives it
through its tool hook. The handover register binds a supervisor name to an area, app,
conversation and start of the current term. A change of holder or term requires a new
notice. A name collision or uncertain handover cannot authorize a pause.

After confirmed receipt, the first identified start of unrelated work pauses once.
The refusal names the goal, when it stopped and how to answer. The chat can retry.
An answer before the start prevents the pause. Opaque worker prompts, subagents, and a
failed or expired look never cause a pause. The next hourly look can still list the
goal when the chat makes no more calls. See [how the hook works](architecture/hooks/standing-goal.md).

**Two hours later the goal is on the list**, and its line says what the chat did since it was
told:

| What the chat did since    | What the list shows                                                                                                                                       |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| started a step             | No line: the goal moves. For a day a note says that the chat was told and which step is worked on.                                                        |
| filed a question as an ask | The question at once, with its link. Two more hours for the goal; then its line names the question as what followed.                                      |
| set a task BLOCKED         | Two more hours; then the line names the task and its reason. If no step is left that could start, the goal is listed as blocked at once, with the reason. |
| filed a child task         | Two more hours; then the line names it.                                                                                                                   |
| made every step wait       | A line at once, as blocked: each step that waits for another open task, or was filed for later, with what it waits for. See the table below.              |
| none of these              | "Its chat was told at …, and nothing followed."                                                                                                           |

An unrelated change below the goal leaves an unanswered notice on the original schedule.
When the goal moves to another chat, its two hours run from the new notice.

Some lines need no message, each with its reason. A goal can have two lines: its open
questions, and its state.

| On the list as            | When                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| waits for an answer       | At once, and whatever else the goal does: an open question on the goal task, on a step or on a task between them. One line per goal, with the task of each question and a link to each.                                                                                                                                                                                                                                                  |
| blocked                   | At once when no step can start and the goal, a step or a task between them is BLOCKED. The line gives the reason from that task's spec, or says that the spec gives none. If no step can start because steps wait for another open task or are filed for later, the card shows those holds whether or not the chat was told. One line names up to three held tasks. If the chat was told of this standstill, the line includes the time. |
| cannot reach this chat    | After five hours of standstill: no running chat has the name, several chats share it, or the client cannot receive the message.                                                                                                                                                                                                                                                                                                          |
| its chat is idle          | After five hours, the check has seen too little recent activity to send a message.                                                                                                                                                                                                                                                                                                                                                       |
| messages are switched off | After five hours, while the switch below is off.                                                                                                                                                                                                                                                                                                                                                                                         |
| could not look            | At once: the goal could not be read.                                                                                                                                                                                                                                                                                                                                                                                                     |

Five hours are the three of the standstill and the two a chat would have had.

The reason of a BLOCKED task is read from its spec, because a change of status carries no
reason: the first line of the form `Blocked: <reason>` in the first 8,000 characters. Since
when it is blocked is the time of that change of status, or of the task's last edit when the
change left no record.

**When nobody looked, the list says so.** It never shows "Nothing stands still" for a look
that did not happen:

- The Cockpit was down or the Mac asleep: the next look notes "nobody looked from … to …", for a
  day.
- The Cockpit has not looked since it started: "nobody has looked yet".
- The last look is older than ninety minutes: "nobody has looked since".
- A read failed: "could not look", with the reason. No chat is told in that look.
- A message that could not be written is named, and the next look tries again.
- A message the chat never picked up is said to be so on its line.

**A changed mark is shown.** A chat may set and move its own mark. Each look compares the marks
with those of the look before, and a mark that was set, moved or taken off stands on the list
for a day, with the hour in which it was seen.

**One switch ends all messages.**

```
minsky config set cockpit.standingGoals.messages false
```

It is read from the configuration files at every look, so it needs no restart; it holds from
the next hourly look on. The list goes on and says that the messages are off. A setting that
cannot be read counts as off for that look.

### Trying it

```
bun scripts/standing-goals.ts --speak
bun scripts/standing-goals.ts --speak --only '<task>' --still-minutes 5 --reaction-minutes 5
bun scripts/standing-goals.ts --speak --only '<task>' --still-minutes 5 --reaction-minutes 5 --execute
```

The first prints what the hourly look would do now: the messages and the list. It writes
nothing. `--only` looks at one marked task, for a throwaway task with short times.
`--execute` really writes the message; with short times it is refused without `--only`,
because short times on every goal would tell real chats.

### What is stored

No table was added. That a chat was told is the message itself: a row in the table through
which answered questions reach a chat. Its key names the goal, the moment it last moved and the
chat. The row records the steps, the owner when registered, receipt and the one pause.
Writing or draining a row alone cannot prove delivery. The list shows an unconfirmed
pickup when there is no receipt. Each look rebuilds the list from the tasks and these rows.

The row is kept for as long as its standstill lasts. The cleanup of that table runs every six
hours and removes other delivered rows after eight days; the age of this row plays no part. It
is removed when the goal is closed, is no longer marked, or was told again later, which
happens after it moved and stood still anew or after its mark went to another chat. A goal
that moved and has not stood still since keeps its last row until then: one row per marked
goal.

The time of the last look, the marks it saw and the notices the hook should check share a file,
`standing-goals/looks.json` in Minsky's state folder. A narrowed look, to some tasks in a try
or to some chats in the hourly watch, neither reads nor writes it.

## What does not count as movement

- An edit of a task, and a claim on it. Both are printed nowhere as work.
- Workers, workspaces and merges of the chat on tasks that are no child of the goal. They make
  the chat busy, not the goal move.
- A task id in a worker's prompt. A worker counts for the task it was started for.
- A status change that only plans a task.

## What it does not see

- A step that was never filed as a child task, unless the goal has no open child task at all.
- A step without a workspace that the chat does itself, without a worker. To the check that
  goal stands still.
- What a chat writes in its own text. A sentence that names a step and says what it waits for
  makes that step wait for twelve hours, and the list does not show the sentence. If every
  step waits that way, the goal is off the list for those hours without a line that says why.
  An ask, or a BLOCKED task with its reason, is what the list shows.
- A reason for BLOCKED that stands anywhere but in a `Blocked:` line of the task's spec.
- A worker that died without an end notice counts as running on its step for eight hours.
  More than half of the worker records get no end notice, so a step can read as moving for
  hours after its worker stopped.
- A worker that was started without a task and without a workspace of its own. A worker
  without a task that was given the workspace of a step counts for that step. Most workers
  without a task have no workspace on record: they count only when they use a step's workspace,
  which is recorded as use of that workspace, whatever their prompt says.
- A worker without a task that started more than eight hours before the oldest workspace of
  the tasks in the look was made, and was given such a workspace later. Workers without a task
  are looked for from that moment on, so that a look does not read every worker on record.
  The use of the workspace itself still counts for its step.
- A step that was closed and reopened is read as open all along when looking at a past day.
- A worker that runs and gets nowhere.
- A chat in a client whose calls Minsky cannot tie to a chat: its goal is listed, its workers
  and whether it is busy are not known.

## Looking at a past day

```
bun scripts/standing-goals.ts --from 2026-12-22T05:00:00Z --to 2026-12-23T01:00:00Z \
    --mark '<task>=<conversation id>' [--mark ...] [--quiet]
```

One look per hour, with the marks given on the command line, and at the end the number of
times a chat would have been told. Two things cannot be looked back at. The database keeps
only the latest use of each workspace, so earlier use is missing and a past standstill can
look longer than it was. And parent links are read as they are today.

## Where the code is

- `packages/domain/src/watch/standing-goals.ts`: the decision, from readings that are passed in.
- `packages/domain/src/watch/standing-goals-readers.ts`: the reading, in a fixed number of queries.
- `src/adapters/shared/commands/tasks/main-goal-commands.ts`: the mark.
- `packages/domain/src/watch/standing-goals-speak.ts`: who is told and what is on the list.
- `packages/domain/src/watch/standing-goals-look.ts`: one look, and what is remembered between looks.
- `packages/domain/src/watch/standing-goals-store.ts`: the message row, the switch, the file.
- `src/cockpit/standing-goals-sweeper.ts`: the hourly look in the Cockpit.
- `src/cockpit/web/widgets/StandingGoalsCard.tsx`: the card on the first page.
- `scripts/standing-goals.ts`: the dry run.
