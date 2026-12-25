import type { DispatchStamp } from "@minsky/shared/dispatch-stamp";
import { sanitizeForPostgresDeep } from "../storage/postgres-text-safety";
import { scrubValueDeep } from "./credential-scrubber";
import { buildEmbedText } from "./per-turn-embedding-pipeline";
import { queuedPrincipalText } from "./queued-message";
import type { RawTurnLine } from "./transcript-source";
import { extractTurns, type ExtractedTurn } from "./turn-extractor";
import { withWorkerLaunch } from "./user-line-origin";

export interface RestoreInput {
  /** Complete, sanitized capture for one chat, including excluded records. */
  captured: readonly { lineOrdinal: number; line: RawTurnLine }[];
  /** Current sanitized transcript, after any waiting appends. */
  readable: readonly RawTurnLine[];
  /** The worker's launch if known, null otherwise. Used only in extraction. */
  launch: DispatchStamp | null;
}

const emptyCounts = () => ({
  missingLines: 0,
  affectedChats: 0,
  addedTurns: 0,
  renumberedTurns: 0,
  textChanges: 0,
  ambiguousTurns: 0,
  embeddings: 0,
  tokens: 0,
});
export type RestoreCounts = ReturnType<typeof emptyCounts>;

export function totalRestoreCounts(reports: Iterable<RestoreCounts>): RestoreCounts {
  const totals = emptyCounts();
  for (const counts of reports) {
    for (const field of Object.keys(totals) as (keyof RestoreCounts)[])
      totals[field] += counts[field];
  }
  return totals;
}

function identity(line: RawTurnLine) {
  if (typeof line.uuid !== "string" || !line.uuid.trim()) throw new Error("Missing line identity");
  return line.uuid;
}

/** Compare structural identities without comparing possibly redacted payloads. */
function lineIdentity(line: RawTurnLine) {
  const { type, timestamp, sessionId, agentId, parentUuid, requestId, message } = line;
  const payload = message as { id?: unknown; role?: unknown; content?: unknown } | undefined;
  const tools: unknown[][] = [];
  if (Array.isArray(payload?.content)) {
    for (const block of payload.content) {
      if (block?.type === "tool_use" || block?.type === "tool_result") {
        tools.push([block.type, block.id, block.tool_use_id, block.name]);
      }
    }
  }
  return [
    type,
    timestamp,
    sessionId,
    agentId,
    parentUuid,
    requestId,
    payload?.id,
    payload?.role,
    tools,
  ];
}

/**
 * Only capture ordinals establish order. A gap might hide an earlier copy of
 * any UUID. Never guess from time, a parent pointer or a partial capture.
 * Existing lines must already form a subsequence and always win on content:
 * replaying the captured version could undo a later redaction.
 */
function restoreLines({ captured, readable }: RestoreInput) {
  const stored = new Map<string, RawTurnLine>();
  for (const line of readable) {
    const id = identity(line);
    if (stored.has(id)) throw new Error("Repeated readable identity");
    stored.set(id, line);
  }
  const seen = new Map<string, RawTurnLine>();
  const candidate: RawTurnLine[] = [];
  let index = 0;
  const ordered = [...captured].sort((a, b) => a.lineOrdinal - b.lineOrdinal);
  for (const [position, { lineOrdinal, line }] of ordered.entries()) {
    if (lineOrdinal !== position) throw new Error("Incomplete or ambiguous capture order");
    const eligible =
      (line.type === "user" || line.type === "assistant") &&
      typeof line.timestamp === "string" &&
      Number.isFinite(Date.parse(line.timestamp));
    if (!eligible && (typeof line.uuid !== "string" || !line.uuid.trim())) continue;
    const id = identity(line);
    const first = seen.get(id);
    if (first) {
      if (!Bun.deepEquals(line, first)) throw new Error("Capture conflict");
      continue;
    }
    seen.set(id, line);
    const current = stored.get(id);
    if (current) {
      if (!Bun.deepEquals(lineIdentity(current), lineIdentity(line)))
        throw new Error("Readable identity conflict");
      if (readable[index++] !== current) throw new Error("Inconsistent readable order");
      candidate.push(current);
    } else if (eligible) {
      // Missing attachments, including queued commands, belong to the separate
      // queued-message planner. Apply the ingest guards to any proposed insertion.
      const { value, keyCollisions } = sanitizeForPostgresDeep(scrubValueDeep(line).value);
      if (keyCollisions || identity(value) !== id) throw new Error("Sanitization conflict");
      candidate.push(value);
    }
  }
  if (index !== readable.length) throw new Error("Incomplete readable order");
  return candidate;
}

function trace(lines: readonly RawTurnLine[], launch: DispatchStamp | null) {
  const positions = new Map<string, number>();
  const turns = extractTurns(withWorkerLaunch(lines, launch), undefined, (line, i) =>
    positions.set(identity(line), i)
  );
  return { positions, turns };
}

function sameText(a: ExtractedTurn | undefined, b: ExtractedTurn) {
  return a?.userText === b.userText && a.assistantText === b.assistantText;
}

function tokens(text: string, countTokens: (text: string) => number) {
  let count: number;
  try {
    count = countTokens(text);
  } catch {
    // A tokenizer error can include its entire input.
    throw new Error("Invalid token count");
  }
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid token count");
  return count;
}

/**
 * Compare ordinary messages only. Supply the complete sanitized history of
 * one conversation. No content or identifier is included in the serializable
 * report. The caller can retrieve the proposed lines explicitly via candidate().
 *
 * Match turns by shared source UUIDs. Count splits and merges per old turn
 * as ambiguous instead of guessing a new number or a text delta. A new turn
 * shares no line with an old one. Embedding invalidation is independent: the
 * writer compares text at the same numeric slot, including newly occupied
 * slots. This estimates incremental work only, excluding any existing backlog.
 */
export function planTranscriptRestore(input: RestoreInput, countTokens: (text: string) => number) {
  const lines = restoreLines(input);
  const counts = emptyCounts();
  const plan = { counts, candidate: () => lines };
  counts.missingLines = lines.length - input.readable.length;
  if (!counts.missingLines) return plan;
  counts.affectedChats = 1;
  const before = trace(input.readable, input.launch);
  const after = trace(lines, input.launch);
  const targets = before.turns.map(() => new Set<number>());
  const sources = after.turns.map(() => new Set<number>());
  for (const [uuid, from] of before.positions) {
    const to = after.positions.get(uuid);
    if (to === undefined) continue;
    targets[from]?.add(to);
    sources[to]?.add(from);
  }

  for (const line of input.readable) {
    if (queuedPrincipalText(line) === null) continue;
    const id = identity(line);
    const from = before.positions.get(id);
    const to = after.positions.get(id);
    if (from === undefined || to !== from || !Bun.deepEquals(before.turns[from], after.turns[to])) {
      throw new Error("Would change a protected queued turn");
    }
  }
  for (const turn of before.turns) {
    const matches = targets[turn.turnIndex];
    const [to] = matches ?? [];
    const next = to === undefined ? undefined : after.turns[to];
    if (!next || matches?.size !== 1 || sources[next.turnIndex]?.size !== 1) {
      counts.ambiguousTurns++;
      continue;
    }
    if (next.turnIndex !== turn.turnIndex) counts.renumberedTurns++;
    if (!sameText(turn, next)) counts.textChanges++;
  }
  for (const turn of after.turns) {
    if (!sources[turn.turnIndex]?.size) counts.addedTurns++;
    if (sameText(before.turns[turn.turnIndex], turn)) continue;
    const text = buildEmbedText(turn.userText, turn.assistantText);
    if (!text.trim()) continue;
    counts.embeddings++;
    counts.tokens += tokens(text, countTokens);
  }
  return plan;
}
