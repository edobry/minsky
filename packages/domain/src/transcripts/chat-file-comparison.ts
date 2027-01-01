/**
 * Compares chat files with what the database holds of them (mt#6099).
 *
 * Lines were lost in two ways before 22 December 2026, and nothing reported either: a
 * line missing in `transcript_lines`, and a line that stood there but was left out of the
 * readable chat (`agent_transcripts.transcript`) and of its turns. Both gave a chat that
 * looked complete. Once a day a sample of chats is read from its files and compared.
 *
 * What it costs: the sampled files are read once, one after the other, in pieces. The
 * database answers three queries for the whole sample. Two read indexes only; the third
 * takes the `uuid` out of each sampled chat's stored transcript, which makes Postgres
 * read that transcript. That is the reason for a sample and for once a day.
 *
 * Does NOT see: chats outside the sample; a stored line whose content differs from the
 * file's; lines written before {@link COMPARED_SINCE_MS} or more than a week ago; turns
 * of chats begun before that date or larger than {@link MAX_TURN_FILE_BYTES}; chats whose
 * last ingest failed (their lines are not counted as lost; the job names them in its log
 * with the number of lines, and the failure shows on `/api/health`).
 */
import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { readJsonlObjects, type JsonlOpenOptions } from "./jsonl-lines";
import type { ChatFile } from "./save-delay";
import type { RawTurnLine } from "./transcript-source";
import { belongsInTranscript } from "./queued-message";
import { extractTurns } from "./turn-extractor";

const HOUR_MS = 3_600_000;

/**
 * Older lines were stored by code that dropped lines by their time (repaired by mt#5974,
 * mt#6018 and mt#6068, merged on 22 December 2026). What it left out stays out until
 * mt#6076 repairs it, and would be reported every day.
 */
export const COMPARED_SINCE_MS = Date.parse("2026-12-23T00:00:00.000Z");

/** A lost line is reported for this long, then no more. */
const REPORTED_FOR_MS = 7 * 24 * HOUR_MS;

/** A chat is in the sample only if its file changed within this time. */
const CHANGED_WITHIN_MS = 24 * HOUR_MS;
/** Written right now: the lines of the last minutes go the live way. */
const BUSY_WITHIN_MS = 600_000;
/**
 * Not written for this long: every line must be stored. The sweep that stores what the
 * watcher missed runs every 30 minutes; this is two of its rounds.
 */
export const QUIET_AFTER_MS = HOUR_MS;

const BUSY_CHATS = 4;
const LARGE_CHATS = 3;
/** The large ones are drawn from this many of the largest, so that they change by the day. */
const LARGEST_POOL = 10;
const QUIET_CHATS = 5;

/**
 * Turns are compared only for files up to this size: all turn lines of a chat are held
 * at once for it. Lines and the readable chat are compared for every size.
 */
export const MAX_TURN_FILE_BYTES = 32 * 1024 * 1024;

/** How many missing places are asked for by name, over all chats. */
const MAX_MISSING_PLACES = 2_000;

export type ChatKind = "busy" | "large" | "quiet";
export interface SampledChat {
  file: ChatFile;
  kind: ChatKind;
}

/** Picks the chats to compare: some that are written now, some large, some quiet. */
export function sampleChats(
  files: readonly ChatFile[],
  nowMs: number,
  random: () => number = Math.random
): SampledChat[] {
  const chosen = new Map<string, SampledChat>();
  const draw = (pool: ChatFile[], count: number, kind: ChatKind) => {
    const left = pool.filter((file) => !chosen.has(file.path));
    for (let i = 0; i < count && left.length > 0; i++) {
      const [file] = left.splice(Math.floor(random() * left.length), 1);
      if (file) chosen.set(file.path, { file, kind });
    }
  };
  const age = (file: ChatFile) => nowMs - file.mtimeMs;
  const changed = files.filter((file) => age(file) < CHANGED_WITHIN_MS && file.size > 0);
  draw(
    changed.filter((file) => age(file) < BUSY_WITHIN_MS),
    BUSY_CHATS,
    "busy"
  );
  draw([...changed].sort((a, b) => b.size - a.size).slice(0, LARGEST_POOL), LARGE_CHATS, "large");
  draw(
    changed.filter((file) => age(file) > QUIET_AFTER_MS),
    QUIET_CHATS,
    "quiet"
  );
  return [...chosen.values()];
}

type TurnShape = [hasUser: boolean, hasAssistant: boolean, toolCalls: number];

/** What a chat file holds, without its text. */
export interface ChatSnapshot {
  id: string;
  kind: ChatKind;
  /** Whether the file was not written for {@link QUIET_AFTER_MS}. */
  isQuiet: boolean;
  /** Lines that parse. The place of a line is its number among them, from 0. */
  lines: number;
  /** When each place was written, by the line or by the nearest one before that says. */
  times: number[];
  /** The lines that the readable chat holds: `uuid` to the first place that has it. */
  turnLines: Map<string, number>;
  /** Null when the turns are not compared. */
  turns: TurnShape[] | null;
}

const isTurnLine = (line: RawTurnLine): boolean =>
  belongsInTranscript(line) &&
  typeof line.uuid === "string" &&
  typeof line.timestamp === "string" &&
  !Number.isNaN(Date.parse(line.timestamp));

/** Reads one chat file. Throws when the file is replaced or cut during the read. */
export async function snapshotChat(
  { file, kind }: SampledChat,
  id: string,
  nowMs: number,
  open?: JsonlOpenOptions["open"]
): Promise<ChatSnapshot> {
  const times: number[] = [];
  const turnLines = new Map<string, number>();
  const kept: RawTurnLine[] = [];
  const wantsTurns = file.size <= MAX_TURN_FILE_BYTES;
  let last = 0;

  const objects = readJsonlObjects(file.path, undefined, { open, throwOnOpenError: true });
  for await (const object of objects) {
    const line = object as RawTurnLine;
    const time = typeof line.timestamp === "string" ? Date.parse(line.timestamp) : NaN;
    if (!Number.isNaN(time)) last = time;
    const place = times.push(last) - 1;
    if (!isTurnLine(line) || turnLines.has(line.uuid as string)) continue;
    turnLines.set(line.uuid as string, place);
    if (wantsTurns) kept.push(line);
  }

  const begunAt = times.find((time) => time > 0) ?? 0;
  // Lines before the first one that says its time were written no later than that one.
  for (let place = 0; place < times.length && times[place] === 0; place++) times[place] = begunAt;
  const turns =
    wantsTurns && begunAt >= COMPARED_SINCE_MS
      ? extractTurns(kept).map(
          (turn): TurnShape => [
            turn.userText !== null,
            turn.assistantText !== null,
            Array.isArray(turn.toolCalls) ? turn.toolCalls.length : 0,
          ]
        )
      : null;
  return {
    id,
    kind,
    isQuiet: nowMs - file.mtimeMs > QUIET_AFTER_MS,
    lines: times.length,
    times,
    turnLines,
    turns,
  };
}

/** What the database holds of one chat. */
export interface StoredChat {
  /** Lines at the places that the file has. */
  storedLines: number;
  lastOrdinal: number | null;
  hasRow: boolean;
  ingestError: boolean;
  readableUuids: Set<string>;
  /** Places below `lastOrdinal` without a line, if any were asked for. Never one behind it. */
  missingPlaces: number[];
  turns: TurnShape[];
}

const textArray = (values: string[]) =>
  values.length === 0
    ? sql`ARRAY[]::text[]`
    : sql`ARRAY[${sql.join(
        values.map((value) => sql`${value}`),
        sql`, `
      )}]::text[]`;

/** The stored side of all sampled chats, in three queries. */
export async function readStoredChats(
  db: Pick<PostgresJsDatabase, "execute">,
  chats: ReadonlyArray<Pick<ChatSnapshot, "id" | "lines" | "turns">>
): Promise<Map<string, StoredChat>> {
  if (chats.length === 0) return new Map();
  const sample = sql`(VALUES ${sql.join(
    chats.map((chat) => sql`(${chat.id}::text, ${chat.lines}::int)`),
    sql`, `
  )}) AS c(id, n)`;

  const rows = await db.execute<{
    id: string;
    stored_lines: number;
    last_ordinal: number | null;
    has_row: boolean;
    ingest_error: boolean;
    uuids: unknown;
  }>(sql`
    SELECT c.id,
           (SELECT count(*) FROM transcript_lines l
             WHERE l.agent_session_id = c.id AND l.line_ordinal < c.n)::int AS stored_lines,
           (SELECT max(l.line_ordinal) FROM transcript_lines l
             WHERE l.agent_session_id = c.id) AS last_ordinal,
           t.agent_session_id IS NOT NULL AS has_row,
           COALESCE(t.ingest_last_error IS NOT NULL OR t.ingest_quarantined_at IS NOT NULL, false)
             AS ingest_error,
           jsonb_path_query_array(COALESCE(t.transcript, '[]'::jsonb), '$[*].uuid') AS uuids
    FROM ${sample}
    LEFT JOIN agent_transcripts t ON t.agent_session_id = c.id
  `);
  const stored = new Map<string, StoredChat>(
    Array.from(rows, (row) => [
      row.id,
      {
        storedLines: Number(row.stored_lines),
        lastOrdinal: row.last_ordinal === null ? null : Number(row.last_ordinal),
        hasRow: row.has_row === true,
        ingestError: row.ingest_error === true,
        readableUuids: new Set(
          (Array.isArray(row.uuids) ? row.uuids : []).filter(
            (uuid): uuid is string => typeof uuid === "string"
          )
        ),
        missingPlaces: [],
        turns: [],
      },
    ])
  );
  if (stored.size !== chats.length) {
    throw new Error(`asked for ${chats.length} chats, the database answered for ${stored.size}`);
  }

  // Only for chats with a gap, which is none on a good day. The places end at the stored
  // end: behind it nothing is stored yet, and that is a delay or a loss by the chat's age,
  // which `compareChat` decides.
  const withGaps = chats.flatMap((chat) => {
    const row = stored.get(chat.id);
    const storedEnd = Math.min(chat.lines, (row?.lastOrdinal ?? -1) + 1);
    return row && row.storedLines < storedEnd ? [{ id: chat.id, lines: storedEnd }] : [];
  });
  if (withGaps.length > 0) {
    const gaps = await db.execute<{ id: string; place: number }>(sql`
      SELECT c.id, g.place
      FROM (VALUES ${sql.join(
        withGaps.map((chat) => sql`(${chat.id}::text, ${chat.lines}::int)`),
        sql`, `
      )}) AS c(id, n)
      CROSS JOIN LATERAL generate_series(0, c.n - 1) AS g(place)
      WHERE NOT EXISTS (
        SELECT 1 FROM transcript_lines l
        WHERE l.agent_session_id = c.id AND l.line_ordinal = g.place
      )
      LIMIT ${MAX_MISSING_PLACES}
    `);
    for (const gap of gaps) stored.get(gap.id)?.missingPlaces.push(Number(gap.place));
  }

  const withTurns = chats.filter((chat) => chat.turns !== null).map((chat) => chat.id);
  if (withTurns.length > 0) {
    const turns = await db.execute<{
      id: string;
      has_user: boolean;
      has_assistant: boolean;
      calls: number;
    }>(sql`
      SELECT agent_session_id AS id,
             user_text IS NOT NULL AS has_user,
             assistant_text IS NOT NULL AS has_assistant,
             CASE WHEN jsonb_typeof(tool_calls) = 'array'
                  THEN jsonb_array_length(tool_calls) ELSE 0 END AS calls
      FROM agent_transcript_turns
      WHERE agent_session_id = ANY(${textArray(withTurns)})
      ORDER BY agent_session_id, turn_index
    `);
    for (const turn of turns) {
      stored
        .get(turn.id)
        ?.turns.push([turn.has_user === true, turn.has_assistant === true, Number(turn.calls)]);
    }
  }
  return stored;
}

export interface ChatComparison {
  chat: string;
  kind: ChatKind;
  fileLines: number;
  /** Lines of the last week that `transcript_lines` lacks and should have. */
  missingLines: number;
  /** Stored lines of the last week that the readable chat lacks and should have. */
  leftOutLines: number;
  /** Turns whose shape differs from the file's, or that are not stored. Null: not compared. */
  differingTurns: number | null;
  /** The same two kinds of lines from before: known, and left to mt#6076. */
  olderLostLines: number;
  /** Lines at the end of a chat that is written right now. The delay meter owns those. */
  notYetStored: number;
  /** The last ingest of this chat failed, so its gaps are not counted as lost. */
  ingestError: boolean;
  /** What `missingLines` and `leftOutLines` would be together without that failure. Else 0. */
  uncountedLines: number;
}

export const isLossy = (chat: ChatComparison): boolean =>
  chat.missingLines > 0 || chat.leftOutLines > 0 || (chat.differingTurns ?? 0) > 0;

/** Compares one chat. Lines without text and turns without text are not differences. */
export function compareChat(file: ChatSnapshot, stored: StoredChat, nowMs: number): ChatComparison {
  const since = Math.max(COMPARED_SINCE_MS, nowMs - REPORTED_FOR_MS);
  const isNew = (place: number) => (file.times[place] ?? 0) >= since;
  const storedEnd = Math.min(file.lines, (stored.lastOrdinal ?? -1) + 1);

  // Behind the stored end nothing is stored. In a quiet chat that is a loss, in a busy one a delay.
  const behindEnd = Array.from({ length: file.lines - storedEnd }, (_, i) => storedEnd + i);
  const missing = [...stored.missingPlaces, ...(file.isQuiet ? behindEnd : [])];
  const gapCount = storedEnd - stored.storedLines;
  const unnamedGaps = Math.max(0, gapCount - stored.missingPlaces.length);

  // A turn line is left out when the readable chat lacks it although a later one is there.
  // In a quiet chat nothing waits any more, so every stored turn line must be there.
  const places = [...file.turnLines].filter(([, place]) => place < storedEnd);
  const lastReadable = places
    .filter(([uuid]) => stored.readableUuids.has(uuid))
    .reduce((last, [, place]) => Math.max(last, place), -1);
  const leftOut = places
    .filter(([uuid]) => !stored.readableUuids.has(uuid))
    .map(([, place]) => place)
    .filter((place) => file.isQuiet || place < lastReadable);

  const newMissing = missing.filter(isNew).length + unnamedGaps;
  const newLeftOut = leftOut.filter(isNew).length;
  const missingLines = stored.ingestError ? 0 : newMissing;
  const leftOutLines = stored.ingestError ? 0 : newLeftOut;
  const olderLostLines =
    missing.length + leftOut.length - missing.filter(isNew).length - leftOut.filter(isNew).length;

  // Turns are compared only in a chat that is whole: one lost line shifts all that follow.
  const isWhole = missing.length + unnamedGaps + leftOut.length === 0 && storedEnd === file.lines;
  let differingTurns: number | null = null;
  if (file.turns !== null && isWhole && !stored.ingestError) {
    // The last turn may have grown since the file was read.
    const expected = file.turns.slice(0, -1);
    differingTurns = expected.filter((turn, i) => {
      const other = stored.turns[i];
      return !other || other[0] !== turn[0] || other[1] !== turn[1] || other[2] !== turn[2];
    }).length;
  }

  return {
    chat: file.id,
    kind: file.kind,
    fileLines: file.lines,
    missingLines,
    leftOutLines,
    differingTurns,
    olderLostLines,
    notYetStored: file.isQuiet ? 0 : behindEnd.length,
    ingestError: stored.ingestError,
    uncountedLines: stored.ingestError ? newMissing + newLeftOut : 0,
  };
}
