# Claude Code Hooks: Behavioral Specification

## System Overview

Six TypeScript hooks (in `.claude/hooks/`) forming two subsystems:

1. **Typecheck subsystem** (3 files, shared state): informational feedback on edit, blocking gate on stop
2. **Workflow subsystem** (3 files, independent): review gate, auto-pull, remote bootstrap

All hooks share types and a sync exec helper from `types.ts`. **A hook module MAY import `packages/domain`** (principal decision 2026-08-20, mt#4373; ADR-028 amended). The former convention — self-containment, no imports from `src/`, "so hooks keep working even when the main codebase has type errors" — is RETIRED as a general target, and its stated reason was never true: Bun strips types at import and never type-checks, so a hook importing a type-broken module loads and runs (reproduced, mt#4373). What survives is the tier-2 rule below, which is a module-resolution fact rather than a convention.

**`@minsky/shared` is a dependency-free leaf package** (not `src/`), so importing it
carries no risk of pulling in a heavier module graph. Several hooks import from it
directly — e.g. `record-subagent-invocation.ts` imports `@minsky/shared/safe-truncate`,
and `ask-verification.ts` imports `@minsky/shared/ask-approval` (mt#3203, to
share vocabulary with the `asks_create` authoring-time guard rather than
maintain a second copy). It remains the cheapest place to put something two trees
need. It used to be described here as "an allowed exception" to a rule against
importing `packages/domain`; that rule is retired, so it is now simply the light option.

**Import policy, checkable form (mt#3503, amended mt#4373).** One enforced tier, and one
consideration that is not a rule:

1. **Plant-only hooks: no restriction.** A hook that runs only in THIS repo may import
   `packages/domain` (and `@minsky/shared`, and `src/`). Nothing enforces a limit, and as of
   2026-08-20 **60 of 167** non-test modules already do.

   _Historical note, so the record is not silently rewritten:_ this item previously stated the
   restriction as a target and named **mt#2456** as "the enforcement path". That citation was
   wrong on its own terms — mt#2456 forbids relative imports under `packages/*/src/**` that
   escape their own package (`packages/domain` → `src/`), and never reached
   `.minsky/hooks/` → `packages/domain`. So the hooks-to-domain direction was **never enforced
   by anything**, and the count it recorded (~18, verified 2026-08-01) had grown to 60 by
   2026-08-20 with no decision recorded anywhere. The reversal makes the question moot; the
   mis-citation is corrected here rather than deleted along with it.

   What is worth knowing rather than forbidden: `packages/domain`'s persistence path has import-time side effects that a hook
   process does not inherit from a CLI or MCP entry point — reaching it obliges you to go
   through `ensureHookDomainBootstrap` (`.minsky/hooks/domain-bootstrap.ts`, mt#3019), and the
   failure mode when you don't is a silently fail-open guard, not an error. A guard's DECISION
   logic wants ADR-026 tier 2 (a leaf function with an explicit required `deps` parameter, no
   decorators), which has no import-time side effect at all. `task-statuses.ts` remains split
   out of `types.ts` so the CONTRACT module stays clean — that constant living in `types.ts` is
   what broke tier 2 below (verified: a vendored copy failed module resolution on every event).

2. **The observability baseline — the one hard rule, and it is not a convention**
   (`record-conversation-run-state.ts`, `transcript-ingest-on-session-end.ts`, and their
   contract module `types.ts`): the transitive import closure must be node stdlib +
   same-directory files ONLY. No `@minsky/shared` either.

   This is the PRODUCT tier that `minsky init` provisions for other Minsky-managed projects
   (mt#3499, `packages/domain/src/setup/hook-provisioning.ts`) — as distinct from this repo's
   ~45 registered hooks, which are PLANT and "would be meaningless or hostile in someone
   else's project". The files are not copied into the user's repo: they install into a
   Minsky-owned state directory and register in that project's `.claude/settings.local.json`,
   so one shared copy serves every project. **That install location is what makes this a
   fact rather than a preference** — the baseline runs from an arbitrary install path where
   no `packages/domain`, no `node_modules` and no repo-relative path resolves, so an import
   there fails module resolution outright. The mt#4373 reversal does not reach it.

   Enforced by `self-containment.test.ts`, which walks the closure statically AND executes
   each baseline hook from a bare temp directory with no `packages/` sibling.

Additional standalone hooks beyond the original two subsystems (e.g.,
`transcript-ingest-on-session-end.ts`) are documented in their own sections
below; the guard/detector hooks live in `.minsky/rules/hook-files.mdc`.

### Verifying dispatcher behavior end to end (mt#3756)

**Do not register fixture guards into the live dispatcher to test it.** Use
`scripts/run-dispatcher-scenario.ts`, which runs the real `runDispatcher`
against synthetic registrations inside an isolated `MINSKY_STATE_DIR` /
`CLAUDE_PROJECT_DIR`.

This exists because the obvious alternatives each fail in a specific way:

- **A unit test in `dispatcher.test.ts`** injects `recordFireLogFn` and
  `resolveDispatchContextFn`, so it never exercises the real fire-log writer or
  the real context resolution. Correct for a unit test; useless for the
  questions that need the real path.
- **Hand-rolling a harness against the live dispatcher** writes into the
  operator's production `fire-log.jsonl` and — if any fixture guard is
  `denyCapable` — runs an unreviewed deny against the operator's real tool
  calls. This happened three times in one day on 2026-08-03 (mt#3756) before
  the harness existed.

Add a scenario to that script rather than writing a new harness; two ship with
it, covering `updatedInput` precedence (mt#3612) and audit-line/deny
interaction (mt#3625). `scripts/audit-fire-log.ts` is the read-side check that
catches fixture names reaching the real log.

## `session-start.ts`

### Interface

- **Event**: SessionStart
- **Input**: `session_id`, `source` and `transcript_path` from stdin, read once
- **Env vars**: `CLAUDE_CODE_REMOTE`, `CLAUDE_PROJECT_DIR`; for the compaction text also
  `MINSKY_STATE_DIR`, `CLAUDE_CONFIG_DIR` and `MINSKY_HOOK_OVERRIDE` (the name
  `compaction-note-context`, or `all`, switches the text off); on a cloud machine also
  `TS_AUTHKEY` and `MINSKY_CLOUD_COCKPIT_URL`
- **Output**: `hookSpecificOutput.additionalContext` after a compaction and on a cloud machine,
  joined into one object; otherwise none
- **Exit code**: 0

### Behavior

1. Records the `<harness pid> -> conversation id` mapping, on every `source`
2. If `source` is `compact`: hands the chat its goal, limits and the person's own words
   (`compaction-note-context.ts`, page `docs/architecture/hooks/compaction-note-context.md`).
   For every other `source` the module is not loaded
3. Guard: goes on with step 8 if `CLAUDE_CODE_REMOTE` is not `"true"` (local sessions skip 4 to 7)
4. If `node_modules/` or `node_modules/winston/` is missing, runs `bun install`
5. If `gitleaks` is not in PATH, downloads v8.21.2 linux_x64 binary from GitHub releases to `/usr/local/bin/gitleaks`
6. Joins the private Tailnet and asks Minsky for an answer
   (`scripts/cloud-workspace/claude-tailnet.ts`, page `docs/claude-cloud-environment.md`)
7. Tells the worker the result of step 6 and every failed install of steps 4 and 5, after the text of
   step 2 and in the room that it leaves of Claude Code's 10,000 characters
8. Writes the text, if there is one, and ends the program explicitly with exit code 0. It does not
   wait for a database lookup that step 2 gave up. The Tailnet daemon of step 6 goes on

### Edge cases

- Hardcodes gitleaks version `8.21.2` and architecture `linux_x64`
- Assumes `/usr/local/bin/` is writable (container environment)
- Stdin that cannot be read: nothing is recorded and no text is handed over; steps 3 to 8 still run
- The limits of steps 4 to 6 together stay below the 600 seconds that Claude Code gives the hook
- Steps 4 to 7 break off with an error: the worker gets one fixed line about it, after the text of
  step 2
- A failure while the compaction text is put together: the chat gets no text, and the log of
  compactions gets a line with the reason

---

## `typecheck-on-edit.ts`

### Interface

- **Event**: PostToolUse (Write, Edit, session_write_file, session_edit_file, session_search_replace)
- **Input (stdin JSON)**: `tool_input.file_path`, `tool_input.path`, `tool_result.filePath`, and — for a Codex `apply_patch` — the patch text in `tool_input.command` (also `input` / `patch`, as a string or argv array); plus `cwd`, `session_id`, `agent_id`
- **Output (stdout JSON)**: `hookSpecificOutput` with `additionalContext` on type errors
- **Exit code**: Always 0 (informational only, never blocks)
- **Timeout**: 30s

### Behavior

1. Reads stdin JSON via `readInput`; unparseable input, or valid JSON that is not an object (`null`, a number, an array), exits 0 silently
2. Collects every edited path (`edited-file-paths.ts`): the direct path from `tool_input.file_path` → `tool_input.path` → `tool_result.filePath`, plus every file header of a Codex patch (`*** Add File:` / `Delete File:` / `Update File:` / `Move to:`, at column 0, only after a `*** Begin Patch` line). Relative paths resolve against `cwd`. De-duplicated
3. Keeps only `.ts` / `.tsx` paths; with none left, exits silently before any spawn
4. **Per-file root detection** (`typecheckProjects` and `projectRootFor`). Resolve a managed path through `mapWorkspacePath` first. Only a verified logical or mounted checkout identifies a compiler root. Under the configured workspace directory, group files by workspace. Inside the project directory (`CLAUDE_PROJECT_DIR`, else the payload `cwd`), group them at that root even under a nested TypeScript configuration. Elsewhere use the nearest ancestor with `tsconfig.json`, falling back to the project directory.
5. **State tracking**. Append each root once to `/tmp/claude-typecheck-roots-${session_id}-${agent_id}.txt` (or `-main.txt` if no agent ID). When ownership cannot be verified, report the skipped edit and record the file as a tagged, JSON-encoded pending edit. Never use that file as a compiler root.
6. Runs the pinned `<root>/node_modules/.bin/tsgo --noEmit` once per root; a missing binary skips that root's check and says so in the output. The run goes through `typecheck-proof.ts` without waiting for other processes: a pass is stored as a proof, so the Stop after the last edit of a turn does not check the same tree again (mt#6165)
7. On tsgo failure, filters that root's errors into two categories:
   - **File errors**: lines starting with `${relative_path}(` for each edited file in the root
   - **Cascade errors**: remaining errors in other files
8. Outputs one `additionalContext` joining each root's message. The file-error preview is a 10-line budget split across the edited files that have errors (at least 2 lines each), with `(+ N more in <file>)` for any file's overflow, so every affected file is named

### Output format (on errors in edited file)

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PostToolUse",
    "additionalContext": "TypeScript errors in edited file:\n<errors>\n(+ N cascade error(s) in other files)"
  }
}
```

### Output format (cascade-only errors)

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PostToolUse",
    "additionalContext": "TypeScript: N error(s) in other files (cascade from ongoing edits, checked at turn end)"
  }
}
```

### Shared state written

- Appends to: `/tmp/claude-typecheck-roots-${session_id}-${agent_id|main}.txt`

---

## `typecheck-on-stop.ts`

Handles both **Stop** and **SubagentStop** events. Determines which state file to read based on `agent_id` from the input JSON.

### Interface

- **Event**: Stop, SubagentStop
- **Input (stdin JSON)**: `session_id`, `agent_id`, `hook_event_name`, `cwd`, `stop_hook_active`
- **Output (stdout JSON)**: a block (`decision: "block"` + `reason`) or, at the repeat bound, an unresolved end (`continue: false` + `stopReason` + `systemMessage`)
- **Output (stderr, block only)**: the same `reason` text. On exit 2 the harness reads stderr, not stdout: Claude Code feeds it to the model, and Codex records exit 2 with empty stderr as a **failed** hook and ends the turn without blocking (mt#5431, observed live on Codex 0.177.4)
- **Exit code**: 0 (pass, or unresolved end) or 2 (block — forces the agent to continue; requires the stderr reason above)
- **Timeout**: 60s

### Behavior

1. Reads stdin JSON, determines state file path from `session_id` and `agent_id`
2. Reads distinct project roots and checks pending edits again. A verified release retires records for either workspace path. The owner receipt must match the workspace and say `released`. The logical link, mountpoint and backing clone must all be absent. Any other pending edit that cannot be mapped blocks Stop and stays recorded. After the path is verified, Stop checks the recovered root alongside the other roots. Missing configuration or a missing compiler there also blocks Stop. The usual repeat bound applies.
3. Adds roots retained in `<stateFile>.fallback` (failing fallback roots and timed-out roots from an earlier Stop), and — only when no edit-tracked roots exist — the current `cwd` then `CLAUDE_PROJECT_DIR` fallback
4. Verifies ownership of every tracked, retained or fallback root before checking it. A verified release drops the root. Any other unverified managed path blocks Stop. Ordinary roots without a directory, `tsconfig.json` or a pinned compiler are skipped. For each checkable root, Stop runs `typecheck-proof.ts` and collects the result.
   - A **fingerprint** of everything that decides the result is taken (commit, content of changed and new sources/JSON/lockfiles, package list of each `node_modules`, source files in ignored directories that the root tsconfig's `include` can reach, the checker's path, stat and version). If `<state dir>/typecheck-proofs/<root key>.json` holds the same fingerprint, the root passes **without starting the checker**
   - Otherwise one process takes `<root key>.lock` and checks; others poll for its proof until their wait limit (at most 20s, less when several roots remain), then take the lock or check for themselves. A holder whose pid is gone, or whose lock is past the time the holder itself wrote into it (its check limit plus 15s), is replaced. A caller without a fingerprint queues on the same lock and then checks
   - A proof is written only for a **pass** whose fingerprint, and the stat of every listed file, is the same before and after the check. A failure, a timeout, a damaged proof, no git, a slow git (3s per command) or an unwritable state folder all mean: check, as before, and store nothing
   - Every root of every run appends one line to `<state dir>/typecheck-runs.jsonl` with `outcome` `proof`, `proof-after-wait`, `checked-pass`, `checked-fail` or `checked-timeout`
   - A check runs the local `tsgo --noEmit` and collects `error TS<n>` lines, with or without a file position. A failure that printed no TS diagnostic is identified by its whole normalized output, so two different unclassified failures never look identical
   - `<stateFile>.fallback` is rewritten each Stop with the fallback-origin roots that still fail plus every root (any origin) whose check timed out — unverified is not clean. Roots now clean, or no longer checkable, are dropped. This file, never the edit-tracked roots file, carries them, because a non-empty edit-tracked file would suppress a later Stop's own `cwd` fallback
5. If any root failed, computes a signature (sha256 over the sorted roots and their normalized diagnostics) and reads `<stateFile>.repeat.json` (`{signature, count}`):
   - `count` increments only when the signature is unchanged AND `stop_hook_active` is not `false` (a fresh user turn resets it to 1)
   - `count < REPEAT_BOUND` (3): writes the repeat file, emits a block (the JSON on stdout and the same `reason` text on stderr), fire-logs `deny`, exits 2. From the second check on, the reason says "Unchanged error set — check k of 3"
   - `count >= REPEAT_BOUND`: deletes the repeat file (keeps the roots file), emits the unresolved end, fire-logs `warn`, exits 0
6. If no root failed: deletes the roots file and the repeat file (timed-out roots were already carried into `<stateFile>.fallback`), fire-logs `allow`, exits 0

### Output format

Block — stdout:

```json
{ "decision": "block", "reason": "TypeScript errors must be fixed before completing: ..." }
```

Block — stderr: the `reason` string above, verbatim and unwrapped. This is the channel that actually blocks: on exit 2 both Claude Code and Codex read stderr, and Codex ignores stdout entirely (mt#5431).

Unresolved end (mt#5424):

```json
{
  "continue": false,
  "stopReason": "UNRESOLVED: N TypeScript error(s) remain in <roots> after 3 identical checks with no change. ... <first 5 errors>",
  "systemMessage": "UNRESOLVED: ... <first 5 errors>"
}
```

### Why the bound

Exit 2 is a **blocking error** — the agent is forced to continue. When the agent cannot or will not change the error set (e.g. the error is in a file it was told not to edit), repeated blocks only burn turns, and Claude Code's own consecutive-continuation cap eventually overrides the block silently. The bound replaces that silent override with a loud, explicit UNRESOLVED end. It is never reported as a pass: the roots file is kept, so the next turn's Stop re-checks the same roots.

---

## `require-review-before-merge.ts`

### Interface

- **Event**: PreToolUse (mcp**minsky**session_pr_merge)
- **Input (stdin JSON)**: `tool_input.task`, `cwd`, and `tool_input.sessionId` (workspace ID)
- **Output (stdout JSON)**: `permissionDecision: "deny"` with reason, or nothing (allow)
- **Exit code**: Always 0
- **Timeout**: 15s

### Behavior

1. All five merge guards prefer an explicit task, then a canonical task branch in
   `cwd`, then the branch of the workspace named by a safe `sessionId`. Canonical
   branches use `task/mt-<digits>` or `task/mt#<digits>`. If resolution fails, the
   guards warn that the PR was not evaluated. A readable but unrecognized branch
   gets a different warning from an unavailable workspace.
2. For a named workspace on `codex/mt-<digits>` with an optional hyphen-separated
   alphanumeric slug, use that exact PR head even from main. For explicit tasks
   and canonical branches the review guard constructs `task/${task.replace("#", "-")}`.
3. Looks up PR number and head SHA via `gh pr list --json number,headRefOid`
4. Exits silently if no PR found
5. Fetches reviews via `gh api repos/.../pulls/<pr>/reviews`
6. **Review presence:** deny if 0 reviews
7. **Spec verification:** deny if no review body matches `/spec[- ]verification/i`
8. **Documentation impact:** deny if no review body matches `/documentation[- ]impact/i`
9. **Review freshness:** of the reviews containing spec verification, the most recent one's `commit_id` must equal the PR HEAD sha; otherwise deny as stale (covers an older commit). Skipped only when the PR-list query did not return a head sha.
10. **CI check_runs presence (mt#1309 webhook-miss regression detection — presence floor):** fetch `gh api repos/.../commits/<headSha>/check-runs?per_page=1` (10s timeout). The `?per_page=1` query keeps the response tiny — the gate only reads `total_count`, which is the canonical pagination-safe field on GitHub's Checks API. The response is run through `parseCheckRunsResponse`, which returns either `{ok:true, count}` or `{ok:false, error}`. `evaluateCheckRunsPresence` then:

    - **deny with API-failure reason** if `{ok:false}` (timeout via `timedOut:true`, non-zero exit, empty body, non-JSON, missing fields, etc.). The reason is distinct from the webhook-miss text — it instructs the operator to investigate the gh api error before retrying. Timeouts get a distinct "gh api timed out" prefix.
    - **deny with a CAUSE-SPECIFIC reason** if `{ok:true, count:0}` (mt#2312). Zero check_runs has two causes whose recoveries are OPPOSITE, so the gate reads the PR's own merge state before naming one. `getMergeState` is passed as a THUNK, so the extra single-PR read is taken only here — on a path that is already denying — and an ordinary merge pays nothing for it. `readMergeState` re-reads ONCE when `mergeable` is `null`, because the first GET is what starts GitHub's mergeability job. `classifyZeroCheckRuns` then picks the message:

      - `mergeable === false` → **unmergeable-branch**: GitHub cannot build `refs/pull/N/merge` for a conflicted PR, so no `pull_request` workflow ever dispatched. Prescribes `session_update` + conflict resolution, and explicitly warns OFF the empty commit (it cannot wake a webhook that was never missed, and it re-heads the branch, invalidating any existing reviewer APPROVE).
      - `mergeable === true` → **webhook-miss**, the pre-mt#2312 message unchanged: names mt#1309 / PR #763 lineage and the empty-commit recovery documented in `/merge-coordination` step 7a.
      - unresolved (`mergeable === null` after the re-read, or the read failed) → **inconclusive**: lists BOTH causes and their opposite recoveries rather than asserting either.

      **`mergeable` is the whole discriminator; `mergeable_state` is reported for triage but never decides.** Only a conflict prevents the merge ref forming. `behind` has `mergeable: true` and dispatches CI normally — measured 2026-08-17, a PR 13 commits behind main dispatched its full 20-check set — so grouping it with `dirty` (as this task's own spec and memories mem#321/mem#537 originally did) would send an agent to `session_update` for a webhook miss. `blocked` is the trap in the other direction: with required checks configured, a genuine webhook miss presents as `blocked` precisely BECAUSE the required checks are missing. Matches `session_pr_checks` (mt#4182, `eabb96d2b`), which branches on the same field for the same reason.

    - **allow** if `{ok:true, count>0}`. Status of the runs is intentionally NOT checked here — this gate is the "presence-only, status-agnostic" floor. The mt#1938 gate below adds status enforcement on top.

11. **Bundle-boot smoke check (mt#1787):** fetches `gh api .../commits/<headSha>/check-runs?check_name=bundle-boot-smoke` and runs the response through `parseBundleBootSmokeResponse` + `evaluateBundleBootSmokePresence`. Denies on API failure, missing check_run, in-progress/queued, or any non-success conclusion. Latest-wins recency: a later re-run failure overrides an earlier success. Override env: `MINSKY_SKIP_BUNDLE_SMOKE` (audit-logged).

12. **Required-checks status enforcement (mt#1938 — generalized CI-status enforcement).** This gate closes the agent-driven-merge leg of the main-red coverage holes (originating incident: PR #1163 / mt#1927, 2026-05-19). Operates in two API calls:
    - `gh api repos/edobry/minsky/branches/main/protection` → `parseBranchProtectionResponse` extracts the `required_status_checks.contexts[]` list and `enforce_admins.enabled` flag.
    - `gh api repos/.../commits/<headSha>/check-runs?per_page=100` → `parseAllCheckRunsResponse` extracts every run on the SHA into a flat list.
      `evaluateRequiredChecksStatus` then, for each required check name:
    - Filters runs by name using the same matcher as bundle-boot-smoke (exact OR workflow-prefixed `<workflow> / <jobName>`).
    - Picks the latest run via `pickLatestRunByName` (sorted by completedAt then startedAt, descending — same latest-wins semantics as mt#1787).
    - **Denies** if no matching run exists (the check that was supposed to fire didn't — webhook miss, workflow disabled, or PR predates the contexts list); the denial reason names the `session_commit { noFiles: true, noStage: true }` webhook-wake recovery.
    - **Denies** if the latest run's `status !== "completed"` (queued / in_progress — wait for completion).
    - **Denies** if the latest run's `conclusion !== "success"` (the originating-incident class). The denial reason includes the run's `htmlUrl` for triage.
    - **Allows** when every required check's latest run concluded success.
      If branch protection returns 0 required checks, the gate passes silently — no contract to enforce; the mt#1309 presence floor still applies. `enforceAdmins` is parsed but not acted on here (it's a GitHub-side enforcement field; this gate operates at the Claude Code tool layer). Override env: `MINSKY_SKIP_REQUIRED_CHECKS` (audit-logged).

The check is skipped entirely when `headSha` is unavailable (the `gh pr list` lookup at step 3 returned no row). This is a soft skip — the hook continues to allow the merge based on the prior review/spec/doc/freshness gates that already passed.

### Layered enforcement model (mt#1938)

This hook is one layer of a three-layer enforcement stack — it covers only the Claude Code tool-invocation surface. The other two layers cover paths outside Claude Code's view by construction:

| Layer | Surface covered                                                                           | Mechanism                                                                    |
| ----- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 1     | Claude Code tool invocations (`mcp__minsky__session_pr_merge`, agent `gh api PUT /merge`) | This hook (`require-review-before-merge.ts`)                                 |
| 2     | Operator-terminal commands, GitHub web UI                                                 | GitHub branch protection (`required_status_checks` + `enforce_admins: true`) |
| 3     | Universal post-merge backstop                                                             | `.github/workflows/main-watch.yml` — one open P0 issue per failing workflow  |

Claude Code hooks cannot see operator-terminal shell invocations of `gh api PUT /merge`. The operator-API path that produced the originating incident (PR #1163) is structurally outside this hook's reach; layer 2 (branch protection with `enforce_admins: true`) is the load-bearing fix for that path. Layer 3 catches anything that gets past layers 1 and 2.

### Ordering

The gates run in this fixed order: review presence → spec verification → documentation impact → review freshness → CI check_runs presence → bundle-boot smoke → required-checks status. The most-specific user-actionable failure surfaces first; CI-related gates run last because they query external APIs and represent less-likely-to-recur failure modes. The required-checks status gate (mt#1938) runs after bundle-boot-smoke (mt#1787) because bundle-boot is a stricter, more specific check; if both would fail, the bundle-boot reason is more actionable for the dev-vs-deployed-divergence class.

### Dependencies

- `gh` CLI (GitHub CLI) — must be authenticated
- Hardcodes repo: `edobry/minsky`

### Testable surfaces

The hook body is wrapped in `if (import.meta.main)` so the pure helpers
(`parseCheckRunsResponse`, `evaluateCheckRunsPresence`) can be unit-tested via
import without triggering the stdin-blocking entry point. See
`.claude/hooks/require-review-before-merge.test.ts`.

---

## `post-merge-pull.ts`

### Interface

- **Event**: PostToolUse (session_pr_merge, merge_pull_request)
- **Input**: None used from stdin
- **Env vars**: `CLAUDE_PROJECT_DIR`
- **Output (stdout)**: Nothing, unless the checkout could not be updated or there is something else
  to say about it. Then one JSON object (`systemMessage` + `additionalContext`), which reaches the
  agent and the user. It says nothing about changed server code: the MCP server restarts itself.
  For a stdio server, `mcp-daemon-staleness-detector` also tells the agent. That detector skips an
  HTTP server, whose clients reconnect by themselves
- **Output (stderr)**: None, except the shared exec helper's warning if git cannot be started
- **Exit code**: Always 0, the documented one for JSON output; a failed pull is reported in the JSON
- **Timeout**: 20s; the hook stops its own pull at 17s and any other git command at 19s, so that it
  can report

### Behavior

Uncommitted edits stay in the working tree throughout. The hook creates no stash entries and never
applies, pops or drops one.

If another git process holds a lock, any git command here waits and tries again, with pauses of 0.1s
to 2s and no new attempt after 14s. The pull also tries again if another fetch moved the ref under
it. If another fetch wrote `FETCH_HEAD` while the pull was using it (git then says "Cannot
fast-forward to multiple branches" or "not something we can merge in"), it tries again within the
same limits with `git fetch --no-write-fetch-head origin main` and `git merge --ff-only` of
`origin/main`, which do not use that file. No other failure is retried.

1. Names any `post-merge-pull: auto-stash` entry less than a day old, left by the version of this
   hook that stashed
2. Records HEAD before pull: `git rev-parse HEAD`
3. Pulls: `git pull --ff-only origin main`, which goes around edits to files the update leaves alone
4. If git refuses because the same files changed: merges the edits onto the new main as a tree
   object, moves the files straight to it, advances the branch, then runs the post-merge git hook.
   If they conflict, or a file changes meanwhile, leaves everything as it was and says so. If the
   last step, unstaging the edits, fails, says that they are safe but staged, and how to unstage
5. If the branch was locked, git has moved the files but not the branch. Finishes with
   `git merge --ff-only <that commit>` once the lock is gone
6. If the pull failed in any other way, or step 5 did: says that the checkout is behind, why, and
   which command updates it. For a lock it names the lock file and says not to delete it. If files
   of the update may already be in the checkout, it says so and names the command that finishes
   that update first. It leaves them there, because taking them back could take a local edit with
   them. If the checkout has the update although the pull
   failed, says that instead, and that the post-merge git hook may be unfinished. For a git command
   that `block-git-gh-cli` refuses, it says what agents do instead: use a tool, or tell the user

---

## `transcript-ingest-on-session-end.ts`

### Interface

- **Event**: SessionEnd
- **Input (stdin JSON)**: `session_id`, `cwd`, `hook_event_name`
- **Env vars**: `MINSKY_SKIP_TRANSCRIPT_INGEST_HOOK` (skip the hook),
  `MINSKY_TRANSCRIPT_INGEST_HOOK_EMBED` (opt in to the embedding step),
  `MINSKY_STATE_DIR` (log-dir override)
- **Output**: None as `HookOutput` (side effects only; the override path emits a
  non-JSON audit line to stdout)
- **Exit code**: Always 0 (SessionEnd is a no-decision-control event; the hook must
  never block session teardown)
- **Timeout**: 45s

### Behavior

1. If `MINSKY_SKIP_TRANSCRIPT_INGEST_HOOK` is truthy (`1`/`true`/`yes`), emits a
   non-JSON audit line to stdout and exits 0.
2. Reads stdin JSON; on parse failure, no-op exit 0.
3. If `session_id` is absent, writes a `{skipped: true, reason: "no-session-id"}`
   record to the log and returns.
4. Runs `minsky transcripts ingest --session=<id> --harness=claude_code`
   synchronously (20s budget). The ingest is HWM-gated and incremental, so it is a
   cheap no-op for an already-ingested session. FTS search (`transcripts_search-text`)
   works immediately after a successful ingest; no external API is needed.
5. If ingest succeeded AND `MINSKY_TRANSCRIPT_INGEST_HOOK_EMBED` is truthy, runs
   `minsky transcripts index-embeddings --session=<id>` (20s budget) — best-effort;
   failures are logged, not fatal. Default OFF; the default semantic-embed backfill
   home is mt#2234's cadence sweep.
6. Appends one JSON record per run to `<state-dir>/transcript-ingest-hook-log.jsonl`.

### Observable log record

`<state-dir>` is `$MINSKY_STATE_DIR` or `~/.local/state/minsky`. Each line is one
JSON object (append-only JSONL):

```json
{
  "timestamp": "...",
  "event": "session_end",
  "sessionId": "...",
  "ingest": { "exitCode": 0, "timedOut": false }
}
```

On failure the `ingest` (and `embeddings`, when the embed step is enabled) sub-object
carries the non-zero `exitCode`, `timedOut`, and a truncated `stderr`. The returned
`IngestOutcome` mirrors these signals (`ingestExitCode`, `ingestTimedOut`,
`embeddingsExitCode`, `embeddingsTimedOut`) so a timeout is distinguishable from a
generic failure.

### Reliability boundary

- **Covers** sessions that end normally (the SessionEnd event fires).
- **Does NOT cover** SIGKILL / crash-terminated sessions (the event never fires), nor
  default semantic-embed backfill — both are backstopped by the MCP boot sweep
  (mt#2051) and the cadence sweep (mt#2234).

### Testable surfaces

The core `runTranscriptIngestOnSessionEnd(input, deps)` is pure over injected deps and
unit-tested in `transcript-ingest-on-session-end.test.ts`. The end-to-end CLI→Postgres
path is live-verified by `scripts/smoke-transcript-ingest-hook.ts`.

---

## Behavioral Contract

1. **Exit codes**: edit hook always 0; stop hooks 0 or 2; review hook always 0; merge hook always 0
2. **JSON output schema**: each hook must emit exactly the schema its event uses — Claude Code parses it. Hooks emitting `hookSpecificOutput` must match that structure exactly; `typecheck-on-stop` uses the Stop schema instead (top-level `decision`/`reason` to block, `continue`/`stopReason`/`systemMessage` for the unresolved end). A Stop hook that blocks with exit 2 MUST also write its reason to stderr — on exit 2 the harness reads stderr, and Codex treats an empty stderr as a failed hook that does not block (mt#5431)
3. **State file paths**: `/tmp/claude-typecheck-roots-${session_id}-${agent_id|main}.txt` — edit writes; stop reads it, deletes it on a clean check, and keeps it on a block or an unresolved end. Failing `cwd`-fallback roots and timed-out roots are retained separately in `<roots-file>.fallback` and re-checked alongside the current fallback. Repeat state lives beside it in `<roots-file>.repeat.json`: written on a block, cleared on a clean check and on an unresolved end
4. **Workspace root detection** uses the directory from `getSessionsDir()`. `mapWorkspacePath` verifies a managed checkout and maps both names to its logical path. `workspaceAt` matches that path on a directory boundary.
5. **tsgo**: `--noEmit` for both edit and stop; edit checks each edited root once (fast feedback), stop checks all tracked roots (correctness gate)
6. **Error filtering**: edit hook separates file-local vs cascade errors; stop hook aggregates all
7. **Review gate**: five gates in fixed order — review presence → spec verification → documentation impact → review freshness (covers HEAD) → CI check_runs presence (mt#1309). API/parse failures on the CI gate produce a distinct deny reason from the webhook-miss case.
8. **Post-merge pull**: ff-only, never takes local edits out of the working tree, waits for a held lock, tries again if another fetch wrote FETCH_HEAD, reports a failed update or edits left staged

## Deferred follow-ups

- **mt#2320 cockpit session registration** — the spec-noted SessionStart extension
  (register each new Claude Code session with the cockpit daemon active-session
  registry) was assessed during the mt#2304 redo and deferred: it needs a new
  cockpit endpoint, not a trivial hook edit. Author it in `.minsky/hooks/session-start.ts`
  (the canonical source) when picked up; the watcher works without it (FS discovery).
- **hook-files.mdc repointing** — the rule-doc refresh (authoring location
  `.minsky/hooks/`, compiled-output framing) is the separate follow-up named in the
  mt#2304 spec §Scope; do not hand-edit the compiled `.claude/hooks/` outputs.
- **mt#2653 hook hygiene fixes** — the four content-level defects flagged by PR #1812 R1
  (check-prompt-watermark import.meta.main guard; post-merge-pull stale-lock every→some;
  validate-task-spec PostToolUse-cannot-block tier decision; loop-preflight readHostCap
  events filter). All four verified PRE-EXISTING on main and moved verbatim here — this
  migration is byte-equivalent by design (acceptance criterion); content fixes land in the
  .minsky/hooks sources via mt#2653 after this merges.
