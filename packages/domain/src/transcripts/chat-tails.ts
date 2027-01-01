/**
 * What a process keeps of the chats that it has stored, so that a new line needs neither the
 * rest of the chat (mt#5974) nor the rest of its file (mt#6018).
 */
import { isDeepStrictEqual } from "node:util";
import { desc, eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { agentTranscriptTurnsTable } from "../storage/schemas/agent-transcript-turns-schema";
import { transcriptLinesTable } from "../storage/schemas/transcript-lines-schema";
import { belongsInTranscript } from "./queued-message";
import type { FilePosition } from "./jsonl-lines";
import type { RawTurnLine } from "./transcript-source";
import { awaitedAfter, type QueuedCarry } from "./turn-extractor";
import { keepTail, type ChatTail } from "./turn-tail";
import type { WriterDivergenceScanner } from "./writer-divergence";

/** How many chats to keep. More than this have never been active in one day. */
const MAX_CHATS = 1_000;

/** What a pass over a chat has stored. */
export interface StoredChat {
  /** The highest `line_ordinal` that is stored for the chat. */
  lastOrdinal: number;
  /**
   * Whether the launch of a worker's chat was known when its turns were written. The launch
   * decides whose words the first turn holds, and it is often stored after that turn.
   */
  launchKnown: boolean;
  /** Without it, the next ingest reads the whole file. */
  reading?: FileReading;
}

/** Where the next read of a chat's file goes on, and what it has to know of the lines before. */
export interface FileReading {
  position: FilePosition;
  /** The last line's place among all lines, and among those that a source retains. */
  rawOrdinal: number;
  lineIndex: number;
  scanner: WriterDivergenceScanner;
}

export type KeptChat = ChatTail & StoredChat;

// The 20 lines used in the restart tests cover five exchanges of the measured
// four-line shape. A longer open turn simply takes the whole-chat path.
const SUFFIX_LINES = 20;

/** A cold process scans the file for forks as usual. Remember only its end at
 * the captured ordinal to check whether the database can supply a turn tail. */
export class CapturedSuffix {
  private readonly lines: RawTurnLine[] = [];
  private ambiguous = false;
  private awaited: string | null = null;

  constructor(private readonly lastOrdinal: number) {}

  observe(ordinal: number, line: RawTurnLine, repeated: boolean): void {
    if (ordinal > this.lastOrdinal || this.ambiguous) return;
    // A queued prompt can still be awaiting delivery after arbitrarily many
    // tool calls. Only a full pass can recover that carry from before the cut.
    if (ordinal <= this.lastOrdinal - SUFFIX_LINES) {
      const affectsQueue =
        line.type === "attachment" || (line.type === "user" && this.awaited !== null);
      if (
        affectsQueue &&
        !repeated &&
        line.timestamp &&
        !Number.isNaN(Date.parse(line.timestamp))
      ) {
        this.awaited = awaitedAfter(line, this.awaited);
      }
      return;
    }
    if (
      this.awaited !== null ||
      repeated ||
      (line.type === "attachment" && belongsInTranscript(line))
    ) {
      this.ambiguous = true;
    }
    this.lines.push(line);
  }

  async restore(db: PostgresJsDatabase, id: string): Promise<KeptChat | null> {
    if (this.ambiguous || this.lines.length !== SUFFIX_LINES) return null;
    const captured = transcriptLinesTable;
    const turns = agentTranscriptTurnsTable;
    const rows = await db
      .select({
        ordinal: captured.lineOrdinal,
        line: captured.line,
        lastTurn: sql<number | null>`(SELECT max(${turns.turnIndex}) FROM ${turns}
          WHERE ${turns.agentSessionId} = ${id})`,
      })
      .from(captured)
      .where(eq(captured.agentSessionId, id))
      .orderBy(desc(captured.lineOrdinal))
      .limit(SUFFIX_LINES);
    const lastTurn = rows[0]?.lastTurn;
    if (lastTurn == null || rows[0]?.ordinal !== this.lastOrdinal) return null;

    const stored = rows.reverse().map(({ line }) => line as RawTurnLine);
    // Never put unsanitized file contents in the cache. A redaction, an edit or
    // a gap makes this ending uncertain, even if the UUIDs happen to agree.
    if (!isDeepStrictEqual(stored, this.lines)) return null;
    const lines = stored.filter(belongsInTranscript);
    if (
      lines.some(
        (line) => !line.uuid || !line.timestamp || Number.isNaN(Date.parse(line.timestamp))
      )
    ) {
      return null;
    }
    const tail = keepTail(lines, lastTurn + 1);
    // The sample may start halfway through a turn. Demand a later, definite
    // turn boundary. writeTailTurns checks the reconstructed turns under lock.
    if (tail.lines.length === lines.length || tail.firstTurnIndex < 0) return null;
    return { ...tail, lastOrdinal: this.lastOrdinal, launchKnown: false };
  }
}

export class ChatTails {
  private readonly chats = new Map<string, KeptChat>();

  has(agentSessionId: string): boolean {
    return this.chats.has(agentSessionId);
  }

  /**
   * Hands over what is kept of a chat, unless lines were stored after it that this process
   * does not know. It is gone here until the ingest puts it back. So an ingest that fails
   * leaves nothing behind that counts its lines as seen, and two never share it.
   */
  take(agentSessionId: string, lastOrdinal: number): KeptChat | null {
    const chat = this.chats.get(agentSessionId);
    this.chats.delete(agentSessionId);
    return chat?.lastOrdinal === lastOrdinal ? chat : null;
  }

  put(agentSessionId: string, chat: KeptChat): void {
    this.chats.delete(agentSessionId);
    this.chats.set(agentSessionId, chat);
    for (const oldest of this.chats.keys()) {
      if (this.chats.size <= MAX_CHATS) break;
      this.chats.delete(oldest);
    }
  }

  /** @param lines - See {@link keepTail}. */
  keep(
    agentSessionId: string,
    { lastOrdinal, launchKnown, reading }: StoredChat,
    lines: RawTurnLine[],
    turnCount: number,
    queuedBefore?: QueuedCarry
  ): void {
    this.put(agentSessionId, {
      ...keepTail(lines, turnCount, queuedBefore),
      lastOrdinal,
      launchKnown,
      reading,
    });
  }

  forget(agentSessionId: string): void {
    this.chats.delete(agentSessionId);
  }
}
