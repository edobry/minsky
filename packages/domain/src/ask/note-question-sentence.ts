import { endsOnQuestion } from "../request-audit/messages";

/** Sentences in operator note text (mt#7031). */
function sentencesOf(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  return trimmed.match(/[^.!?]+(?:[.!?]+|$)/g)?.map((part) => part.trim()) ?? [trimmed];
}

/** True when any sentence in the note ends with a question mark (visible operator text only). */
export function noteContainsQuestionSentence(note: string): boolean {
  return sentencesOf(note).some((sentence) => sentence.length > 0 && endsOnQuestion(sentence));
}

export const QUESTION_IN_NOTE_GUIDANCE =
  "The operator's note contains a question. Answer it in the chat before any other work.";
