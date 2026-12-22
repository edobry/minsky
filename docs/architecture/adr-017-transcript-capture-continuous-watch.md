# ADR-017: Transcript Capture — Continuous-JSONL Watch/Sweep over Session-Exit-Event Reliance

## Status

Proposed

## Context

Claude Code session transcripts are the source for the `agent_transcripts` /
`agent_transcript_turns` substrate (the queryable surface behind `transcripts_search` /
`transcripts_search-text`). The question is **what triggers ingestion** so a finished
session becomes searchable promptly and reliably. Three mechanisms were on the table:

- **(A) A `SessionEnd` hook** that ingests the just-finished session.
- **(B) A periodic sweep** that re-scans recently-modified JSONL (cockpit-daemon
  scheduler track).
- **(C) A filesystem watcher** (FSEvents/inotify) on `~/.claude/projects/**/*.jsonl`.

Treating **(A) the SessionEnd hook as the primary event path** and (B) the sweep as a
backstop gets the framing backwards, for two reasons grounded in how Claude Code actually
behaves:

**1. SessionEnd is exit-semantics-dependent, and those semantics are full of holes.**

- The dominant real-world exit for multi-tab workflows is **closing the terminal tab (Cmd+W)**,
  which sends `SIGHUP`. In Claude Code v2.1.163 the foreground process _does_ trap `SIGHUP`
  and run the SessionEnd path — but with caveats: terminal "a process is running" confirmation
  friction, a hook subprocess that can be killed before completion on slow async work
  (issue #41577), and total non-firing under `SIGKILL`, force-quit, and tmux isolation.
- `/clear` DOES fire SessionEnd, with `reason: "clear"`: `conversation_run_state.ended_hint_reason`
  (written by `record-conversation-run-state.ts` on every delivery) holds 340 `clear` rows,
  beside `other` 369, `prompt_input_exit` 50, `logout` 1, `resume` 0; and the hooks reference
  (`https://code.claude.com/docs/en/hooks`) lists `clear` and `resume` among the `reason`
  values. Issue threads (#17885, #6428) claim `/exit` and `/clear` do not fire SessionEnd;
  they describe an older Claude Code. `/exit` is UNMEASURED — no `reason` value distinguishes
  it (`other` may include it). Either way, any design that depends on user exit behavior is
  building on sand: a crash, a SIGKILL, and a SIGHUP that kills the hook mid-ingest still
  deliver nothing. The question is never which polite exits fire.

**2. The transcript JSONL is written continuously, so the data is already on disk.**

Per the official docs ("Sessions are saved continuously to local transcript files as you
work"), each turn is appended to `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` as it
happens — not batched at exit. Therefore **whether SessionEnd fires only affects how _soon_ a
session is searchable, never _whether_ it is recoverable.** The worst case from a missed
SessionEnd is a single dangling `tool_use` without its `tool_result` (a killed-mid-tool tail),
which is read-up-to-last-complete-line recoverable.

**Prior art is unanimous.** atuin (history recording lives in a continuous-write daemon
rather than the shell exit lifecycle, because exit hooks are unreliable), asciinema (append-only
newline-delimited events; partial files are valid), OpenTelemetry (exit-time flush is
documented-unreliable; periodic export is the norm), and log shippers (Filebeat/Fluentd —
watch append-only files, ingest from last offset) all converge on **continuous-write +
watch/sweep**, away from exit-hook reliance.

This is an instance of Minsky's house reliability default (`decision-defaults.mdc §Reliability:
sweeper, not durable queue` / reconciliation-over-replication): don't depend on cooperative
shutdown; depend on durable incremental state plus reconciliation.

## Decision

We will make **continuous-JSONL capture the reliability backbone of transcript ingestion, and
relegate the SessionEnd hook to a non-load-bearing latency optimization.**

Concretely:

- The **reliability owner is the cockpit daemon**, capturing from the
  incrementally-written JSONL under `~/.claude/projects/`. Its primary mechanism is a
  **filesystem watcher (FSEvents/inotify) that ingests-on-append from each file's last offset**,
  with a **periodic full sweep as the backstop** for missed FS events and sessions that predate
  the watcher. Both mechanisms are independent of how (or whether) a session exits.
- The **`SessionEnd` hook is retained as a cheap belt-and-suspenders
  fast-path** for graceful exits, but it is explicitly **not** the coverage guarantee.
- A **`SessionStart` hook** (which fires reliably) gives the daemon a live registry of active
  sessions to watch and lets the cockpit display ingestion freshness per active session.
- **Capture must be independent of how the user ends sessions.** We will **not** nudge users
  toward `/exit` or any particular teardown ritual; the user's tab-cycling + Cmd+W workflow is
  treated as a fixed input, not a behavior to correct.

All paths converge on the same idempotent, high-watermark-gated `transcripts ingest` entry
point, so overlap between watcher, sweep, hook, and the MCP boot sweep is harmless.

## Consequences

**Easier:**

- Coverage no longer depends on the unreliable, hole-ridden SessionEnd surface — a session is
  recoverable regardless of crash, `SIGKILL`, tmux, `/exit`, `/clear`, or force-quit.
- Latency and reliability are decoupled: the watcher gives near-real-time freshness, the sweep
  guarantees completeness, the hook is a bonus on graceful exits.
- The design matches established prior art and Minsky's own reconciliation default, so it
  generalizes to other harnesses (Cursor, etc.) that also write incremental session logs.

**Harder / newly committed:**

- The daemon must implement a file-watcher with per-file offset tracking plus a reconciling
  sweep — more moving parts than a single exit hook.
- The ingest pipeline must tolerate the **incomplete-final-exchange artifact** (dangling
  `tool_use` with no `tool_result`) from sessions killed mid-tool, reading up to the last
  complete exchange.
- Concurrent writers (watcher + sweep + hook + boot sweep) can overlap; the single-writer
  concurrency guard (`pg_advisory_lock`) is a soft prerequisite.
- The reliability guarantee is bounded by the daemon being alive. If the daemon is down, the
  MCP boot sweep remains the floor; full freshness resumes when the daemon restarts.

## Implementation status

Implemented under the cockpit-daemon transcript-capture umbrella:

- **Primary watcher:** recursive `fs.watch` over
  `~/.claude/projects/**/*.jsonl` with per-file offset tracking
  (`JsonlTailer`), ingest-on-append via the idempotent `ingestSession`. Health
  on the cockpit `/api/health` `transcriptWatcher` field.
- **Sweep backstop:** `startTranscriptSweepBackstop`
  (`src/cockpit/transcript-sweep-backstop.ts`, its own module because the
  file it was previously in reached the `max-lines` ceiling) runs a full-discovery
  `ingestAll()` on a **configurable cadence** (default 30m, env
  override `MINSKY_TRANSCRIPT_SWEEP_INTERVAL_MS`), fail-open. Health on the
  cockpit `/api/health` `transcriptSweep` field (counts + ISO timestamps only;
  redacted — no paths / no raw error strings). Observability is on the
  same-process `/api/health` rather than `debug_systemInfo` (which runs in the
  MCP-server process and would read zero for cockpit-process state). See
  `docs/architecture/cockpit.md` for the operational detail.

- **Cross-restart tick journal:** the `transcriptSweep` counters above
  are all PROCESS-scoped, and the tray restarts the daemon on every merge
  touching `src/cockpit/**` or `packages/**` — observed at 23 boots in
  one working day, a median 13.4 minutes apart, against a 30-minute cadence whose
  ingest pass alone takes ~12 minutes. `transcriptSweep.acrossRestarts` records every
  ingest tick's start and how it ended, in a local state file that outlives the process; the
  embedding backfill has its own journal (`acrossRestarts` under the backfill health entry) and no
  ingest-tick field records whether the backfill ran. Two notes on this ADR's own terms.
  **The redaction convention holds** — counts, ISO timestamps, a pid and an
  outcome enum; no paths, no raw error strings. **And the two-mechanism
  redundancy above covers INGEST only:** the embedding backfill has no
  watcher-side path, so the sweep is its ONLY mechanism. That asymmetry is a
  consequence of this ADR's decision rather than a departure from it.

  A delayed backfill costs embedding freshness, not embeddings. One bounded run (2,000 candidates)
  has capacity for a median day's intake; a median does not bound peak intake, and a tick that
  never runs drains nothing. One backlog sample (919 pending turns, after nine consecutive days that
  were fully drained) is evidence of that capacity at that time, not a guarantee of backlog size.

- **The backfill is its own sweep:** the vector-only `index-embeddings` backfill has its own
  `createIntervalSweeper` registration, its own 10-minute cadence and its own 20-minute tick
  timeout. It does not run as a phase of the ingest sweep tick, because a shared tick lets ingest
  latency and early returns starve the backfill: the ~45-second backfill job runs behind a
  ~12-minute ingest pass, in a daemon whose sampled median lifetime was 13.4 minutes, and an early
  return in that tick skips it (sample: 0 of 4 coupled ticks reached it). The 20-minute timeout derives from a measured ~8 s batch latency; an earlier ~45 s
  estimate, sized on ~2KB payloads, is ~18x optimistic for real transcript turns and is not the basis
  for the timeout. This does not change ADR-017's decision: the
  sweep remains the BACKSTOP for ingest, and the watcher remains the primary capture path. It
  gives the backfill a mechanism of its own rather than a slot inside someone else's.

All of these compose with the MCP boot sweep and the SessionEnd
fast-path; overlap is harmless (per-`turn_index` upsert, a lock per chat, and lines known by their
place in the file; a timestamp high-water mark until 2026-12-22). The
single-writer guard remains the soft prerequisite for the overlap.

## Cross-references

- Related components: the SessionEnd hook fast-path, the cockpit-daemon watcher + sweep
  (the reliability backbone), the MCP boot sweep (the floor), the ingest concurrency guard
  (soft prerequisite), the transcripts substrate, the context-inspector consumer, and the
  harness-host program umbrella.
- Related ADRs: ADR-014 (cockpit-daemon lifecycle ownership) — the daemon this capture work
  runs inside; ADR-002 (persistence-provider architecture) — the single-owner-with-pluggable-
  backends shape this mirrors for capture mechanisms.
- External: Claude Code hooks reference and sessions docs (continuous JSONL writes);
  issues #17885 / #6428 (`/exit`, `/clear` don't fire SessionEnd — superseded for `/clear`:
  it does; `/exit` unmeasured), #41577 (async hooks killed
  before completion), #18880 (incomplete JSONL on mid-tool kill), #43058 (no active-session
  query API). Prior art: atuin daemon architecture, asciicast v3 format, OpenTelemetry
  shutdown-flush guidance.
