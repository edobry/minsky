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
function writerOf(marks: unknown, index: number): string {
  const metadata = list(readField(marks, "content_item_metadata"))[index];
  const writer = readField(readField(metadata, "provenance"), "type");
  if (typeof writer === "string") return writer;
  const kind = list(readField(marks, "content_item_kinds"))[index];
  if (typeof kind !== "string" || kind === "unknown" || kind.startsWith("user.")) {
    return WRITTEN_BY_USER;
  }
  return kind;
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

function userLine(payload: unknown, source: unknown): Record<string, unknown> {
  const parts = partsOf(payload);
  const marks = readField(payload, "internal_chat_message_metadata_passthrough");
  const writers = parts.map((_, index) => writerOf(marks, index));
  const his = parts.filter((_, index) => writers[index] === WRITTEN_BY_USER);
  if (his.length > 0) return { ...promptedBy(source), message: { content: toBlocks(his) } };
  return { origin: { kind: writers[0] ?? "harness" }, message: { content: toBlocks(parts) } };
}

/** Yield the messages of a rollout as transcript lines. A null record (unreadable) stays null. */
export function* codexRolloutLines(records: Iterable<unknown>): Generator<unknown> {
  let source: unknown;
  for (const record of records) {
    if (record === null) yield null;
    const payload = readField(record, "payload");
    if (isCodexRollout(record)) source = readField(payload, "source");
    if (readField(record, "type") !== "response_item") continue;

    const line = { uuid: readField(payload, "id"), timestamp: readField(record, "timestamp") };
    const type = readField(payload, "type");
    const role = readField(payload, "role");
    const tool = readField(payload, "name");
    if (type === "message" && role === "user") {
      yield { ...line, type: "user", ...userLine(payload, source) };
    } else if (type === "message" && role === "assistant") {
      const content = toBlocks(partsOf(payload));
      // Claude Code marks a note between two tool calls by its stop reason.
      const stop_reason = readField(payload, "phase") === "commentary" ? "tool_use" : "end_turn";
      yield { ...line, type: "assistant", message: { stop_reason, content } };
    } else if (type === "function_call_output" && TOOLS_OF_OTHER_CHATS.includes(tool)) {
      const content = readField(payload, "output");
      yield { ...line, type: "user", origin: { kind: "peer" }, message: { content } };
    } else if (type === "function_call" && tool === CODEX_QUESTION_TOOL) {
      const input = parseJsonlLine(String(readField(payload, "arguments")));
      const content = [{ type: "tool_use", name: QUESTION_TOOL, input }];
      yield { ...line, type: "assistant", message: { content } };
    }
  }
}
