/**
 * Shared `agent_transcripts` stub upsert for minsky_session_links writers
 * (mt#6098 — wrong `claude_code` stubs blocked Codex ingest).
 *
 * Link writers run before full ingest and must record the creating harness so
 * supplied-part writers (`ingestCodexConversation`, etc.) can claim the row.
 * Existing placeholder stubs with the legacy default may be upgraded when still
 * empty.
 */

import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { ConversationId } from "../ids";
import { agentTranscriptsTable } from "../storage/schemas/agent-transcripts-schema";
import { CODEX_HARNESS } from "./transcript-source";

export const CLAUDE_CODE_HARNESS = "claude_code";

/** Placeholder-only value from `recordIngestFailure` — never a real harness. */
export const UNKNOWN_HARNESS = "unknown";

const PLACEHOLDER_HARNESSES_SQL = sql`'claude_code', 'unknown'`;

export function transcriptRowIsEmpty(transcript: unknown): boolean {
  return (
    transcript === null ||
    transcript === undefined ||
    (Array.isArray(transcript) && transcript.length === 0)
  );
}

export function isLinkWriterPlaceholderStub(row: {
  harness: string;
  transcript: unknown;
}): boolean {
  return (
    transcriptRowIsEmpty(row.transcript) &&
    (row.harness === CLAUDE_CODE_HARNESS || row.harness === UNKNOWN_HARNESS)
  );
}

/** Resolve stub harness from the compiled hook's install path (Codex vs Claude). */
export function linkWriterStubHarnessForHookModule(moduleUrl: string): string {
  const path = fileURLToPath(moduleUrl);
  return path.includes(`${sep}.codex${sep}`) ? CODEX_HARNESS : CLAUDE_CODE_HARNESS;
}

export interface AgentTranscriptLinkStubInput {
  agentSessionId: ConversationId;
  harness: string;
  cwd?: string;
  startedAt?: Date;
}

const EMPTY_TRANSCRIPT_GUARD = sql`(
  ${agentTranscriptsTable.transcript} IS NULL
  OR ${agentTranscriptsTable.transcript} = '[]'::jsonb
)`;

/**
 * Insert-or-touch a minimal transcript row for FK ordering. Upgrades harness
 * when the row is still an empty link-writer placeholder.
 */
export async function upsertAgentTranscriptLinkStub(
  db: PostgresJsDatabase,
  input: AgentTranscriptLinkStubInput
): Promise<void> {
  const values = {
    agentSessionId: input.agentSessionId,
    harness: input.harness,
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
  };

  await db
    .insert(agentTranscriptsTable)
    .values(values)
    .onConflictDoUpdate({
      target: agentTranscriptsTable.agentSessionId,
      set: {
        harness: sql`CASE
          WHEN ${EMPTY_TRANSCRIPT_GUARD}
            AND ${agentTranscriptsTable.harness} IN (${PLACEHOLDER_HARNESSES_SQL})
          THEN excluded.harness
          ELSE ${agentTranscriptsTable.harness}
        END`,
        cwd: sql`COALESCE(${agentTranscriptsTable.cwd}, excluded.cwd)`,
        startedAt: sql`COALESCE(${agentTranscriptsTable.startedAt}, excluded.started_at)`,
      },
    });
}
