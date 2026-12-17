# Turn-End Unwalked-Task Detector

> Full narration, cross-references, and design rationale for this observer, which the
> compiled rule corpus (`.minsky/rules/hook-observers.mdc`) carries only as a terse index
> entry. This file is the durable detail.

**Hook file:** `.minsky/hooks/turn-end-unwalked-task-scan.ts`
**Event:** `Stop`
**Override:** `MINSKY_ACK_UNWALKED_TASK`

## What it detects

A `Stop`-event scan: the turn **minted a task id** — a `tasks_create` whose result
confirms both `success` and a `taskId` — and then ended with **no** `tasks_status_set` /
`session_start` / `tasks_dispatch` / `asks_create` naming it.

Filing a task is not the deliverable. This catches the turn that files one and walks away.

## It keys on tool-call state, not on wording

That is the design decision worth preserving. A stop that names **no next action at all**
gives the phrase-keyed sibling (`turn-end-untaken-action`) nothing to match, so it correctly
stays silent. The SILENT stop is precisely the gap this closes, and only a state-keyed
predicate can see it.

Dedups per task id.

## Family history: two prose fixes that both failed

This hook guards the `family:stop-at-handoff` failure family. Two prose fixes for the same
family do not contain it:

- The auto-mode skill-chaining rule text.
- A fix that lives in `/create-task`'s exit step, and is bypassed simply by calling
  `tasks_create` directly rather than going through the skill.

The second failure mode is the instructive one: a guard placed inside one invocation path only
covers that path. Moving enforcement to the `Stop` event makes it path-independent.

## Cross-references

- `.minsky/hooks/turn-end-unwalked-task-scan.ts` — this detector.
- `turn-end-untaken-action` — phrase-keyed sibling.
- `stop-at-decision-detector.md` — the successor signature, covering the turn that mints
  nothing AND says nothing.
- `turn-end-unwalked-task-scan.md` — the other doc for this same hook (see that file for the
  fuller write-up).
