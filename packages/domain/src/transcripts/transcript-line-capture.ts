/**
 * Full-fidelity raw-line capture into `transcript_lines` (ADR-045, mt#4573).
 *
 * The ingest service fans one file read out to three destinations. Two of them
 * — the transcript jsonb and the attachments table — hold only the types that a
 * per-source filter retains, which leaves out roughly a quarter of every
 * transcript. This module owns the third: every parsed line, verbatim, keyed by
 * position in file.
 *
 * That position also tells the ingest which lines are new, for all three (mt#5974).
 *
 * @see packages/domain/src/storage/schemas/transcript-lines-schema.ts
 * @see mt#4573
 */

import { eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import {
  transcriptLinesTable,
  type NewTranscriptLineRecord,
} from "../storage/schemas/transcript-lines-schema";

/**
 * Rows per `transcript_lines` INSERT. A session's first capture is the whole
 * file, and at four columns per row Postgres's 65535-parameter ceiling is
 * reached around 16k lines — well inside the corpus, whose largest transcripts
 * run to tens of thousands of lines.
 */
const CAPTURE_INSERT_CHUNK_SIZE = 500;

/**
 * Highest `line_ordinal` already captured for this session, or -1 when it has
 * no captured lines yet.
 */
export async function readCapturedOrdinalHighWater(
  db: PostgresJsDatabase,
  agentSessionId: string
): Promise<number> {
  const rows = await db
    .select({ maxOrdinal: sql<number | null>`max(${transcriptLinesTable.lineOrdinal})` })
    .from(transcriptLinesTable)
    .where(eq(transcriptLinesTable.agentSessionId, agentSessionId));
  return rows[0]?.maxOrdinal ?? -1;
}

/** Insert captured raw lines, in chunks. */
export async function writeCapturedLines(
  db: PostgresJsDatabase,
  rows: NewTranscriptLineRecord[]
): Promise<void> {
  for (let i = 0; i < rows.length; i += CAPTURE_INSERT_CHUNK_SIZE) {
    await db
      .insert(transcriptLinesTable)
      .values(rows.slice(i, i + CAPTURE_INSERT_CHUNK_SIZE))
      .onConflictDoNothing();
  }
}
