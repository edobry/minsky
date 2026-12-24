/**
 * Measures how long a line stands in a chat file before the database has it (mt#6099).
 *
 * Until 22 December 2026 lines were stored up to minutes late (191 s measured) and
 * nothing reported it. This compares, every few seconds, the end of each chat file that
 * is being written with the end of the same chat in `transcript_lines`.
 *
 * How a line is dated. By the moment its bytes were in the file, which is the file's
 * time of last change when the line was first read here. Never by the `timestamp` inside
 * the line: Claude Code writes queued messages later with their old time, and by that
 * time they look minutes late while they were stored at once.
 *
 * How a line counts as stored. By its place: `transcript_lines.line_ordinal` is the place
 * of a line among the lines of its file that parse. The meter learns the place of the
 * lines it reads by finding the last stored line that has a `uuid` in what it has read.
 *
 * What it costs per round: one `stat` per chat written in the last ten minutes, a read of
 * the bytes that are new, and one query with two index lookups per chat that has lines
 * to check. Every 24th round it lists the whole folder to find new chats. No file is read
 * whole, and no table is scanned.
 *
 * Does NOT see: a delay shorter than one round; a chat's first lines until the folder is
 * listed again; lines written while this process was not running (the daily comparison in
 * `chat-file-comparison.ts` covers those); a line that is stored wrongly at the right place.
 */
import { basename } from "node:path";

import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

/** Time between two rounds. A delay below it reads as none. */
export const SAVE_DELAY_ROUND_MS = 5_000;

/**
 * A line that is still not stored after this long counts as late.
 *
 * Measured on 22 December 2026: with the fault, 191 s (14:50 EST). After the repair every
 * line was stored within one second with 56 chats written at once (17:28 EST). Thirty
 * seconds is far from both, and six rounds of this meter.
 */
export const LATE_AFTER_MS = 30_000;

/**
 * No line counts as late this long after the process started.
 *
 * The first new line of each chat after a start goes through the whole chat, two chats at
 * a time. A start with about 1,500 files made the oldest ingest 86 s old (mt#4502); this
 * is twice that.
 */
export const STARTUP_GRACE_MS = 180_000;

/** A chat is watched while its file changed within this time, or has lines to check. */
export const WATCHED_FOR_MS = 600_000;

/** The folder is listed in every round with this number, to find chats that are new. */
export const LIST_EVERY_ROUNDS = 24;

/** The most that one round reads of one file. The rest is read in the next round. */
export const MAX_READ_BYTES = 8 * 1024 * 1024;

/** How many read lines are remembered per chat while its place in the database is unknown. */
const MAX_REMEMBERED_LINES = 5_000;

const MAX_LISTED_CHATS = 5;

export interface ChatFile {
  path: string;
  size: number;
  ino: number;
  mtimeMs: number;
}

/** The lines of a piece of a file that parse, each as its `uuid` or null, in file order. */
export interface ReadLines {
  uuids: Array<string | null>;
  /** The place right behind the last complete line. */
  end: number;
}

/** What the database holds at the end of a chat. All null for a chat without lines. */
export interface StoredEnd {
  lastOrdinal: number | null;
  /** The last line with a `uuid`: its place and the `uuid`. */
  namedOrdinal: number | null;
  uuid: string | null;
  /** The chat's last ingest failed, or the chat is given up on. */
  ingestError: boolean;
}

/** Every dependency throws when it fails. None answers a failure with an empty result. */
export interface SaveDelayIo {
  listFiles(): Promise<ChatFile[]>;
  /** Null when the file is gone. */
  statFile(path: string): Promise<ChatFile | null>;
  readLines(path: string, from: number, to: number): Promise<ReadLines>;
  /**
   * The last lines of a file up to `size`, back to the last one with a `uuid`.
   * `whole` says that these are all lines of the file.
   */
  readEnd(path: string, size: number): Promise<ReadLines & { whole: boolean }>;
  /** @param withUuid - The chats whose last line with a `uuid` is wanted too. */
  readStoredEnds(ids: string[], withUuid: string[]): Promise<Map<string, StoredEnd>>;
}

export interface LateChat {
  chat: string;
  ageMs: number;
  lines: number;
  ingestError: boolean;
}

export interface SaveDelayRound {
  atMs: number;
  /** `starting`: lines are late, but the process has just started. */
  status: "ok" | "late" | "starting" | "error";
  /** Which dependency failed. Null unless `status` is `error`. */
  errorKind: "database" | "files" | null;
  /** The failure itself, for the log. Never shown on a page. */
  error?: unknown;
  chatsWatched: number;
  /** Chats with lines that a check found missing in the database. */
  chatsWithUnsavedLines: number;
  unsavedLines: number;
  /** How long the oldest of those lines has been in its file. 0 when there is none. */
  oldestUnsavedAgeMs: number;
  /**
   * Chats whose stored end lies before the end that the file had when this process first
   * saw it, by the last answer of the database. They were behind when the process
   * started; the sweep stores them, not the watcher. Asked again every round, so it falls.
   */
  chatsBehindSinceStart: number;
  /** The chats with the oldest unsaved lines. */
  oldest: LateChat[];
}

/** Lines `from` to `to`, counted from the first line read after the chat was first seen. */
interface Run {
  from: number;
  to: number;
  stampMs: number;
}

interface Watched {
  path: string;
  chatId: string;
  ino: number;
  /** Up to here the file is read. */
  offset: number;
  mtimeMs: number;
  lastReadAtMs: number;
  nextSeq: number;
  /** The `line_ordinal` of line 0. Null until the stored end was found among the read lines. */
  anchor: number | null;
  /** Read lines with a `uuid`, kept only while `anchor` is null. */
  remembered: Array<{ seq: number; uuid: string }>;
  /**
   * The database's last answer while `anchor` is null: its last line with a `uuid`. In a
   * chat that is written to all the time that line is stored before it is read here, so
   * it is looked for again after each read.
   */
  storedEnd: { uuid: string; ordinal: number } | null;
  /** Lines not yet found in the database, oldest first. */
  pending: Run[];
  /** Whether the database was asked about this chat at least once. */
  checked: boolean;
  /** Whether the database lacked lines that stood in the file at first sight, when last asked. */
  behind: boolean;
  ingestError: boolean;
}

class DependencyError extends Error {
  constructor(
    readonly kind: "database" | "files",
    cause: unknown
  ) {
    super(`the ${kind} could not be read`, { cause });
    this.name = "DependencyError";
  }
}

export class SaveDelayMeter {
  private readonly watched = new Map<string, Watched>();
  private rounds = 0;

  /**
   * @param startedAtMs - When the process started, for {@link STARTUP_GRACE_MS}.
   */
  constructor(
    private readonly io: SaveDelayIo,
    private readonly startedAtMs: number
  ) {}

  /** One round. Never throws: a dependency that fails gives a round with status `error`. */
  async round(nowMs: number): Promise<SaveDelayRound> {
    try {
      // The database first: whatever it holds then is in the files that are read after it.
      // The other way round, a line stored between the two reads would look unsaved.
      const asked = [...this.watched.values()].filter(
        (chat) => chat.pending.length > 0 || !chat.checked || chat.behind
      );
      const ends = await this.storedEnds(asked);
      for (const chat of asked) this.settle(chat, ends.get(chat.chatId));
      const round = this.summary(asked, nowMs);

      // One file that cannot be read does not keep the others from being read, nor the
      // round from counting: the next round would list the whole folder again.
      let failed: DependencyError | null = null;
      for (const file of await this.filesToRead(nowMs)) {
        try {
          await this.read(file, nowMs);
        } catch (error) {
          if (!(error instanceof DependencyError)) throw error;
          failed ??= error;
        }
      }
      this.rounds++;
      if (failed) throw failed;
      return { ...round, chatsWatched: this.watched.size };
    } catch (error) {
      if (!(error instanceof DependencyError)) throw error;
      return {
        atMs: nowMs,
        status: "error",
        errorKind: error.kind,
        error: error.cause,
        chatsWatched: this.watched.size,
        chatsWithUnsavedLines: 0,
        unsavedLines: 0,
        oldestUnsavedAgeMs: 0,
        chatsBehindSinceStart: 0,
        oldest: [],
      };
    }
  }

  private async storedEnds(asked: Watched[]): Promise<Map<string, StoredEnd>> {
    if (asked.length === 0) return new Map();
    const ids = [...new Set(asked.map((chat) => chat.chatId))];
    const withUuid = [
      ...new Set(asked.filter((chat) => chat.anchor === null).map((c) => c.chatId)),
    ];
    try {
      return await this.io.readStoredEnds(ids, withUuid);
    } catch (error) {
      throw new DependencyError("database", error);
    }
  }

  /** Drops the pending lines that the database has. */
  private settle(chat: Watched, end: StoredEnd | undefined): void {
    if (!end) return;
    chat.checked = true;
    chat.ingestError = end.ingestError;
    if (chat.anchor === null && end.uuid !== null && end.namedOrdinal !== null) {
      chat.storedEnd = { uuid: end.uuid, ordinal: end.namedOrdinal };
      this.place(chat);
    }
    // Without an anchor the stored end lies before every line read here, so none is stored.
    // Line 0 is the first one read after the first sight, so a stored end before line -1
    // lacks lines that stood in the file then.
    const storedThrough = chat.anchor === null ? -Infinity : (end.lastOrdinal ?? -1) - chat.anchor;
    chat.behind = storedThrough < -1;
    chat.pending = chat.pending.flatMap((run) => {
      if (run.to <= storedThrough) return [];
      return [run.from > storedThrough ? run : { ...run, from: storedThrough + 1 }];
    });
  }

  /** Finds the stored end among the lines read, which gives every read line its place. */
  private place(chat: Watched): void {
    const { storedEnd } = chat;
    if (chat.anchor !== null || storedEnd === null) return;
    const hit = chat.remembered.findLast((line) => line.uuid === storedEnd.uuid);
    if (!hit) return;
    chat.anchor = storedEnd.ordinal - hit.seq;
    chat.remembered = [];
    chat.storedEnd = null;
  }

  private summary(asked: Watched[], nowMs: number): Omit<SaveDelayRound, "chatsWatched"> {
    const unsaved = asked
      .filter((chat) => chat.pending.length > 0)
      .map((chat) => ({
        chat: chat.chatId,
        ageMs: Math.max(0, nowMs - (chat.pending[0]?.stampMs ?? nowMs)),
        lines: chat.pending.reduce((sum, run) => sum + run.to - run.from + 1, 0),
        ingestError: chat.ingestError,
      }))
      .sort((a, b) => b.ageMs - a.ageMs);
    const oldestUnsavedAgeMs = unsaved[0]?.ageMs ?? 0;
    const isLate = oldestUnsavedAgeMs > LATE_AFTER_MS;
    const isStarting = nowMs - this.startedAtMs < STARTUP_GRACE_MS;
    return {
      atMs: nowMs,
      status: isLate ? (isStarting ? "starting" : "late") : "ok",
      errorKind: null,
      chatsWithUnsavedLines: unsaved.length,
      unsavedLines: unsaved.reduce((sum, chat) => sum + chat.lines, 0),
      oldestUnsavedAgeMs,
      chatsBehindSinceStart: [...this.watched.values()].filter((chat) => chat.behind).length,
      oldest: unsaved.slice(0, MAX_LISTED_CHATS),
    };
  }

  /** The files to look at in this round, after forgetting the chats that went quiet. */
  private async filesToRead(nowMs: number): Promise<ChatFile[]> {
    const isRecent = (file: ChatFile) => nowMs - file.mtimeMs < WATCHED_FOR_MS;
    let files: ChatFile[];
    try {
      if (this.rounds % LIST_EVERY_ROUNDS === 0) {
        const all = await this.io.listFiles();
        files = all.filter((file) => isRecent(file) || this.watched.has(file.path));
        const present = new Set(all.map((file) => file.path));
        for (const path of this.watched.keys()) if (!present.has(path)) this.watched.delete(path);
      } else {
        const stats = await Promise.all(
          [...this.watched.keys()].map(async (path) => ({
            path,
            file: await this.io.statFile(path),
          }))
        );
        files = [];
        for (const { path, file } of stats) {
          if (file) files.push(file);
          else this.watched.delete(path);
        }
      }
    } catch (error) {
      throw new DependencyError("files", error);
    }
    for (const file of files) {
      const chat = this.watched.get(file.path);
      if (chat && chat.pending.length === 0 && !isRecent(file)) this.watched.delete(file.path);
    }
    return files.filter((file) => isRecent(file) || this.watched.has(file.path));
  }

  private async read(file: ChatFile, nowMs: number): Promise<void> {
    const known = this.watched.get(file.path);
    try {
      if (!known || known.ino !== file.ino || file.size < known.offset) {
        this.watched.set(file.path, await this.firstSight(file, nowMs));
        return;
      }
      known.mtimeMs = file.mtimeMs;
      if (file.size <= known.offset) return;

      const to = Math.min(file.size, known.offset + MAX_READ_BYTES);
      let { uuids, end } = await this.io.readLines(file.path, known.offset, to);
      // A line longer than one read is read to its end, or the next read would start inside it.
      if (end === known.offset && to < file.size) {
        ({ uuids, end } = await this.io.readLines(file.path, known.offset, file.size));
      }
      // The bytes came after the last read and no later than now.
      const stampMs = Math.min(nowMs, Math.max(file.mtimeMs, known.lastReadAtMs));
      known.lastReadAtMs = nowMs;
      known.offset = end;
      if (uuids.length === 0) return;

      const from = known.nextSeq;
      known.nextSeq += uuids.length;
      known.pending.push({ from, to: known.nextSeq - 1, stampMs });
      if (known.anchor === null) {
        this.remember(known, uuids, from);
        // The database may have named one of these lines before they were read.
        this.place(known);
      }
    } catch (error) {
      // One file that cannot be read is forgotten and seen anew; the folder is not at fault.
      this.watched.delete(file.path);
      if (!isGone(error)) throw new DependencyError("files", error);
    }
  }

  /** What stands in a file when it is first seen is not measured: nobody knows since when. */
  private async firstSight(file: ChatFile, nowMs: number): Promise<Watched> {
    const { uuids, end, whole } = await this.io.readEnd(file.path, file.size);
    const chat: Watched = {
      path: file.path,
      chatId: basename(file.path, ".jsonl"),
      ino: file.ino,
      offset: end,
      mtimeMs: file.mtimeMs,
      lastReadAtMs: nowMs,
      nextSeq: 0,
      // With all lines read, line 0 here is the file's line number `uuids.length`.
      anchor: whole ? uuids.length : null,
      remembered: [],
      storedEnd: null,
      pending: [],
      checked: false,
      behind: false,
      ingestError: false,
    };
    if (!whole) this.remember(chat, uuids, -uuids.length);
    return chat;
  }

  private remember(chat: Watched, uuids: Array<string | null>, firstSeq: number): void {
    uuids.forEach((uuid, i) => {
      if (uuid !== null) chat.remembered.push({ seq: firstSeq + i, uuid });
    });
    if (chat.remembered.length > MAX_REMEMBERED_LINES) {
      chat.remembered = chat.remembered.slice(-MAX_REMEMBERED_LINES);
    }
  }
}

function isGone(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/**
 * The stored end of each chat, in one query. Per chat it reads the last entry of the
 * primary key, and for `withUuid` it walks back from there to the last line with a `uuid`,
 * which is nearly always the last or the one before.
 */
export async function readStoredEnds(
  db: Pick<PostgresJsDatabase, "execute">,
  ids: string[],
  withUuid: string[]
): Promise<Map<string, StoredEnd>> {
  const list = (values: string[]) =>
    values.length === 0
      ? sql`ARRAY[]::text[]`
      : sql`ARRAY[${sql.join(
          values.map((value) => sql`${value}`),
          sql`, `
        )}]::text[]`;
  const rows = await db.execute<{
    id: string;
    last_ordinal: number | null;
    named_ordinal: number | null;
    uuid: string | null;
    ingest_error: boolean;
  }>(sql`
    SELECT c.id,
           last.line_ordinal AS last_ordinal,
           named.line_ordinal AS named_ordinal,
           named.uuid,
           COALESCE(t.ingest_last_error IS NOT NULL OR t.ingest_quarantined_at IS NOT NULL, false)
             AS ingest_error
    FROM unnest(${list(ids)}) AS c(id)
    LEFT JOIN agent_transcripts t ON t.agent_session_id = c.id
    LEFT JOIN LATERAL (
      SELECT line_ordinal FROM transcript_lines
      WHERE agent_session_id = c.id
      ORDER BY line_ordinal DESC LIMIT 1
    ) last ON true
    LEFT JOIN LATERAL (
      SELECT line_ordinal, line ->> 'uuid' AS uuid FROM transcript_lines
      WHERE agent_session_id = c.id
        AND c.id = ANY(${list(withUuid)})
        AND jsonb_typeof(line -> 'uuid') = 'string'
      ORDER BY line_ordinal DESC LIMIT 1
    ) named ON true
  `);
  return new Map(
    Array.from(rows, (row) => [
      row.id,
      {
        lastOrdinal: row.last_ordinal === null ? null : Number(row.last_ordinal),
        namedOrdinal: row.named_ordinal === null ? null : Number(row.named_ordinal),
        uuid: row.uuid,
        ingestError: row.ingest_error === true,
      },
    ])
  );
}
