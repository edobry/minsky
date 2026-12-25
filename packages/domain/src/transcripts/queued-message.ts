/**
 * A message typed while the chat was working.
 *
 * Claude Code does not write such a message as a `user` line. It writes an
 * `attachment` line whose `attachment.type` is `queued_command`, with the text
 * in `prompt`. Messages from other chats and automatic notices wait in the same
 * queue and are written the same way, so the line type says nothing about who
 * wrote one: `classifyUserLineOrigin` decides that, as for a `user` line.
 *
 * This is the one place that knows the shape. The request audit
 * (`request-audit/messages.ts`), the turn extractor and the ingest read it here.
 */
import { principalAuthoredText } from "./principal-authored-text";
import { readField } from "./transcript-line-fields";
import { OPERATOR_ORIGIN, classifyUserLineOrigin } from "./user-line-origin";

const QUEUED_COMMAND = "queued_command";

const asText = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * The part of a line that carries a prompt, in the shape `classifyUserLineOrigin`
 * reads, or null for a line that carries none.
 *
 * Decided by the line's `type`, never by `message.role` alone: Claude Code also
 * writes copies of the requests it sends (`api-request-blob`), and those have a
 * `user` role too.
 */
export function promptLine(line: unknown): unknown {
  if (readField(line, "type") === "user") return line;
  const attachment = readField(line, "attachment");
  if (readField(attachment, "type") !== QUEUED_COMMAND) return null;
  // Older versions name the writer only in `commandMode`.
  const mode = asText(readField(attachment, "commandMode"));
  const origin =
    readField(attachment, "origin") ?? (mode && mode !== "prompt" ? { kind: mode } : undefined);
  const content = readField(attachment, "prompt");
  return { ...(attachment as Record<string, unknown>), origin, message: { content } };
}

/** The text blocks of a prompt. A picture has no text, as in a `user` line's turn. */
function promptText(content: unknown): string {
  if (!Array.isArray(content)) return asText(content);
  return content
    .map((block) => (readField(block, "type") === "text" ? asText(readField(block, "text")) : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * What the principal typed in a queued message, without the text the app put
 * around it. Null for any other line: a `user` line, a queued message from
 * another chat, an automatic notice, or a message that holds no words of his.
 */
export function queuedPrincipalText(line: unknown): string | null {
  if (readField(line, "type") !== "attachment") return null;
  const prompt = promptLine(line);
  if (prompt === null || classifyUserLineOrigin(prompt) !== OPERATOR_ORIGIN) return null;
  const text = principalAuthoredText(
    promptText(readField(readField(prompt, "message"), "content"))
  );
  return text.length > 0 ? text : null;
}

/**
 * His queued message in the shape of a line he typed, with the line's id, time and parent.
 * Null for any other line.
 *
 * For readers of the stored transcript that know `user` and `assistant` lines only: they
 * would otherwise take his words for a line of the agent without text. A caller maps with
 * this and does not filter, because lines are addressed by their place in the transcript.
 */
export function queuedAsUserLine(line: unknown): Record<string, unknown> | null {
  const text = queuedPrincipalText(line);
  if (text === null) return null;
  const parentUuid = readField(line, "parentUuid");
  return {
    type: "user",
    role: "user",
    uuid: readField(line, "uuid"),
    ...(typeof parentUuid === "string" ? { parentUuid } : {}),
    timestamp: readField(line, "timestamp"),
    origin: { kind: OPERATOR_ORIGIN },
    message: { role: "user", content: text },
  };
}

/**
 * Whether a line is one that turns are made of, and so one that
 * `agent_transcripts.transcript` holds: a `user` line, an `assistant` line, or a
 * message he typed while the chat was working. The ingest, the appending of
 * waiting lines and the comparison with the chat files all ask here, so that
 * they cannot come to hold different lines.
 */
export function belongsInTranscript(line: unknown): boolean {
  const type = readField(line, "type");
  return type === "user" || type === "assistant" || queuedPrincipalText(line) !== null;
}

/** SQL-side twin of the line shape, for a query that narrows before {@link queuedPrincipalText}. */
export const QUEUED_COMMAND_ATTACHMENT_TYPE = QUEUED_COMMAND;
