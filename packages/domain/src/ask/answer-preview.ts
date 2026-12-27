/** Display input for bounded requester notifications. Keep the answer and accompanying
 * context distinct. Never forward receipt, attribution or in-chat evidence fields. */
export function answerPreviewValue(response: unknown): unknown {
  if (!response || typeof response !== "object") return undefined;
  const { payload, note } = response as { payload?: unknown; note?: unknown };
  if (payload === undefined || payload === null) return undefined;
  return typeof note === "string" && note.trim() ? { payload, note } : payload;
}
