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
  wording, never reworded.
- When a line is too long, what stands around the words gives way first: the carrier, then the
  state, each cut at a word and marked with "…". Only when both are at their shortest are the
  words themselves cut, at a word, and they then end in "…" inside the quote marks. Words that
  end in "…" are not the whole sentence: the whole of it is in the text of the task that
  `home` names.
- The day is never shortened. A day of this year is printed without its year, a day of any
  other year with it ("Dec 20, 2025").
- `more` counts the lines of the list that are not shown.
- A list that could not be read gives `couldNotLook` with the reason and no lines. It is never
  shown as an empty list, and it never fails the command that asked.
- A list that is there, and of which no line could be read, is said the same way: `home` names
  the task that holds it and `couldNotLook` says that its list could not be read. A list
  further up is not shown in its place.
- A task that serves no recorded direction has no such field.

| Command                                                                     | When the lines are shown                                                  |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `tasks_get`, `tasks_spec_get`                                               | Once per conversation and home task, and again after an hour              |
| `session_start`, `tasks_create`                                             | Always                                                                    |
| `tasks_dispatch`, `session_generate_prompt`, `tasks_prepare-claude-handoff` | Always, in the answer and in the brief under `## Direction this serves`   |
| `tasks_dispatch-recover`, supervised child launch                           | In the continuation or child brief only, under `## Direction this serves` |

A worker carries the conversation id of the chat that started it. So a hand-out takes the
"already shown" mark off, and the worker's first opening of its task shows the lines again.

The memory of what a conversation was shown lives in the server process. After a restart the
lines are shown once more. On the command line there is no conversation, so the lines always
show; `minsky tasks spec get` without `--json` prints the task text alone.

The same memory holds, for five minutes, that a task opened in a conversation serves no list,
so the next openings of it read nothing. A tag or a list added in that time shows at an opening
in the same conversation once the five minutes are over, and at once in any other conversation
and whenever the task is started, created or handed out. When the reader finds a list but
cannot parse any lines, it reports that once per conversation and hour. When a lookup fails,
including a read of the home named in a tag, the reader reports the failure and tries again
at the next opening.

## Which list a task serves

The home of a task is, in this order:

1. the task itself, if it holds a list;
2. its nearest parent or umbrella that holds one;
3. the task named in its tag `serves:<home>#D<n>`.

The search stops at the first task that holds a list, also when no line of that list could be
read: the answer then names that task and says so. A Direction section that quotes nothing, for
example one that only points to another task's list, is not a list and is passed over.

## Which lines are shown

Without a model, in this order, until five are reached:

1. lines the task is tagged with (`serves:<home>#D<n>`);
2. lines its parent or umbrella is tagged with;
3. lines that nobody carries (`Carried by: nobody`, with or without a note after it);
4. the rest by the words the task's title and summary share with the line's title and quotes,
   the newest first on a tie, then by number. Words of fewer than four letters and words that
   say nothing about a subject ("that", "with", "should") do not count.

## A new task that is linked to no list

A task filed without a parent and without a `serves:` tag serves no list, and was shown none,
also when its area keeps one. `tasks_create` now looks for that list and adds a field
`areaDirections` to its answer:

```json
{
  "home": "ex#100",
  "tag": "harbour",
  "total": 7,
  "lines": ["D5 [decided] \"the crane on the east quay is repaired first\" — Mar 2"],
  "more": 2,
  "notShown": ["D1 Boats are painted before launch", "D6 Sail lofts"],
  "otherLists": [{ "home": "ex#300", "tag": "harbour", "total": 1 }],
  "link": "parent ex#100, or the tag serves:ex#100#D<n>"
}
```

**Linked.** A task is linked when a task above it holds a list, or it carries a tag
`serves:<home>#D<n>`. A linked task gets `directions` as before and no `areaDirections`: the
list is shown once. A list in the new task's own text does not link it.

**Linked, with a list of its own.** The home of such a task is the task itself, so
`directions` shows its own list and the list it serves would be hidden. That list is then
given in `areaDirections`, with `"linkedBy": "parent"` or `"linkedBy": "tag"`, `"tag": null`
and no `link`. The nearest task above that holds a list comes before the tag, and the lines
are picked as for any linked task: lines named by a tag of the task or of a task above it come
first. Where no list can be read at that task, `couldNotLook` says so.

**The area's list.** For a task that is not linked, it is the list held by an open umbrella
task of the same project that carries one of the task's tags:

1. the task's `area:<key>` tag, where an umbrella that holds a list carries the same tag;
2. otherwise any of its plain tags. A tag with a colon that is not an area tag (`family:…`)
   names something other than an area and is not used.

When several umbrellas qualify, the one whose list has the most lines is shown, the lowest
task number on a tie, and the others are named in `otherLists`. A list that could not be read
counts as one of no lines and is marked `unread`. Tags are compared without regard to case.

Only umbrellas are looked at. A single task that holds a list records a decision about itself,
and most lists are of that kind.

**What is shown.**

- `lines`: up to five lines, picked and printed as above. The new task carries no `serves:`
  tag, so the order is: lines nobody carries, then the words the task shares with a line.
- `notShown`: the number and title of every other line, in the list's order. No order by
  words reaches a line whose subject the new task's text does not name, and the tag that
  links a task needs the line's number.
- `link`: the parent, and the form of the tag, that would link the task. Setting either is
  left to the filer; nothing is refused and no field is required.
- A list that is there and could not be read gives `couldNotLook` with its `home`, and a read
  that failed gives `couldNotLook` with `home: null`. Neither fails the create.

A task without a list of its own costs no read when it carries no tag that can name an area,
or is linked by its tag. Any other task costs three reads: the tasks above it, the umbrellas of
its project, and the texts of the umbrellas that share a tag. A task with a parent costs a
fourth, the texts of the tasks above it. A task with a list of its own is always asked for the
tasks above it; when it is linked, the umbrellas are not listed, and it costs the text of the
list it serves and, with a parent, the tags of the tasks above it.

The project is the one the new task was stamped with, and only umbrellas of that project are
looked at. A task without a project is compared with the umbrellas that have no project
either, never with those of a project.

`packages/domain/src/tasks/area-direction-lines.ts` holds the rule.
`bun scripts/measure-area-direction-lists.ts` counts, over the tasks created in a window, how
many the rule gives lines, and replays one filing. On 2026-12-29, over the 558 tasks created in
the five days before, it gave lines to 45 (8.1%), and to 44 an hour later: the count reads
tags and parents as they are when it runs, so it moves as tasks are linked.

## Looking on purpose

```
minsky tasks direction lines <task> [--json] [--max <n>]
minsky tasks direction list <task>
```

`lines --json` prints `{ home, lines, more, couldNotLook? }`: the same object that
`directionLinesFor` in `packages/domain/src/tasks/direction-lines.ts` returns, for a hook
process that has no tool answer to read. Both commands print a day the way the `directions`
field does: without its year only when the day is in the year the command is run in.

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
- `State`, `Covers`, `Seen by`, `Carried by` and `Reading (agent)` are read.
- `Carried by: nobody` is a value, and so is "nobody" with a note, a comma or a day after it
  ("nobody (since Mar 9)", "nobody yet"): the line prints as "nobody carries it" and keeps its
  place among the lines nobody carries. "nobody but the net loft" names a carrier.

Two older shapes are read as well.

List items `1. **Title.** text`, with the words in double quotes of four words or more.

Plain paragraphs that quote such words. Here a quote is taken only when the text around it
gives it to the principal:

- it follows the colon of a source line, which starts with the day the words were said
  (`2026-03-02, 10:15 EST, harbour chat: "…"`, with the principal's name before the day or not);
- it follows the principal's name and a colon (`Eugene: "…"`);
- its sentence says that the principal typed, said, wrote, asked, answered, replied or added
  it, before the words or right after them;
- it is joined to such a quote in the same sentence (`"…" and on Mar 9 "…"`).

A quote that the text gives to somebody else (an agent's, a reviewer's, "option", "reading",
"proposal") is never taken, and neither is one that nobody is said to have said, such as a
title or a question that the principal answered. A paragraph without a quote that can be taken
gives no line. A missing line is better than a made-up one.

Quote marks that do not close give no quote. A list of which no line could be read this way is
reported as one that could not be read; see above.

`packages/domain/src/tasks/direction-list-reader.ts` is the reader.

## Not handled yet

- The five minutes for which "serves no list" is remembered are a chosen value, not a measured
  one.
- When some paragraphs of an older list can be read and others cannot, the ones left out are
  not reported: only a list of which no line could be read is.
- The rule for paragraphs reads the words around a quote and nothing else. It leaves out words
  of the principal that are introduced in another way, and it takes a quote that the principal
  is said to have asked about as if the principal had said it.
- In a list of bold items every quote of four words or more is taken as the principal's. The
  text around it is not read.
- Nothing checks that the words in a list were said by the principal.
- An area's list is found through a tag. An umbrella that carries no tag is found by no new
  task, and a new task without a tag (two of three, when this was measured) is shown no
  area's list.
- A task filed where its project cannot be told is stored without one, and is shown no list
  of any project's umbrella.
- A general tag on one umbrella shows that umbrella's lines on every unlinked task with the
  tag, whether or not the task is about them.
- The area's list is shown when a task is created, not when it is opened or started later.
  The same holds for a linked task with a list of its own: reading it later shows its own list
  only.
- A printed line shows the principal's words and not the line's title; the lines not shown are
  named by title. So a line among the five can be harder to recognise than one that is not.
