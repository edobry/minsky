/**
 * What a process keeps of the chats that it has stored, so that a new line needs neither the
 * rest of the chat (mt#5974) nor the rest of its file (mt#6018).
 */
import type { FilePosition } from "./jsonl-lines";
import type { RawTurnLine } from "./transcript-source";
import type { QueuedCarry } from "./turn-extractor";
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
