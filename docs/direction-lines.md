# Direction lists and the lines an agent is shown

An area of work keeps one list of what the principal wants, in the principal's own words, in
the Direction section of one task: the area's home task. An agent used to meet such a list only
if it went looking. Now the answers of the task commands carry a few lines of it.

Nothing here writes to a task. Adding a line, checking a quote and linking a task to a line are
separate commands that do not exist yet.

## What an agent sees

When a task is opened, started, created or handed out, and the task serves a list, the answer
has a field `directions`:

```json
{
  "home": "ex#100",
  "lines": [
    "D2 [leaning] \"keep a single ledger for the moorings\" — Mar 4 · nobody carries it",
    "D1 [decided] \"paint every boat before it goes into the water\" — Mar 2"
  ],
  "more": 3,
  "hint": "and 3 more: minsky tasks direction list ex#100"
}
```

- At most five lines, each at most 160 characters. The text in quotes is the principal's
  wording, cut at a word and never reworded.
- `more` counts the lines of the list that are not shown.
- A list that could not be read gives `couldNotLook` with the reason and no lines. It is never
  shown as an empty list, and it never fails the command that asked.
- A task that serves no recorded direction has no such field.

| Command                                                                     | When the lines are shown                                                |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `tasks_get`, `tasks_spec_get`                                               | Once per conversation and home task, and again after an hour            |
| `session_start`, `tasks_create`                                             | Always                                                                  |
| `tasks_dispatch`, `session_generate_prompt`, `tasks_prepare-claude-handoff` | Always, in the answer and in the brief under `## Direction this serves` |

A worker carries the conversation id of the chat that started it. So a hand-out takes the
"already shown" mark off, and the worker's first opening of its task shows the lines again.

The memory of what a conversation was shown lives in the server process. After a restart the
lines are shown once more. On the command line there is no conversation, so the lines always
show; `minsky tasks spec get` without `--json` prints the task text alone.

## Which list a task serves

The home of a task is, in this order:

1. the task itself, if it holds a list;
2. its nearest parent or umbrella that holds one;
3. the task named in its tag `serves:<home>#D<n>`.

## Which lines are shown

Without a model, in this order, until five are reached:

1. lines the task is tagged with (`serves:<home>#D<n>`);
2. lines its parent or umbrella is tagged with;
3. lines that nobody carries;
4. the rest by the words the task's title and summary share with the line's title and quotes,
   the newest first on a tie, then by number. Words of fewer than four letters and words that
   say nothing about a subject ("that", "with", "should") do not count.

## Looking on purpose

```
minsky tasks direction lines <task> [--json] [--max <n>]
minsky tasks direction list <task>
```

`lines --json` prints `{ home, lines, more, couldNotLook? }`: the same object that
`directionLinesFor` in `packages/domain/src/tasks/direction-lines.ts` returns, for a hook
process that has no tool answer to read.

## The format of a list

A section whose heading starts with "Direction" and names the principal, or whose first lines
do. A heading such as "Direction chosen" or "Direction change" means something else and is not
read.

```
## Direction (Eugene's words)

### D1. Boats are painted before they are launched
> paint every boat before it goes into the water
— 2026-03-02 10:15 EST, chat harbor-1
State: decided. Covers: from now on.
Carried by: Harbor supervisor.
```

- `### D<n>. <title>` starts a line of the list.
- Every `> ` line below it is the principal's, word for word. A second `> ` block under the
  same heading is a newer statement, and the newest is the one shown.
- The line starting with a dash names the source and its day.
- `State`, `Covers`, `Seen by`, `Carried by` and `Reading (agent)` are read; `Carried by:
nobody` is a value.

Two older shapes are read as well: list items `1. **Title.** text` with the words in double
quotes of four words or more, and plain paragraphs that quote such words. Quote marks that do
not close give no quote.

## Not handled yet

- The briefs written by a dispatch recovery and by the supervision sweep do not carry the lines.
- Every opening of a task that serves no list looks again, which costs two reads of the
  database each time.
- Nothing checks that the words in a list were said by the principal.
