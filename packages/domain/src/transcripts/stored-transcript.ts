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
import { and, asc, eq, gt, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { log } from "@minsky/shared/logger";

import { getLoggableErrorSummary } from "../errors/index";
import type { ConversationId } from "../ids";
import { agentTranscriptsTable } from "../storage/schemas/agent-transcripts-schema";
import { transcriptLinesTable } from "../storage/schemas/transcript-lines-schema";
import { extractMetadata } from "./metadata-extractor";
import { QUEUED_COMMAND_ATTACHMENT_TYPE, belongsInTranscript } from "./queued-message";
import type { RawTurnLine } from "./transcript-source";

const { ingestedAt, lastIngestedJsonlTimestamp, transcript } = agentTranscriptsTable;

const linesWait = sql<boolean>`coalesce(${ingestedAt} < ${lastIngestedJsonlTimestamp}, false)`;

/** The line types of which the stored transcript holds every line. */
const TURN_LINE_TYPES = ["user", "assistant"];

/**
 * The captured lines that may belong into the stored transcript. Of the queued messages
 * only the principal's do (mt#5947): `belongsInTranscript` decides that, line by line.
 */
const mayBelongInTranscript = or(
  inArray(transcriptLinesTable.lineType, TURN_LINE_TYPES),
  and(
    eq(transcriptLinesTable.lineType, "attachment"),
    sql`${transcriptLinesTable.line} -> 'attachment' ->> 'type' = ${QUEUED_COMMAND_ATTACHMENT_TYPE}`
  )
);

/** When the line was written, if it is one that the stored transcript holds. Otherwise null. */
function turnLineTime(line: RawTurnLine): Date | null {
  if (!belongsInTranscript(line) || typeof line.timestamp !== "string") return null;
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

/** Extract only the incoming lines. Merge with the reference arrays in the same write as the
 * transcript, so a concurrent capture cannot replace references from another batch. */
export function referencesForAppend(lines: RawTurnLine[]) {
  const metadata = extractMetadata(lines);
  const relatedTaskIds = metadata.task_ids;
  const relatedPrNumbers = metadata.pr_numbers.map(String);
  const columns = agentTranscriptsTable;

  // PR numbers are stored as decimal strings. Sort by length and then text to preserve
  // the extractor's numeric ordering without casting existing values to integers.
  function merge(
    column: typeof columns.relatedTaskIds | typeof columns.relatedPrNumbers,
    added: string[],
    order: SQL
  ) {
    return sql`ARRAY(
      SELECT ref FROM (
        SELECT DISTINCT unnest(${column} || ${sql.param(added, column)}::text[]) AS ref
      ) refs ORDER BY ${order}
    )`;
  }

  return {
    insert: { relatedTaskIds, relatedPrNumbers },
    update: {
      ...(relatedTaskIds.length
        ? { relatedTaskIds: merge(columns.relatedTaskIds, relatedTaskIds, sql`ref`) }
        : {}),
      ...(relatedPrNumbers.length
        ? {
            relatedPrNumbers: merge(
              columns.relatedPrNumbers,
              relatedPrNumbers,
              sql`length(ref), ref`
            ),
          }
        : {}),
    },
  };
}

/** Like {@link appendWaitingLines}, for a transaction that holds the chat already. */
export async function appendWaitingLinesLocked(
  tx: PostgresJsDatabase,
  agentSessionId: string
): Promise<number> {
  const chat = eq(agentTranscriptsTable.agentSessionId, agentSessionId as ConversationId);
  const [row] = await tx.select({ linesWait }).from(agentTranscriptsTable).where(chat).limit(1);
  if (!row?.linesWait) return 0;

  const waiting = await loadWaitingLines(tx, agentSessionId);
  await tx
    .update(agentTranscriptsTable)
    .set({
      ...(waiting.length > 0
        ? {
            ...referencesForAppend(waiting).update,
            transcript: sql`COALESCE(${transcript}, '[]'::jsonb) || ${JSON.stringify(waiting)}::jsonb`,
          }
        : {}),
      ingestedAt: sql`GREATEST(clock_timestamp(), ${lastIngestedJsonlTimestamp})`,
    })
    .where(chat);
  return waiting.length;
}

/**
 * The captured lines after the last one that is stored, in file order.
 *
 * A line counts at the first place that has its `uuid`, because Claude Code has written lines
 * into a file twice. What lies between stored lines was dropped in the past and stays out.
 */
async function loadWaitingLines(
  tx: PostgresJsDatabase,
  agentSessionId: string
): Promise<RawTurnLine[]> {
  const lines = transcriptLinesTable;
  const ofChat = eq(lines.agentSessionId, agentSessionId);
  const [row] = await tx
    .select({
      uuids: sql<
        string[] | null
      >`jsonb_path_query_array(COALESCE(${transcript}, '[]'::jsonb), '$[*].uuid')`,
    })
    .from(agentTranscriptsTable)
    .where(eq(agentTranscriptsTable.agentSessionId, agentSessionId as ConversationId))
    .limit(1);
  const captured = await tx
    .select({
      uuid: sql<string | null>`${lines.line} ->> 'uuid'`,
      place: sql<number>`min(${lines.lineOrdinal})`,
    })
    .from(lines)
    .where(and(ofChat, inArray(lines.lineType, TURN_LINE_TYPES)))
    .groupBy(sql`1`);

  const stored = new Set(row?.uuids);
  const lastStored = captured
    .filter(({ uuid }) => uuid !== null && stored.has(uuid))
    .reduce((last, { place }) => Math.max(last, place), -1);
  const firstPlaces = new Set(
    captured.flatMap(({ uuid, place }) => (uuid === null ? [] : [place]))
  );

  const rows = await tx
    .select({ line: lines.line, place: lines.lineOrdinal })
    .from(lines)
    // Queued messages are looked for only behind the last stored user or assistant line:
    // the test reads into each attachment line, and a chat holds many of those.
    .where(and(ofChat, mayBelongInTranscript, gt(lines.lineOrdinal, lastStored)))
    .orderBy(asc(lines.lineOrdinal));
  const isQueued = (line: RawTurnLine): boolean => !TURN_LINE_TYPES.includes(line.type);
  const hisQueued = rows
    .map(({ line }) => line as RawTurnLine)
    .filter((line) => isQueued(line) && belongsInTranscript(line))
    .flatMap(({ uuid }) => (typeof uuid === "string" && !stored.has(uuid) ? [uuid] : []));
  // A queued message counts at its first place too. An earlier copy is looked for only when
  // one of his waits, which is seldom: that search reads into the chat's attachment lines.
  const writtenBefore =
    hisQueued.length === 0
      ? []
      : await tx
          .select({ uuid: sql<string>`${lines.line} ->> 'uuid'` })
          .from(lines)
          .where(
            and(
              ofChat,
              eq(lines.lineType, "attachment"),
              lte(lines.lineOrdinal, lastStored),
              inArray(sql`${lines.line} ->> 'uuid'`, hisQueued)
            )
          );
  const queuedTaken = new Set(writtenBefore.map(({ uuid }) => uuid));
  return rows
    .filter(({ line, place }) => {
      const { uuid } = line as RawTurnLine;
      if (!isQueued(line as RawTurnLine)) return firstPlaces.has(place);
      // A queued message may be stored already although it stands behind that line.
      if (typeof uuid !== "string" || stored.has(uuid) || queuedTaken.has(uuid)) return false;
      queuedTaken.add(uuid);
      return true;
    })
    .map(({ line }) => line as RawTurnLine)
    .filter((line) => turnLineTime(line) !== null);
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
