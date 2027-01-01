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

import type { RawTurnLine } from "./transcript-source";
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

/** The last captured line with a `uuid`, and how many lines follow it. */
export interface CapturedEnd {
  uuid: string;
  linesAfter: number;
}

/**
 * The ends of all chats that need nothing but new lines. Left out are chats that were never
 * checked for two writers, that are given up on, or whose turns are not written: an ingest
 * deals with all three.
 */
export async function loadCapturedEnds(db: PostgresJsDatabase): Promise<Map<string, CapturedEnd>> {
  const rows = await db.execute<{ id: string; uuid: string; lines_after: number }>(sql`
    SELECT t.agent_session_id AS id, named.uuid, last.line_ordinal - named.line_ordinal AS lines_after
    FROM agent_transcripts t
    CROSS JOIN LATERAL (
      SELECT line_ordinal FROM transcript_lines
      WHERE agent_session_id = t.agent_session_id
      ORDER BY line_ordinal DESC LIMIT 1
    ) last
    CROSS JOIN LATERAL (
      SELECT line_ordinal, line ->> 'uuid' AS uuid FROM transcript_lines
      WHERE agent_session_id = t.agent_session_id AND line ? 'uuid'
      ORDER BY line_ordinal DESC LIMIT 1
    ) named
    WHERE t.divergence_checked_at IS NOT NULL
      AND t.ingest_quarantined_at IS NULL
      AND t.ingest_last_error IS NULL
  `);
  return new Map(rows.map((row) => [row.id, { uuid: row.uuid, linesAfter: row.lines_after }]));
}

/** Whether the last lines of a file are the last captured ones. */
export function endsWith(lines: RawTurnLine[], end: CapturedEnd): boolean {
  const last = lines.findLastIndex((line) => typeof line.uuid === "string");
  return lines[last]?.uuid === end.uuid && lines.length - 1 - last === end.linesAfter;
}

/** A strict append must run in the caller's transaction so conflicts roll back every chunk. */
export async function writeCapturedLines(
  db: PostgresJsDatabase,
  rows: NewTranscriptLineRecord[],
  conflict: "ignore" | "reject" = "ignore"
): Promise<void> {
  for (let i = 0; i < rows.length; i += CAPTURE_INSERT_CHUNK_SIZE) {
    const chunk = rows.slice(i, i + CAPTURE_INSERT_CHUNK_SIZE);
    const insert = db.insert(transcriptLinesTable).values(chunk).onConflictDoNothing();
    if (conflict === "ignore") {
      await insert;
    } else {
      const inserted = await insert.returning({ ordinal: transcriptLinesTable.lineOrdinal });
      if (inserted.length !== chunk.length) throw new Error("Concurrent transcript capture");
    }
  }
}
