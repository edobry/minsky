/**
 * The messages a request audit has to account for: everything the principal
 * typed in a set of conversations, and what they said to him last that he has
 * not answered.
 *
 * `user-line-origin.ts` and `principal-authored-text.ts` identify candidate
 * inputs. A Codex sender label can leave the author unresolved. A transcript
 * keeps these inputs in more places than the `user` lines the turn table is built
 * from: a message typed while the agent was working, an answer on a question
 * card, and the words he types when he refuses a tool call.
 */
import { createHash } from "node:crypto";

import { tagBlockSource } from "@minsky/shared/harness-markup";

import { QUESTION_TOOL, codexRolloutLines, isCodexRollout } from "../transcripts/codex-rollout";
import { principalAuthoredText } from "../transcripts/principal-authored-text";
import { promptLine } from "../transcripts/queued-message";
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
  /** Unverified inputs need review but cannot supply his words for a decision. */
  from: "him" | "chat" | "unverified";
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
// A tool can switch settings using the same command envelope as a typed line.
// Neither a human origin nor a value in command-args proves who chose the setting.
const SETTINGS_COMMAND = /^\/(?:model|fast|effort|settings|config)$/i;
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
    const name = bodyOf("command-name", raw);
    if (name && SETTINGS_COMMAND.test(name)) return "";
    return [name, bodyOf("command-args", raw)].join(" ").trim();
  }
  return isInterruptMarker(raw) ? "" : principalAuthoredText(raw);
}

/** Pasted text, and a dictation the app inserts as a paste. The closing tag repeats the id. */
const PASTE = /<pasted_content\b[^>]*>\s*([\s\S]*?)\s*<\/pasted_content\b[^>]*>/gi;

/** Match and remove the same card, without looking inside or across a pasted quotation. */
function replyCard(raw: string, quotedSender: boolean) {
  const pattern = new RegExp(tagBlockSource("send_user_message_question_reply", true), "i");
  const inSpan = (start: number, end: number) => {
    const match = pattern.exec(raw.slice(start, end));
    if (!match?.[1]) return undefined;
    const index = start + match.index;
    const rest = (raw.slice(0, index) + raw.slice(index + match[0].length)).trim();
    return { body: match[1], rest };
  };
  let start = 0;
  if (quotedSender) {
    for (const paste of raw.matchAll(PASTE)) {
      const found = inSpan(start, paste.index);
      if (found) return found;
      start = paste.index + paste[0].length;
    }
  }
  return inSpan(start, raw.length);
}

/** His answers to questions the agent sent him outside a card, as the app records them. */
function sentAnswers(raw: string, quotedSender: boolean): HisWords | null {
  const card = replyCard(raw, quotedSender);
  if (!card) return null;
  try {
    const pairs: unknown = JSON.parse(card.body);
    const answers = Array.isArray(pairs) ? answered(pairs) : null;
    const { rest } = card;
    if (!answers || !rest) return answers;
    // Preserve the whole quotation in the audit, outside the words of his answer.
    const prose = quotedSender ? rest.replace(PASTE, "").trim() : rest;
    return {
      ...answers,
      text: `${answers.text}\n${rest}`,
      own: prose ? `${answers.own}\n${prose}` : answers.own,
    };
  } catch {
    return null; // intentional-swallow: an unknown form is listed as it stands
  }
}

/** A passage he replied to or attached: the app's marker, then the quoted lines. */
const QUOTED_PASSAGE = /<!-- (?:reply|attach)\b[^>]*-->\s*((?:^>.*(?:\n|$))+)/gm;

/** His own words in a prompt, or null when the app wrote all of it. */
function hisWords(raw: string, written: string, quotedSender: boolean): HisWords | null {
  if (TYPED_COMMAND.test(raw)) return { text: written };
  if (!written) return null;
  const answers = sentAnswers(written, quotedSender);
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

// The legacy queue helper put this label into ordinary user text. Both a send
// and an exact paste can have user provenance, even in a composer turn. A label
// is a reason to review the input, never proof of who sent it.
const CODEX_SENDER_LABEL = /^\[from [^\]\r\n]+\](?=\s|$)/;

// Check the complete input before decoding answer cards or erasing paste boundaries.
// Prose beside a paste is his, but a card in the quoted message is not his answer.
function senderContext(raw: string, written: string): "disputed" | "quoted" | undefined {
  if (CODEX_SENDER_LABEL.test(raw.trimStart())) return "disputed";
  if (CODEX_SENDER_LABEL.test(written)) return "disputed";
  for (const [, body] of written.matchAll(PASTE)) {
    if (body && CODEX_SENDER_LABEL.test(body)) {
      return written.replace(PASTE, "").trim() ? "quoted" : "disputed";
    }
  }
  return undefined;
}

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
      // An unrelated send with the same body and time cannot resolve a disputed input.
      const sameWords =
        message.from === "unverified" ? message.id : `${message.at}\n${message.text}`;
      if (seen.has(message.id) || seen.has(sameWords)) return false;
      seen.add(message.id).add(sameWords);
      messages.push(message);
      return true;
    };

    /** What his last turn left open: all of the chat's current turn, and older questions. */
    let unanswered: AuditMessage[] = [];
    const pendingCards = new Set<AuditMessage>();
    const codex = isCodexRollout(lines[0]);
    for (const line of codex ? codexRolloutLines(lines) : lines) {
      if (line === null) leaveOut("unreadable_line");
      const type = readField(line, "type");
      if (type === "custom-title") summary.title = asText(readField(line, "customTitle"));
      if (type === "assistant") {
        const text = saidToHim(line).trim();
        if (text) {
          const message = toMessage(line, "chat", { text });
          unanswered.push(message);
          const blocks = readField(messageOf(line), "content");
          if (
            codex &&
            Array.isArray(blocks) &&
            blocks.some((block) => readField(block, "name") === QUESTION_TOOL)
          ) {
            // A structured question can use an imperative title with no question mark.
            pendingCards.add(message);
          }
        }
        continue;
      }

      const prompt = promptLine(line);
      const card = cardAnswers(readField(prompt, "toolUseResult"));
      const raw = card?.text ?? promptText(prompt);
      if (!raw.trim()) continue;
      const writer = classifyUserLineOrigin(prompt);
      const personal = writer === OPERATOR_ORIGIN;
      const written = personal && !card ? sentText(raw) : "";
      const sender = codex && personal ? senderContext(raw, written) : undefined;
      let words: HisWords | null = null;
      if (sender === "disputed") words = { text: raw };
      else if (personal) words = card ?? hisWords(raw, written, sender === "quoted");
      const drafted = words !== null && COMPACT_COMMAND.test(words.text);
      if (!words?.text || drafted) {
        leaveOut(drafted ? "compact_command" : personal ? "app_text" : writer);
        if (!personal && !WITHIN_A_TURN.includes(writer)) {
          unanswered = unanswered.filter(
            (said) => pendingCards.has(said) || holdsQuestion(said.text)
          );
        }
        continue;
      }
      if (sender === "disputed" || (codex && CODEX_SENDER_LABEL.test(words.text))) {
        if (!add(toMessage(line, "unverified", { text: raw }))) leaveOut("copy");
        // Only a confirmed reply can clear a question the chat put to him.
        continue;
      }
      const message = toMessage(line, "him", words);
      if (unanswered.length > 0) message.replyTo = unanswered.map((m) => m.text).join("\n\n");
      unanswered = [];
      pendingCards.clear();
      if (add(message)) summary.his += 1;
      else leaveOut("copy");
    }

    unanswered.forEach(add);
    summaries.push(summary);
  }
  return { messages, chats: summaries };
}
