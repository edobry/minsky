/**
 * Startup Transcript Ingest
 *
 * Fire-and-forget background sweep that ingests new JSONL transcript sessions
 * into `agent_transcripts` on MCP server boot. Follows the same pattern as
 * `tasks/startup-embedding-sweep.ts`.
 *
 * The ingestion is incremental (HWM-gated): already-ingested sessions are
 * no-ops at the DB layer. This achieves ≥95% coverage of recent JSONL sessions
 * without requiring manual `transcripts_ingest --all` invocations.
 *
 * DI readiness: on stdio cold start, container.initialize() runs in the
 * background. getDatabaseConnection() may return null before init completes.
 * This function retries once after a delay to coordinate with the init signal.
 *
 * @see mt#2051 — this file (indexing gap fix)
 * @see mt#1351 — AgentTranscriptIngestService
 * @see mt#1350 — ClaudeCodeTranscriptSource
 */

import { log } from "@minsky/shared/logger";
import { isSqlCapable } from "@minsky/domain/persistence/types";
import type { BasePersistenceProvider } from "@minsky/domain/persistence/types";
import { assertTestEnv } from "@minsky/domain/utils/test-only-seam";

const INIT_RETRY_DELAY_MS = 5_000;

/**
 * Triggers a background transcript ingest sweep for all discoverable sessions.
 *
 * @param persistenceProvider - The persistence provider from the DI container.
 * @param options.initRetryDelayMs - mt#2980: overrides `INIT_RETRY_DELAY_MS` for
 *   the single init-coordination retry in `resolveDb`. Defaults to the real
 *   5s production delay; tests inject a near-zero value to exercise the
 *   retry-once behavior without a real 5s sleep.
 *
 *   Test-only, structurally enforced: supplying `initRetryDelayMs` outside
 *   `NODE_ENV=test` throws via `assertTestEnv` (mt#2980 R2) — the guardrail
 *   the reviewer-bot requested, following the identical pattern already
 *   established in `src/cockpit/routes/events.ts`. The sole production
 *   caller (`src/commands/mcp/start-command.ts`) never passes `options`, so
 *   it is unaffected. `resolveDb` additionally clamps the value to a
 *   non-negative number as basic input validation.
 */
export async function triggerStartupTranscriptIngest(
  persistenceProvider: BasePersistenceProvider,
  options?: { initRetryDelayMs?: number }
): Promise<void> {
  if (!persistenceProvider.capabilities.sql) return;

  if (options?.initRetryDelayMs !== undefined) {
    // mt#2980 R2: initRetryDelayMs exists only so tests can skip the real 5s init
    // retry sleep. Reject it outside NODE_ENV=test (via the shared test-only-seam
    // helper) so production can never run with a shortened retry delay.
    assertTestEnv("triggerStartupTranscriptIngest({ initRetryDelayMs })");
  }

  const db = await resolveDb(persistenceProvider, options?.initRetryDelayMs);
  if (!db) {
    // mt#2192: surface at warn — a skipped boot sweep means NO automatic
    // ingestion ran this boot, which is an operationally interesting signal
    // (not the silent debug-only it was before).
    log.warn("Startup transcript ingest skipped: DB not available after retry");
    return;
  }

  const { ClaudeCodeTranscriptSource } = await import(
    "@minsky/domain/transcripts/claude-code-transcript-source"
  );
  const { AgentTranscriptIngestService } = await import(
    "@minsky/domain/transcripts/agent-transcript-ingest-service"
  );

  const source = new ClaudeCodeTranscriptSource();
  const svc = new AgentTranscriptIngestService(
    db as import("drizzle-orm/postgres-js").PostgresJsDatabase,
    source
  );

  const result = await svc.ingestAll();

  // mt#2192 (SC2): make per-session ingest failures observable rather than
  // silently swallowed. Errored sessions surface at warn; a clean run with
  // new turns stays at debug.
  if (result.sessionsErrored > 0) {
    log.warn("Startup transcript ingest completed with errors", {
      totalIngested: result.totalIngested,
      sessionsProcessed: result.sessionsProcessed,
      sessionsErrored: result.sessionsErrored,
    });
  } else if (result.totalIngested > 0) {
    log.debug("Startup transcript ingest complete", {
      totalIngested: result.totalIngested,
      sessionsProcessed: result.sessionsProcessed,
      sessionsErrored: result.sessionsErrored,
    });
  }
}

async function resolveDb(
  provider: BasePersistenceProvider,
  retryDelayMs: number = INIT_RETRY_DELAY_MS
): Promise<unknown> {
  // Capability, not method presence (mt#4543). `UnconfiguredPersistenceProvider` defines
  // `getDatabaseConnection` and throws from it, so the old `in` check passed for exactly
  // the provider this guard exists to skip — and the throw escaped to the caller where an
  // `undefined` was intended.
  if (!isSqlCapable(provider)) return undefined;

  const first = await provider.getDatabaseConnection();
  if (first) return first;

  // mt#2980 R1: clamp to non-negative — a negative override (malformed input,
  // not a real usage today) must not be passed to setTimeout as a signal that
  // something is misconfigured; treat it as an immediate retry instead.
  await new Promise((r) => setTimeout(r, Math.max(0, retryDelayMs)));
  return provider.getDatabaseConnection();
}
