/**
 * The end of a chat: the lines whose turns a new line can still change (mt#5974).
 *
 * `extractTurns` numbers turns over the whole transcript, so every ingest used to
 * read the whole chat to store one more line. A turn is closed once a later one has
 * begun, though. What new lines can change is the last turn, and the turn of an Agent
 * call that has no result yet, because the result names the child chat on that turn.
 */
import type { RawTurnLine } from "./transcript-source";
import {
  collectChildAgentSessionIds,
  extractTurns,
  isSyntheticInterruptLine,
  normalizeContent,
  type ExtractedTurn,
} from "./turn-extractor";

/** Unanswered Agent calls further back than this are given up; their result costs a full pass. */
const MAX_TAIL_LINES = 400;

export interface ChatTail {
  /** User and assistant lines, beginning where a turn certainly begins. */
  lines: RawTurnLine[];
  /** The index of the turn that begins with the first of `lines`. */
  firstTurnIndex: number;
}

/**
 * Cuts a chat down to its end. `lines` begins at the start of the chat or at the start
 * of an earlier tail, and `turnCount` is the number of turns up to its last line.
 */
export function keepTail(lines: RawTurnLine[], turnCount: number): ChatTail {
  const tail = lines.slice(tailStart(lines));
  return { lines: tail, firstTurnIndex: turnCount - extractTurns(tail).length };
}

export interface TailTurns {
  /** The turns of the tail before the new lines. The database must hold exactly these. */
  before: ExtractedTurn[];
  /** The same turns with the new lines, and the turns they add. */
  after: ExtractedTurn[];
}

/** Null when the new lines answer an Agent call that lies before the tail. */
export function extractTailTurns(tail: ChatTail, newLines: RawTurnLine[]): TailTurns | null {
  const lines = [...tail.lines, ...newLines];
  const calls = new Set(lines.flatMap(agentCallIds));
  for (const answered of collectChildAgentSessionIds(newLines).keys()) {
    if (!calls.has(answered)) return null;
  }
  return {
    before: numberFrom(tail.firstTurnIndex, extractTurns(tail.lines)),
    after: numberFrom(tail.firstTurnIndex, extractTurns(lines)),
  };
}

function numberFrom(first: number, turns: ExtractedTurn[]): ExtractedTurn[] {
  return turns.map((turn) => ({ ...turn, turnIndex: first + turn.turnIndex }));
}

/** Where the tail begins: at the last turn, or at the oldest turn whose Agent call has no result. */
function tailStart(lines: RawTurnLine[]): number {
  const oldest = Math.max(0, lines.length - MAX_TAIL_LINES);
  const answered = new Set(lines.slice(oldest).flatMap(resultIds));
  const waiting = lines.findIndex(
    (line, i) => i >= oldest && agentCallIds(line).some((id) => !answered.has(id))
  );
  const lastTurn = turnStartUpTo(lines, lines.length - 1);
  return waiting === -1 || waiting >= lastTurn ? lastTurn : turnStartUpTo(lines, waiting);
}

/**
 * The last place up to `index` where a turn begins for certain: a user line right after
 * an assistant line opens one, whatever came before it. The start of `lines` is one too.
 */
function turnStartUpTo(lines: RawTurnLine[], index: number): number {
  let userLine: number | null = null;
  for (let i = index; i >= 0; i--) {
    const line = lines[i];
    if (line?.type === "assistant") {
      if (userLine !== null) return userLine;
    } else if (line?.type === "user" && !isSyntheticInterruptLine(blocksOf(line))) {
      userLine = i;
    }
  }
  return 0;
}

function blocksOf(line: RawTurnLine): ReturnType<typeof normalizeContent> {
  return normalizeContent((line.message as Record<string, unknown> | undefined)?.["content"]);
}

function agentCallIds(line: RawTurnLine): string[] {
  if (line.type !== "assistant") return [];
  return blocksOf(line).flatMap((block) =>
    block.type === "tool_use" && block.name === "Agent" && block.id ? [block.id] : []
  );
}

function resultIds(line: RawTurnLine): string[] {
  if (line.type !== "user") return [];
  return blocksOf(line).flatMap((block) => (block.tool_use_id ? [block.tool_use_id] : []));
}

/** How many chats to keep the end of. More than this have never been active in one day. */
const MAX_CHATS = 1_000;

/** What a pass over a chat has stored. */
interface StoredChat {
  /** The highest `line_ordinal` that is stored for the chat. */
  lastOrdinal: number;
  /**
   * Whether the launch of a worker's chat was known when its turns were written. The launch
   * decides whose words the first turn holds, and it is often stored after that turn.
   */
  launchKnown: boolean;
}

/** The ends of the chats that this process has stored. */
export class ChatTails {
  private readonly tails = new Map<string, ChatTail & StoredChat>();

  /** The end of a chat, unless lines were stored after it that this process does not know. */
  get(agentSessionId: string, lastOrdinal: number): (ChatTail & StoredChat) | null {
    const tail = this.tails.get(agentSessionId);
    return tail?.lastOrdinal === lastOrdinal ? tail : null;
  }

  /** @param lines - See {@link keepTail}. */
  keep(
    agentSessionId: string,
    { lastOrdinal, launchKnown }: StoredChat,
    lines: RawTurnLine[],
    turnCount: number
  ): void {
    this.tails.delete(agentSessionId);
    this.tails.set(agentSessionId, { ...keepTail(lines, turnCount), lastOrdinal, launchKnown });
    for (const oldest of this.tails.keys()) {
      if (this.tails.size <= MAX_CHATS) break;
      this.tails.delete(oldest);
    }
  }

  forget(agentSessionId: string): void {
    this.tails.delete(agentSessionId);
  }
}
