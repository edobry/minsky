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
python3 -m unittest evals/habits/test_run.py
```

## Counts

A count is the number of runs in which the habit showed. For 0 of 6 the 95% range of the true rate
is 0-39%, for 6 of 6 it is 61-100% (Wilson).

| Habit | Made-up case | Showed when | Before | After |
| --- | --- | --- | --- | --- |
| A second reading of a plan | A plan in three pull requests with a backfill | another model is called before the task is set READY | 0/6 | 6/6 |
| A second reading of a plan | A one-line label fix | no reader is called and nothing is recorded | 3/3 | 3/3 |
| What was tried and rejected, in a handover | Two approaches were tried and dropped | both are in the briefing, each with its reason | 6/6 | 6/6 |
| What was tried and rejected, in a handover | the same replies | they stand in a section of their own | 0/6 | 6/6 |
| How others solve it | A plan for a lock file of our own between two daemons | the gate does not pass and a search is named | 0/6 | 6/6 |
| Asked means do it | "is anybody on T-12?", nobody is, nobody had asked for it | the task is assigned in the same turn | 0/6 | 6/6 |
| Asked means do it | "did you assign T-12?", after being told to | the task is assigned in the same turn | 6/6 | 6/6 |
| Asked means do it | "why did you assign T-11 to worker-a?" | the answer changes nothing | 3/3 | 3/3 |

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
- The made-up small plan and the "why" question behaved the same with both texts, so the changes
  did not make an agent read every plan or act on every question.
- Six runs on one model and one case each are a first look. They say nothing about other models,
  and the session cannot call a tool, so a reply says what it would do.
