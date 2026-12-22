/**
 * Appending to `agent_transcripts.transcript` at intervals (mt#5974).
 *
 * Postgres stores the whole transcript again whenever one line is added to it: 19 MB of
 * disk writes for a transcript of 32 MB. New lines are therefore stored one by one in
 * `transcript_lines` right away, and appended to the transcript in one go later.
 *
 * While lines wait, `ingested_at` is earlier than `last_ingested_jsonl_timestamp`;
 * otherwise it is not. Every write to one of the two columns has to keep to that.
 *
 * Whoever needs the newest lines from the transcript calls {@link appendWaitingLines}
 * first. Writes for one chat are serialized by {@link lockChat}.
 */
import { and, asc, desc, eq, gt, inArray, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { log } from "@minsky/shared/logger";

import { getLoggableErrorSummary } from "../errors/index";
import type { ConversationId } from "../ids";
import { agentTranscriptsTable } from "../storage/schemas/agent-transcripts-schema";
import { transcriptLinesTable } from "../storage/schemas/transcript-lines-schema";
import type { RawTurnLine } from "./transcript-source";

const { ingestedAt, lastIngestedJsonlTimestamp, transcript } = agentTranscriptsTable;

const linesWait = sql<boolean>`coalesce(${ingestedAt} < ${lastIngestedJsonlTimestamp}, false)`;

/** The line types that the stored transcript holds. */
const TURN_LINE_TYPES = ["user", "assistant"];

/** When the line was written, if it is one that the stored transcript holds. Otherwise null. */
function turnLineTime(line: RawTurnLine): Date | null {
  if (!TURN_LINE_TYPES.includes(line.type) || typeof line.timestamp !== "string") return null;
  const time = new Date(line.timestamp);
  return Number.isNaN(time.getTime()) ? null : time;
}

/** Tells this advisory lock from the others on the same database (mt#3514). */
const CHAT_LOCK_NAMESPACE = 3_514_001;

/** Waits until no other transaction writes this chat, and holds the chat until the commit. */
export async function lockChat(tx: PostgresJsDatabase, agentSessionId: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${CHAT_LOCK_NAMESPACE}, hashtext(${agentSessionId}))`
  );
}

/**
 * The two time columns after an ingest that stored lines but did not append them.
 *
 * @param latest - The latest time among the new lines, if any has one.
 * @param turnLinesWait - Whether some of the new lines belong into the transcript.
 */
export function timesWithoutAppend(
  latest: Date | null,
  turnLinesWait: boolean
): { lastIngestedJsonlTimestamp: SQL; ingestedAt: SQL } {
  const reached = sql`GREATEST(${lastIngestedJsonlTimestamp}, ${latest?.toISOString() ?? null}::timestamptz)`;
  return {
    lastIngestedJsonlTimestamp: reached,
    ingestedAt: turnLinesWait
      ? sql`LEAST(${ingestedAt}, ${reached} - interval '1 millisecond')`
      : sql`CASE WHEN ${linesWait} THEN ${ingestedAt} ELSE GREATEST(${ingestedAt}, ${reached}) END`,
  };
}

/** Appends the lines of one chat that wait. Returns how many there were. */
export async function appendWaitingLines(
  db: PostgresJsDatabase,
  agentSessionId: string
): Promise<number> {
  const [row] = await db
    .select({ linesWait })
    .from(agentTranscriptsTable)
    .where(eq(agentTranscriptsTable.agentSessionId, agentSessionId as ConversationId))
    .limit(1);
  if (!row?.linesWait) return 0;

  return db.transaction(async (tx) => {
    await lockChat(tx, agentSessionId);
    return appendWaitingLinesLocked(tx, agentSessionId);
  });
}

/** Like {@link appendWaitingLines}, for a transaction that holds the chat already. */
export async function appendWaitingLinesLocked(
  tx: PostgresJsDatabase,
  agentSessionId: string
): Promise<number> {
  const chat = eq(agentTranscriptsTable.agentSessionId, agentSessionId as ConversationId);
  const [row] = await tx
    .select({
      linesWait,
      lastUuid: sql<string | null>`CASE WHEN ${linesWait} THEN ${transcript} -> -1 ->> 'uuid' END`,
    })
    .from(agentTranscriptsTable)
    .where(chat)
    .limit(1);
  if (!row?.linesWait) return 0;

  const waiting = await loadWaitingLines(tx, agentSessionId, row.lastUuid);
  await tx
    .update(agentTranscriptsTable)
    .set({
      ...(waiting.length > 0
        ? {
            transcript: sql`COALESCE(${transcript}, '[]'::jsonb) || ${JSON.stringify(waiting)}::jsonb`,
          }
        : {}),
      ingestedAt: sql`GREATEST(clock_timestamp(), ${lastIngestedJsonlTimestamp})`,
    })
    .where(chat);
  return waiting.length;
}

/** The captured lines after the last one of the stored transcript, in file order. */
async function loadWaitingLines(
  tx: PostgresJsDatabase,
  agentSessionId: string,
  lastUuid: string | null
): Promise<RawTurnLine[]> {
  const isLast = eq(uuidOf(transcriptLinesTable.line), lastUuid);
  const last =
    (await latestOrdinal(tx, agentSessionId, isLast)) ??
    // The last stored line was never captured: the file was cut, and the line took a place
    // that was taken. Then the captured lines before it tell where to go on.
    (await latestOrdinal(tx, agentSessionId, isStored(agentSessionId))) ??
    -1;
  const rows = await tx
    .select({ line: transcriptLinesTable.line })
    .from(transcriptLinesTable)
    .where(
      and(
        eq(transcriptLinesTable.agentSessionId, agentSessionId),
        inArray(transcriptLinesTable.lineType, TURN_LINE_TYPES),
        gt(transcriptLinesTable.lineOrdinal, last)
      )
    )
    .orderBy(asc(transcriptLinesTable.lineOrdinal));
  return rows.map(({ line }) => line as RawTurnLine).filter((line) => turnLineTime(line) !== null);
}

const uuidOf = (line: SQL | AnyPgColumn): SQL => sql`${line} ->> 'uuid'`;

/** Whether a captured line is in the stored transcript. */
const isStored = (agentSessionId: string): SQL =>
  sql`${uuidOf(transcriptLinesTable.line)} IN (
    SELECT ${uuidOf(sql`jsonb_array_elements(${transcript})`)} FROM ${agentTranscriptsTable}
    WHERE ${agentTranscriptsTable.agentSessionId} = ${agentSessionId})`;

/** The place in the file of the chat's latest captured line that meets a condition. */
async function latestOrdinal(
  tx: PostgresJsDatabase,
  agentSessionId: string,
  condition: SQL
): Promise<number | undefined> {
  const [found] = await tx
    .select({ lineOrdinal: transcriptLinesTable.lineOrdinal })
    .from(transcriptLinesTable)
    .where(and(eq(transcriptLinesTable.agentSessionId, agentSessionId), condition))
    .orderBy(desc(transcriptLinesTable.lineOrdinal))
    .limit(1);
  return found?.lineOrdinal;
}

/** Appends what waits in any chat, for example after a process stopped before it could. */
export async function appendAllWaitingLines(db: PostgresJsDatabase): Promise<void> {
  const chats = await db
    .select({ agentSessionId: agentTranscriptsTable.agentSessionId })
    .from(agentTranscriptsTable)
    .where(linesWait);
  // eslint-disable-next-line custom/no-db-call-in-loop -- each chat under its own lock; only what a stopped process left
  for (const { agentSessionId } of chats) {
    try {
      await appendWaitingLines(db, agentSessionId);
    } catch (err) {
      log.warn(`Could not append the waiting lines of session ${agentSessionId}`, {
        error: getLoggableErrorSummary(err),
      });
    }
  }
}
