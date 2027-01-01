# Presence claims — "who is working on this task right now"

Task-grain agent presence. Records a lightweight, session-independent
claim whenever an agent actively works a task through MCP (a write, not a read), and exposes it so
the next agent (or the principal) can answer **"who is on task mt#NNNN, and
where?"** with a single Minsky read instead of OS forensics (`lsof` / `ps` /
terminal-app introspection).

## What it is (and is not)

- **Is:** an informational, best-effort presence signal. A claim says "actor A
  worked task mt#NNNN at time T from context C". It is **advisory** — it informs
  the "probe before claiming a shared resource" check; it does **not** lock a
  task or block a second agent.
- **Is not:** a mutual-exclusion lock, a session-liveness signal
  (`deriveSessionLiveness`), or a last-touched-by identity field
  (`agentId`). Presence is its own orthogonal dimension and is
  recordable even when **no Minsky session exists**.

**Release does not change any of the above.** An actor can say "I
am done here" explicitly instead of waiting out the TTL — but that makes the
advisory signal more ACCURATE, it does not make it a lock. In particular: **a
task with no claim is not thereby safe to act on**, and no destructive action may
gate on a claim's absence. The lock/exclusion primitive is a separate, deliberate
piece of work (RFC: _Presence vs lock — worker identity, claims, and liveness_),
and this is not it.

## Storage

Postgres-only (ADR-018). Table `presence_claims` (migration slot `0050`):

| Column               | Notes                                                              |
| -------------------- | ------------------------------------------------------------------ |
| `id`                 | uuid PK                                                            |
| `subject_kind`       | grain discriminator — `task` in v1; `session` / `subagent` later   |
| `subject_id`         | canonical task id (see Normalization)                              |
| `actor_id`           | the `_meta["io.minsky/agent_id"]` value                            |
| `cc_conversation_id` | nullable — the "where" (Claude Code conversation)                  |
| `tty`, `host`        | nullable — the "where" (terminal / machine)                        |
| `session_id`         | nullable — set only when the claim coincides with a Minsky session |
| `project_id`         | nullable FK → `projects.id`; **stamped on write** (see below)      |
| `claimed_at`         | when the claim was first made (preserved across refreshes)         |
| `last_refreshed_at`  | bumped on every touch; drives staleness                            |

`UNIQUE(subject_kind, subject_id, actor_id)` makes repeat touches a refresh, not
a duplicate. `INDEX(subject_kind, subject_id)` serves the read query.

**Cross-grain by design (the task grain owns the schema).** The
`subject_kind` discriminator lets the session grain and subagent grain
adopt this exact table with zero DDL changes — they write rows with a
different `subject_kind`. Grain-specific extras (e.g. the session grain's `entrypoint` /
terminal-context bag) are nullable additions.

## Write path (session-independent)

`MinskyMcpServer.writeTaskClaim` (`src/mcp/server.ts`) fires **fire-and-forget**
at the `CallToolRequestSchema` seam — alongside the `agentId` write — on tool
calls that carry `args.task` or `args.taskId` **and represent work on the task**,
regardless of whether a Minsky workspace session exists. That session-independence is the whole
point: it catches an agent working a task directly in the main repo (no session) — the
case `lsof`-based session-attachment detection structurally cannot see.

Only writes claim. The decision lives in `decideTaskClaim` (`src/mcp/presence-claim-policy.ts`),
and a call writes no claim when it is:

- **A read.** A tool classified `reads` by `@minsky/shared/tool-effect` (`tasks.get`,
  `tasks.spec.get`, `tasks.status.get`, …). An agent deciding whether to take a task reads it first,
  so a claim written by that read would be exactly the claim it then finds and halts on.
- **A tool that manages presence itself** (`readsPresence`), such as `tasks.claims.list` and
  `tasks.claims.release`. An observation that mutates what it observes cannot answer the question
  it was asked: a probe of a long-stale claim would otherwise report it fresh.
- **A dry-run preview of a mutating tool.** A tool whose schema declares a boolean `execute`
  parameter previews unless `execute: true`; a `dryRun: true` argument counts only on a tool whose
  schema declares `dryRun`.
- **The filer's own follow-up.** After `tasks.create`, the creating actor's task-record edits
  (`tasks.edit`, `tasks.spec.*`, `tasks.deps.*`) within `CREATOR_FOLLOW_UP_WINDOW_MS` (15 minutes)
  write no claim, so a task filed for another agent does not carry a fresh claim from its filer.
  This applies only when the actor id is conversation-scoped: an unattributed caller keeps
  claiming, because the server cannot tell the filer from the next conversation on the same
  connection. The creation ledger (`TaskCreationLedger`, 512 entries) is in memory; a daemon
  restart forgets it, which errs toward claiming.

Every other call that names a task still claims, including an `unclassified` tool — dropping
unknown tools would hide real work on a guess.

- `actor_id` is resolved via the existing `resolveCallerAgentId`.
- `project_id` is resolved (`resolveProjectIdentity` → `resolveProjectScope`)
  and **stamped on write** — read-scoping without write-stamping would leave rows invisible to the
  default-scoped list.
- Failures are swallowed and logged at debug level — presence is best-effort and
  never surfaces to the MCP caller.

Wiring lives in `src/commands/mcp/start-command.ts`: when the persistence
provider resolves, the server's `PresenceClaimRepository` is set; absent a DB the
write path is a no-op (graceful degradation).

## Normalization (subject_id canonicalization)

The write and read paths MUST key on the same `subject_id` or claims fragment.
`normalizeTaskSubjectId` (`packages/domain/src/presence/normalize.ts`) is the
single canonicalizer both sides call. It collapses every surface form of the same
task to one key, defaulting a bare number to the `mt` backend (global `mt#N`
numbering) while keeping backend prefixes distinct:

```
"mt#NNNN" / "MT#NNNN" / "mt-NNNN" / "mtNNNN" / "#NNNN" / "NNNN"  → "mtNNNN"
"md#160"  / "md-160"                                             → "md160"
```

It delegates lowercasing + separator-stripping to the existing tested
`normalizeTaskId` (`packages/domain/src/session/task-correspondence.ts`).

## Read surface — `tasks.claims.list`

MCP tool `tasks_claims_list` — "who is actively working on this task right now."

| Parameter          | Type    | Default | Notes                                               |
| ------------------ | ------- | ------- | --------------------------------------------------- |
| `taskId`           | string  | —       | required; any surface form (`mt#NNNN` / `NNNN` / …) |
| `staleThresholdMs` | number  | 15 min  | age past which a claim is flagged stale             |
| `includeStale`     | boolean | `false` | include stale claims in the result                  |

Response shape:

```jsonc
{
  "taskId": "mtNNNN", // the normalized subject id
  "claims": [
    // ordered most-recently-refreshed first
    {
      "actorId": "...",
      "ccConversationId": "...", // nullable where-context
      "tty": "...",
      "host": "...",
      "sessionId": "...",
      "claimedAt": "ISO",
      "lastRefreshedAt": "ISO",
      "stale": false,
    },
  ],
  "total": 1,
  "fresh": 1,
  "stale": 0,
}
```

Best-effort: when no SQL persistence provider / DB connection is available it
returns `{ claims: [] }` rather than throwing.

## Release surface — `tasks.claims.release`

Deletes the CALLER's own claim rows for one task and reports what it removed.
Without it, the only exit from a claim is `PRESENCE_CLAIM_TTL_MS`, and an agent
handing a task off re-stakes the claim it is trying to give up — writing handoff
notes is a mutating call carrying a task id, so it refreshes the claim.

Three properties are load-bearing:

- **Scoped to the caller.** The delete matches `actor_id == resolveCallerActorId(...)`.
  Clearing a peer's claim is not an ordinary operation. When identity cannot be
  resolved the command releases NOTHING and returns `actorUnavailable: true` —
  deleting unattributable rows would be exactly the failure this scoping prevents.
- **Exempt from the ambient presence write.** The command sets `readsPresence`
  despite writing presence. `writeTaskClaim` fires AFTER a handler returns, for any
  call carrying `task`/`taskId`, so without the flag the release re-inserts the row
  it just deleted and reports success having changed nothing. **The CLI path never
  calls `writeTaskClaim`, so this failure is invisible to a CLI-only test.**
- **Self-reporting.** The result names the `actorId` and `claimedAt` of every row
  removed, so a caller can notice it deleted a claim it does not recognize — the
  observable that makes an actor misattribution visible rather than silent.

Not in scope: auto-release. Inferring "this agent is finished" from tool traffic is
the same guessing problem in a new place; release is EXPRESSIBLE, not automatic.

## Staleness & reaping

A claim is **stale** when `last_refreshed_at` is older than
`PRESENCE_CLAIM_TTL_MS` (15 min) — a working agent touches the task well inside
that window. `listClaims` annotates each claim with a `stale` flag; the read tool
filters stale by default. `reapStale(olderThanMs)` deletes claims older than
`PRESENCE_CLAIM_REAP_MS` (24 h) so a hard-killed agent does not leave a phantom
claim forever. (Actor-process pid-liveness is local-only and grain-specific —
deferred; TTL is the v1 staleness signal.)

## Verification

`scripts/smoke-presence-claims.ts` — env-gated on `DATABASE_URL`; exercises the
upsert → list → reap round-trip against real Postgres (skips gracefully without a
DB).

## Consumer: dispatch-recovery liveness signal

`tasks.dispatch-recover` (`src/adapters/shared/commands/tasks/dispatch-recover-command.ts`)
reads the **session-grain** claims (`subjectKind: "session"`, keyed on the dispatched
subagent's Minsky session id) as a liveness signal, alongside commit-timestamp
activity, before classifying a silent dispatch as `recover` (died/stalled) vs.
`healthy` (alive but quiet). This is a read consumer of the `session`
grain — it adds no write path and no columns.

Rationale: a dispatch that is genuinely alive and working (reading code, running
tests, making session-scoped MCP tool calls) but has produced no commit yet is
indistinguishable from a dead one on commits alone — every such call
refreshes this session's presence claim via `writeSessionAttachment`
(`src/mcp/server.ts`, described above), so no extra instrumentation is needed
for this signal.

The command's result carries an `activitySource` field
(`"dispatch-start" | "commit" | "presence"`) on a `status: "healthy"` response,
naming which signal produced the freshest activity timestamp — `"presence"` means
the dispatch has no recent commit but does have recent session-scoped MCP tool-call
activity. See `computeDispatchStaleness`
(`packages/domain/src/session/dispatch-recovery-classifier.ts`) for the full
signal-selection logic, the reason the harness transcript JSONL mtime was evaluated
and rejected in favor of this table, and the documented residual blind spot (a
dispatch making literally zero Minsky-MCP-routed tool calls for an entire stale
window remains invisible to this signal, same as it was to commits alone).

## Consumer: session ps workspace liveness

`session ps` (alias `session attached`) joins stored attachments with a local
cwd scan. A cwd under the sessions root is a live workspace only when both the
session record exists and the workspace path is a directory. Otherwise the
entry is `orphaned: true`, `liveProcesses` and `liveNotStored` are empty, and
leftover PIDs are listed in `orphanLiveProcesses`. An empty live list does not
mean no process is running; check `orphanLiveProcesses`. If the session-record
lookup fails, the command returns a warning and does not treat unverified cwd
matches as live workspaces.

## Cross-references

- The session-workspace presence (`session ps`) and subagent→task identity grains adopt this schema.
- The substrate RFC — the shared-blackboard vision this implements a slice of.
- The `agentId` `_meta` channel — the actor identity reused here.
- CLAUDE.md §"Probe before claiming a shared resource" — the discipline this
  capability mechanizes into a single read.
