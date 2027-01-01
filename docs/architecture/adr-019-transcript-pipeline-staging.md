# ADR-019: Transcript Pipeline Staging — Extract-on-Capture, Embed-Deferred

## Status

Proposed

## Context

The transcript substrate (`agent_transcripts` / `agent_transcript_turns`, the surface behind
`transcripts_search` and `transcripts_search-text`) is produced by a pipeline with three
conceptually-distinct operations. ADR-017 decided **what triggers** that pipeline
(continuous-JSONL watch/sweep over exit-hook reliance). This ADR decides **where the internal
seam between the pipeline's stages sits** — an orthogonal axis ADR-017 left open.

The three operations, and their very different cost / dependency profiles:

| #   | Operation   | Reads → writes                                                 | Cost                                              | External dependency | Feeds                               |
| --- | ----------- | -------------------------------------------------------------- | ------------------------------------------------- | ------------------- | ----------------------------------- |
| 1   | **Ingest**  | JSONL → `agent_transcripts.transcript` (JSONB)                 | cheap                                             | none                | (nothing searchable yet)            |
| 2   | **Extract** | JSONB → `agent_transcript_turns` rows + `fts_text` (GENERATED) | deterministic; the WRITE is NOT cheap — see below | **none**            | **FTS** (`transcripts_search-text`) |
| 3   | **Embed**   | turn text → vector → `agent_transcript_turns.embedding`        | expensive                                         | **embedding API**   | **semantic** (`transcripts_search`) |

**Where the seam sits today.** The code cuts between **(1)** and **(2+3)**: `transcripts ingest`
(`AgentTranscriptIngestService`) writes only the raw JSONB at stage 1, and
`PerTurnEmbeddingPipeline` (`packages/domain/src/transcripts/per-turn-embedding-pipeline.ts`) is
the **sole writer of `agent_transcript_turns`** in the design this ADR rejects — it performs
extraction (2) **and** embedding (3) in one pass, invoked only by `transcripts index-embeddings`.

**Why that seam is in the wrong place.** Extraction (2) is what FTS needs, and it is cheap,
deterministic, and API-free — it has the same profile as ingest (1), not as embedding (3). By
fusing extraction into the embedding pipeline, FTS inherits a dependency on the embedding API
that it does not need. The observable consequences:

- A plain `transcripts ingest` makes a session searchable by **neither** tool — the turn rows
  (and their `fts_text`) don't exist until `index-embeddings` runs.
- FTS — a keyword search with no semantic component — cannot work until an embedding-API-dependent
  stage has run. If the embedding provider is unconfigured, rate-limited, or down, FTS over freshly
  captured sessions is dark.
- The `agent_transcripts` table can be fully current while `agent_transcript_turns` lags by days
  (observed 2026-06-08: parent table current to that day, turns frozen ~18 days earlier because
  `index-embeddings` had not run). This is the symptom that exposed the misplaced seam during a
  transcript-search correctness investigation.

**Why it ended up this way: accretion, not design.** The lineage (inferred from references in
the code) is that ingest landed first (raw capture) and per-turn embeddings were added later as a
layer. Because you must have turns extracted _before_ you can embed them,
extraction was materialized _inside_ the embedding pipeline as a convenient prerequisite — rather
than being placed with ingest, where its cost profile says it belongs.

**The schema already anticipates the split.** `agent_transcript_turns.embedding` is **nullable**, and
the semantic search path already guards on `embedding IS NOT NULL`. So "a turn row that exists but is
not yet embedded" is an **already-supported, already-handled state**. Re-cutting the seam therefore
requires **no schema migration** — only a pipeline-wiring change.

## Decision

We will re-cut the pipeline seam from **(1) | (2+3)** to **(1+2) | (3)**:

- **Extraction rides with capture.** The capture entry point (`transcripts ingest`, reached by the
  watcher, the sweep, the SessionEnd fast-path, and the MCP boot sweep) materializes per-turn rows in
  `agent_transcript_turns` (with `fts_text` auto-generated). A captured session is therefore
  **FTS-searchable immediately, with no embedding API call**.
- **Embedding stays the only deferred, API-dependent stage.** A separate backfill fills
  `agent_transcript_turns.embedding` for rows that already exist — idempotent and resumable, run off
  the capture critical path (in the daemon's post-ingest step and/or the sweep, per ADR-017).
  Keeping the expensive, provider-dependent step off the hot path is exactly why the SessionEnd
  fast-path gates embeddings behind an opt-in env var. **Only extraction moves; the
  decision to defer embedding is preserved.**

Concretely, `PerTurnEmbeddingPipeline`'s turn-materialization responsibility moves to the capture
path; what remains of the embedding work becomes a vector-fill over existing rows. The split is owned
and implemented by the cockpit-daemon capture work, which already owns the capture
entry points and the embedding backfill.

We explicitly reject two alternatives:

- **Embed during ingest (fuse all three stages onto the hot path).** Rejected: this couples capture
  reliability to the embedding API — the opposite of ADR-017's reliability goal — and would make every
  watcher append / boot sweep wait on a rate-limited external call.
- **Leave the seam as-is and rely on the backfill being prompt (ADR-017's watcher).** Rejected as the
  _primary_ answer: the watcher does make turns fresh, but it does so by running the API-dependent stage,
  so FTS remains needlessly gated on the embedding provider. The watcher and the seam re-cut are
  complementary — the watcher makes capture _prompt_; the seam re-cut makes FTS _API-independent_.

## Consequences

**Easier:**

- FTS over freshly captured sessions works with no embedding provider configured, and never goes dark
  when the provider is rate-limited or down. The claim "FTS works after ingest, no external
  API" becomes true-by-construction.
- Latency/reliability of the two search modes are decoupled at the data layer: keyword search tracks
  capture; semantic search tracks the embedding backfill. The transcript-search coverage signal already
  reports the gap between them.
- No migration: the change is pipeline wiring against an already-permissive schema.

**Harder / newly committed:**

- `agent_transcript_turns` now has two writers conceptually (extraction at capture; embedding at
  backfill) operating on the same rows. They must compose: extraction inserts/updates text columns;
  the backfill updates only the `embedding` column on existing rows (per-`turn_index` upsert, never
  re-deriving text). The single-writer concurrency guard remains the soft prerequisite for
  overlapping capture + backfill.

  **Extraction also INVALIDATES the embedding when a row's text changes.** "Extraction touches
  text, the backfill touches the vector" holds only while extraction produces the SAME turn
  boundaries every run, and it does not: a past defect fused two model turns into one row, which
  shifts `turn_index` by +1 for every later turn in 23.3% of conversations. If re-extraction
  overwrote turn N's text while preserving turn N's vector, the embedding would describe
  content the row no longer holds — a wrong semantic-search hit with no error anywhere to surface
  it. So extraction's upsert nulls `embedding` when `user_text`/`assistant_text` change and
  preserves it when they do not, and the backfill refills what was nulled. The composition property
  — extraction never COMPUTES a vector, and never discards one that still describes its row —
  is preserved.

- The backfill must select rows where `embedding IS NULL` (or stale) rather than re-extracting from
  JSONB, so it does not redundantly re-materialize turns.
- Extraction now runs on the capture hot path. It is cheap (deterministic JSONL→rows), but the capture
  path's cost rises from "write one JSONB blob" to "write the blob + N turn rows." This is acceptable
  and intended — it is the cost of FTS-on-capture — but it makes capture marginally heavier than the
  pre-split ingest.

## Implementation notes

The seam split is implemented as follows:

- **Extraction half — `turn-writer.ts`.** `writeTurnsForTranscript(db, sessionId, transcript)` extracts
  turns (reusing `extractTurns`) and upserts text/metadata columns and never COMPUTES an embedding: `embedding` is omitted from the insert
  values, a new row starts with NULL, and on conflict the existing vector is preserved when
  `user_text`/`assistant_text` are unchanged and nulled when either changes (see Consequences).
  `extractTurnsForAllTranscripts(db)` is the historical reconciliation. The capture path goes over
  the full merged transcript only at times; see the next note.
- **Capture extracts from the end of a chat (added 2026-12-22).** Going over the whole chat for every
  new line made the cost of a line grow with the length of the chat. The cockpit watcher keeps the
  last lines of each chat in memory (`turn-tail.ts`), extracts the turns that a new line can still
  change, and writes only those (`writeTailTurns`). It first compares the stored turns with the ones
  the kept lines give. When they differ, when nothing is kept yet, or when the launch of a worker
  becomes known, it goes over the whole chat (`writeStoredTurnsForIngest`). Every process without
  a watcher always does.
  - **Implementation note (2026-12-25).** File ingest commits turns first, then runs one tool-call
    projection pass for the whole chat or the changed tail. That pass holds the conversation lock
    while reading, comparing and writing calls. Savepoints isolate failed batches, so the turns
    and successful batches remain and the next ingest retries unfinished work.
    Standalone `writeStoredTurns` instead refreshes calls in the turn
    transaction, including on a paged rebuild. Projection failure rolls back that rebuild. Partial
    turn writes still report their errors and skip standalone projection.
  - **Implementation note (2026-12-25).** After a restart the watcher and its sweep still scan
    the file for forks. They can now rebuild the ending from the last 20 captured lines when
    those match the file and contain a clear turn boundary. An uncertain ending still requires
    the full pass. The sweep captures changes before draining transcript appends for chats
    without cached endings. The next sweep first drains any appends left by an interrupted one.
- **The stored transcript follows later (added 2026-12-22).** Postgres writes the whole JSONB value
  again for each append. A new line is therefore stored in `transcript_lines` and in its turn at once,
  and appended to `agent_transcripts.transcript` after a minute without another line, or after five
  minutes (`stored-transcript.ts`). While lines wait, `ingested_at` is earlier than
  `last_ingested_jsonl_timestamp`; every writer of the two columns keeps to that. Code that needs the
  newest lines from the transcript calls `appendWaitingLines` first. Code that writes turns from it
  uses the same locked append, read and write sequence in both stored-turn entry points.
  Using an older transcript would delete the newest turns.
- **Embedding half — `PerTurnEmbeddingPipeline` is now vector-only.** Its `PipelineRunResult` fields
  changed from transcript-centric (`transcriptsScanned/Processed/Skipped/Errored`, `turnsWritten`) to
  turn-centric: `turnsScanned`, `turnsEmbedded`, `turnsErrored`, `embeddingCallsMade` (now counted **per
  batch** — one `generateEmbeddings` invocation — not per turn). `run()` takes an optional
  `{ agentSessionId }` scope.
- **`transcripts.index-embeddings` command** runs three stages: extraction reconciliation → vector-only
  embedding → summary; its result shape gained an `extraction` field alongside `perTurn` / `summary`.
- **`tool_calls` encoding.** The combined pipeline wrote `JSON.stringify(toolCalls)` into
  the `jsonb` column, double-encoding every row (`jsonb_typeof = 'string'`), which silently broke
  `Array.isArray(tool_calls)` consumers (`agent-spawns-pipeline.findAgentToolCall`). turn-writer passes
  the array directly (`jsonb_typeof = 'array'`); `extractTurnsForAllTranscripts` corrects existing
  double-encoded rows on the next `index-embeddings --all`.

## Implementation notes

Extraction-on-capture covers the FORWARD path, but the HWM-gated capture
mechanisms never re-extract already-ingested sessions — so the ~651 sessions ingested before
the seam split stayed turn-less until a backfill ran. The reconciliation primitive is also
loud about silent failures and safe to run over the full corpus:

- **`writeTurnsForTranscript` return shape.** `Promise<WriteTurnsResult>`, not a bare number — `{ written, nonEmptyYieldedZero, erroredChunks }`:
  - `nonEmptyYieldedZero: boolean` — true when the input transcript was a real, non-empty array
    but `extractTurns` returned zero turns (an extractor-shape mismatch), as opposed to a
    genuinely empty/absent transcript. This case now also WARN-logs
    (`writeTurnsForTranscript: non-empty transcript … yielded zero turns …`) rather than returning
    a bare `0` indistinguishable from "nothing to do."
  - `erroredChunks: number` — count of failed bulk-insert chunks (see below); non-zero means
    `written` under-counts `extractTurns(transcript).length` due to a write failure, not a
    genuinely-empty result.
- **Bulk-upsert instead of per-turn inserts.** A per-turn loop would issue one awaited
  `INSERT … ON CONFLICT` per turn — for a handful of legacy sessions with thousands of turns (up
  to ~4,511 raw lines observed in the 2026-07-20 corpus measurement), thousands of
  serial round-trips to a remote Postgres, enough to consume a full session_exec time budget
  on a SINGLE session. `writeTurnsForTranscript` chunks turns (the chunk size is
  `DEFAULT_TURN_CHUNK_SIZE`, 100 rows; see the Correction below for why it is sized against time)
  and issues one multi-row `INSERT … ON CONFLICT` per chunk, preserving the exact same
  idempotent/embedding-preservation semantics. A chunk that fails to upsert increments
  `erroredChunks` and is WARN-logged rather than silently dropped.
- **`extractTurnsForAllTranscripts` — batched/bounded/resumable.** Loading
  ALL `agent_transcripts` rows in one unbounded `SELECT` before iterating did not complete in 280s
  locally over ~1,584 large-JSONB rows, so it pages through the corpus via keyset
  pagination (`fetchTranscriptPage`, ordered by `agent_session_id`, the table's primary key — no
  new index needed), with `ExtractAllTurnsOptions.batchSize` / `afterId` (resume from a checkpoint)
  / `onBatchComplete` (a callback a caller can use to persist a resume checkpoint after each page).
  `fetchTranscriptPage` executes (awaits) the query explicitly rather than returning the drizzle
  query builder for the caller to implicitly unwrap via `await`.
- **`ExtractAllTurnsResult` carries two further fields:**
  - `nonEmptyYieldedZero: number` — count of transcripts hitting the loud-failure case above (a
    subset of `transcriptsSkipped` when there is no chunk error; if a chunk error ALSO occurred,
    the transcript counts under `transcriptsErrored` instead, per the classification below).
  - `aborted: boolean` — true when the sweep stopped early because a `fetchPage` call itself
    failed (as opposed to reaching a clean end-of-corpus empty page). Without it, a fetch
    failure would be logged but invisible in the returned result — a caller reading only the
    counts could not tell "finished cleanly" from "gave up partway through."
- **Per-transcript classification** (mirrored identically in `extractTurnsForAllTranscripts`'s
  sweep loop and the `transcripts.index-embeddings --conversationId=<uuid>` single-session path):
  `erroredChunks > 0` → `transcriptsErrored` (even if `written > 0` from a partial success — a
  degraded result is not "processed"); else `written === 0` → `transcriptsSkipped` (+
  `nonEmptyYieldedZero` if that also applied); else → `transcriptsProcessed`.
- **Backfill runner — `scripts/backfill-agent-transcript-turns.ts`.** The task-wrapped, dry-run-first
  driver for this reconciliation (`operational-safety-dry-run-first.mdc`): default invocation counts
  zero-turn non-null-transcript rows and compares against the ~651 baseline measured on 2026-07-20,
  STOPping (exit 1, no write) if the count diverges beyond ~2x — the dry-run scope-match gate.
  `--execute` drives `extractTurnsForAllTranscripts` with per-batch progress logging;
  `--after-id=<uuid>` resumes an interrupted run from a checkpoint; `--batch-size=<n>` overrides
  the page size. Running it reconciles the corpus (resumed across several
  invocations for the largest legacy sessions); it took zero-turn non-null-transcript rows in the
  2026-04-27 – 2026-06-08 window from 650 to 0.

## Implementation notes — extraction is a REPLACE, not an additive upsert

This ADR's Decision says extraction "materializes per-turn rows." An additive upsert alone is not
enough: `writeTurnsForTranscript` upserts on `(agent_session_id, turn_index)`, and with nothing
deleting turn rows the write only reaches the indexes the CURRENT extraction produced; any index a
PREVIOUS extraction wrote and this one does not re-emit would survive indefinitely with its stale
content. An additive-only write produced exactly that: **107** `(session, tool_use_id)` pairs appeared in more than one
turn row across **27** conversations, **104 of them byte-identical** in both `user_text` and
`assistant_text`, at turn-index spreads up to **704**. The raw `agent_transcripts.transcript` is
clean — each affected `tool_use` id appears exactly once — so this stage CREATES the duplication
rather than inheriting it from capture.

**The reconciliation.** After a clean write of N turns, the writer deletes that session's rows at
`turn_index >= N`. `turn_index` is contiguous 0..N-1 over the whole transcript, so every row at or
beyond N belongs to a superseded extraction. Two safety properties, both deliberate:

- The delete sits AFTER the non-empty-yielded-zero early return. At zero extracted turns "delete
  everything this extraction did not emit" would erase the session's whole turn history, turning a
  suspected extractor regression into data loss.
- It is skipped when any chunk upsert failed — the write is already known-degraded, and compounding
  it with a delete makes the resulting state harder to reason about. A later clean run reconciles.

**Serialization.** The upsert and the delete run in ONE transaction holding a transaction-scoped
advisory lock keyed on the session (`pg_advisory_xact_lock`), extending the convention
`withDrivenSessionResumeLock` already uses. Without it, overlapping writers for the same session —
the ingest service, the `--all` sweep, and `--session` indexing can all run concurrently — could
have one run delete rows a longer-running peer had just written. Each chunk upsert is wrapped in a
SAVEPOINT so the tolerated PARTIAL write is preserved rather than being rolled back whole.

**Result-shape change.** `WriteTurnsResult` gains `orphansDeleted` (rows removed) and
`orphanDeleteFailed`. A failed delete is classified as an **error**, not a success: a write that
upserted cleanly but could not remove stale rows has left exactly the state this mechanism exists
to prevent. `ExtractAllTurnsResult` aggregates `orphansDeleted` across the sweep. All three callers
— the sweep, `transcripts index-embeddings --session`, and the ingest service — derive their
verdict from the shared `classifyWriteOutcome` rather than restating its conditions, which is how
a restated copy can fall out of step with a newly-added error condition.

## Implementation note (2026-12-25) — explicitly supplied Codex parts

The delayed append described above still applies to Claude Code. When a caller explicitly
supplies ordered Codex parts, `ingestCodexConversation` commits the projected lines, readable
transcript, turns and tool-call projection together through `writeStoredTurns`. A projection
failure rolls back the entire save. Each append supplies the whole history
again so the writer can check the stored prefix. This entry starts no background collection.

## Implementation note (2026-12-25) — explicitly supplied Antigravity steps

For app and CLI histories, `ingestAntigravityConversation` takes the complete ordered step
sequence on every call. It checks the stored transcript and capture prefix, then commits
new captures, the transcript, turns and tool index in one transaction. A concurrent claim
on a new ordinal or a failed projection rolls back the append. An identical replay writes
nothing. That check describes the rows observed under the advisory lock. Writers outside
the lock can still change them after the check.

Only string user and planner prose enters turn text search. Planner tool names are indexed
separately. Human attribution requires both a human origin annotation and separate caller
attestation of the full step key. `USER_EXPLICIT` alone leaves the origin unknown. These
are conventions for supplied data. This entry starts no collection.

## Cross-references

- Related work: the cockpit-daemon transcript capture (owns and implements this split); the
  transcript-search correctness investigation that surfaced the misplaced seam; the SessionEnd
  fast-path (gated embeddings behind an opt-in env var — the deferral this ADR preserves); the
  per-turn embeddings work that introduced `PerTurnEmbeddingPipeline`, the fused stage being split;
  the transcripts substrate; the ingest concurrency guard (soft prerequisite); the MCP boot sweep
  (a capture entry point); the backfill for the ~651 legacy sessions the seam split never
  re-extracted, plus the loud-failure/batching fixes documented above.
- Related ADRs: **ADR-017** (transcript capture — continuous-JSONL watch/sweep; decides _what triggers_
  the pipeline, the orthogonal axis to this ADR's _internal seam_); ADR-013 (filtered vector search —
  the semantic-search read path that already guards on `embedding IS NOT NULL`); ADR-002
  (persistence-provider architecture).
- Code: `packages/domain/src/transcripts/per-turn-embedding-pipeline.ts` (sole writer of
  `agent_transcript_turns`, to be split); `agent-transcript-ingest-service.ts` (the capture entry point
  extraction moves onto); `transcript-fts-service.ts` / `transcript-similarity-service.ts` (the read
  paths); `agent-transcript-turns-schema.ts` (`fts_text` GENERATED, nullable `embedding`).
- Memory: the two-stage-pipeline investigation.
- Origin: 2026-06-08 review of why "FTS works after ingest" was false.

## Correction: "Extract is cheap" was wrong about the WRITE

The operation table above rates Extract **"deterministic"** against Embed's
**"expensive"**. That contrast is right about the _external dependency_ — extraction needs no
embedding API — but a "cheap" rating would be wrong about the _database cost_.

Measured against prod 2026-08-10 (`statement_timeout` = 30s), upserting turn rows:

| rows per statement | session WITH embeddings | session WITHOUT |
| ------------------ | ----------------------- | --------------- |
| 100                | 9.5–17.5s               | 2.4–6.6s        |
| 250                | 20.5–24.8s              | —               |
| 500                | FAILS at 31.2s          | —               |

That is ~100ms/row with embeddings present and ~35ms/row without — so a 600-turn session costs
20–60s of database time.

**Why.** The upsert changes `user_text`/`assistant_text`, so it cannot be a HOT update: each row's
new tuple version must be inserted into every index on the table — the GIN index on the GENERATED
`fts_text` column and, when the row already carries a vector, the HNSW index on `embedding`. Extraction
never COMPUTES an embedding, and it preserves the existing vector when the text is unchanged
(it nulls the vector when the text changes), but the HNSW index is still MAINTAINED, which is where the ~3x gap between the two columns above comes from.

**Operational constraint.** Chunks are sized against the statement timeout, not against Postgres's
~65535 bind-parameter ceiling (a limit this write never approaches). In the measured session with
embeddings, a 500-row statement failed at 31.2s against the 30s timeout; no 500-row result exists
for sessions without embeddings. The default is `DEFAULT_TURN_CHUNK_SIZE` (100 rows); a chunk that
times out is split and retried. A chunk that exhausts its retries writes nothing, is counted in
`erroredChunks`, and suppresses the orphan DELETE (correctly: deleting without the new rows would
lose data), so the session keeps its stale rows. Callers must therefore treat a non-zero
`erroredChunks` as a partial write, never as success. 49 sessions had at least 500 turns, i.e. were
exposed to a chunk of that size, when measured; that is an exposure count, not a count of observed
timeouts.

**Consequence for future work.** Treat extraction as cheap in DEPENDENCIES and expensive in
DATABASE WRITES. Anything that re-materializes turn rows in bulk (a corpus sweep, a re-extraction
after an extractor change, a tree-aware extractor rewrite) is a long-running database operation and
must be sized against the statement timeout. `DEFAULT_TURN_CHUNK_SIZE` in `turn-writer.ts`
carries the measurements, and a chunk that exceeds the timeout is split and retried rather than
abandoned.
