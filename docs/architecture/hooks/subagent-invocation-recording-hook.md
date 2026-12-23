# SubagentStop invocation-recording hook

`.minsky/hooks/record-subagent-invocation.ts` (generated to `.claude/hooks/`) — the writer of
every Stop-time column in `subagent_invocations`. Registered as a standalone `SubagentStop`
entry in `.claude/settings.json` (not a `GUARD_REGISTRY` member), so it runs as its own bare
Bun process.

Not a permission gate: it emits no decision and its fail-safe contract is absolute — any error
logs to stderr and exits 0. It must never block a subagent stop.

## What it writes

`tasks.dispatch` writes a PENDING row at dispatch time (`dispatch-command.ts`, Step 5) carrying
`task_id`, `agent_type`, `suggested_model`, `started_at`, and the placeholder
`outcome: "pending"`, as every dispatch-time writer does. This hook is what turns that placeholder
into a real record. It owns, exclusively:

| Column                                                     | Source                                                    |
| ---------------------------------------------------------- | --------------------------------------------------------- |
| `agent_session_id`                                         | the harness `agent_id` (joins `agent_transcripts`)        |
| `ended_at`                                                 | Stop time — **the dispatch watchdog's liveness signal**   |
| `outcome`, `pr_url`, `last_commit_hash`, `handoff_written` | `classifyWorkspaceOutcome` — or `no-workspace`, see below |
| `tool_use_count`, `total_tokens`, `duration_ms`            | `readTranscriptMetrics`                                   |
| `actual_model`                                             | `extractActualModel`                                      |

If this hook does not run, `outcome` is a constant and `ended_at` is never set — which means
`src/cockpit/dispatch-watchdog.ts`'s `WHERE ended_at IS NULL` in-flight set never drains.

## Subagents with no workspace

`classifyWorkspaceOutcome` runs ONLY when the subagent had a workspace of its own. The
discriminator is `subagentSessionId`, derived from the cwd path
(`~/.local/state/minsky/sessions/<sessionId>`), so it is null exactly when there is no Minsky
workspace to inspect — which is every raw harness `Agent` dispatch, since `prompt-generation.ts`
forbids `cd` and the subagent therefore runs with the MAIN repo as its cwd. In that case the hook
writes `outcome = 'no-workspace'` and leaves `pr_url` / `last_commit_hash` null and
`handoff_written` false, via `resolveRecordedClassification`.

Why a distinct value rather than one of the six workspace classes: each of those is a predicate
over a workspace, so against a main-repo cwd they describe the OPERATOR's checkout — a row would
read `partial-committed-handoff-written` with main's HEAD in `last_commit_hash`, for a subagent
that committed nothing, and the label would vary with the operator's tree rather than with
anything the subagent did. Reusing `pending` is rejected: it means "no outcome observed YET", and
this absence is permanent. See the enum's doc comment in `subagent-invocations-schema.ts`.

Downstream, `no-workspace` emits NEITHER `subagent.failed` NOR `subagent.completed` (joining
`rate-limited`), counts toward no escalation threshold, and is not a `tasks.dispatch-recover`
resumable class — there is no workspace to resume. Each of those is pinned by a test, because a
deliberate omission and an accidental one look identical from outside.

## The entry-point bootstrap contract

A hook is its OWN entry point. It inherits nothing from the CLI's `cli.ts` or the MCP server
boot, and two of those inherited things are mandatory before ANY domain import:

1. **`reflect-metadata`** — domain classes reached via the persistence factory are
   `@injectable()`. Without the polyfill, the very IMPORT of
   `packages/domain/src/persistence/factory` throws. Critically, that throw happens at MODULE
   LOAD, OUTSIDE `resolvePersistenceProvider`'s try/catch, so it never becomes the documented
   `null` return.
2. **Domain configuration** — `PersistenceService.initialize()` throws "Configuration not
   initialized" without it. This one IS inside the factory's try, so it degrades to `null` and
   is indistinguishable from a genuinely unreachable database.

Both are handled by `.minsky/hooks/domain-bootstrap.ts`'s `ensureHookDomainBootstrap()`, which
also applies the fail-fast Postgres connect (2s). Import it STATICALLY — that static
import is what guarantees the polyfill is installed before any dynamic domain import runs.

**A hook missing both is a dead path.** Features built onto it stay green on unit tests that mock
the tracker and therefore never load the module that throws, while no row ever carries a
hook-written column. Not handled yet: no CI check loads each hook as its own entry point;
`scripts/verify-hook-domain-bootstrap.ts` (see Verification) is run by hand.

## Correlation keys

In the order the hook tries them:

- **The launch** — `(session_id, tool_use_id)` of the `Agent` call that launched the worker. See
  "How a launch and its worker are joined" below.
- **The workspace** — the SUBAGENT's Minsky session id, from the last `/sessions/<id>/` path
  segment of `cwd`. It is NOT the harness `agent_id` and NOT the task id.

- **Strong binding** — when the current-invocation marker names an exact row, it is passed as
  `id` and the tracker updates THAT row, immune to late-Stop misattribution across an
  auto-resumed dispatch. The launch key wins over it: `tasks.dispatch` and
  `tasks.dispatch-recover` write the marker, nothing clears it, so it can name an earlier row.
  The exception is a launch row that has ended while the marker's row is open and has no launch key
  of its own (a worker continued after a recovery). Not handled yet: a stop without a launch key
  still goes to the marker's row, also when that row is an earlier one, and so does a stop whose
  launch key names no row, also when the marker's row has another launch's key.
- **Unresolved task id** — the hook records anyway, sending `UNKNOWN_TASK_ID`; the tracker's
  UPDATE path drops the sentinel so the real dispatch-time `task_id` survives. Same treatment
  `UNKNOWN_AGENT_TYPE` gets for `agent_type`.

  The sentinel only ever _persists_ on an orphan INSERT (a Stop with no matching dispatch row).
  It is safe to persist: `task_id` has no FK and no CHECK constraint, consumers query it by
  equality against a real task id so a sentinel row simply never
  matches, and it cannot collide with a real id (`<backend>#<number>`). Emitted events are
  guarded separately — they carry the _resolved_ task id, and omit `relatedTaskId` entirely
  rather than publishing the sentinel as a related-entity key, since the dispatch watchdog reads
  `related_task_id` as a real task id.

- **No key at all** — the only case where the write is genuinely skipped: an INSERT would create
  an orphan row keyed on nothing.

## Timeouts

`RECORD_INVOCATION_TIMEOUT_MS` (8s) bounds the whole recording path, matching
`STANDALONE_DUP_PROBE_TIMEOUT_MS`. With the DB path live, a slow Postgres is a real hang risk
against the harness host cap, so the deadline is load-bearing, not decorative.

`Promise.race` does not cancel the losing promise, so the deadline is paired with cooperative
cancellation: a shared flag is checked at each phase boundary (before opening the DB connection,
and again immediately before the write) so no NEW work starts after the deadline, and the
resolved provider is registered so the entrypoint can close it on the timeout path — the cleanup
the abandoned `finally` would never reach before `process.exit`. A write already in flight is
still abandoned; that single statement is rolled back server-side when the connection drops.

The stdin read is inside the fail-safe guard: `readInput` is `Bun.stdin.json()`, which throws on
a malformed payload, and a non-zero hook exit is precisely what blocks the event the hook is
supposed to only observe.

## Verification

`bun scripts/verify-hook-domain-bootstrap.ts` walks bootstrap → provider → connection → a real
tracker write, reads the row back, then deletes it and asserts zero residue. Skips cleanly with
exit 0 when no Postgres is configured.

## Overrides

None. There is no bypass env var — the hook is fail-safe by construction rather than by opt-out.

## See also

- `guard-dispatcher-framework.md` — why this hook is standalone rather than a registry member.
- `dispatch-watchdog-injection-hook.md` — the primary consumer of `ended_at`.

## How a launch and its worker are joined

Three hooks write one row between them, because no single event before the end names both sides:

| Event                    | Has `tool_use_id` | Has the worker's `agent_id` | Hook                         |
| ------------------------ | ----------------- | --------------------------- | ---------------------------- |
| `PreToolUse` on `Agent`  | yes               | no                          | `record-agent-dispatch`      |
| `PostToolUse` on `Agent` | yes               | yes, in the result          | `record-agent-launch`        |
| `SubagentStop`           | no                | yes                         | `record-subagent-invocation` |

`record-agent-dispatch` writes the `pending` row on the **RAW spawn path**, the one
`tasks_dispatch` and `session_generate_prompt` never see. It never denies and never changes the
call. Override: `MINSKY_SKIP_AGENT_DISPATCH_RECORD=1`.

`record-agent-launch` stores the join in `<state dir>/agent-launch-joins/<agent id>.json`: one
file per worker, so launches made in parallel cannot overwrite each other, and local, so the stop
hook can read it before it opens a database connection. Entries are kept for a week.

The order of the events depends on the launch:

- **Background** — launch reported, worker runs, worker stops. The stop hook finds the stored join
  and closes the row.
- **Foreground** — worker runs, worker stops, launch reported. The stop hook finds nothing, so
  `record-agent-launch` closes the row through the same function.

### The stamp in older prompts

Until December 2026 `record-agent-dispatch` wrote the key into the prompt instead. Claude Code's
auto mode reviews a call before hooks run and voids that review when a hook changes the call
afterwards, so launches were refused, and other calls in the same response could be. A prompt sent
again after such a refusal often carried the refused call's stamp, and the wrong row was closed.

Nothing writes a stamp now. Readers ask the stored join first and use a stamp only when there is
none: the stop hook, and `classifyUserLineOrigin` for deciding who wrote a worker's opening line.
The stop hook accepts a stamp only in the opening prompt, because a worker may read a file that
quotes one.

Not covered: a launch that produced no worker keeps its `pending` row.
