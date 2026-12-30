---
name: prepare-pr
description: >-
  Prepare and create a pull request: verify completeness, generate description,
  format title, and submit via MCP tools.
  Use when creating a PR, preparing a PR, or submitting changes for review.
user-invocable: true
---

# Prepare PR

Use the supplied task ID or the current workspace's task.

### 0. Load tools

Skip if `/implement-task` Step 0b loaded these three tools this conversation. Recheck
coverage if that bundle changes. Otherwise load all three at once.

```
ToolSearch(query: "select:mcp__minsky__tasks_spec_get,mcp__minsky__session_commit,mcp__minsky__session_pr_create", max_results: 10)
```

### 1. Verify completeness

Read `mcp__minsky__tasks_spec_get` before verification. Check every requirement.
Only the user can approve less scope. Require clean lint and passing tests.
Pre-commit covers staged changes, CI the main list. Fix failures without weakening
assertions or trading correctness for speed.

### 1a. Check live targets

Check any added or modified script that tests a live system or detects drift,
regardless of its name or location. Verify, probe, smoke, health-check and e2e
are clues. Read what it actually calls and asserts.

1. Read the script first. Only use this checklist for confirmed read-only checks
   (GET, status, `--phase=verify`). Writes, migrations, deletes, load tests and
   uncertain cases require a separate staging run and reviewer sign-off.
2. Run against the closest available live target. Prefer production-parity staging.
   Production is acceptable for read-only checks. Mocks, types and code inspection
   cannot establish agreement with the live system.
3. Capture output safely. Under `## Test Plan` or `## Live verification`, show the
   run, assertions and result. Redact keys and bearer tokens. Give lengths only
   for session IDs and cookies. Strip URL credentials, sensitive query parameters,
   internal hosts/IPs and any request or response header with sensitive identifiers,
   including Authorization, Set-Cookie and trace headers. Report structural
   results (`status=200, mcp-session-id present`), omitting raw bodies, stack traces,
   config and user data. If unsure, give an attributed summary.

Document exceptions in the body. For an undeployed target, plan a post-deploy run.
For a documented access policy restriction, tag an authorized maintainer to run
and attach results during review. A personal access gap alone is insufficient.
For maintenance or rate limits that make a run harmful, explain the constraint
and alternative validation. Reviewers should request redacted output before
approval unless an exception is documented. This is a checklist, not a merge gate.

### 1b. Execution evidence

Every PR, before verification, read the bound spec and scan the diff. Prepare proof
before `session_pr_create`. Its `inject-success-criteria.ts` reminder arrives too late
to shape the submitted body.

**Blocking checks**

- CI Prevent-Placeholder-Tests (`.github/workflows/test-quality.yml`) covers added
  and modified tests. No `expect(true).toBe(true)`, placeholder comments, `.skip`,
  `.todo` or empty bodies. Pair compile-time checks such as `// @ts-expect-error`
  with real runtime assertions.
- The merge hook (`.minsky/hooks/require-execution-evidence-before-merge.ts`)
  requires evidence for new `*.test.ts(x)`, `*.spec.ts(x)` and operational
  `scripts/*.ts` at any depth. Count renames and copies entering either category,
  including those whose previous path GitHub omits. Exclude ordinary modifications. Update the hook in lockstep if adopting
  `.mts` or `.cts` tests.

Run each new file against its intended target. For dual-mode scripts exercise
both dry-run and bounded `--execute` on a single item or fixture, subject to
authorization and §1a. Check `package.json` (`test:integration`) if unsure.

```bash
# Unit
bun test --preload ./tests/setup.ts --timeout=15000 <path-to-new-test-file>
# Integration (*.integration.test.ts)
RUN_INTEGRATION_TESTS=1 bun test --preload ./tests/setup.ts --timeout=30000 <path-to-new-test-file>
```

Capture full output including errors. Before pasting any result, even successful
test or script output, apply §1a redaction and remove sensitive paths. In Testing
or Test Plan put `Execution evidence:` on its own line outside code fences,
then paste results below it (command, filenames, pass/fail counts and script
output). Fence only the transcript. A clear summary suffices for success.
Show failures in full after redaction. Repair failures before advancing.
The marker is case-insensitive. Use any Markdown heading level with optional
trailing colon or a label line with required colon (`Execution evidence: <result>`).
Labels may be bold (`**Execution evidence:**` or `**Execution evidence**:`)
and/or bulleted (`-`, `*`, `+`).

Only if a run is impossible (infrastructure, credentials or service unavailable)
and the operator separately authorizes an exception, file a follow-up task, add
a body TODO naming each file and reason, and include
`[unverified-tests]` in the input title. The hook accepts the tag anywhere in the
visible title, including after the automatic prefix, in lieu of evidence.
Reviewers must request missing proof before approval unless the title carries
the tag and the body documents the reason.

**Warnings** (logged, nonblocking). Address each. For a check genuinely impossible
before merge, use its exact marker in the PR body with a tracking task. Prose
alone cannot defer it. AT and SC checks apply even without new files.

- **Acceptance Tests** (`## Acceptance Tests`). Use the spec's original numbers,
  never a new list. Run each literal executable AT, avoiding proxies. The gate
  assumes executable except for findings like “decision recorded” and skips
  `state-ops`. Put each reference (`AT3`, `AT#3`, `acceptance test 3` or a distinctive
  keyword) and result inside `Execution evidence:`. Cross-reference results
  elsewhere from there. The gate also scans headings containing “acceptance tests”
  and their sections, but `## Live verification` alone misses coverage.
  Defer only that AT with `[atN-deferred: mt#NNNN]`. Rare override
  `MINSKY_SKIP_AT_COVERAGE=1`.
- **Success Criteria** (`## Success Criteria`). Judgment is the default. A runnable
  check (e.g. `rg`, `grep`, `wc`, `find`, `$ <cmd>`) with an expected result
  (zero hits, a count) qualifies. Run every named command, especially when you
  wrote the spec yourself. Give actual output or the original number (`SC3`)
  in the evidence block, or use a dedicated `## SC3` section. Each
  `[scN-deferred: mt#NNNN]` covers only criterion N. Override
  `MINSKY_SKIP_SC_COVERAGE=1`.
- **Negative control**. For a modified existing test on a bugfix (`fix(` title
  type or defect in the bound spec), run the changed test against the unfixed
  tree. Revert the fix in isolation or stub the condition. Paste the observed
  failure alongside the passing run. Put the label on its own line anywhere in
  the body outside fences. Output below may be fenced. Case-insensitive forms
  include `Negative control: <revert and failure>`, `Negative control — <subject>`
  (em or en dash, one subject per control), `Failing-first` in either form, or
  headings naming either. A leading `-`, `**bold**` and criterion prefixes work
  (`sc3 — negative control:`, `AT4: negative control — <subject>`,
  `sc3 — negative control.`). Deferral `[negative-control-deferred: mt#NNNN]`.
  Override `MINSKY_SKIP_TEST_FIRST_EVIDENCE=1`.

A failure shows the probe can fail. Check three things independently
(`/implement-task` Step 7 items 8 and 10).

1. **Right system**. Verify the actual runtime. Both runs can miss a mismatch
   in a substitute runtime.
2. **Right inputs**. Name the defect class in one line and identify which other
   members the tests reach. One reverted case establishes only that case.
3. **Right revert**. If the control passes, restore the full pre-fix state
   before blaming the test. A partial revert can leave another working path.

For gate details see `docs/architecture/hooks/execution-evidence-merge-gate.md`.

### 2. Commit all changes

Use `mcp__minsky__session_commit` with `all: true` and a descriptive message
referencing the task ID.

### 3. Write for reviewers

Check the body against the current task. Pass it directly (`--body`), never commit
a PR description file. Start with `## Summary` (2–3 sentences and task ID).
Keep the title out of the body. Include these sections.

- Motivation & Context — why, with a spec reference
- Design/Approach — approach and alternatives considered
- Key Changes — bullets grouped by area
- Testing — checks run and tests added
- `## Execution evidence` — when §1b applies, give the actual commands, files, pass
  and fail counts, exits and results for each required branch. Keep other required
  sections when replacing a description. A heading alone proves nothing.

When applicable include Breaking Changes (migration and before/after),
Data Migrations (format and backward compatibility), Ancillary Changes
(justify approved scope additions) and Screenshots/Examples (UI).

#### Check the final description

Before creation or an edit, check the complete proposed body against the actual
changed files. A replacement can lose a marker. From the pushed workspace pass
one JSON object on stdin to `bun scripts/check-pr-execution-evidence.ts`.
Use the confirmed full commit SHA as `head`. Supply the following fields.

| mode | Other fields |
| --- | --- |
| `create` | `head`, final `title` and `body`, plus `base` if different from main and `draft: true` only for a requested draft |
| `edit` | `head`, PR `number`, complete replacement `body`, new `title` if changing it |
| `merge` | `head` and PR `number` only. This reads the stored body. |

For a title-only edit supply the unchanged stored body. Include any automatic
title prefix or appended draft reason in the proposed text. Use the exact checked
text. Stop on changed inputs or unavailable data. `missing` needs §1b evidence,
`bypass` needs its own approval, and `review` means check the actual passing runs
against every named file and branch. `not-required` applies only to this marker.
None of these results authorizes publication.

For creation, integrate current main and confirm the push before the check. The
published branch must contain the base. Prepend the returned `preflightLine` and
one newline to the checked body in the create request only. Keep all other bytes.
The GitHub adapter checks the branch tips and exact proposal after the final push,
before publication. It removes that first line before sending the body to GitHub.
Missing line, unsupported adapter or mismatch means stop and reconcile the inputs.
Never drop a failed check to publish. The line binds the inputs, grants no authority
and belongs neither in an edit nor in the published description.

Read back the stored body and full diff after create or edit and again before
merge. Run the `merge` check on the current head, including after an update of
main. Reconcile any difference, recheck approval and CI and keep the merge guard.

### 4. Format the title

Pass `title` as one descriptive sentence, at most 80 characters, no Markdown.
The tool adds type and task (`feat(mt#123): Add file reads`). Review the input
separately from that correct visible prefix. Without a task or workspace the
result is `feat: Add file reads`.

Omit conventional prefixes (`feat:`, `fix(scope):`) or get `ValidationError`.
Omit task prefixes (`mt#123:`, `md#409:`, `gh#42:`, `mt-123:`, `#123:`).
`TASK_ID_PREFIX_RE` in `src/adapters/shared/commands/session/pr-conventional-title.ts`
strips a matching prefix and rejects a mismatch. Remove it. `task` supplies
`taskId` to the composer and defaults to the workspace task. Supply it outside
a workspace.

For every commit subject including squash titles, `src/hooks/commit-msg.ts`
requires a lowercase type, colon, at least one space and 1–100 description
characters. Choose the closest type from
`packages/domain/src/git/conventional-commit-types.ts`. Use `feat` for features,
`fix` for bugs, `docs` for documentation, `style` for formatting, `refactor` for
restructuring without behavior change, `perf` for performance, `test` for tests,
`chore` for maintenance, `ci` for automation, `build` for tooling or dependencies,
`revert` for reversions and `merge` for explicit conventional merges.

### 5. Create the PR

Call `mcp__minsky__session_pr_create` with `title`, `type`, `body`, `task` and
`draft: false`. It merges latest main, pushes and sets IN-REVIEW. Only an explicit
user request warrants `draft: true`, which requires `draftReason` (published in
the body). Leave requested drafts alone and skip the wait. The reviewer skips drafts.

Before waiting, verify `draft` is `false` on GitHub via
`mcp__github__pull_request_read` (method `get`). Mark accidental drafts ready
and confirm `minsky-reviewer[bot]` starts on the current head.

### 6. Limit follow-up to reviewer findings

One PR per workspace. Address review findings on this branch. Start a fresh
workspace for new scope.

Main agent only, once ready, drive review with `session_pr_wait-for-review`.
Check `observability_reviewer-events` for the PR and current head before
retriggering an absent reviewer. See `/merge-coordination` §7a and §8 for
webhook misses and bypass procedure, `/orchestrate` §D for branch divergence.

If working elsewhere meanwhile, use `pr_watch_create` with `session` or
`sessionId` explicitly. Without one, `extractSessionId` in
`src/adapters/shared/commands/pr-watch.ts` leaves `parentSessionId` null.
Registration logs `pr_watch.no_session_id` server-side and cannot wake you.
To receive the wake, pass the same `sessionId` explicitly to `session.pr.get`
or `session.pr.list`. No paired poll is needed.
