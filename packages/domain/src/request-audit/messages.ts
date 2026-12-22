/**
 * The messages a request audit has to account for: everything the principal
 * typed in a set of conversations, and the last thing each one said to him that
 * he has not answered.
 *
 * Which text is his is decided by `user-line-origin.ts` and
 * `principal-authored-text.ts`. This module only knows WHERE a transcript keeps
 * his words, which is more places than the `user` lines the turn table is built
 * from: a message typed while the agent was working, an answer on a question
 * card, and the words he types when he refuses a tool call.
 */
import { createHash } from "node:crypto";

import { tagBlockSource } from "@minsky/shared/harness-markup";

import { QUESTION_TOOL, codexRolloutLines, isCodexRollout } from "../transcripts/codex-rollout";
import { principalAuthoredText } from "../transcripts/principal-authored-text";
import { readField } from "../transcripts/transcript-line-fields";
import { isInterruptMarker } from "../transcripts/turn-extractor";
import { OPERATOR_ORIGIN, classifyUserLineOrigin } from "../transcripts/user-line-origin";

export interface AuditMessage {
  /** Ten hex characters made from the source line's own id, so a rerun gives the same one. */
  id: string;
  /** Id of the conversation it stands in. */
  chat: string;
  at: string;
  /** `him`: he typed it. `chat`: the last thing the chat said, with no reply from him since. */
  from: "him" | "chat";
  text: string;
}

export interface AuditChat {
  id: string;
  /** The title the chat was last given, or "" when its transcript holds none. */
  title: string;
  /** How many of his messages are listed. */
  his: number;
  /** User-role text that is not listed, counted by who wrote it. */
  leftOut: Record<string, number>;
}

export interface ChatLines {
  id: string;
  /** Parsed transcript lines in file order; null for a line that is not valid JSON. */
  lines: readonly unknown[];
  /** The chat that runs the audit. Its last message is still being written, so it is not listed. */
  running?: boolean;
}

const asText = (value: unknown): string => (typeof value === "string" ? value : "");

function questions(input: unknown): string {
  const list = readField(input, "questions");
  if (!Array.isArray(list)) return "";
  return list.map((q) => asText(readField(q, "question") ?? readField(q, "title"))).join("\n");
}

/** A message's text. A picture shows as `[image]`, so a message that is only a picture is not lost. */
function contentText(line: unknown): string {
  const content = readField(readField(line, "message"), "content");
  if (!Array.isArray(content)) return asText(content);
  const parts = content.map((block) => {
    const type = readField(block, "type");
    if (type === "text") return asText(readField(block, "text"));
    if (type === "image") return "[image]";
    if (type === "tool_use" && readField(block, "name") === QUESTION_TOOL) {
      return questions(readField(block, "input"));
    }
    return "";
  });
  return parts.filter(Boolean).join("\n");
}

/**
 * The part of a line that carries a prompt, in the shape `classifyUserLineOrigin`
 * reads, or null for a line that carries none.
 *
 * Decided by the line's `type`, never by `message.role` alone: Claude Code also
 * writes copies of the requests it sends (`api-request-blob`), and those have a
 * `user` role too.
 */
function promptLine(line: unknown): unknown {
  if (readField(line, "type") === "user") return line;
  const attachment = readField(line, "attachment");
  if (readField(attachment, "type") !== "queued_command") return null;
  // Older versions name the writer only in `commandMode`.
  const mode = asText(readField(attachment, "commandMode"));
  const origin =
    readField(attachment, "origin") ?? (mode && mode !== "prompt" ? { kind: mode } : undefined);
  const content = readField(attachment, "prompt");
  return { ...(attachment as Record<string, unknown>), origin, message: { content } };
}

function cardAnswers(result: unknown): string {
  const answers = readField(result, "answers");
  if (answers === null || typeof answers !== "object") return "";
  return Object.entries(answers)
    .map(([question, answer]) => {
      const note = readField(readField(readField(result, "annotations"), question), "notes");
      const lines = [`Question: ${question}`, `His answer: ${String(answer)}`];
      return [...lines, ...(note ? [`He added: ${String(note)}`] : [])].join("\n");
    })
    .join("\n");
}

function promptText(prompt: unknown): string {
  const refusal = asText(readField(prompt, "userFeedback"));
  return refusal || cardAnswers(readField(prompt, "toolUseResult")) || contentText(prompt);
}

const TYPED_COMMAND = /^\s*<(?:command-name|command-message|bash-input)\b/i;
const bodyOf = (tag: string, text: string): string | undefined =>
  new RegExp(tagBlockSource(tag, true), "i").exec(text)?.[1]?.trim();

/** His own words in a prompt, or "" when the app wrote all of it. */
function hisWords(raw: string): string {
  if (TYPED_COMMAND.test(raw)) {
    const shell = bodyOf("bash-input", raw);
    if (shell !== undefined) return `! ${shell}`;
    return `${bodyOf("command-name", raw) ?? ""} ${bodyOf("command-args", raw) ?? ""}`.trim();
  }
  return isInterruptMarker(raw) ? "" : principalAuthoredText(raw);
}

/** Read the messages to account for, chat by chat, each in the order it was written. */
export function readChats(chats: Iterable<ChatLines>): {
  messages: AuditMessage[];
  chats: AuditChat[];
} {
  const messages: AuditMessage[] = [];
  const summaries: AuditChat[] = [];
  const seen = new Set<string>();

  for (const { id: chat, lines, running } of chats) {
    const summary: AuditChat = { id: chat, title: "", his: 0, leftOut: {} };
    const leaveOut = (writer: string) => {
      summary.leftOut[writer] = (summary.leftOut[writer] ?? 0) + 1;
    };
    const toMessage = (line: unknown, from: AuditMessage["from"], text: string): AuditMessage => {
      const at = asText(readField(line, "timestamp"));
      const key = asText(readField(line, "uuid")) || `${chat}\n${at}\n${text}`;
      return {
        id: createHash("sha256").update(key).digest("hex").slice(0, 10),
        chat,
        at,
        from,
        text,
      };
    };
    /** False for a copy: a forked chat repeats the ids, an imported one the time and the text. */
    const add = (message: AuditMessage): boolean => {
      const sameWords = `${message.at}\n${message.text}`;
      if (seen.has(message.id) || seen.has(sameWords)) return false;
      seen.add(message.id).add(sameWords);
      messages.push(message);
      return true;
    };

    let lastSaid: AuditMessage | null = null;
    for (const line of isCodexRollout(lines[0]) ? codexRolloutLines(lines) : lines) {
      if (line === null) leaveOut("unreadable_line");
      const type = readField(line, "type");
      if (type === "custom-title") summary.title = asText(readField(line, "customTitle"));
      if (type === "assistant") {
        const text = contentText(line).trim();
        if (text) lastSaid = toMessage(line, "chat", text);
        continue;
      }

      const prompt = promptLine(line);
      const raw = promptText(prompt);
      if (!raw.trim()) continue;
      const writer = classifyUserLineOrigin(prompt);
      const text = writer === OPERATOR_ORIGIN ? hisWords(raw) : "";
      if (!text) {
        leaveOut(writer === OPERATOR_ORIGIN ? "app_text" : writer);
        continue;
      }
      lastSaid = null;
      if (add(toMessage(line, "him", text))) summary.his += 1;
      else leaveOut("copy");
    }

    if (lastSaid && !running) add(lastSaid);
    summaries.push(summary);
  }
  return { messages, chats: summaries };
}
