import { safeTruncate } from "@minsky/shared/safe-truncate";

function excerpt(text: string, budget: number): string {
  return text.length <= budget ? text : `${safeTruncate(text, budget - 1, "head")}…`;
}

/** Only show answer fields. An abbreviated response must still draw attention to the note. */
export function answerPreviewValue(response: unknown, limit: number): unknown {
  if (!response || typeof response !== "object") return undefined;
  const { payload, note } = response as { payload?: unknown; note?: unknown };
  if (payload === undefined || payload === null) return undefined;
  if (typeof note !== "string" || !note.trim()) return payload;
  const full = JSON.stringify({ payload, note });
  if (full.length <= limit) return full;

  const answer = typeof payload === "string" ? payload : JSON.stringify(payload);
  const separator = "\nNote: ";
  const readMore = "\nFull response in asks_get.";
  const available = limit - separator.length - readMore.length;
  // Preserve a short choice in full, or split evenly when both texts are long.
  const forNote = Math.min(
    note.length,
    Math.max(available - answer.length, Math.ceil(available / 2))
  );
  return `${excerpt(answer, available - forNote)}${separator}${excerpt(note, forNote)}${readMore}`;
}
