---
name: prepare-pr
description: >-
  Prepare and create a pull request: verify completeness, generate description,
  format title, and submit via MCP tools.
  Use when creating a PR, preparing a PR, or submitting changes for review.
user-invocable: true
---

# Prepare PR

Prepare and submit a pull request with a well-structured description following conventional commits format.

## Arguments

Optional: task ID (e.g., `/prepare-pr mt#123`). If omitted, uses the current session's task.

## Process

### 0. Load the PR toolset bundle (mt#2822, when invoked standalone)

When this skill is entered directly (not chain-walked from `/implement-task`, which already
loaded the lifecycle bundle in its own Step 0b), load the tools this skill needs in one
`ToolSearch` call instead of discovering them one at a time across steps 1-6:

```
ToolSearch(query: "select:mcp__minsky__tasks_spec_get,mcp__minsky__session_commit,mcp__minsky__session_pr_create", max_results: 10)
```

All three tools here (`tasks_spec_get`, `session_commit`, `session_pr_create`) are also named in
`/implement-task`'s Step 0b bundle (`.minsky/skills/implement-task/skill.ts`) — if that step
already ran this conversation, skip this step rather than re-requesting the same tools. This is
a cross-skill coupling: if the implement-task bundle's tool list changes, re-check that it still
covers these three names (or drops this skip-condition and always loads its own bundle).

### 1. Verify implementation completeness

Before creating a PR:

- All task requirements implemented (check spec with `mcp__minsky__tasks_spec_get`)
- All tests pass (pre-commit hooks handle this)
- Code quality acceptable (no linting issues)
- No scope reductions without explicit user approval

**Pacing discipline:** Do not weaken tests or relax assertions to achieve a green state. A non-green state is acceptable while restoring correctness. Never trade fidelity for speed.

### 1a. Live-target check for verify/probe/smoke scripts

Some scripts have a contract that no static check can verify: their assertions must agree with a live external system (production deploy, hosted API, real database). For those, unit tests and type checks are insufficient — only running them against the live target proves they work.

Before continuing, ask: **does this PR modify a verify, probe, smoke, or live-system-check script?** Cues:

- File path or name contains `verify`, `probe`, `smoke`, `health-check`, `e2e`, or similar.
- The script's assertions reference an external system (production URL, hosted API, deployed service).
- The script's value is "catch drift between code and the live system."

In scope: read-only / non-destructive checks (HTTP GET probes, `--phase=verify`–style assertions, status reads). Out of scope: scripts that have side effects on the target (writes, migrations, deletes, load tests). If your script has side effects, this step does NOT apply — those need their own pre-merge protocol (staging run + reviewer sign-off), not a paste-into-PR-body.

If in scope:

1. **Confirm read-only first.** Reading the script, verify it does not mutate the target. If unsure, treat as out-of-scope.
2. **Prefer the highest-fidelity environment you have access to.** Production-parity staging is preferred when it exists; production is acceptable for read-only probes; local mock environments do NOT satisfy this step.
3. **Run the script. Capture the output.**
4. **Redact before pasting.** Output may contain bearer tokens, session IDs (capability tokens — treat like passwords), Authorization headers, internal hostnames/IPs, user data, or other sensitive fields. Before pasting:
   - Replace bearer tokens / API keys with `<REDACTED>` or `Bearer ****`.
   - Replace session IDs and cookies with length-only summaries (`session-id-len=36`).
   - Strip credentials embedded in URLs (a `<scheme>://<user>:<pw>@host/db`-style URL becomes `<scheme>://<REDACTED>@host/db`) and any sensitive query-string parameters (`?token=…`, `?api_key=…`).
   - Strip request/response headers beyond Authorization that may carry sensitive identifiers (`Set-Cookie`, `X-Amzn-Trace-Id`, internal trace headers).
   - Strip raw response bodies that may contain stack traces, config fragments, or PII — paste structural assertions only (`status=200, mcp-session-id present`) rather than full response bodies.
   - When in doubt, paste a clearly-attributed summary instead of raw output.
5. **Paste into the PR body** under a `## Test Plan` or `## Live verification` section. The reader should be able to see the script ran, what it asserted, and that no defect was found — without seeing any secrets.

**Override exceptions** (any of the following — document in the PR body which applies):

- The target hasn't been deployed yet (run-after-deploy planned).
- The author lacks access to the live target per access policy (not a personal access gap — a documented policy boundary). In this case: tag a maintainer with the right access to run the script and attach the output as part of review.
- The target has a maintenance window or rate-limit constraint that makes ad-hoc runs harmful. Document the constraint and the alternative validation.
- "I read the code carefully" is NOT a valid override.

**Why:** mt#1194 shipped probe assertions that never matched production because no one ran the script before merging. The defect was discovered ~5 hours post-merge and required a follow-up PR (mt#1267, [PR #791](https://github.com/edobry/minsky/pull/791) — see its body for the live-verify output that should have run pre-merge) to fix. The agent-memory entry `feedback_run_end_to_end_verify_end_to_end` captures the lesson; PR #791 is the in-repo evidence trail for human readers without access to that memory store.

This is a checklist item, not a hard gate. The override exceptions exist for legitimate cases. The failure mode this guards against is "the code looks right but the live system disagrees" — and the cost of a five-hour post-merge discovery is much higher than the cost of one extra `bun scripts/...` invocation per PR.

**Reviewer-side**: when reviewing a PR that touches a verify/probe/smoke script, confirm the PR body either contains the redacted live output OR a documented override exception. If neither is present, request the live-run output before approving.

### 1b. Run new test files before opening the PR

This step fires unconditionally as part of every /prepare-pr invocation — it is not conditional on the agent remembering to check.

**Does this PR add any new test files?** Scan the diff for files matching `*.{test,spec}.{ts,mts,cts}`, `*.integration.test.{ts,mts,cts}` that are newly created (not just modified).

**Does this PR MODIFY an existing test file, and is it a bugfix?** (mt#3244) If the title carries a `fix(` type — or the bound task's spec describes a defect — the evidence block should also record a **negative control**: the changed test run against the un-fixed tree, observed FAILING. A test written after the fix passes whether or not the fix works, so a passing run alone says nothing about it. **Where the label goes (mt#3511, corrected mt#3584):** on its own line, NOT inside a code fence. That is the only placement rule — the label is matched anywhere in the PR body, so it need not sit inside the evidence block (beside the run output just reads best). A fenced marker reads as quoted text and will not match. Accepted forms: `Negative control:`, `Negative control — <subject>` (em or en dash, for a PR with several), `Failing-first:` in either form, or a heading naming either; a leading `-` bullet and `**bold**` are fine, and the run output beneath MAY be fenced. Use `[negative-control-deferred: mt#NNNN]` if it truly cannot run pre-merge. Log-only today — it warns, it does not block.

> Note: the repo currently uses only `.ts` extensions for tests. If `.mts`/`.cts` variants are adopted, also update the merge-time hook (mt#1459) in lockstep.

**Background:** Tests and probes are behavior-detecting artifacts whose correctness cannot be verified by code-shape alone. A test file that exists but was never run before merge may have wrong assertions, import errors, or setup that silently skips all cases. This is a recurring failure mode — see memory entry `feedback_behavior_detecting_artifacts_need_execution_evidence`. The merge-time hook (mt#1459) enforces the `[unverified-tests]` escape hatch at merge; this step is the earlier, lower-cost enforcement at PR-open time.

**If new test files are present:**

1.  Run the new test files against their intended target. Choose the right invocation for the file type:

    For unit tests (`*.test.ts`, `*.spec.ts`):

        bun test --preload ./tests/setup.ts --timeout=15000 <path-to-new-test-file>

    For integration tests (`*.integration.test.ts`):

        RUN_INTEGRATION_TESTS=1 bun test --preload ./tests/setup.ts --timeout=30000 <path-to-new-test-file>

    When in doubt, check `package.json` scripts — the `test:integration` script shows the canonical invocation.

2.  Capture the full output (pass/fail counts, any errors).
3.  Paste the output (or a clear summary) into the PR body's **Test Plan** section under an `Execution evidence:` heading. Example (passing run):

        **Test Plan**

        Execution evidence:

            bun test src/domain/new-feature.test.ts
            5 pass, 0 fail

        If tests fail, paste the failing output instead — do not hide failures behind a summary. Example (failing run):

            bun test src/domain/new-feature.test.ts
            ✗ should handle edge case [src/domain/new-feature.test.ts:42]
              AssertionError: expected "actual" to equal "expected"
            4 pass, 1 fail
            exit code: 1

        Note: redact absolute paths in failure output if they leak system info (e.g., replace `/Users/yourname/...` with `<project-root>/...`).

        Accepted marker forms (case-insensitive; mt#2648, widened mt#3968): a Markdown heading of any level with an optional trailing colon (`## Execution evidence`, `### Execution evidence:`), or a plain label line `Execution evidence: <content>` — the colon is REQUIRED on the non-heading form so bare prose doesn't false-positive. The label may also be bolded (`**Execution evidence:**` or `**Execution evidence**:`) and/or preceded by a leading Markdown bullet (`-`, `*`, or `+`), mirroring the negative-control marker's accepted decoration above — the colon is still required either way.

**If you cannot run them** (no infra access, requires user credentials not available in this context, or external service not reachable):

1. Include `[unverified-tests]` in your input title — e.g., `[unverified-tests] Add session liveness tests`. The tool will prepend the conventional-commit prefix, so the rendered GitHub title becomes `feat(mt#X): [unverified-tests] Add session liveness tests`; the tag appears mid-title, not at position 0. The merge-time hook (mt#1459) detects the tag anywhere in the title, so position does not matter.
2. Add a TODO in the PR body identifying the specific gap: which test file(s) could not be run and why.

The `[unverified-tests]` tag is detected anywhere in the visible PR title by the merge-time PreToolUse hook (mt#1459), which will block merge until the tag is removed or a maintainer explicitly clears it. Making the convention legible here ensures the agent opening the PR and the hook guarding the merge share the same signal.

**Reviewer-side:** when reviewing a PR that adds new test files, confirm the PR body either contains `Execution evidence:` output OR the PR title carries `[unverified-tests]` with a documented reason. If neither is present, request the evidence before approving.

**Per-AT coverage (mt#3033, calibration-first).** Independent of the new-test-file trigger above, the mt#1459 gate also cross-references the bound task's `## Acceptance Tests`. For each AT the gate classifies as executable (skipping `state-ops`-kind tasks and findings-shaped ATs like "audit produces…" / "decision recorded…"), the `Execution evidence:` block should address it — either a reference by number (`AT3`, `AT#3`, `acceptance test 3`) or a distinctive keyword from its text, or an explicit `[atN-deferred: mt#NNNN]` marker naming a tracked follow-up task for that specific AT. As of mt#3033 this is **log-only** (mt#2263 calibration ladder): an unaddressed AT logs a calibration record and surfaces a WARN, it does not block merge — but treat it as real signal, not noise to ignore. The originating incident (mt#2542) merged with evidence for a proxy (role permissions) while the spec's literal AT ("services boot on the role") was silently deferred and later crashed production; a per-AT deferral marker would have made that gap visible pre-merge. Override (should not normally be needed): `MINSKY_SKIP_AT_COVERAGE=1`.

**Per-criterion coverage of `## Success Criteria` (mt#3350, calibration-first).** A sibling of the AT check above, on a DIFFERENT spec section — one that until mt#3350 was cross-referenced by nothing at all. It considers only the mechanically-EXECUTABLE criteria: those naming a runnable check plus an expected result (a backticked `grep`/`rg`/`wc`/`find`, a `$ <cmd>` line, "returns zero hits", "the count is N"). The classifier's default is NON-executable — the inverse of the AT classifier's — because a criteria list is mostly judgment prose. For each executable criterion, the `Execution evidence:` block should carry that command's ACTUAL output, or reference it by number (`SC3`), or the PR body should carry a dedicated `## SC3` section; if one genuinely cannot run pre-merge, use an explicit `[scN-deferred: mt#NNNN]` marker for that specific criterion. The marker is NUMBERED — `[sc1-deferred: ...]` does not excuse criterion 2. Log-only (mt#2263 ladder). Override: `MINSKY_SKIP_SC_COVERAGE=1`.

A criterion that names a command is its own check, and running it costs a second. mt#3347 shipped with its headline criterion ("a grep for `<select` returns zero hits") never run — 21 of 22 call sites migrated, the 22nd being the exact control the principal had screenshotted — past clean typecheck, clean lint and 1487 passing tests. The criteria are also injected at `session_pr_create` time by `inject-success-criteria.ts`, so you should be looking at them as you write the body.

### 2. Commit all changes

Use `mcp__minsky__session_commit` with:

- `all: true` to stage everything
- A descriptive commit message referencing the task ID

### 3. Write the PR description

Structure the description with these sections:

**Required sections:**

- **Summary** — 2-3 sentence overview. Reference the task ID.
- **Motivation & Context** — Why this change is needed. Reference the task spec.
- **Design/Approach** — High-level approach. Mention alternatives considered.
- **Key Changes** — Bullet points of significant changes, grouped by area.
- **Testing** — How changes were tested. New tests added.

**Conditional sections (include when applicable):**

- **Breaking Changes** — Migration paths, before/after examples
- **Data Migrations** — Format changes, backward compatibility
- **Ancillary Changes** — Changes outside the task scope with justification
- **Screenshots/Examples** — Visual examples for UI changes

### 4. Format the title parameter (description-only)

The `title` parameter you pass to `session_pr_create` is **description-only**. The tool composes the visible PR title from your `title` plus the `type` and task ID.

**Author input rules (what you pass as `title:`):**

- **Do NOT include** conventional commit prefixes — any of `feat:`, `fix:`, `docs:`, `feat(scope):`, etc.
- **Do NOT include** task-ID prefixes — `mt#123:`, `md#409:`, `gh#42:`, `mt-123:`, or the bare `#123:` form. The composer's `TASK_ID_PREFIX_RE` matches all of these.
- Keep it short and descriptive.

**Tool behavior on violation** (in `src/adapters/shared/commands/session/pr-conventional-title.ts`):

- **Conventional prefix** (`feat:`, `fix:` etc.): the helper throws `ValidationError` with message `Title should be description only — the prefix \`${autoPrefix}\` will be added automatically. Pass title without that prefix.` So this surfaces as a tool error, not silent drift.
- **Task-ID prefix when you pass `task:` and the prefix matches** (e.g., `title: "mt#123: foo"` + `task: "mt#123"`): the prefix is silently stripped before composition. Final title becomes `feat(mt#123): foo`.
- **Task-ID prefix when you pass `task:` and the prefix mismatches** (e.g., `title: "md#409: foo"` + `task: "mt#123"`): the helper throws `ValidationError` (`"Title task-ID prefix \`md#409:\` does not match supplied taskId (mt#123)..."`). Project-code mismatch (md vs mt) and digit mismatch are both caught.
- **Task-ID prefix when you do NOT pass `task:`** (e.g., `title: "#123: foo"` with no `task` parameter): the prefix is **preserved verbatim** — the helper can't validate against a missing reference, so it doesn't strip. Visible title becomes `feat: #123: foo`. Avoid this; pass `task:` so the helper can deduplicate.

(`session_pr_create` accepts `task:` in its parameters and passes it through to the composer as `taskId:`. They're the same thing under different names.)

**What the visible PR title looks like (composed by the tool):**

The visible title on GitHub depends on whether `task:` was supplied:

| You pass                                                                     | GitHub displays                                 |
| ---------------------------------------------------------------------------- | ----------------------------------------------- |
| `title: "Add session file read MCP tool"`, `type: "feat"`, `task: "mt#123"`  | `feat(mt#123): Add session file read MCP tool`  |
| `title: "Mask credentials in config.show"`, `type: "fix"`, `task: "mt#1262"` | `fix(mt#1262): Mask credentials in config.show` |
| `title: "Add new feature"`, `type: "feat"` (no `task:`)                      | `feat: Add new feature`                         |

This is intentional and follows conventional commits. If a reviewer flags the visible PR title for "containing a conventional prefix or task ID," they're misreading this rule — the rule applies to author input, not to what GitHub displays. The visible composition is correct and intentional.

### 5. Create the PR

Use `mcp__minsky__session_pr_create` with:

- `title`: description-only title
- `type`: one of `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `chore`, `ci`, `build`, `revert`, `merge`
- `body`: the PR description (starts with `## Summary`, never duplicates the title)
- `task`: the task ID
- `draft: false` unless the user asked for a draft. The reviewer skips drafts. `draft: true` is
  refused without `draftReason`, which says why and is written into the PR body.

The tool automatically:

- Rebases on latest main before creating the PR
- Sets task status to IN-REVIEW
- Pushes the branch

Check GitHub's draft flag before waiting for review. For a normal PR, read it with
`mcp__github__pull_request_read` (method `get`) and verify `draft` is `false`.
If you accidentally created a draft, mark it ready and confirm that
`minsky-reviewer[bot]` starts on the current head. For an explicitly requested
draft, leave it in draft and skip the review wait.

### 6. Stop working on the session branch

After PR creation, do NOT continue **implementing new scope** on the session branch. Follow-up commits limited to addressing reviewer findings ARE expected during review iteration — this is the normal path and is what `/merge-coordination` step 7a and `/orchestrate` Error recovery presume. New work outside the PR's stated scope must start a new session.

**Next steps once the PR is ready:** drive the PR via `session_pr_wait-for-review`. If the reviewer is absent, check `observability_reviewer_events` for the PR and current head before retriggering. For webhook-miss diagnosis and bypass-merge procedure, consult `/merge-coordination` §7a and §8. For in-flight branch-divergence checks during multi-round iteration, consult `/orchestrate` Error recovery.

**Doing other work before the review lands? Pass `session` when you arm the watch (mt#1593).** `session_pr_wait-for-review` blocks, which is right when you intend to act on the review immediately. For the do-other-work case the mechanism is `pr_watch_create` — and it is deliverable ONLY if the create call carries `session:` (or `sessionId:`). `extractSessionId` (`src/adapters/shared/commands/pr-watch.ts`) reads exactly those two parameter names off the call itself; with neither present the watch stores a null `parentSessionId` and can never wake you. The miss IS recorded server-side (registration logs `pr_watch.no_session_id`), but it never reaches your tool results — so nothing tells YOU at the time. You are session-bound here, so unlike `/plan-task` the delivery conjunction is satisfiable — `session.pr.get` and `session.pr.list` are both on `WAKE_ENRICHMENT_ALLOWLIST` and both take a session argument — so no paired background poll is needed. mt#1594 will return deliverability as a create-time fact, retiring this paragraph.

## PR types

The accepted set is the commit-msg hook's allowlist (`src/hooks/commit-msg.ts`,
backed by `src/domain/git/conventional-commit-types.ts`). Use the type that
most accurately reflects the change — the hook treats them all equally; this
table is for human readers.

**Title format invariants enforced by the commit-msg hook:**

- Type tokens are **lowercase only** (`feat`, not `Feat`).
- The colon is followed by **exactly one literal space** (`feat: foo`, not `feat:  foo`).
- The description after the space is **1–100 characters** (non-empty, capped).

These rules apply to every commit subject (including squash-merge titles). The
session PR validators are aligned with the same constraints, so a title that
passes `session_pr_create` / `session_pr_edit` will also pass the hook.

| Type       | Use for                                                  |
| ---------- | -------------------------------------------------------- |
| `feat`     | New features                                             |
| `fix`      | Bug fixes                                                |
| `docs`     | Documentation changes                                    |
| `style`    | Formatting, no logic change                              |
| `refactor` | Code restructuring, no behavior change                   |
| `perf`     | Performance improvements                                 |
| `test`     | Adding or modifying tests                                |
| `chore`    | Build process, auxiliary tools                           |
| `ci`       | CI configuration (workflows, actions, runners)           |
| `build`    | Build system / package manager changes                   |
| `revert`   | Reverting a previous commit                              |
| `merge`    | Explicit merge commits with conventional-format subjects |

## Anti-patterns

- **Committing PR description files** to the repo — use `--body` parameter, never commit `pr.md` files
- **Duplicating title in body** — title goes in `--title` only, body starts with `## Summary`
- **Wrong task content** — verify PR content matches the current task, not a previous one
- **Implementing new scope after PR creation** — the PR is the final step for the original scope. Follow-up commits limited to addressing reviewer findings ARE expected during review iteration (see /merge-coordination step 7a); only NEW SCOPE requires a fresh session.

## Key principles

- **The PR description is for reviewers.** Explain why, not just what.
- **Description-only titles.** The tooling adds the conventional commit prefix.
- **Body starts with `## Summary`.** Never duplicate the title.
- **One PR per session.** After PR creation, the session is done.
