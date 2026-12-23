# Main goals that stand still

A long-lived chat can be busy all day while the one thing it exists for does not move. The
checks for idle chats cannot see this, because the chat is not idle. This check looks at the
goal, not at the chat.

It only looks and prints. It sends no message and keeps no list yet.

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
- A worker that was started without a task. It counts for no step, whatever its prompt says,
  and so does use of a workspace that the database did not record.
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
- `scripts/standing-goals.ts`: the dry run.
