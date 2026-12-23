# Session-End Transcript Ingest Hook

> Full narration, cross-references, and worked examples for this hook/guard, which the compiled
> rule corpus (`.minsky/rules/hook-files.mdc`) carries only as a terse index entry. This file is
> the durable detail.

A `SessionEnd` hook that ingests the just-finished Claude Code session's
transcript into the `agent_transcripts` substrate so finished sessions are
searchable promptly. Without it, ingestion fires ONLY on MCP server
boot (a fire-and-forget best-effort sweep) or via a manual
`transcripts_ingest` — so a session that finished while the server was already
running would stay unsearchable until the next successful boot sweep, and a session could be
missing from the DB and only locatable by grepping raw JSONL.

**Hook file:** `.claude/hooks/transcript-ingest-on-session-end.ts`

**How it works:**

1. Reads the SessionEnd hook input, hands it to a detached worker (a second
   copy of the same script, in its own process group), and exits in about 35 ms.
   The steps below run in that worker, which the harness neither
   waits for nor kills. If the worker cannot be spawned, the hook skips the
   work and writes one stderr line naming the spawn error; the watcher and
   periodic sweep below ingest the session instead. Running the ingest in the
   hook process would break the 3s bound Codex enforces.
2. Runs `minsky transcripts ingest --session=<id> --harness=claude_code --ended`.
   The ingest is HWM-gated and incremental (a cheap no-op for an
   already-ingested session). FTS search (`transcripts_search-text`) works
   immediately after a successful ingest; no external API is needed.
3. Optionally (opt-in) runs `minsky transcripts index-embeddings --session=<id>`
   so semantic `transcripts_search` is populated too — best-effort, default OFF.
4. Appends one JSON record per run to
   `<state-dir>/transcript-ingest-hook-log.jsonl` (the observability surface).

**The `--ended` flag — SessionEnd-only termination evidence.**
`agent_transcripts.ended_at` asserts that a conversation TERMINATED, and it is
populated only when an ingest call carries positive evidence of termination.
This hook is that one caller: the harness's own SessionEnd lifecycle event is
the evidence, so the hook's ingest invocation passes `--ended` (single-session
mode only — it has no meaning for an `--all` sweep). Every OTHER ingest path —
the MCP boot sweep, the cockpit transcript watcher, the cadence sweep,
and any manual `transcripts ingest` — MUST omit the flag: an ingest that
unconditionally stamps `endedAt` with the latest observed line timestamp makes
the field mean "last observed" while its name asserts "ended" (50/50 context-inspector
rows carried non-null `endedAt` under that behavior, including live conversations). A routine
sweep passing `--ended` would reintroduce exactly that false-termination assertion. "Last
observed" is available separately as `lastIngestedJsonlTimestamp` (surfaced to the
cockpit as `lastActivityAt`). A stale/duplicate SessionEnd delivery is safe:
a non-`--ended` ingest never regresses an already-recorded `endedAt`.

**Observability (the de-silenced boot sweep):** alongside the hook, the boot
sweep's failures are surfaced — `startup-transcript-ingest.ts` logs
DB-unavailable skips and errored-session runs at `warn`, and `start-command.ts`'s
catch on the boot sweep logs the failure at `warn`. A failed ingest leaves an
operator-findable signal rather than vanishing.

**Reliability boundary (Covers / Does NOT cover)** — enumerated from measured
SessionEnd deliveries, not from assumed exit semantics:

- **Covers** conversations whose SessionEnd fires. Measured in
  `conversation_run_state.ended_hint_reason` (written by
  `record-conversation-run-state.ts` on every delivery, 760 rows at the time of
  measurement): `clear` 340 — so **`/clear` DOES fire SessionEnd**, contrary to
  ADR-017's original reading of Claude Code issues #17885/#6428 — `other` 369,
  `prompt_input_exit` 50, `logout` 1, `resume` 0. The hooks reference
  (`https://code.claude.com/docs/en/hooks`) lists `clear` and `resume` among the
  `reason` values; `resume` is listed there and never observed in those 760
  rows, so treat it as a documented-but-unmeasured value, not as coverage.
- **Does NOT cover** a crash / SIGKILL (the event never fires); a machine
  shutdown or sleep while the detached worker is still running (a delivered
  SessionEnd is still not a completed ingest); a Codex conversation, whose
  transcript format the ingest does not read; **`/exit`, which is UNMEASURED** — no `reason` value distinguishes
  it, `other` may include it, and the issues above say it does not fire; a
  mid-tool kill, whose tail is a dangling `tool_use` with no `tool_result`
  (#18880) that the ingest reads up to; and the default semantic-embed
  backfill. All are backstopped by the MCP boot sweep and the cadence
  sweep (the periodic sweep in the cockpit daemon).

Per ADR-017 the watcher + sweep are the coverage **guarantee**; this hook is the
non-load-bearing **latency optimization** for the exits that do fire. Do not
read a SessionEnd delivery as proof a conversation ended cleanly, nor its
absence as proof it did not.

**Always exits 0.** SessionEnd is a no-decision-control event; the hook must
never block session teardown. The settings.json timeout (45s) now bounds only
the hand-off. A SIGHUP from closing the tab (#41577) and Codex's 3s SessionEnd
clamp both reach the hook process, not the worker. The ingest budget inside the
worker is unchanged.

**Override mechanism:** Set `MINSKY_SKIP_TRANSCRIPT_INGEST_HOOK=1` (or
`true` / `yes`) to skip the hook (emits a non-JSON audit line to stdout). Set
`MINSKY_TRANSCRIPT_INGEST_HOOK_EMBED=1` to opt in to the synchronous embedding
step (default OFF).

**Env-var registration:** both `MINSKY_SKIP_TRANSCRIPT_INGEST_HOOK` and
`MINSKY_TRANSCRIPT_INGEST_HOOK_EMBED` are registered in `HOOK_ONLY_ENV_VARS` at
`packages/domain/src/configuration/sources/environment.ts` per the
`custom/no-unregistered-minsky-env-var` ESLint rule. The override
env-var names' source of truth lives in the hook file as exported constants
(`TRANSCRIPT_INGEST_OVERRIDE_ENV`, `TRANSCRIPT_INGEST_EMBED_ENV`).

**Verification artifact:** `scripts/smoke-transcript-ingest-hook.ts` live-verifies
the end-to-end SessionEnd-payload → CLI ingest → observable-log → DB-reachable
chain (env-gated; skips gracefully without `minsky` or a discoverable session).

**Cross-references:**

- The cockpit-daemon cadence sweep is the periodic backstop + default
  semantic-embed backfill.
- The boot-time ingest sweep is the other automatic trigger.
- `ingestAll()` has a single-writer concurrency guard (a soft prerequisite once
  multiple triggers overlap).
- The `custom/no-unregistered-minsky-env-var` ESLint rule + `HOOK_ONLY_ENV_VARS` form the
  env-var registration contract.
