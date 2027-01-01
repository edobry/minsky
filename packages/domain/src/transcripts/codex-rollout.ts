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
import { suppliedTool, linkToolResults } from "./codex-rollout-tools";
import { CODEX_REPLY, DesktopReplies } from "./codex-reply";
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

function* userLines(
  payload: unknown,
  source: unknown,
  storage: boolean
): Generator<Record<string, unknown>> {
  const parts = partsOf(payload);
  const marks = readField(payload, "internal_chat_message_metadata_passthrough");
  const writers = parts.map((_, index) =>
    writerOf(marks, index, storage ? "unknown" : WRITTEN_BY_USER)
  );
  if (storage) {
    // Keep the original part indices until after matching provenance. Never carry
    // an injected part or its metadata into the stored message.
    const groups: { writer: string; content: unknown[] }[] = [];
    for (const [index, part] of parts.entries()) {
      const writer = writers[index];
      if (writer !== WRITTEN_BY_USER && writer !== "unknown") continue;
      const type = readField(part, "type");
      const text = readField(part, "text");
      const image = type === "input_image";
      if (
        !image &&
        (typeof text !== "string" ||
          (type !== "input_text" && typeof readField(payload, "content") !== "string"))
      )
        continue;
      let group = groups.at(-1);
      if (group?.writer !== writer) {
        group = { writer, content: [] };
        groups.push(group);
      }
      group.content.push(image ? { type: "image" } : { type: "text", text });
    }
    for (const { writer, content } of groups) {
      const author =
        writer === "unknown" && source !== "exec" && !(source && typeof source === "object")
          ? { origin: { kind: "unknown" } }
          : promptedBy(source);
      yield { ...author, message: { content } };
    }
    return;
  }
  const his = parts.filter((_, index) => writers[index] === WRITTEN_BY_USER);
  yield his.length > 0
    ? { ...promptedBy(source), message: { content: toBlocks(his) } }
    : { origin: { kind: writers[0] ?? "harness" }, message: { content: toBlocks(parts) } };
}

/** Yield the messages of a rollout as transcript lines. A null record (unreadable) stays null. */
export function* codexRolloutLines(
  records: Iterable<unknown>,
  storage?: { initialSource: unknown; evidence?: DesktopReplies }
): Generator<unknown> {
  let source: unknown = storage?.initialSource;
  for (const record of records) {
    const receipt = storage?.evidence?.observe(record);
    if (receipt) yield receipt;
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
      const users = Array.from(userLines(payload, source, Boolean(storage)));
      for (const [index, user] of users.entries()) {
        const uuid =
          storage && typeof line.uuid === "string" && line.uuid
            ? JSON.stringify([line.uuid, index])
            : line.uuid;
        yield { ...line, uuid, type: "user", ...user };
      }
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
    } else if (storage) {
      const projected = suppliedTool(payload);
      if (projected) yield { ...line, ...projected };
    }
  }
}

// Only the two observed field layouts are understood. Treat the routing UUID
// as framing, never a conversation ID or evidence of who authored the input.
const PEER_ENVELOPE =
  /^\s*<codex_delegation>\s*(?:<source_thread_id>[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}<\/source_thread_id>\s*)?<input>([\s\S]*)<\/input>\s*<\/codex_delegation>\s*$/;
const RESERVED_FIELD = /<\/?(?:input|source_thread_id|codex_delegation|control)\b/i;

function peerText(output: unknown): string | undefined {
  if (typeof output !== "string") return undefined;
  let text = output;
  // An envelope can be truncated or have a stray prefix. Look for its
  // opening field sequence or routing value, not a closing tag in prose.
  if (
    /^\s*<(?:codex_delegation|source_thread_id)\b/i.test(output) ||
    /<codex_delegation\b[^<>]*>\s*<(?:input|source_thread_id|control)\b/i.test(output) ||
    /<source_thread_id>(?:[\w-]|\s*[0-9a-f]{8}-)/i.test(output)
  ) {
    const input = PEER_ENVELOPE.exec(output)?.[1];
    // Extra or nested fields could otherwise be swallowed by the input capture.
    if (!input?.trim() || RESERVED_FIELD.test(input)) return undefined;
    text = input;
  }
  if (text.trimStart().startsWith("{") && readField(parseJsonlLine(text), "control") !== undefined)
    return undefined;
  return text;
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

/** Only a supported, complete question can stand in for a message row. */
function isCodexAuditQuestion(record: unknown): boolean {
  const payload = readField(record, "payload");
  if (
    readField(record, "type") !== "response_item" ||
    readField(payload, "type") !== "function_call" ||
    readField(payload, "name") !== CODEX_QUESTION_TOOL
  )
    return false;
  const args = parseJsonlLine(String(readField(payload, "arguments")));
  const questions = list(readField(args, "questions"));
  return (
    questions.length > 0 &&
    questions.every((q) => {
      const title = readField(q, "question") ?? readField(q, "title");
      return typeof title === "string" && title.trim() !== "";
    })
  );
}

// Completion notifications repeat work already recorded in response items.
// A user event without a readable request must never justify an empty audit.
const NON_INPUT_ITEMS: readonly unknown[] = [
  "AgentMessage",
  "CommandExecution",
  "Reasoning",
  "McpToolCall",
  "FileChange",
  "Extension",
  "FunctionCallOutput",
  "SubAgentActivity",
  "ContextCompaction",
];

function nonInputEvent(payload: unknown): boolean {
  switch (readField(payload, "type")) {
    case "thread_settings_applied":
    case "task_started":
    case "task_complete":
    case "token_count":
    case "agent_reasoning":
    case "agent_message":
    case "turn_aborted":
      return true;
    case "item_completed":
      return NON_INPUT_ITEMS.includes(readField(readField(payload, "item"), "type"));
    default:
      return false;
  }
}

/** Validate before projection: toBlocks treats every non-text part as an image.
 * Codex can redact the image itself, leaving just the input_image marker. */
function readableMessage(payload: unknown): boolean {
  const role = readField(payload, "role");
  if (role !== "developer" && role !== "system" && role !== "user" && role !== "assistant")
    return false;
  const content = readField(payload, "content");
  if (typeof content === "string") return content.trim() !== "";
  if (!Array.isArray(content) || !content.length) return false;
  return content.every((part) => {
    const type = readField(part, "type");
    const text = readField(part, "text");
    if (role === "user" && type === "input_image") return text === undefined;
    return (
      type === (role === "assistant" ? "output_text" : "input_text") &&
      typeof text === "string" &&
      text.trim() !== ""
    );
  });
}

export interface CodexAuditEvidence {
  supported: boolean;
  delivered: boolean;
  question: boolean;
}

/** Inspect every record, even after finding a delivery or question. A malformed
 * user message cannot be projected at all. Unknown events cannot prove a zero count. */
export function codexAuditEvidence(records: readonly unknown[]): CodexAuditEvidence | undefined {
  const evidence = { supported: true, delivered: false, question: false };
  for (const record of records) {
    const kind = readField(record, "type");
    const payload = readField(record, "payload");
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      evidence.supported = false;
      continue;
    }
    if (kind === "session_meta" || kind === "turn_context" || kind === "compacted") continue;
    if (kind === "event_msg") {
      if (!nonInputEvent(payload)) evidence.supported = false;
      continue;
    }
    if (kind !== "response_item") {
      evidence.supported = false;
      continue;
    }
    const tool = readField(payload, "name");
    switch (readField(payload, "type")) {
      case "message":
        if (!readableMessage(payload)) {
          if (readField(payload, "role") === "user") return undefined;
          evidence.supported = false;
        }
        break;
      case "function_call":
        if (
          typeof tool !== "string" ||
          !tool ||
          typeof readField(payload, "arguments") !== "string"
        ) {
          evidence.supported = false;
        } else if (tool === CODEX_QUESTION_TOOL) {
          if (!isCodexAuditQuestion(record)) return undefined;
          evidence.question = true;
        }
        break;
      case "function_call_output": {
        const output = readField(payload, "output");
        if (TOOLS_OF_OTHER_CHATS.includes(tool)) {
          if (typeof output !== "string" || !PEER_ENVELOPE.test(output) || !peerText(output))
            evidence.supported = false;
          else evidence.delivered = true;
        } else if (typeof readField(payload, "call_id") !== "string" || output === undefined) {
          evidence.supported = false;
        }
        break;
      }
      case "additional_tools":
      case "configuration_update":
      case "custom_tool_call":
      case "custom_tool_call_output":
      case "reasoning":
      case "agent_message":
      case "web_search_call":
        break;
      default:
        evidence.supported = false;
    }
  }
  return evidence;
}

/** One parsed rollout file. The caller supplies parts in their original order. */
export interface CodexRolloutPart {
  records: readonly unknown[];
  /** Number of messages copied from the preceding suffix, excluding internal reply boundaries.
   * Supply this for idless overlaps. Zero forces a distinct boundary. */
  overlap?: number;
}

interface Projection {
  line: RawTurnLine;
  sourceId?: string;
}

function project(
  part: CodexRolloutPart,
  conversationId: string,
  initialSource: unknown,
  reserved: Set<string>,
  evidence: DesktopReplies
) {
  let source = initialSource;
  if (!isCodexRollout(part.records[0])) throw new Error("Missing Codex conversation identity");
  for (const record of part.records) {
    // A peer delivery, public question or discarded undated tool record
    // can still make another call's ID ambiguous, even across parts.
    if (readField(record, "type") === "response_item") {
      const payload = readField(record, "payload");
      const tool = readField(payload, "name");
      const type = readField(payload, "type");
      const timestamp = readField(record, "timestamp");
      const key = readField(payload, "call_id");
      if (
        typeof key === "string" &&
        ((type === "function_call_output" && TOOLS_OF_OTHER_CHATS.includes(tool)) ||
          (type === "function_call" && tool === CODEX_QUESTION_TOOL) ||
          typeof timestamp !== "string" ||
          !Number.isFinite(Date.parse(timestamp)))
      )
        reserved.add(key);
    }
    if (!isCodexRollout(record)) continue;
    const header = readField(record, "payload");
    source = readField(header, "source") ?? source;
    if (readField(header, "id") !== conversationId) {
      throw new Error("Conflicting Codex conversation identity");
    }
  }
  const messages: Projection[] = [];
  for (const mapped of codexRolloutLines(part.records, { initialSource, evidence })) {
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
 * An older import that omitted peer messages, tools or reply boundaries can have
 * different ordinals from the first omission onward. Reconcile that projection
 * and recount explicit overlaps before appending across reader versions. This reader never updates storage.
 *
 * Ordinary queued steering and replies are read as user messages. No separate
 * queue or card-answer format is inferred. A direct Desktop exchange may add
 * a non-turn receipt and a later invalidation. Omit other internal events,
 * reasoning, instructions, unsupported tools, outputs without call IDs and missing
 * times. Audit still receives the original unfiltered projection.
 */
export function readCodexConversation(parts: readonly CodexRolloutPart[]): {
  conversationId: ConversationId;
  lines: RawTurnLine[];
} {
  const id = readField(readField(parts[0]?.records[0], "payload"), "id");
  if (typeof id !== "string" || !id.trim()) throw new Error("Missing Codex conversation identity");
  const messages: RawTurnLine[] = [];
  const visible: Projection[] = [];
  const reserved = new Set<string>();
  const positions = new Map<string, number>();
  let source: unknown;
  const evidence = new DesktopReplies();
  for (const part of parts) {
    const projection = project(part, id, source, reserved, evidence);
    source = projection.source;
    const projected = projection.messages;
    // A continuation can invalidate a decision before its first copied message.
    // Keep that boundary in storage but never count it in either side of the overlap.
    let copied = copiedPrefix(
      visible,
      projected.filter((item) => item.line.type !== CODEX_REPLY),
      part.overlap,
      positions
    );
    for (const item of projected) {
      if (item.line.type !== CODEX_REPLY) {
        if (copied > 0) {
          copied--;
          continue;
        }
        if (item.sourceId) {
          positions.set(item.sourceId, positions.has(item.sourceId) ? -1 : visible.length);
        }
        visible.push(item);
      }
      messages.push(item.line);
    }
  }
  // A rollout item ID identifies a record, not a model turn. Leave message.id
  // absent so commentary and a final answer can belong to the same turn.
  const lines = messages.map((line, index) => ({ ...line, uuid: `codex:${id}:${index}` }));
  linkToolResults(lines, reserved);
  return { conversationId: id as ConversationId, lines };
}
