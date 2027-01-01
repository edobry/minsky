/**
 * Stored-transcript reader for visible assistant text (mt#7031).
 *
 * Restricted to one conversation id. The query is bounded. Tests inject a fake
 * and never open a database.
 */
import { and, desc, eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { transcriptLinesTable } from "../storage/schemas/transcript-lines-schema";
import { visibleAssistantTexts, type VisibleChatEvidence } from "./visible-chat";

/** Enough recent lines to cover the last messages the writer sees. */
export const VISIBLE_CHAT_LINE_LIMIT = 400;

export type VisibleChatReader = (conversationId: string) => Promise<VisibleChatEvidence>;

export function createStoredVisibleChatReader(db: PostgresJsDatabase): VisibleChatReader {
  return async (conversationId) => {
    const id = conversationId.trim();
    if (!id) return { status: "unavailable", reason: "no conversation id" };
    try {
      const rows = await db
        .select({ line: transcriptLinesTable.line })
        .from(transcriptLinesTable)
        .where(
          and(
            eq(transcriptLinesTable.agentSessionId, id),
            eq(transcriptLinesTable.lineType, "assistant")
          )
        )
        .orderBy(desc(transcriptLinesTable.lineOrdinal))
        .limit(VISIBLE_CHAT_LINE_LIMIT);
      if (rows.length === 0) {
        return { status: "unavailable", reason: "no stored lines for this conversation" };
      }
      const chronological = rows.map((row) => row.line).reverse();
      return { status: "checked", texts: visibleAssistantTexts(chronological) };
    } catch {
      // intentional-swallow: a failed read is unavailable evidence, never a match.
      return { status: "unavailable", reason: "transcript read failed" };
    }
  };
}
