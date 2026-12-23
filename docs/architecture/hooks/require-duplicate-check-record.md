# require-duplicate-check-record

Denies `mcp__minsky__tasks_create` when the spec carries no duplicate-check record.

- **Posture:** denies. Fails open on any error.
- **Override:** `MINSKY_SKIP_DUPLICATE_RECORD=1`.
- **Source:** `.minsky/hooks/require-duplicate-check-record.ts`.

## What satisfies it

A `Duplicate check:` line in the spec: either named candidates plus a reconciliation, or the
literal `Duplicate check: no candidates found.`

## Why a presence check, not a similarity judgment

It checks whether the agent LOOKED. It does not judge whether a duplicate exists. The advisory
sibling in `parallel-work-guard-standalone.ts` owns that question and cannot discriminate at the
distances real duplicates sit at (mem#819).

It closes the bypass where Step 1a of `/create-task` is skipped by calling the tool directly.
