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
