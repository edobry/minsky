# Main goals that stand still

A long-lived chat can be busy all day while the one thing it exists for does not move. The
checks for idle chats cannot see this, because the chat is not idle. This check looks at the
goal, not at the chat.

Once an hour the Cockpit looks at every marked goal. A goal that has stood still for three
hours while its chat is busy: the chat is told, once. Two hours later, if nothing followed, the
goal is one line on the list on the Cockpit's first page, until it moves. Nobody's phone rings.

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

The steps of a goal are the tasks below it that could be started themselves. An umbrella, a
work package and a task with an open child task are never started themselves: their open child
tasks are the steps, at every depth. Work on such a task in between counts for the goal. Work
on a task that is not below the goal does not count for it.

What holds a task in between holds every step below it: if it is blocked, waits for another
task, has an open ask, is filed for later, or its chat said what it waits for, its steps wait
too. A step that is being worked on still moves.

One look reads at most 250 tasks below all goals together, the smallest goals first. A goal
that does not fit reads as "could not look", by itself, with the number of its tasks; the
other goals are judged as usual.

The exit code is 0 only if every marked goal was read. It is 1 if a look failed as a whole and
2 if a look worked but a goal in it could not be read: too many tasks below it, or a task below
it that could not be read. The goal is named. A replay counts such goals and uses the same
codes.

## What the check says

```
bun scripts/standing-goals.ts            # the marked goals now
bun scripts/standing-goals.ts --json
```

For every marked goal it prints one of:

| State                            | Meaning                                                                                                                                                               |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| moves                            | In the last hour a worker ran on an open child task, or its workspace was used, or a workspace was started for it. A pull request opened for it counts for two hours. |
| stands still                     | Child tasks could start and none of them moves. It names them and says since when.                                                                                    |
| stands still, no open child task | The goal is open and has no open child task: its steps are only text, or it is done and nobody closed it.                                                             |
| waits                            | Every open child task waits: for an open ask, for something its chat said it waits for (twelve hours), or because it is blocked or filed for later.                   |
| could not look                   | A read failed. This is never shown as "all fine".                                                                                                                     |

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

**The chat is told once per standstill.** The message names up to three steps that could
start and says when the goal goes on the list. It arrives with the chat's next Minsky tool
result, the way an answered question does. A standstill is a goal and the moment it last moved:
after new work, a later standstill is a new one and is told again. Whoever looks, the Cockpit
or the watch of the night, finds the message that is already there and writes no second one.

**Two hours later the goal is on the list**, unless in between a worker ran (the goal moves), a
child task was filed (two more hours from there), or the chat said what the goal waits for (it
waits, for twelve hours). The line stays until the goal moves.

Some goals reach the list without a message, each with its reason:

| On the list as            | When                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------- |
| waits for an answer       | At once: a step waits for an open question. The line links to the question.                     |
| cannot reach this chat    | After five hours of standstill: no running chat carries the name, or its client cannot be told. |
| its chat is idle          | After five hours: the chat runs but makes no calls, so a message would not arrive.              |
| messages are switched off | After five hours, while the switch below is off.                                                |
| could not look            | At once: the goal could not be read.                                                            |

Five hours are the three of the standstill and the two a chat would have had.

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
which answered questions reach a chat, with the standstill as its key. When it was written is
when the chat was told, and when it was handed over is when the chat received it. The list is
not stored: it follows from the look and from those rows. Delivered messages are kept for eight
days, so a goal that stands still longer is told again after that. The time of the last look
and the marks it saw are a small file, `standing-goals/looks.json` in Minsky's state folder.

## What does not count as movement

- An edit of a task, and a claim on it. Both are printed nowhere as work.
- Workers, workspaces and merges of the chat on tasks that are no child of the goal. They make
  the chat busy, not the goal move.
- A task id in a worker's prompt. A worker counts for the task it was started for.
- A status change that only plans a task.

## What it does not see

- A step that was never filed as a child task, unless the goal has no open child task at all.
- A step without a workspace that the chat does itself, without a worker. The chat can say
  what the step waits for, which counts for twelve hours.
- A worker that died without an end notice counts as running on its step for eight hours.
  More than half of the worker records get no end notice, so a step can read as moving for
  hours after its worker stopped.
- A worker that was started without a task and without a workspace of its own. A worker
  without a task that was given the workspace of a step counts for that step. Most workers
  without a task have no workspace on record: they count only when they use a step's workspace,
  which is recorded as use of that workspace, whatever their prompt says.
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
