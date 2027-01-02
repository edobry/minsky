# Parallel-Work Guard

> Full narration, cross-references, and worked examples for this hook/guard, which the compiled
> rule corpus (`.minsky/rules/hook-files.mdc`) carries only as a terse index entry. This file is
> the durable detail.

A PreToolUse hook on `mcp__minsky__session_start` — and on
`mcp__minsky__tasks_dispatch` when it carries an existing-task `taskId` — blocks sessions whose
in-scope files overlap an open PR or a commit merged to main in the last 24 hours. This is the
Tier-3 structural ceiling for the parallel-work ladder; the Tier-2 floor lives in
`/plan-task` gate criterion (g) and `/implement-task` §0a.

**Hook file:** `.claude/hooks/parallel-work-guard.ts`

**`tasks_dispatch` coverage.**
`tasks_dispatch`'s existing-task mode (a `taskId` param, not `title`) walks the task's status to
READY and calls `SessionService.start()` IN-PROCESS — the same session-bind action
`session_start` performs as a top-level tool call. A PreToolUse matcher covering only
`mcp__minsky__session_start` would let a one-call dispatch of an existing task bind a session
without the open-PR check ever running, silently weakening the guard for the collapsed dispatch
path. The guard therefore mirrors the bind/advance spec-read guard's `DISPATCH_TOOL` approach
(`check-task-spec-read.ts`): `resolveSessionStartLikeTaskId`
resolves a `taskId` for `session_start` (its `task`/`taskId` field) OR for `tasks_dispatch`
existing-task mode (its `taskId` field), and "" for anything else — including `tasks_dispatch`
new-task mode (`title`, no `taskId`), which creates a fresh task in-call with nothing
pre-existing to collide with, so it is intentionally NOT covered by this sweep — but it IS
covered by the duplicate-child matcher (see below): new-task mode creates the
subtask in-process, so no top-level `tasks_create` call ever fires, and the matcher runs on
the dispatch call itself when `parentTaskId` is present. The denial
message names the actual action (`session_start` vs `one-call-dispatching`) via
`formatBlockMessage`'s `actionLabel` parameter.

**Checks run:**

1. Open-PR sweep (**BLOCKING**) — any open PR whose changed files overlap the task's `## Scope` → `In scope` list. This is the genuine merge-conflict signal (an _unmerged_ concurrent branch).
2. Recently-merged sweep (**ADVISORY**) — commits on the repo's **default branch** (auto-detected via `git symbolic-ref` / `git remote show origin` / probes for `origin/main` and `origin/master`; only when all probes fail does the sweep skip with a warning) in the last 24 hours touching in-scope paths. `session_start` clones the remote fresh every time, so the new session branch already includes these commits — they **cannot** produce a merge conflict. Surfaced as a **non-blocking warning** ("review recent changes to avoid duplicate work"), not a block. Editing a file you just merged therefore does not deny `session_start`; stale-base hazards are covered separately by `check-branch-fresh.ts`.

**Structural-config exemption:** Files in `STRUCTURED_CONFIG_ALLOWLIST`
(currently `.claude/settings.json` and `.claude/settings.local.json`) are exempted
from collision detection when the change is **append-only into JSON arrays** — i.e.,
two PRs each adding a new entry to a hooks array structurally cannot conflict on
intent; only on textual git-merge resolution (which 3-way merge handles
automatically). The check is **fail-closed**: any fetch failure, parse error, or
non-append-only diff (re-ordering, modification, key changes) preserves the
collision. Each exempted file emits an audit warning so operators can see what
was filtered. The override below is therefore rarely needed for the pure-hook-PR
case but remains the escape valve for non-append-only changes and for files
outside the allowlist.

**On hit:** an **open-PR** overlap blocks `session_start` with a structured message listing the
colliding PR, overlapping files, and four recommended actions (wait / coordinate / reframe /
override). A **recently-merged** overlap does NOT block — it emits a non-blocking advisory warning
naming the commit and overlapping files.

**Override mechanism (three channels):** the sweep resolves its override via
`resolveOpenPrSweepOverride` (a thin wrapper over the shared `resolveGuardChannelOverride`
core both this sweep and the duplicate-child matcher use), which checks, in order:

1. **Legacy env var** — `MINSKY_FORCE_PARALLEL=1`, set before the harness launches
   (launch-time-only; a value set mid-session via Bash never reaches the hook subprocess):

   ```bash
   MINSKY_FORCE_PARALLEL=1 minsky session start --task mt#<id>
   ```

2. **Unified env var** — `MINSKY_HOOK_OVERRIDE=parallel-work-open-pr` (same launch-time
   constraint; recognized via `checkOverride()`).
3. **Mid-session grant** — TTL-bound, reason-mandatory, reachable from
   inside the running session, scoped to the task id being started/dispatched:

   ```bash
   bun scripts/grant-guard-override.ts --guard parallel-work-open-pr \
     --scope mt#<id> --reason "<why the overlap is non-conflicting>"
   ```

Any active override is **logged to stderr** — the legacy env path keeps its
original audit-line shape (`OVERRIDE active (MINSKY_FORCE_PARALLEL=1) — task=<id> ts=<iso>`);
the unified-env and grant paths log `OVERRIDE active — task=<id> source=<env|grant>` with the
grant's reason verbatim when present. The line is hook log output: it does not reach
the agent, and it is **not** written to a durable audit file — once that log is gone, so is the record
(the grant FILE itself persists as the durable record for grant-sourced overrides). Use only
when parallel work has been explicitly acknowledged — the grant's mandatory `--reason` is
where the agent's overlap analysis (e.g. region-disjointness verified against the PR diff)
belongs. The override is rarely needed for routine hook PRs (settings.json append-only diffs
no longer collide); it remains in scope for non-append-only changes,
non-allowlisted files, and coordination-class agent overrides (the case this
channel exists for).

**When the hook warns but permits:** If the spec lacks a parseable `## Scope` → `**In scope:**`
section, the hook emits a warning to stderr and allows the session_start to proceed.

### Duplicate-child matcher

The same hook ALSO fires on `mcp__minsky__tasks_create` when the `parent` argument is set —
the upstream-of-session*start variant of the same guard — and on
`mcp__minsky__tasks_dispatch` in **new-task mode** (`title` + `parentTaskId`, no `taskId`),
which creates the subtask in-process without any `tasks_create` call. The session_start sweep and the
`/plan-task` gate (g) both run at the \_planning* boundary; when an umbrella is decomposed,
minutes-to-hours can pass between the gate read and the actual `tasks_create` calls, during
which a concurrent agent's children can land. This matcher fires at the _mutating action_,
so it catches the concurrent-decomposition case regardless of that time gap.

**How it works:**

1. On a `tasks_create` with `parent` set (or a new-task-mode `tasks_dispatch` with
   `parentTaskId` — `resolveDuplicateGuardParent` reads whichever is present), enumerate the
   parent's children via a
   **hybrid** strategy that avoids a per-child N+1 (each `minsky tasks get` costs
   ~2s of CLI startup): `minsky tasks children <parent>` for the IDs, then ONE
   bulk `minsky tasks list --json` call to resolve every **active** child
   (TODO/PLANNING/READY/IN-PROGRESS/IN-REVIEW/BLOCKED). Only **terminal-state**
   children (DONE/CLOSED — excluded from the default list) fall back to
   a per-child `minsky tasks get <id> --json`. So the common case is 2 calls
   regardless of child count. The fetch is still latency-bounded so it can't blow
   the 30s PreToolUse host cap: a `TASKS_CHILDREN_FETCH_CAP = 25` hard cap, a
   `DUP_GUARD_CLI_TIMEOUT_MS = 4000` per-call timeout (must clear the ~2s CLI
   cold-start), AND a
   `DUP_GUARD_OVERALL_BUDGET_MS = 20000` wall-clock budget that hard-breaks the
   per-child fallback early (visible warning + partial-set check —
   fail-open-on-budget). Enumeration covers **all** existing children regardless
   of status — a concurrent decomposition's children are typically still
   TODO/IN-PROGRESS at file-time, so skipping any status class at enumeration
   time would lose signal. The **decision** then buckets the enumerated children
   by status: ACTIVE siblings (TODO / PLANNING / READY / IN-PROGRESS /
   IN-REVIEW / BLOCKED) are BLOCK candidates (step 3); TERMINAL siblings
   (DONE / CLOSED) are WARN candidates only (step 4).
2. Tokenize the new title and each child title into lowercase 4+-char non-stopword tokens
   (domain nouns are deliberately NOT stopworded — they are the duplicate signal). Tokens
   that appear in the **parent's own title** are discounted from the count: an
   epic's children legitimately share the epic's vocabulary, so parent-title tokens carry no
   sibling-duplicate signal. The parent title is fetched lazily (one budget-bounded
   `minsky tasks get <parent> --json`, via `fetchTaskTitle`) only when an undiscounted
   candidate match exists — the common permit path pays no extra CLI call; a failed fetch
   means no discount (conservative).
3. With at least two counted words in common, an active sibling normally blocks filing.
   When exactly two words overlap and account for at most a third of **each** title's
   distinct non-parent words, show an advisory naming the sibling and shared words.
   This requires a known parent title. A blocking match always wins over an advisory,
   including ties. The grant audit still reports the undiscounted match.

   The two incidents shared two words out of six and seven, and two out of six and
   nine. One third covers both while leaving shorter titles and matches of three or
   more words alone. The matcher uses the same rule for create and new-task dispatch.
   On eight separately labeled examples, false blocks fell from four of four distinct
   pairs to two of four. One of four duplicates escaped both versions. A short title
   differing by one verb can still block, and a paraphrase that changes plurals can
   still slip through. These examples measure the boundary, not a population rate.

4. When no active sibling blocks, include a warning for a matching **TERMINAL**
   sibling (DONE/CLOSED) even if there is also a sparse active match.
   Show the terminal warning first so the caller sees work that may already have shipped.
   The warning points to the terminal sibling check in `/plan-task`.

**Calibration.** The following labels were assigned independently before tuning.
Each row compares a proposed title with an active TODO sibling under the named parent.
The baseline is the guard at `8b78ed889`. A warning allows filing.

| Parent                          | Sibling                                                                      | Proposal                                                         | Label     | Baseline | Revised |
| ------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------- | --------- | -------- | ------- |
| Improve account recovery        | Send reset emails                                                            | Translate reset emails                                           | Distinct  | Block    | Block   |
| Improve account recovery        | Send reset emails                                                            | Send reset emails                                                | Duplicate | Block    | Block   |
| Support recurring billing       | Preview invoice adjustments                                                  | Apply invoice adjustments                                        | Distinct  | Block    | Block   |
| Support recurring billing       | Preview invoice adjustments                                                  | Show invoice adjustment previews                                 | Duplicate | Permit   | Permit  |
| Make database recovery reliable | Measure how long point-in-time recovery takes on a production-sized snapshot | Document the permissions needed to start point-in-time recovery  | Distinct  | Block    | Warn    |
| Make database recovery reliable | Measure how long point-in-time recovery takes on a production-sized snapshot | Time point-in-time recovery using a production-sized snapshot    | Duplicate | Block    | Block   |
| Improve search relevance        | Record which search results people open after changing a filter              | Explain why search results disappear when people combine filters | Distinct  | Block    | Warn    |
| Improve search relevance        | Record which search results people open after changing a filter              | After a filter change, record which search results people open   | Duplicate | Block    | Block   |

The permissions and timing tasks share only “point” and “time” after discounting
the parent (two of eight and six words). The search explanation and click recording
tasks share only two of six words on each side. These are the two changed decisions.
The two short distinct pairs still block. The invoice paraphrase still shares only
“invoice” because “adjustment” and “adjustments” differ. This rule can also let a
true duplicate through with a warning if two long titles share only two words.

The existing incident fixtures in `parallel-work-guard-dedup.test.ts` gave the same
decisions before and after. The labels below describe the work regardless of status.

| Existing fixture                              | Label     | Baseline | Revised |
| --------------------------------------------- | --------- | -------- | ------- |
| Cockpit rail, DONE                            | Duplicate | Warn     | Warn    |
| Cockpit tabbed workspace, IN-PROGRESS         | Duplicate | Block    | Block   |
| Transcript ADR, DONE, archive client proposal | Distinct  | Permit   | Permit  |
| Transcript ADR, DONE, ingest rewrite          | Distinct  | Permit   | Permit  |
| Transcript ADR, DONE, backfill                | Distinct  | Warn     | Warn    |
| Active archive client and shorter restatement | Duplicate | Block    | Block   |
| Conversation lookup and terminology ADR       | Distinct  | Permit   | Permit  |

The two new incident replays are separate from both tables. Git capture versus
measurement shared “trace” and “changes”. CLI and MCP lookup versus Notion editing
shared “notion” and “page”. Both went from block to warn at the proportions above.
An exact active copy blocks in either order alongside either weak sibling.

**Matcher-tuning rationale.** Two false positives motivate the
status-aware matching and the parent-vocabulary discount: (a) a re-plan that filed three
genuinely-distinct children, all blocked against a DONE ADR sibling on the
epic's own nouns ("transcript"/"storage"/"archive"); (b) a filing under an epic blocked
against a TODO sibling on two generic shared tokens ("conversation"/"code"),
where "conversation" is the epic's own vocabulary. Both are regression-tested with
their real titles in `.minsky/hooks/parallel-work-guard-dedup.test.ts`; a true near-duplicate
of an ACTIVE sibling still blocks despite the discount.

**Fail-open posture:** a no-parent create is a no-op; an unreadable children list is
warn-and-permit; an individual unreadable/malformed child is skipped (not fatal); a
wall-clock-budget exhaustion checks the partial set with a visible warning; and any
unexpected exception is caught, logged to stderr, and fails OPEN (permit) — so the
guard can never silently block.

**Override mechanism:** Set `MINSKY_FORCE_DUPLICATE_OK=1` in your environment before the
`tasks_create` to bypass with an audit line on stderr naming the parent, title, and the
would-be duplicate match. The override env var is registered in `HOOK_ONLY_ENV_VARS`
(`packages/domain/src/configuration/sources/environment.ts`) per the
`custom/no-unregistered-minsky-env-var` rule.

**Mid-session-reachable override (ADR-028 D8):** the env var above is read from the
harness's launch-time process env — a value set via `Bash` mid-session never reaches this
hook's sibling subprocess, so an agent that hits a false-positive DURING a session cannot
self-serve `MINSKY_FORCE_DUPLICATE_OK=1`. Working around it by retitling the child is an
anti-pattern — see
`feedback_use_sanctioned_cli_override_for_mcp_scoped_guards_dont_retitle_to_dodge`. The
reachable alternative is a TTL-bound, reason-mandatory grant file:

```bash
bun scripts/grant-guard-override.ts --guard duplicate-child-matcher \
  --scope mt#NNNN --reason "distinct sibling, not a concurrent duplicate" [--ttl-minutes 30]
```

The guard consults this channel (via `.minsky/hooks/dispatcher.ts`'s `checkOverride()`, scoped
to the parent task id) whenever `MINSKY_FORCE_DUPLICATE_OK` isn't already set; a matching,
unexpired grant bypasses with the same audit-line shape, additionally naming
`source=grant reason="<the grant's reason>"`. See `.minsky/hooks/guard-grant-store.ts` for the
grant schema and `docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md` §D8 for the
design rationale (generalizes the merge-grant store from a single guard/scope pair to
any `(guardName, scope)` pair).

**No in-band `tool_input` override (decision record).** An in-band override field on the
`tasks_create` call itself (`duplicateOk: true`, or honoring the existing `force` param) on top
of the grant channel was considered and rejected: the grant channel is already
mid-session-reachable with reason/TTL/audit discipline an in-band flag would lack, the guard's
recorded block history at decision time was 4 blocks / 4 false positives / 0 true positives (so
precision belongs in the matcher, not in a softer override), and a new schema field would
propagate to MCP/CLI consumers. If a generalized in-band-override convention ships later, this
guard can adopt it then.

**Failure mode it guards against:** while decomposing an umbrella task, an agent files duplicates
of a concurrent agent's children (some already DONE or IN-PROGRESS) because the `/plan-task` gate
(g) enumeration read "no subtasks" long before the `tasks_create` calls ran. The Tier-2 floor
complement is `/plan-task` gate (g) parent-children enumeration.

### Standalone-duplicate probe

The duplicate-child matcher above needs a `parent`/`parentTaskId` to enumerate a sibling pool —
a **standalone** (non-subtask) `tasks_create` call has no such pool, and is structurally
outside every parent-gated parallel-work check. The gap is real: a standalone task can turn out
to be a full duplicate of two existing tasks, caught only by a manual `/plan-task` gate-(g) pass
days later, and two independent agents can file the SAME incident (a `gh api` 503 breaking
`session_pr_merge`'s check-runs query) four minutes apart under completely different titles
with zero cross-detection.

**How it works:**

1. On a `tasks_create` (or new-task-mode `tasks_dispatch`) call with **no** `parent`/
   `parentTaskId`, build a similarity-search query from `title + "\n\n" + spec` — the exact
   join `TaskSimilarityService.extractTaskContent` uses to build the embedding INDEX
   (`packages/domain/src/tasks/task-similarity-service.ts`), so the query embedding lands in
   the same representation space the corpus was indexed with. Falls back to title-only when no
   `spec` was supplied.
2. Run the tasks similarity search **in-process** (`standalone-dup-probe.ts`) rather than
   shelling out `minsky tasks search <query> --json --all --limit 10`, which would pay a full
   second CLI boot per probe against an 8s spawn-kill whose only failure signature is empty
   stdout. The probe mirrors the CLI path piece by piece: service assembly per
   `createTaskSimilarityService`, project scoping per `resolveTaskSimilarityProjectScope`
   (ADR-021), NO status filter (the CLI's `--all`) so the guard can apply the SAME
   `TERMINAL_TASK_STATUSES` discipline as the duplicate-child matcher itself, and {title, status}
   hydration per `enhanceSearchResults`. Failures are caught Error objects whose message lands in
   the GUARD DEGRADED stderr line and the guard-health event; the deadline
   (`STANDALONE_DUP_PROBE_TIMEOUT_MS`, 8s) is a Promise race, and a hanging-DB connect fails in
   ~2s via the postgres connect timeout (applied programmatically, operator env wins).
3. Exclude TERMINAL-status (DONE/CLOSED) hits, keep only results at or above
   `STANDALONE_DUP_MIN_SIMILARITY = 0.78875` (a cosine SIMILARITY — higher is closer), sort
   closest-first, cap at `STANDALONE_DUP_CANDIDATE_CAP = 5`.

   **The threshold is expressed in similarity units, derived from a distance calibration.**
   `tasks.search` returns a similarity (the distance→similarity conversion lives in
   `EmbeddingsSimilarityBackend`), so the threshold is `1 - 0.65²/2 = 0.78875`, derived in code
   from the original embedding-DISTANCE constant (`STANDALONE_DUP_MAX_DISTANCE = 0.65`) rather
   than re-measured. `s = 1 - d²/2` is exact for unit vectors and strictly decreasing, so it
   preserves the ordering and the partition: every distance in the calibration list below lands
   on the same side of the threshold it would under the distance form. The distance constant is
   kept as the provenance of the number.

   Comparing against the wrong unit would INVERT rather than error — a real duplicate at
   distance 0.478 (similarity 0.886) would be skipped and an unrelated task at 1.1
   (similarity 0.395) surfaced as a candidate. The guard is advisory, so the only symptom would
   be warnings naming the wrong tasks and silence on the real ones.

4. Any surviving candidates emit a **non-blocking WARN** naming each candidate's id, status,
   and similarity — this check NEVER blocks (base rates differ from the sibling case; the
   duplicate-child matcher's block/warn split doesn't apply here since there
   is no equivalent "concurrent decomposition in flight" signal for a standalone create).

**Calibration.** Live-probed against two evidence pairs plus 20 recent legitimately-distinct
standalone creations (in distance units):

- A full-duplicate standalone task (title+spec) → its original at distance 0.478.
- One incident filed twice by independent agents (title+spec, at-creation content) → the
  other filing at 0.579 and a third at 0.632 (both ACTIVE at replay time) — the hard case: the
  two titles use completely different vocabulary/framing for the same underlying incident, so a
  **title-only** query does NOT separate this pair from calibration noise (title-only distances
  for both entries land in the same 0.94-0.99 band as several legitimately-distinct
  false-positive-corpus entries); only the richer title+spec query — matching the actual
  embedding-index content — gives clean separation.
- 20-task false-positive corpus: 17/20 landed above the 0.65 threshold; the 3 that landed under
  it are genuinely topically-adjacent sibling work (a "flaky CI test" pair, a "reviewer-service
  reliability churn" pair, an "execution-evidence gate" pair) — not spurious noise, though this
  puts the empirical false-warn rate slightly above the "~1 in 20" target. Accepted given
  the check is advisory-only.

**Fail-open posture:** a missing `title` is a no-op; a `tasks.search` failure (non-zero
exit or unparseable JSON) is a loud "GUARD DEGRADED" skip (stderr) that also records to the
hook-health tracker (`recordGuardCheckSkip`); a response that reports
`degraded: true` (the search backend fell back to lexical matching) is treated the same as a
hard failure, since the threshold above is calibrated for embeddings distances only and would
misapply to a different scoring scale; any unexpected exception is caught, logged to stderr,
recorded to the hook-health tracker (`recordGuardError`), and fails OPEN (permit).

**Fail-fast Postgres connect.** The CLI's default postgres-js `connect_timeout` is
10s — longer than every CLI-shelling guard budget (8s here, 4s for the sibling matcher's pure-DB
calls) — so during a slow/reconnecting-DB window a fresh CLI connect would hang until the
spawn-kill, surfacing as a vague empty-output "unparseable" skip. `execWithPath` (and the
direct-spawn hook sites) inject `MINSKY_PERSISTENCE_POSTGRES_CONNECT_TIMEOUT=2` (seconds;
mapped to `persistence.postgres.connectTimeout`, an operator-set parent-env value wins) so the
CLI fails in ~2.5s with a clearly attributed `CONNECT_TIMEOUT` error that the GUARD DEGRADED
stderr line reports verbatim. Same fail-open outcome, minus the hang and the vague signature.

#### What a skipped check looks like

On a failed or degraded standalone probe, the hook keeps the immediate reminder and the
guard-health event. When the client can link the skip to the same successful `tasks_create`,
the result also carries `duplicateCheck: "skipped"` and a warning in `message`. Search for an
existing task before relying on that result. The warning describes this call only. It does
not change the saved task, grant permission or run another search.

The pre-tool guard writes a short-lived record only for a skipped check. The lookup key
binds the client, conversation, invocation and arguments. The record holds just the write
time and expires after the same ten minutes as connector call records. Only the reader
that removes it can add a warning. Neither client searches the health log for a match.

Claude Code's separate `duplicate-check-result` hook can replace the returned MCP content in
[PostToolUse](https://code.claude.com/docs/en/hooks) without changing the request.
[Codex 0.179.0](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/src/tools/registry.rs#L1271-L1280)
passes the same [hook identifiers](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/src/hook_runtime.rs#L247-L261)
to MCP as [sessionId](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/src/mcp_tool_call.rs#L705-L710)
and [callId](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/src/mcp_tool_call.rs#L1530-L1542)
in request metadata. The server matches those exact fields. It ignores thread and item IDs
for this purpose. Client-supplied metadata can only select a warning. It never establishes
identity or grants access. Neither harness requires an input rewrite or a permission
decision. An older server still receives the original arguments.
Missing call identifiers, an unavailable handoff, an older client or a result the hook
cannot recognize can leave only the original reminder. A completed probe adds no skip
warning. The absence of the field alone cannot prove that a check ran.

**No override mechanism.** This check is advisory-only and never blocks, so there is nothing to
bypass — unlike the duplicate-child matcher's `MINSKY_FORCE_DUPLICATE_OK`/grant-file channel.

**Out of scope:** blocking semantics (advisory only); the duplicate-child
matcher's parent-title token discounting (not applicable — a standalone create
has no parent title to discount against); `/plan-task` gate (g), which remains the deeper,
human-reviewed check for both the parent-gated and standalone cases.
