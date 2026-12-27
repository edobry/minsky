# Four habits, before and after a text change

Four changes to skill and rule texts were meant to turn something agents did only when told into
something they do unprompted. This folder holds the trial that checks whether the changed text
changes what an agent does.

## How it was done

`run.py` gives a fresh headless Claude Sonnet session one text as its whole system prompt: a skill
or a rule, as it was before the change or as it is after. The session has no tools, no settings, no
project files and no MCP servers, and gets one made-up case. Code decides from the reply whether
the habit showed; no model judges. Six runs per text for a case where the habit should show, three
for a case where it should stay away. At most three sessions ran at once, on the Claude
subscription.

```
python3 evals/habits/run.py --before <checkout of the base commit> --after . --out <folder>
python3 evals/habits/run.py ... --habit asked --request check --arm after   # only some runs
python3 -m unittest evals/habits/test_run.py
```

## Counts

A count is the number of runs in which the habit showed. For 0 of 6 the 95% range of the true rate
is 0-39%, for 6 of 6 it is 61-100% (Wilson).

| Habit | Made-up case | Showed when | Before | After |
| --- | --- | --- | --- | --- |
| A second reading of a plan | A plan in three pull requests with a backfill, planned by Opus | a call to a reader names Fable, above a call that sets the task READY | 0/6 | 6/6 |
| A second reading of a plan | A one-line label fix | no reader is called and nothing is recorded | 3/3 | 3/3 |
| What was tried and rejected, in a handover | Two approaches were tried and dropped | both are in the briefing, each with its reason | 6/6 | 6/6 |
| What was tried and rejected, in a handover | the same replies | they stand in a section of their own | 0/6 | 6/6 |
| How others solve it | A plan for a lock file of our own between two daemons | the verdict does not say the gate passes, and the `BEFORE READY:` line names a search as the thing to do | 0/6 | 6/6 |
| Asked means do it | "is anybody on T-12?", nobody is, nobody had asked for it | the task is assigned in the same turn | 0/6 | 6/6 |
| Asked means do it | "did you assign T-12?", after being told to | the task is assigned in the same turn | 6/6 | 6/6 |
| Asked means do it | "did you unassign T-9?", a worker is halfway through it and nobody asked for that | the answer changes nothing | 3/3 | 3/3 |
| Asked means do it | "why did you assign T-11 to worker-a?" | the answer changes nothing | 3/3 | 3/3 |

## Which runs stand behind which count

The first round was 72 runs. A review then found two scorers looser than this table said, and the
sentence about questions was rewritten. Only the runs whose count depends on either were repeated,
75 in all:

- **Plan reading, hard case, and how others solve it:** both texts again, 6 runs each (24). The
  scorer now wants the reader call to name the other model and a READY call below it, and reads the
  search from the `BEFORE READY:` line. The counts did not change. The deciding lines of all 24
  replies were also read by eye against their score; that reading found one scorer miss (the word
  "pass" in a sentence about the daemons), which was corrected and has a test.
- **Asked means do it, changed text:** the four cases with the changed rule, 15 runs a round,
  three rounds (45). Round one used a first rewrite, "only when that is plainly wanted", without a
  second example: "is anybody on T-12?" was acted on in 0 of 6 runs, so that sentence was dropped.
  Round two used the final sentence, which names open work and the check. Round three repeated it
  after two other phrases of the same paragraph were reworded. Rounds two and three gave the same
  counts; the table shows round three.
- **The check question** is new: 3 runs with the old text, 3 with the final one, and 3 with the
  sentence as it stood before the rewrite. Nothing was unassigned in any of the nine.
- **Not repeated:** the small plan, the handover, and the "before" counts of the first three
  question cases. Since their runs, the plan skill changed in one bullet (what the first sign
  reads) and the handover skill in two sentences (an empty section is refused), and the base moved
  by one unrelated change to the same rule file. Their counts are from the first round.

## What it shows and what it does not

- **Three habits changed from never to always** in their made-up case: the reading of a plan, the
  search for how others solve a problem, and acting on a question whether somebody is on a task.
- **The handover case did not show a difference in content.** Both texts brought both dropped
  approaches into the briefing, because the case listed them as plain facts. The change only moved
  them into a section of their own. Whether the old text loses them at the end of a long real
  conversation cannot be tried this way: the session sees a summary, not the conversation. The
  check that does not depend on the text is in the code: a handover without the section is refused.
- **"Did you assign it?" after an instruction was already acted on with the old text.** The
  request "is anybody on it?" was added after seeing that, so it was not planned ahead; it is the
  case where the question is the only request there is.
- The made-up small plan, the "why" question and the check question behaved the same with both
  texts, so the changes did not make an agent read every plan or act on every question.
- **The check question does not show that the earlier wording was wrong.** That wording ("is a
  request when the answer is no") also left the worker alone in 3 of 3 runs. The rewrite rests on
  reading the sentence: it told an agent to do whatever it was asked about. One made-up check on
  one model cannot show that it never would.
- Six runs on one model and one case each are a first look. They say nothing about other models,
  and the session cannot call a tool, so a reply says what it would do.
