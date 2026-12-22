# `/plan-task` — the reasons and cases behind its steps

> The skill (`.minsky/skills/plan-task/`) carries the directives. This page holds the reasons and
> cases that were taken out of it and are told nowhere else, and what the principal said in them.
> The tasks and memories that the skill names in brackets hold the longer accounts. Nothing here
> changes agent behavior.

## Premise audit (step 2.5)

**Four audit failures in one investigation (2026-04-27).** While planning three child tasks of a
sanitizer investigation, the agent

- took a correlation in the parent investigation for a cause, without asking what would settle the
  open hypothesis (check i);
- built on the existing scope-calibration architecture, although the problem was one of output
  format (check ii);
- took a classifier's verdict as true: skill files match `*.md`, so they are "docs" (check ii);
- skipped the parallel-work check, because investigating did not feel like acting yet (check iii).

The principal's questions about the premises brought all four to light.

**Why the agent has to ask itself.** Nothing in the harness can produce a reframe. It can block a
transition and demand answers, but it cannot make an agent recognize a structure it has not seen.
What has worked is a person asking "what exactly is this fixing?", because such questions surface
assumptions the agent took over silently. Check (iv) puts them to the agent.

## Step 3: choices that no rule settles

**Options still open.** Three gates judge what will be built, and an open choice fails gate (d)
anyway. So they look at the recommended option now, and the re-run looks at the one that was chosen.
Judging every option would do work for options that nobody builds.

**One search, three moments (gate g).** Step 2 asks for the search before a claim about who owns
something, check (iii) before a recommendation, and gate (g) before READY. The moments differ because
each stopped a different mistake. The search need not run twice.

**Choosing pull requests by title (gate g).** The list of open pull requests carries no file names,
and reading the files of each one takes a call per pull request. A title can hide an overlap. The
check at session start compares the file lists themselves, as far as its time limit allows, so a miss
here mostly costs a later stop and not a conflict.

**A test that would do harm (gate o).** Proving that a merge guard lets a bad merge through must not
end in a bad merge, so something has to stop the run before the act. Made-up input proves only what
the code does with it, which is why the step also asks whether that input can occur.

## Gate (j): labels

**A label carried through three amendments (2026-05-13).** The agent called an in-house metrics
table "source-of-truth state" to justify keeping it in-house, and built on that in three spec
amendments. The principal asked: "Are you sure we want it to be in-house? Help me understand the
justification". The definition covers authoritative product data that the system owns. The table
held counts derived from GitHub's review data, so it met neither part, and reading the definition
once was enough to see it.

## Gate (p): decision records

**A fix that the accepted record had ruled out (2026-07-30).** A spec proposed to widen a detector's
list of regular expressions. ADR-024 assigns that kind of miss to embeddings and names the widening
as the pattern it exists to end. The spec did not cite it, every gate passed correctly by its own
text, and the options put to the principal left out the one the ADR assigns. The principal asked:
"why are we still using regex?" A source file that the agent had read to the end named ADR-024, so
a better search would not have helped; opening the reference would have.

## Step 4: halting before implementation

**A halt with no decision in it (2026-08-03).** Asked to proceed on an ordinary planned task, the
agent halted, because the task tried again a change that had taken production down an hour before.
The reason was on no list of known bad reasons, so the halt stood until the principal asked: "sorry,
what's my decision? I don't understand." A list of bad reasons cannot cover one that nobody has
thought of yet, so the test asks for a named category instead.

**A reservation the agent had written itself (2026-08-08).** The agent put "Principal approves the
final hero headline before merge" into a spec, shipped its own headline, and then halted an approved
pull request on that criterion. "Naming" is a real category, so the test for a category passed. The
principal: "it was you who decided that, i didnt 'keep it for [myself]'. you then made your own
choices and went ahead with them. did you want my input or not?"

**A question cited as a deferral (2026-08-16).** "Hold on, help me understand the session film stuff.
What's going on here?" was quoted as an explicit pause on implementation. The principal's next
message was: "Why didn't you keep going? Help me understand."

**An open question without an act.** The rule against invented reservations is about claims that the
principal has already kept something for themselves. A question in a reserved category that nobody
has answered is a different case: the list alone makes it theirs, and asking is how the act comes
about. The time of asking separates it from the headline above, where the agent asked after it had
decided and built.

## Step 4: sorting the gaps

**Why the step names the watcher.** The always-loaded rule had asked for one, and it lost: a skill's
last step is read at the moment of the decision, a rule is not.

**Four gaps, all labelled as the principal's (2026-08-27).** The report offered only
"operator-actionable" and "self-resolving". No outside event would clear these gaps, so the agent
chose the other label, and that label ended the turn. Three were the agent's own work, and it fixed
the fourth in the same turn while the label still said that a person had to act. The principal had to
ask twice: "Can we keep going?", then "why did you stop?"
