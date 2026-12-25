/**
 * The texts of a chat that were shown to him, or may have been, each with the
 * time it was written, and which of them he had seen when he typed a message.
 */
import { contentText } from "../request-audit/messages";
import { QUESTION_TOOL } from "../transcripts/codex-rollout";
import { readField } from "../transcripts/transcript-line-fields";
import type { TimeSpan } from "./typing-time";

export interface ChatText extends TimeSpan {
  text: string;
  /** Was it shown to him for certain, once it was written? */
  shown: boolean;
  /** A question card asks him something, whatever its text holds. */
  card: boolean;
}

/** A line without a time may have been written at any time. */
export const ANY_TIME: TimeSpan = { from: -Infinity, to: Infinity };

const asText = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * The texts of an assistant line, each with whether it was shown to him for
 * certain. The record has to say so: only "end_turn" means that the turn ended
 * on this line. A missing or null stop reason says nothing, and lines beside a
 * tool call carry it too.
 *
 * @param written from when the chat may have been writing the line until it was done
 */
export function textsOfTheChat(line: unknown, helper: boolean, written: TimeSpan): ChatText[] {
  const message = readField(line, "message");
  const content = readField(message, "content");
  const isCard = (block: unknown): boolean => readField(block, "name") === QUESTION_TOOL;
  const cards = Array.isArray(content) ? content.filter(isCard) : [];
  const rest = Array.isArray(content) ? content.filter((block) => !isCard(block)) : content;
  const ended = readField(message, "stop_reason") === "end_turn";
  const texts = [
    { ...written, text: contentText(rest).trim(), shown: ended && !helper, card: false },
    { ...written, text: contentText(cards).trim(), shown: !helper, card: cards.length > 0 },
  ];
  return texts.filter(({ text, card }) => text !== "" || card);
}

/** The text of a line the app wrote into the chat for him: a recap, a command's output, a hook's message. */
export function textOfTheApp(line: unknown): string {
  const type = readField(line, "type");
  if (type === "system") return asText(readField(line, "content")).trim();
  const attachment = readField(line, "attachment");
  if (type !== "attachment" || readField(attachment, "type") !== "hook_system_message") return "";
  return asText(readField(attachment, "content")).trim();
}

/**
 * What he had before him when he typed. A text written at or after that moment
 * is left out: it is neither what he answered nor a text in between. A text
 * that was being written at that moment may have stood there in part, so it is
 * kept and not known to have been shown.
 */
export function onScreenAt<T extends ChatText>(texts: readonly T[], typed: TimeSpan): T[] {
  return texts.flatMap((each) => {
    if (each.to < typed.from) return [each];
    if (each.from >= typed.to) return [];
    return [{ ...each, shown: false }];
  });
}
