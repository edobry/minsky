# Dispatch-Watchdog Injection Hook

> Extracted from `.minsky/rules/hook-files.mdc` — full incident narration, cross-references, and
> worked examples for this hook/guard. The compiled rule corpus carries only a terse index entry;
> this file is the durable detail.

**Dispatcher status:** runs on the ADR-028 guard-dispatcher framework — in-process via
`dispatch-userpromptsubmit.ts`'s `GUARD_REGISTRY` entry `inject-dispatch-watchdog`; see
`guard-dispatcher-framework.md`.

A `UserPromptSubmit` hook (`.claude/hooks/inject-dispatch-watchdog.ts`) that injects a warning
when a subagent dispatch has gone silent. Fourth instance of the structural-injection
pattern after `inject-current-time`, `inject-git-state`, and `inject-prod-state`; same cost-aware
producer/consumer split and override convention.

**Producer / consumer split.** Detecting a stalled dispatch requires a DB query
(`subagent_invocations` + `system_events`) plus a per-session git subprocess — both fail the
≤50ms per-turn injection bar, so the mechanism is split the same way `inject-prod-state` is:

- **Producer:** `src/cockpit/dispatch-watchdog.ts` + `startDispatchWatchdogSweeper` in
  `src/cockpit/sweepers.ts` (wired at cockpit boot in `src/commands/cockpit/start-command.ts`).
  Every 5 minutes, queries `subagent_invocations` rows with `ended_at IS NULL` (dispatched, not
  yet Stop-classified) whose task is IN-PROGRESS or IN-REVIEW, computes each row's most recent
  activity signal (dispatch `started_at`, last commit on the session branch via `git log -1
--format=%ct` in the on-disk session workspace, last related `system_events` row), and flags
  any row silent for ≥ `DISPATCH_WATCHDOG_STALE_MS` (30m default). Writes the flagged set to
  `<state-dir>/dispatch-watchdog-cache.json`.
- **Consumer:** this hook reads ONLY the local cache and injects a warning naming the flagged
  dispatches this conversation has to know about (see "Who sees a flag"); silent when there are none or when no snapshot exists yet
  (an empty watchdog is the overwhelmingly common healthy case — warning before the first sweep
  tick would be pure noise, unlike `inject-prod-state`'s UNKNOWN-on-absence framing).

**Who sees a flag.** The conversation that dispatched the subagent, with every prompt, until it
recovers or closes the dispatch. Other conversations can do nothing with it, and calling
`tasks.dispatch-recover` there could use up an attempt of a dispatch that is not theirs.

- **The owner** is `subagent_invocations.parent_agent_session_id`. `tasks.dispatch` and
  `session.generate_prompt` write their caller there when they create the row, and the PreToolUse
  hook on the `Agent` tool replaces it with the conversation that made the call. A resumed attempt
  without an owner takes the one of the attempt it resumes. The producer puts the owner into the
  cache; the hook compares it with the `session_id` of the prompt.
- **Without a reachable owner** somebody else has to see it. That is the case when no owner is
  recorded, when its conversation has ended, or when nothing has happened there for two hours
  (`DISPATCH_OWNER_GONE_AFTER_MS`, read from `conversation_run_state`). The flag then goes to ONE
  other conversation, the next that gets a prompt, and to one again every six hours
  (`UNATTENDED_NOTICE_INTERVAL_MS`). A flag lives for 24 hours at most, so that is four times at
  most. The conversations share the record in `<state-dir>/dispatch-watchdog-notices.json`, under a
  file lock. If it cannot be written, the hook shows nothing and leaves an audit line, because
  without the record every prompt of every conversation would show the flag.
- That note asks the reader to tell the user, and not to recover the dispatch.
- A conversation with flags of its own gets only those. The unattended ones wait for the next
  conversation.

**Closing a settled dispatch.** `tasks.dispatch-recover` with `closeReason` (and `sessionId`, when
the task has open dispatches in several sessions) ends the row: `ended_at` is set and `summary`
starts with who closed it, when and why. It uses up no recovery attempt and leaves `outcome` as it
was, because nobody observed one. The producer reads open rows only, so the flag is gone after its
next check. Only the owner's conversation or a person may close a dispatch. A person is a
command-line call from an interactive terminal that carries no agent identity:

```bash
minsky tasks dispatch-recover "mt#NNNN" --session-id <session> --close-reason "<how it was settled>"
```

Known limit: an agent of another harness that runs the command in an interactive terminal, and sets
neither `CLAUDE_AGENT_ID` nor `CLAUDE_CODE_SESSION_ID`, counts as a person.

**Some rows never end by themselves.** The only writer that ends a row when a subagent completes is
the SubagentStop hook of Claude Code. A generated prompt that is run any other way, for example by a
Codex or command-line worker, leaves its row open. The conversation that started the worker closes
it with `closeReason`.

**Detection logic is pure and unit-tested.** `computeDispatchWatchdogFlags` in
`src/cockpit/dispatch-watchdog.ts` takes an injected clock and injected activity-signal lookups
(no I/O) — the same pattern the DB/git-touching producer wraps around it.

**Hook file:** `.claude/hooks/inject-dispatch-watchdog.ts`

**Output shape (only emitted when ≥1 dispatch is flagged):**

```
DISPATCH WATCHDOG: 1 in-flight subagent dispatch(es) of this conversation silent past the stale window (checked 2026-07-07T12:00:00.000Z):
  - mt#NNNN (IN-PROGRESS, agentType=implementer, session=session-1): silent 1h, source=dispatch-start
Call the tasks.dispatch-recover MCP tool with each flagged taskId — do not hand-roll a probe — and
branch on its `status`: `recover` -> redispatch the returned `continuationPrompt` VERBATIM via the
Agent tool into the SAME session; `escalate` -> read `escalation.probe` first: `dirtyFileCount` /
`gitStatus` / `workspaceMtimeAgoMs` tell 'working locally' from 'dead', push/PR/review quiet does
not; `contested` -> do NOT redispatch: a live peer may hold the task, so surface `peerActorId` to
the operator; `finished` / `indeterminate` -> read the subagent's report or handoff note;
`healthy` / `not-in-flight` -> no action. Already settled? Call it with `closeReason` and its
`sessionId`: that uses up no attempt and ends this note. Full protocol: the /orchestrate skill's
"Dispatch watchdog and resume protocol".
```

The note to another conversation:

```
UNATTENDED DISPATCH: 1 subagent dispatch(es) silent, and the conversation that dispatched them is gone or unknown (checked 2026-07-07T12:00:00.000Z):
  - mt#NNNN (IN-PROGRESS, agentType=auditor, session=session-1): silent 10h, source=dispatch-start
They are not yours. Do not call tasks.dispatch-recover on them unless the user asks: it can use up a
recovery attempt. Tell the user in one line that they are unattended. A person can end one in a
terminal: `minsky tasks dispatch-recover <taskId> --session-id <session> --close-reason "<how it was settled>"`.
```

**Size is bounded.** The per-dispatch enumeration caps at
`MAX_ENUMERATED_FLAGS = 5`, with the excess elided as `... +N more (5 of N shown)` — the
header still reports the TRUE total, so nothing is silently dropped. The cap is grounded in
observed cadence: the largest simultaneous flag set on record is four, and the
largest dispatch fleet is ~14 with 5 problematic. This makes the guard's declared
`attentionCost` a genuine worst-case bound (1750, measured max 1705 with every field
saturated) rather than a canary sample — it is the only always-registered guard whose output
would otherwise scale with fleet activity. The rationale for the `tasks.dispatch-recover`
branch semantics and the `escalation.probe` discriminators lives in
`formatDispatchWatchdogState`'s doc comment, not in the injected text, per
`.minsky/rules/guard-feedback-authoring.mdc`.

**Paired recovery mechanisms:**

- **Probe:** `session.status` (`src/adapters/mcp/session-workspace.ts`) has an
  optional `probe: true` mode returning PR number + latest review state, commits-ahead-of-base,
  dirty-file count, and `handoff.md` presence/first-lines in one call. Shape assembly is the pure
  `buildDispatchRecoveryProbe` in `packages/domain/src/session/dispatch-recovery-probe.ts`.
- **Auto-recovery:** the `tasks.dispatch-recover` MCP command
  (`src/adapters/shared/commands/tasks/dispatch-recover-command.ts`) is the server-side
  detect/classify/prepare half of the recovery protocol — server-side code cannot spawn harness
  subagents, so it never dispatches anything. Given a taskId, it reuses the same
  `dispatch-recovery-probe.ts` shape as the `session.status` probe above, classifies the outcome
  per the subagent-outcome taxonomy
  (`packages/domain/src/session/dispatch-recovery-classifier.ts` — committed-no-pr /
  partial-committed-handoff-written / partial-uncommitted-no-handoff / crashed-no-output), and
  returns a ready-to-dispatch, session-bound `continuationPrompt`. A healthy (not-yet-stale)
  in-flight dispatch is left untouched (`status: "healthy"`). A dispatch whose work would not show
  in its workspace gets no verdict from it, no prompt and no attempt: `status: "finished"` when the
  task spec names a `handoff.md` outside the workspace that was written since the dispatch started,
  `status: "indeterminate"` when the agent type never changes files (`isReadOnlyAgentType`). The 2-attempt bound is enforced
  server-side by reading the latest invocation's `attemptNumber` — a 3rd recover call for the
  same chain refuses and returns an escalation package instead of a prompt. Retries are linked
  in `subagent_invocations` via `resumedFromInvocationId` / `attemptNumber`
  (`SubagentDispatchTracker.recordDispatchRecoveryAttempt`).
- **Resume protocol (agent-side execution):** the `/orchestrate` skill's
  "Dispatch watchdog and resume protocol" section documents the walkthrough: call
  `tasks.dispatch-recover`, then act on its `status` — redispatch `continuationPrompt` verbatim
  via the Agent tool into the SAME session on `"recover"`, do nothing on `"healthy"`, surface the
  escalation summary to the operator on `"escalate"`, read the subagent's own report or handoff
  note on `"finished"` and `"indeterminate"` and then close the dispatch, and on `"contested"` do NOT
  redispatch — a peer conversation holds a fresh task-grain claim (or the claim store was
  unreadable and it failed closed), so surface the peer to the operator instead.

**Why this exists.** In a burndown of ~14 implementer dispatches, 5
dispatches ended without a usable completion report — two stalled silently mid-review-convergence
for 6.5h, one died with uncommitted work and no handoff, one died on an API error
mid-convergence, two stopped cleanly but pre-convergence. Every case required the orchestrator to
manually notice the silence and probe session state by hand; this hook surfaces the same signal
structurally, every turn.

**Performance budget:** producer tick queries a bounded set of in-flight rows (typically single
digits) plus one `git log` subprocess per distinct session — well within the 5-minute sweep
cadence. Consumer hook does a single local fs read + parse, no network, no git.

**Fail-open posture:** the hook is silent (no `additionalContext`) on a missing/unreadable/
malformed cache — this class deliberately does NOT escalate the way `inject-prod-state`'s
UNKNOWN/STALE/SEVERELY-STALE ladder does, because an empty or absent watchdog cache is not
itself evidence of a problem. The producer fails open too: no DB / a failed pass logs and leaves
the last-good cache in place.

**Override mechanism:** Set `MINSKY_SKIP_DISPATCH_WATCHDOG_INJECTION=1` (or `true` / `yes`) to
disable injection:

```bash
MINSKY_SKIP_DISPATCH_WATCHDOG_INJECTION=1 claude
```

When the override fires, the hook emits an audit-log line to stdout
(`[inject-dispatch-watchdog] override active: ...`) and returns no additionalContext — matching
the sibling-hook audit convention.

**Env-var registration:** `MINSKY_SKIP_DISPATCH_WATCHDOG_INJECTION` is registered in
`HOOK_ONLY_ENV_VARS` at `packages/domain/src/configuration/sources/environment.ts` per the
`custom/no-unregistered-minsky-env-var` ESLint rule. The override env-var name's source
of truth lives in `.claude/hooks/inject-dispatch-watchdog.ts` as the exported constant
`DISPATCH_WATCHDOG_INJECTION_OVERRIDE_ENV`; the cache filename + state-dir resolution are
duplicated between the hook and `src/cockpit/dispatch-watchdog.ts` (separate module graphs) and
kept in sync by contract.

**Cross-references:**

- `inject-prod-state.ts` — the architectural template (cost-aware producer/consumer split)
- `inject-git-state.ts` / `inject-current-time.ts` — sibling injection hooks
- The cockpit cadence sweep — the periodic-refresh host this producer piggybacks
- The `subagent_invocations` schema + tracker — the dispatch-time INSERT this producer reads as its
  in-flight signal
- The `system_events` schema — the activity signal for PR/subagent events
- The "structural injection beats retrieval discipline" memory, and the SendMessage-resume
  validation memory (the resume protocol's step (b))
- The `custom/no-unregistered-minsky-env-var` ESLint rule + `HOOK_ONLY_ENV_VARS` (env-var
  registration contract)
