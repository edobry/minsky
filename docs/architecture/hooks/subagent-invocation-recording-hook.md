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
`outcome: "pending"`. A prepared prompt can already have a parent conversation. When the first
`Agent` call attaches its conversation and tool use to that open preparation, the tracker replaces
the preparation time with the launch time. A repeated launch report or a stop keeps this time.
The same rule applies to a prepared recovery attempt, leaving the original attempt unchanged.

The stop hook fills these columns.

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

The hook looks up the open launch by parent conversation and tool use. If the launch names a
workspace, the hook checks that the workspace belongs to the recorded task, that the directory
exists and that no other recorded worker overlapped there. It classifies that workspace even
when the worker ran from the main checkout. The validated task supplies both the pull request
branch and the task ID written at stop.

Only a regular `handoff.md` at the root or under `.minsky/sessions/<workspace id>/` counts.
Its modification time must fall between the launch and stop, inclusive. When a launch event
closes a previously noted stop, the stored stop time ends this window. The hook writes that same
time to `ended_at` so a delayed report cannot make the next worker appear to overlap. The
report still gets its own processing budget.

If the launch names no workspace, a workspace in `cwd` can supply Git and pull request state.
It cannot establish that the worker wrote a handoff. The hook never classifies the main checkout.
With no usable folder, a failed lookup or a target that fails validation, the hook records
`no-workspace`, null `pr_url` and `last_commit_hash`, and false `handoff_written`.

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

## The key: the launch

A finished worker is written under one key: `(session_id, tool_use_id)` of the `Agent` call that
launched it. See "How a launch and its worker are joined" below for where the hook learns it.

- **Launch known** — the row with that pair is updated. If no row carries it, because the
  dispatch-time write did not land, a row is inserted for this launch. When both reporters
  close the same launch, only the first update of an open row writes evidence and emits events.
  The other reporter gets the row ID without changing the result.
- **Launch not known** — nothing is written to the database. The stop is noted in
  `<state dir>/agent-unjoined-stops/<agent id>.json` (time, the chat it came from, the workspace
  of its folder; no prompt or message text), and a warning goes to stderr. `record-agent-launch`
  removes the note when it closes the row. A note that stays for its week is a worker whose row
  nobody closed.
- **The marker's row** — the current-invocation marker of the folder, when it names a row, is
  passed along as `id`. The tracker asks the launch key first: `tasks.dispatch` and
  `tasks.dispatch-recover` write the marker, nothing clears it, and in a workspace it names the
  dispatch INTO that workspace, not a worker launched from a chat in it. The marker's row is
  taken in one case, a launch row that has ended while the marker's row is open and has no
  launch key of its own (a worker continued after a recovery). A stop whose launch key names no
  row never takes the marker's row: it gets a row of its own, under a new id.
- **Unresolved task id** — the hook records anyway, sending `UNKNOWN_TASK_ID`; the tracker's
  UPDATE path drops the sentinel so the real dispatch-time `task_id` survives. Same treatment
  `UNKNOWN_AGENT_TYPE` gets for `agent_type`.

  The sentinel only ever _persists_ on an INSERT (a launch with no dispatch row).
  It is safe to persist: `task_id` has no FK and no CHECK constraint, consumers query it by
  equality against a real task id so a sentinel row simply never
  matches, and it cannot collide with a real id (`<backend>#<number>`). Emitted events are
  guarded separately — they carry the _resolved_ task id, and omit `relatedTaskId` entirely
  rather than publishing the sentinel as a related-entity key, since the dispatch watchdog reads
  `related_task_id` as a real task id.

### What is no longer a key

A worker runs in the folder of the chat that launched it. So everything the stop event can read
from `cwd` describes that chat, not the worker's launch:

- **The workspace** from the `/sessions/<id>/` segment supplies a fallback for Git state when
  the launch names no target. It also locates the recovery marker.
- **The task ID** from the workspace record or a `task/mt-N` branch is a fallback. A validated
  launch target takes precedence.

Until December 2026 a stop without a known launch was written by these: onto the newest open row
of the workspace, which belongs to another dispatch and then lost its `ended_at IS NULL` state for
the watchdog, or as an extra row. A foreground worker launched from a workspace chat took that
path on every launch, because its launch is reported only after its stop event. With a known
launch the workspace was still sent behind the pair, and selected another launch's row when no
row carried the pair.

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
- **Foreground** — worker runs, worker stops, launch reported. The stop hook finds no launch,
  writes nothing to the database and notes the stop as unjoined. `record-agent-launch` then
  closes the row through the same function, under the pair from its own event, and removes the
  note.

A launch made by a worker is reported in either order; 101 of 109 such launches in one Mac's
transcripts were reported at once, like a background launch, the rest when finished. The pair is
the top-level chat's `session_id` and the call's `tool_use_id` in both.

`record-agent-launch` also closes the row of a background worker whose unjoined note already
exists when the launch is reported: that worker stopped before its launch was stored. The stop
hook, for its part, asks the launch store once more after writing its note. `record-agent-launch`
stores first and looks for a note second, so one of the two always sees the other; when both do,
both attempt to close the same row. The tracker checks that the selected row is open in the
update itself, after resolving the recovery marker.

### The stamp in older prompts

Until December 2026 `record-agent-dispatch` wrote the key into the prompt instead. Claude Code's
auto mode reviews a call before hooks run and voids that review when a hook changes the call
afterwards, so launches were refused, and other calls in the same response could be. A prompt sent
again after such a refusal often carried the refused call's stamp, and the wrong row was closed.

Nothing writes a stamp now. Readers ask the stored join first and use a stamp only when there is
none: the stop hook, and `classifyUserLineOrigin` for deciding who wrote a worker's opening line.
The stop hook accepts a stamp only in the opening prompt, because a worker may read a file that
quotes one, and only when that prompt was sent before 2026-12-22T20:44:56Z, when the writer was
removed: a stamp in a younger prompt was copied from an older call.

Not covered:

- A launch that produced no worker keeps its `pending` row.
- A worker whose launch is never reported to `record-agent-launch` keeps its `pending` row, and
  its stop stays noted as unjoined. Three workers between 2026-12-22T20:44Z and 2026-12-23T02:15Z
  had no stored launch and no transcript on the Mac that recorded them; why their launch was not
  reported is not known.
- A second stop of a worker whose row has ended (a worker that was sent a further message) is
  written to the marker's row when that row is open and has no launch key, which is the same
  shape as a worker continued after a recovery.
- Without a validated target, a task ID inferred from the launching chat can still replace the
  recorded task ID.
- `record-agent-dispatch` still joins the open row of a workspace that the prompt names. Two
  workers running at the same time, launched with prompts naming the same workspace, can share
  one dispatch row.
- When the launch names no target, the fallback can report the launching chat's commit and pull
  request. The time window cannot distinguish an unrecorded writer in the target workspace.
