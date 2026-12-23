/**
 * The messages a request audit has to account for: everything the principal
 * typed in a set of conversations, and what they said to him last that he has
 * not answered.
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
import {
  COMPACT_SUMMARY_ORIGIN,
  HARNESS_META_ORIGIN,
  OPERATOR_ORIGIN,
  classifyUserLineOrigin,
} from "../transcripts/user-line-origin";

export interface AuditMessage {
  /** Ten hex characters made from the source line's own id, so a rerun gives the same one. */
  id: string;
  /** Id of the conversation it stands in. */
  chat: string;
  at: string;
  /** `him`: he typed it. `chat`: the chat said it to him, and he has not written there since. */
  from: "him" | "chat";
  text: string;
  /** Only his words, when `text` also holds a question he answered or a passage he replied to. */
  own?: string;
  /** How it came in, unless he simply typed it. A long dictation arrives as `pasted` too. */
  how?: "pasted" | "answer";
  /** For a message of his: what the chat had said to him since his previous one. */
  replyTo?: string;
}

export interface AuditChat {
  id: string;
  /** The title the chat was last given, or "" when its transcript holds none. */
  title: string;
  /** How many of his messages are listed. */
  his: number;
  /** User-role text that is not listed, counted by who wrote it. */
  leftOut: Record<string, number>;
  /** How many transcript files the chat was read from. A chat continued later has several. */
  files: number;
  /** The chats Codex says this one was forked from. Other handovers leave no such mark. */
  forkedFrom: string[];
}

export interface ChatLines {
  id: string;
  /** Parsed transcript lines in file order; null for a line that is not valid JSON. */
  lines: readonly unknown[];
  /** How many files the lines come from; one when unset. */
  files?: number;
}

const asText = (value: unknown): string => (typeof value === "string" ? value : "");

/** The chats a Codex log names as the ones it was forked from. */
function forkedFrom(lines: readonly unknown[]): string[] {
  const ids = lines
    .filter((line) => readField(line, "type") === "session_meta")
    .map((line) => asText(readField(readField(line, "payload"), "forked_from_id")));
  return [...new Set(ids.filter(Boolean))];
}

function questions(input: unknown): string {
  const list = readField(input, "questions");
  if (!Array.isArray(list)) return "";
  return list.map((q) => asText(readField(q, "question") ?? readField(q, "title"))).join("\n");
}

const messageOf = (line: unknown): unknown => readField(line, "message");

/** A message's text. A picture shows as `[image]`, so a message that is only a picture is not lost. */
export function contentText(content: unknown): string {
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
 * What an assistant line says to him. A note between two tool calls is not
 * meant for him, except for a question card: that call waits for his answer.
 */
export function saidToHim(line: unknown): string {
  const message = messageOf(line);
  const content = readField(message, "content");
  if (readField(message, "stop_reason") !== "tool_use" || !Array.isArray(content)) {
    return contentText(content);
  }
  return contentText(content.filter((block) => readField(block, "name") === QUESTION_TOOL));
}

/** Does a text end on a question mark, whatever markdown closes after it? */
export const endsOnQuestion = (text: string): boolean => /\?[\s*_)]*$/.test(text);

/** Does any line of a text, code aside, end on a question mark? */
const holdsQuestion = (text: string): boolean =>
  text
    .replace(/```[\s\S]*?```/g, "")
    .split("\n")
    .some(endsOnQuestion);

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
  if (readField(attachment, "type") !== "queued_command") return null;
  // Older versions name the writer only in `commandMode`.
  const mode = asText(readField(attachment, "commandMode"));
  const origin =
    readField(attachment, "origin") ?? (mode && mode !== "prompt" ? { kind: mode } : undefined);
  const content = readField(attachment, "prompt");
  return { ...(attachment as Record<string, unknown>), origin, message: { content } };
}

/** What he wrote, with the marks a message carries. */
type HisWords = Pick<AuditMessage, "text" | "own" | "how">;

/** Answers together with the questions, which are the agent's words. Null when there are none. */
function answered(
  pairs: ReadonlyArray<{ question: unknown; answer: unknown; note?: unknown }>
): HisWords | null {
  if (pairs.length === 0) return null;
  const lines = pairs.flatMap(({ question, answer, note }) => [
    `Question: ${String(question)}`,
    `His answer: ${String(answer)}`,
    ...(note ? [`He added: ${String(note)}`] : []),
  ]);
  const own = pairs.flatMap(({ answer, note }) => [String(answer), ...(note ? [note] : [])]);
  return { text: lines.join("\n"), own: own.join("\n"), how: "answer" };
}

function cardAnswers(result: unknown): HisWords | null {
  const answers = readField(result, "answers");
  if (answers === null || typeof answers !== "object") return null;
  const noteOn = (question: string) =>
    readField(readField(readField(result, "annotations"), question), "notes");
  return answered(
    Object.entries(answers).map(([question, answer]) => ({
      question,
      answer,
      note: noteOn(question),
    }))
  );
}

function promptText(prompt: unknown): string {
  const refusal = asText(readField(prompt, "userFeedback"));
  return refusal || contentText(readField(messageOf(prompt), "content"));
}

const TYPED_COMMAND = /^\s*<(?:command-name|command-message|bash-input)\b/i;
const bodyOf = (tag: string, text: string): string | undefined =>
  new RegExp(tagBlockSource(tag, true), "i").exec(text)?.[1]?.trim();

/**
 * All he sent in a prompt, with nothing told apart or taken out: a paste and a
 * passage he replied to stay in it, inside the app's marks. "" when the app
 * wrote all of it. For a reader that must not lose a part of his message.
 */
export function sentText(raw: string): string {
  if (TYPED_COMMAND.test(raw)) {
    const shell = bodyOf("bash-input", raw);
    if (shell !== undefined) return `! ${shell}`;
    const parts = [bodyOf("command-name", raw), bodyOf("command-args", raw)];
    return parts.join(" ").trim();
  }
  return isInterruptMarker(raw) ? "" : principalAuthoredText(raw);
}

/** His answers to questions the agent sent him outside a card, as the app records them. */
function sentAnswers(raw: string): HisWords | null {
  const tag = "send_user_message_question_reply";
  const body = bodyOf(tag, raw);
  if (body === undefined) return null;
  try {
    const pairs: unknown = JSON.parse(body);
    const answers = Array.isArray(pairs) ? answered(pairs) : null;
    const rest = raw.replace(new RegExp(tagBlockSource(tag), "i"), "").trim();
    if (!answers || !rest) return answers;
    return { ...answers, text: `${answers.text}\n${rest}`, own: `${answers.own}\n${rest}` };
  } catch {
    return null; // intentional-swallow: an unknown form is listed as it stands
  }
}

/** Pasted text, and a dictation the app inserts as a paste. The closing tag repeats the id. */
const PASTE = /<pasted_content\b[^>]*>\s*([\s\S]*?)\s*<\/pasted_content\b[^>]*>/gi;

/** A passage he replied to or attached: the app's marker, then the quoted lines. */
const QUOTED_PASSAGE = /<!-- (?:reply|attach)\b[^>]*-->\s*((?:^>.*(?:\n|$))+)/gm;

/** His own words in a prompt, or null when the app wrote all of it. */
function hisWords(raw: string): HisWords | null {
  const written = sentText(raw);
  if (TYPED_COMMAND.test(raw)) return { text: written };
  if (!written) return null;
  const answers = sentAnswers(written);
  if (answers) return answers;

  const pasted = written.search(PASTE) >= 0;
  const alone = written.replace(PASTE, "").trim() === "";
  const words = written.replace(PASTE, (_, body: string) =>
    alone ? body : `[pasted]\n${body}\n[end of paste]`
  );
  const text = words.replace(QUOTED_PASSAGE, "$1").trim();
  const own = words.replace(QUOTED_PASSAGE, "").trim();
  return { text, ...(own === text ? {} : { own }), ...(pasted ? { how: "pasted" as const } : {}) };
}

/** Text for `/compact`, typed or pasted. An agent drafted it, so it is not his. */
const COMPACT_COMMAND = /^\/compact(?=\s|$)/;

/**
 * Writers whose lines do not start a new turn: a hook's remark, a loaded skill
 * or a summary comes in the middle of one.
 */
const WITHIN_A_TURN: readonly string[] = [HARNESS_META_ORIGIN, COMPACT_SUMMARY_ORIGIN];

/** Read the messages to account for, chat by chat, each in the order it was written. */
export function readChats(chats: Iterable<ChatLines>): {
  messages: AuditMessage[];
  chats: AuditChat[];
} {
  const messages: AuditMessage[] = [];
  const summaries: AuditChat[] = [];
  const seen = new Set<string>();

  for (const { id: chat, lines, files = 1 } of chats) {
    const summary: AuditChat = {
      id: chat,
      title: "",
      his: 0,
      leftOut: {},
      files,
      forkedFrom: forkedFrom(lines).filter((id) => id !== chat),
    };
    const leaveOut = (writer: string) => {
      summary.leftOut[writer] = (summary.leftOut[writer] ?? 0) + 1;
    };
    const toMessage = (
      line: unknown,
      from: AuditMessage["from"],
      { text, ...marks }: HisWords
    ): AuditMessage => {
      const at = asText(readField(line, "timestamp"));
      const key = asText(readField(line, "uuid")) || `${chat}\n${at}\n${text}`;
      return {
        id: createHash("sha256").update(key).digest("hex").slice(0, 10),
        chat,
        at,
        from,
        text,
        ...marks,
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

    /** What his last turn left open: all of the chat's current turn, and older questions. */
    let unanswered: AuditMessage[] = [];
    for (const line of isCodexRollout(lines[0]) ? codexRolloutLines(lines) : lines) {
      if (line === null) leaveOut("unreadable_line");
      const type = readField(line, "type");
      if (type === "custom-title") summary.title = asText(readField(line, "customTitle"));
      if (type === "assistant") {
        const text = saidToHim(line).trim();
        if (text) unanswered.push(toMessage(line, "chat", { text }));
        continue;
      }

      const prompt = promptLine(line);
      const card = cardAnswers(readField(prompt, "toolUseResult"));
      const raw = card?.text ?? promptText(prompt);
      if (!raw.trim()) continue;
      const writer = classifyUserLineOrigin(prompt);
      const words = writer === OPERATOR_ORIGIN ? (card ?? hisWords(raw)) : null;
      const drafted = words !== null && COMPACT_COMMAND.test(words.text);
      if (!words?.text || drafted) {
        const byApp = writer === OPERATOR_ORIGIN;
        leaveOut(drafted ? "compact_command" : byApp ? "app_text" : writer);
        if (!byApp && !WITHIN_A_TURN.includes(writer)) {
          unanswered = unanswered.filter((said) => holdsQuestion(said.text));
        }
        continue;
      }
      const message = toMessage(line, "him", words);
      if (unanswered.length > 0) message.replyTo = unanswered.map((m) => m.text).join("\n\n");
      unanswered = [];
      if (add(message)) summary.his += 1;
      else leaveOut("copy");
    }

    unanswered.forEach(add);
    summaries.push(summary);
  }
  return { messages, chats: summaries };
}
