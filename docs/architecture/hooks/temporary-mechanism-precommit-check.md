# Temporary-Mechanism Pre-Commit Check (Warn-Only)

A warn-only step in the pre-commit pipeline (`src/hooks/pre-commit.ts`, step `temporary-mechanism-check`)
that inspects newly added code comments and warns when a comment calls its code temporary without naming
both a retiring task ID and an escalation limit (a count or a time window).

The implementation lives in `src/hooks/temporary-mechanism-detector.ts`; `.minsky/rules/work-completion.mdc`
carries the rule it backs, and `.minsky/behaviors/limits-on-a-temporary-mechanism/BEHAVIOR.md` records its
coverage and benchmark measurements.

## Why a pre-commit step instead of an ESLint rule

1. **Diff-scoped added lines only.** Pre-existing comments are out of scope. ESLint analyzes whole files,
   whereas `src/hooks/` already runs diff-scoped added-line checks (`doc-task-id-check`, `node-shim-check`)
   over `git diff --cached -U0`.
2. **Warn-only posture.** This repository enforces a zero-tolerance ESLint warning gate, so a warn-only
   ESLint rule cannot ship without blocking commits. A pre-commit step can print advisory warnings, record
   `decision: "warn"` in `pre-commit-fire-log.ts`, and still return `success: true`.

## What it checks

On newly added comment lines in JS/TS files (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, skipping
`node_modules`, `dist`, `build`, `.astro`, `.next`, `generated`, `evals/`, `.claude/hooks/`, and
`.codex/hooks/`):

- Contiguous added comment lines in a file are grouped into one comment block so a multi-line comment
  naming the retiring task on line 1 and the limit on line 2 passes.
- String literals containing `//` or `/*` are ignored, as are URL schemes (`https://`) and `eslint-disable`
  directives.
- Normalized removed lines in the same diff are subtracted as a multiset, so an old comment line that was
  only moved within or across files is not reported.
- In a merge commit (`MERGE_HEAD` file present), added lines are intersected against both `HEAD` and
  `MERGE_HEAD` before grouping, so comments inherited from the merged-in parent do not warn while a new
  comment written during conflict resolution still warns.

A comment block triggers when it describes the code as temporary (`temporary` in a mechanism/label position,
future-looking `until <task>`, `workaround`, `stopgap`, `interim` mechanism, or `for now`), excluding
ordinary English noun uses (`temporary file`, `temporary directory`, `in the interim`), quoted examples in
backticks or double quotes, and negated or past-tense retirement notes (`not a workaround`, `was the
workaround`, `the stopgap is deleted`).

When triggered, the block must name:

1. **A retiring task ID** (project prefix plus digits, e.g. `mt#<id>`, `MT-<id>`, `gh#<id>`, `md#<id>`).
2. **An escalation limit** on a single line (with task IDs stripped so a task number is never read as a
   count): a time window (`24h`, `5 days`, `two weeks`, `within a week`, `2027-01-15`, `1 March`) or a
   count (`3 skips`, `10 builds`, `three times`, `twice`, `at most once`).

## Warn-and-record behavior

This check **never blocks a commit**. On findings it prints each `file:line`, what is missing, and a short
excerpt to commit output, returns `success: true` with `warned: true`, and `runInstrumentedStep` appends
`decision: "warn"` to `~/.local/state/minsky/fire-log.jsonl`. Clean commits record `decision: "allow"`.

## What it would take to make it refuse

Promoting `temporary-mechanism-check` from warn-only to blocking is **Eugene's decision**, not an automatic
upgrade. Before proposing that switch:

1. **Calibration window on live fires:** collect real `decision: "warn"` entries from `fire-log.jsonl` via
   the calibration review loop and hand-classify them, confirming the live false-positive rate stays at or
   below 1 in 5 (20%) with no recurring false-alarm class.
2. **Explicit override path:** add canonical `MINSKY_HOOK_OVERRIDE=temporary-mechanism-check` (or `all`)
   handling, matching `doc-task-id-check`, and document it in `.minsky/rules/hook-files.mdc` (recompiled
   into the generated rule files) so an operator or authorized agent can bypass a false positive with an
   audit trail.
3. **Code and catalog flip:** change `runTemporaryMechanismCheck` to return `success: false, exitCode: 1`
   when unoverridden findings exist (logging `decision: "deny"`), update `interceptor-coordinates.ts` from
   `[recordOperator, recordReview]` to `[deny]` and `interceptor-descriptions.ts` + `enforcement-mapping.ts`
   - `.minsky/behaviors/limits-on-a-temporary-mechanism/BEHAVIOR.md` to reflect blocking enforcement.
4. **Principal approval:** file an operator Ask with the live calibration sample, false-positive rate, and
   escape-hatch details, and flip to blocking only after Eugene approves.
