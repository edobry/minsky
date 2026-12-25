/**
 * Codex conversations ("rollouts"), given the line shape the other transcript
 * code reads.
 *
 * Codex records who wrote each part of a message in fields of its own. This
 * maps them onto the fields `user-line-origin.ts` reads, so a Codex chat needs
 * no second rule for which text is the operator's.
 *
 * A chat can span several files; pass their records one after the other. A
 * later file names the byte where the earlier one stops counting, because the
 * operator went back and rewrote a message. That is not applied here: the
 * message he took back is still something he typed.
 */
import type { ConversationId } from "../ids";
import type { RawTurnLine } from "./transcript-source";
import { parseJsonlLine, readField } from "./transcript-line-fields";

/** The tool a chat uses to put a question to the operator, under both apps' names. */
export const QUESTION_TOOL = "AskUserQuestion";
const CODEX_QUESTION_TOOL = "request_user_input_async";

/** What another chat sends to this one is recorded as the output of one of these tools. */
const TOOLS_OF_OTHER_CHATS: readonly unknown[] = ["send_message_to_thread", "create_thread"];

/** Codex's mark for a part the person at the keyboard supplied. */
const WRITTEN_BY_USER = "user";

export function isCodexRollout(firstRecord: unknown): boolean {
  return readField(firstRecord, "type") === "session_meta";
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function partsOf(payload: unknown): unknown[] {
  const content = readField(payload, "content");
  return typeof content === "string" ? [{ text: content }] : list(content);
}

/**
 * Who wrote part `index` of a message. A part without a mark counts as the
 * user's, the same way `user-line-origin.ts` treats an unmarked line.
 */
function writerOf(marks: unknown, index: number, unmarked = WRITTEN_BY_USER): string {
  const metadata = list(readField(marks, "content_item_metadata"))[index];
  const writer = readField(readField(metadata, "provenance"), "type");
  if (typeof writer === "string") return writer;
  const kind = list(readField(marks, "content_item_kinds"))[index];
  if (typeof kind !== "string" || kind === "unknown") return unmarked;
  return kind.startsWith("user.") ? WRITTEN_BY_USER : kind;
}

/** Who handed the user's parts to Codex: a person, a script, or the parent of a subagent. */
function promptedBy(source: unknown): Record<string, unknown> {
  if (source === "exec") return { promptSource: "sdk" };
  if (source !== null && typeof source === "object") return { origin: { kind: "subagent" } };
  return { origin: { kind: "human" } };
}

function toBlocks(parts: unknown[]): unknown[] {
  return parts.map((part) => {
    const text = readField(part, "text");
    return typeof text === "string" ? { type: "text", text } : { type: "image" };
  });
}

function userLine(
  payload: unknown,
  source: unknown,
  storage: boolean
): Record<string, unknown> | null {
  const parts = partsOf(payload);
  const marks = readField(payload, "internal_chat_message_metadata_passthrough");
  const writers = parts.map((_, index) =>
    writerOf(marks, index, storage ? "unknown" : WRITTEN_BY_USER)
  );
  if (storage) {
    // Keep the original part indices until after matching provenance. Never carry
    // an injected part or its metadata into the stored message.
    const selected = writers.includes(WRITTEN_BY_USER) ? WRITTEN_BY_USER : "unknown";
    const visible = parts.filter(
      (part, index) =>
        writers[index] === selected &&
        (typeof readField(payload, "content") === "string" ||
          (readField(part, "type") === "input_text" &&
            typeof readField(part, "text") === "string") ||
          readField(part, "type") === "input_image")
    );
    if (!visible.length) return null;
    const author =
      selected === "unknown" && source !== "exec" && !(source && typeof source === "object")
        ? { origin: { kind: "unknown" } }
        : promptedBy(source);
    const content = visible.map((part) =>
      readField(part, "type") === "input_image"
        ? { type: "image" }
        : { type: "text", text: readField(part, "text") }
    );
    return { ...author, message: { content } };
  }
  const his = parts.filter((_, index) => writers[index] === WRITTEN_BY_USER);
  if (his.length > 0) return { ...promptedBy(source), message: { content: toBlocks(his) } };
  return { origin: { kind: writers[0] ?? "harness" }, message: { content: toBlocks(parts) } };
}

/** Yield the messages of a rollout as transcript lines. A null record (unreadable) stays null. */
export function* codexRolloutLines(
  records: Iterable<unknown>,
  storage?: { initialSource: unknown }
): Generator<unknown> {
  let source: unknown = storage?.initialSource;
  for (const record of records) {
    if (record === null) yield null;
    const payload = readField(record, "payload");
    if (isCodexRollout(record))
      source = readField(payload, "source") ?? (storage ? source : undefined);
    if (readField(record, "type") !== "response_item") continue;

    const line = { uuid: readField(payload, "id"), timestamp: readField(record, "timestamp") };
    const type = readField(payload, "type");
    const role = readField(payload, "role");
    const tool = readField(payload, "name");
    if (type === "message" && role === "user") {
      const user = userLine(payload, source, Boolean(storage));
      if (user) yield { ...line, type: "user", ...user };
    } else if (type === "message" && role === "assistant") {
      const phase = readField(payload, "phase");
      if (storage && phase !== "final_answer" && phase !== "commentary") continue;
      const parts = partsOf(payload);
      const content = toBlocks(
        storage && typeof readField(payload, "content") !== "string"
          ? parts.filter(
              (part) =>
                readField(part, "type") === "output_text" &&
                typeof readField(part, "text") === "string"
            )
          : parts
      );
      if (storage && !content.length) continue;
      // Claude Code marks a note between two tool calls by its stop reason.
      const stop_reason = readField(payload, "phase") === "commentary" ? "tool_use" : "end_turn";
      yield { ...line, type: "assistant", message: { stop_reason, content } };
    } else if (type === "function_call_output" && TOOLS_OF_OTHER_CHATS.includes(tool)) {
      const output = readField(payload, "output");
      const content = storage ? peerText(output) : output;
      if (storage && !content) continue;
      yield { ...line, type: "user", origin: { kind: "peer" }, message: { content } };
    } else if (type === "function_call" && tool === CODEX_QUESTION_TOOL) {
      const args = parseJsonlLine(String(readField(payload, "arguments")));
      const input = storage ? publicQuestion(args) : args;
      if (storage && !input) continue;
      const content = [{ type: "tool_use", name: QUESTION_TOOL, input }];
      yield { ...line, type: "assistant", message: { content } };
    }
  }
}

/** A peer's message may be wrapped with routing information. Keep only the input. */
function peerText(output: unknown): string | undefined {
  if (typeof output !== "string" || /^\s*(?:\{|\[)/.test(output)) return undefined;
  if (!output.trimStart().startsWith("<")) return output;
  return /^\s*<codex_delegation>\s*<input>([\s\S]*?)<\/input>\s*<\/codex_delegation>\s*$/.exec(
    output
  )?.[1];
}

function publicQuestion(input: unknown) {
  const questions = list(readField(input, "questions")).flatMap((q) => {
    const title = readField(q, "title") ?? readField(q, "question");
    if (typeof title !== "string") return [];
    const options = list(readField(q, "options")).filter((option) => typeof option === "string");
    return [{ title, options }];
  });
  return questions.length ? { questions } : null;
}

/** One parsed rollout file. The caller supplies parts in their original order. */
export interface CodexRolloutPart {
  records: readonly unknown[];
  /** Number of projected messages copied from the preceding suffix, when independently known.
   * Supply this for idless overlaps. Zero forces a distinct boundary. */
  overlap?: number;
}

interface Projection {
  line: RawTurnLine;
  sourceId?: string;
}

function project(part: CodexRolloutPart, conversationId: string, initialSource: unknown) {
  let source = initialSource;
  if (!isCodexRollout(part.records[0])) throw new Error("Missing Codex conversation identity");
  for (const record of part.records) {
    if (!isCodexRollout(record)) continue;
    const header = readField(record, "payload");
    source = readField(header, "source") ?? source;
    if (readField(header, "id") !== conversationId) {
      throw new Error("Conflicting Codex conversation identity");
    }
  }
  const messages: Projection[] = [];
  for (const mapped of codexRolloutLines(part.records, { initialSource })) {
    if (!mapped) continue;
    const { uuid, timestamp, ...rest } = mapped as RawTurnLine;
    if (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))) continue;
    messages.push({
      line: { ...rest, timestamp },
      sourceId: typeof uuid === "string" && uuid ? uuid : undefined,
    });
  }
  return { messages, source };
}

function copiedPrefix(
  previous: Projection[],
  part: Projection[],
  known: number | undefined,
  positions: Map<string, number>
): number {
  const first = part[0]?.sourceId;
  const start = first ? positions.get(first) : undefined;
  // Automatic alignment requires a unique source id at the seam. Text and
  // time alone cannot distinguish a copied line from a second identical send.
  if (known === undefined) {
    if (start === undefined || start < 0) return 0;
    // A reader can see the tail while the copy is still in progress. Never
    // require a future record to decide whether today's prefix was copied.
    let matched = 0;
    while (
      matched < part.length &&
      start + matched < previous.length &&
      Bun.deepEquals(previous[start + matched], part[matched])
    )
      matched++;
    return matched;
  }
  const count = known;
  const matches =
    Number.isSafeInteger(count) &&
    count >= 0 &&
    count <= part.length &&
    count <= previous.length &&
    part
      .slice(0, count)
      .every((item, i) => Bun.deepEquals(item, previous[previous.length - count + i]));
  if (!matches) throw new Error("Invalid Codex continuation overlap");
  return count;
}

/**
 * Project a complete, ordered set of parts for one conversation. Replay from
 * the first part on append. Store only the returned lines, using their array
 * positions as ordinals. Keep the same part order and overlap decisions across
 * replays. The header id identifies the conversation, never a continuation
 * suffix or fork parent. Rewinds do not erase earlier utterances.
 *
 * Ordinary queued steering and replies are read as user messages. No separate
 * queue, card-answer or rewind event format is inferred. Omit internal events,
 * reasoning, instructions, unrecognised tools, malformed records and missing
 * times. Audit still receives the original unfiltered projection.
 */
export function readCodexConversation(parts: readonly CodexRolloutPart[]): {
  conversationId: ConversationId;
  lines: RawTurnLine[];
} {
  const id = readField(readField(parts[0]?.records[0], "payload"), "id");
  if (typeof id !== "string" || !id.trim()) throw new Error("Missing Codex conversation identity");
  const messages: Projection[] = [];
  const positions = new Map<string, number>();
  let source: unknown;
  for (const part of parts) {
    const projection = project(part, id, source);
    source = projection.source;
    const projected = projection.messages;
    const offset = copiedPrefix(messages, projected, part.overlap, positions);
    for (const item of projected.slice(offset)) {
      if (item.sourceId) {
        positions.set(item.sourceId, positions.has(item.sourceId) ? -1 : messages.length);
      }
      messages.push(item);
    }
  }
  const lines = messages.map(({ line }, index) => {
    const uuid = `codex:${id}:${index}`;
    // The turn extractor uses the assistant message id to split consecutive answers.
    return line.type === "assistant"
      ? { ...line, uuid, message: { ...(line.message as Record<string, unknown>), id: uuid } }
      : { ...line, uuid };
  });
  return { conversationId: id as ConversationId, lines };
}
