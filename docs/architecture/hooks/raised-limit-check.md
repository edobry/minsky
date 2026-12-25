# Raised time limit check

Refuses a commit that raises an existing time limit when its message does not say why.

- **Posture:** blocks the commit. Lets it through, with a line in the output, if git is unreadable.
- **What to do:** add one line to the message: `Limit raised: <the cause, or the task that looks for it>`.
- **Override:** `MINSKY_HOOK_OVERRIDE=raised-limit-check`.
- **Source:** `src/hooks/raised-limit-detector.ts`, run from `src/hooks/commit-msg.ts`.

## Why

A raised limit makes a slowdown invisible. On 2026-12-21 a commit step that normally takes 1.5 s was
measured at 38 s. The limit went from 15 to 60 s, the cause was recorded as unknown, and nobody looked
further. macOS was running every command of the Minsky server at low priority, and that slowed down all
commits for 16 more hours.

## What it asks for

The line needs a cause ("the check now covers three projects instead of one") or another task that looks
for the cause. "Slow", "busy", "load", "unknown", "timed out", "took longer", "needs more time",
"not enough", "too short" and similar phrases name no cause, so with them a task is required. The task
of the commit itself does not count. Because the no-cause filter is a phrase list, it cannot catch every
wording that restates slowness without naming a cause.

Before you write that the machine was busy, run the same command in a normal shell and compare the times.

## What it finds

It compares the removed and the added lines of the staged change, including renamed files (`-M
--diff-filter=MR`). A limit is a number (integer or decimal) that belongs to a name with `timeout`,
`deadline` or `time limit` in it: a constant, a property, a JS/TS `#private` field, a default, a call, a
shell flag (`--timeout=30000` or `--timeout 30000`) or a CI setting. A literal that becomes a constant in
the same change is followed to its value. Within each hunk, equal values on both sides cancel before
comparison, so adding, deleting, or reordering same-named limits does not trigger a false positive.

It does not fire for new or lowered limits, moved lines, comments (`//`, `/*`, and `#` in Python, shell,
YAML and TOML), documentation, tests (including JS/TS `*.test.*`/`*.spec.*` and Python
`test_*.py`/`*_test.py`/`conftest.py`), generated copies, or while a merge is being committed. It cannot
see a limit whose new value is defined outside the change, a value carrying a unit suffix (such as
`30s`), a name without one of those words, or an ambiguous hunk where the counts of leftover removed and
added values for the same name differ.

## How often

Replayed over 527 merged changes from 2026-12-15 to 2026-12-24, it would have asked twice (0.4%):

```bash
bun scripts/backtest-diff-guard.ts --guard raised-limit-check
```
