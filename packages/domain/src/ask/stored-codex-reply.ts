/** A decision is read under the same conversation lock as supplied Codex ingestion. */
import { and, desc, eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { z } from "zod";
import type { ConversationId } from "../ids";
import { agentTranscriptsTable as chats } from "../storage/schemas/agent-transcripts-schema";
import { asksTable } from "../storage/schemas/ask-schema";
import { transcriptLinesTable as lines } from "../storage/schemas/transcript-lines-schema";
import { CODEX_REPLY } from "../transcripts/codex-reply";
import { lockChat } from "../transcripts/stored-transcript";
import { CODEX_HARNESS } from "../transcripts/transcript-source";
import { DrizzleAskRepository, type AskRepository } from "./repository";
import type { StoredCodexReply } from "./typed-answer";

/**
 * Server-side ingestion must check the source through its current end on this
 * call and return the committed projection position. Never accept a previously
 * saved position or let the answer command supply one. A missing collector,
 * error or incomplete source supplies no authority.
 */
export type SynchronizeCodex = (chat: string) => Promise<{
  conversationId: string;
  through: number;
  lastReplyOrdinal: number;
  /** Under a source write exclusion, recheck that position, then await the entire
   * transaction including COMMIT before releasing it. Return null without invoking
   * decide on a change or if the source cannot provide this guarantee. */
  runIfCurrent?<T>(decide: () => Promise<T>): Promise<T | null>;
} | null>;

const stamp = z.string().datetime();
const base = z.object({ harness: z.literal(CODEX_HARNESS), timestamp: stamp, uuid: z.string() });
const receipt = base.extend({
  type: z.literal(CODEX_REPLY),
  eligible: z.literal(true),
  lineId: z.string().min(1),
  startedAt: stamp,
});
const message = z.object({
  content: z.tuple([z.object({ type: z.literal("text"), text: z.string().min(1) })]),
});
const question = base.extend({
  type: z.literal("assistant"),
  message: message.extend({ stop_reason: z.literal("end_turn") }),
});
const answer = base.extend({
  type: z.literal("user"),
  origin: z.object({ kind: z.literal("human") }),
  message,
});

/**
 * Select the newest boundary, including withdrawals. Filtering for success here would
 * resurrect the preceding reply. Never match on prose or the time of a nearby turn.
 * Return null only if there is no stored Codex conversation under this id.
 */
export async function withStoredCodexReply<T>(
  db: PostgresJsDatabase,
  chat: string,
  askId: string,
  use: (repo: AskRepository, reply: StoredCodexReply | null) => Promise<T>,
  synchronize?: SynchronizeCodex
): Promise<T | null> {
  // A quote is never an instruction to import a chat the server does not know.
  const identity = and(
    eq(chats.agentSessionId, chat as ConversationId),
    eq(chats.harness, CODEX_HARNESS)
  );
  const [known] = await db
    .select({ id: chats.agentSessionId })
    .from(chats)
    .where(identity)
    .limit(1);
  if (!known) return null;
  const decline = () => use(new DrizzleAskRepository(db), null);
  if (!synchronize) return decline();
  // Ingestion acquires this same lock. Finish it before taking the read lock.
  let current;
  try {
    current = await synchronize(chat);
  } catch {
    // intentional-swallow: source failures must refuse without exposing chat data.
    return decline();
  }
  if (!current?.runIfCurrent || current.conversationId !== chat) return decline();
  const result = await current.runIfCurrent(() =>
    db.transaction(async (tx) => {
      await lockChat(tx, chat);
      const index = lines.lineOrdinal;
      const data = chats.transcript;
      const [row] = await tx
        .select({
          ordinal: index,
          through: sql<number>`jsonb_array_length(${data})`,
          receipt: lines.line,
          same: sql<boolean>`(${data} -> ${index}) = ${lines.line}`,
          question: sql<unknown>`${data} -> (${index} - 2)`,
          answer: sql<unknown>`${data} -> (${index} - 1)`,
          failed: chats.ingestLastFailedAt,
          quarantined: chats.ingestQuarantinedAt,
          failures: chats.ingestFailureCount,
        })
        .from(chats)
        .leftJoin(
          lines,
          and(eq(chats.agentSessionId, lines.agentSessionId), eq(lines.lineType, CODEX_REPLY))
        )
        .where(identity)
        .orderBy(desc(index))
        .limit(1);
      if (!row) return use(new DrizzleAskRepository(tx), null);
      const proof = receipt.safeParse(row.receipt);
      const shown = question.safeParse(row.question);
      const sent = answer.safeParse(row.answer);
      const repo = new DrizzleAskRepository(tx);
      const n = row.ordinal;
      const at = (i: number) => `codex:${chat}:${i}`;
      if (
        current.through !== row.through ||
        current.lastReplyOrdinal !== n ||
        n === null ||
        n < 3 ||
        !row.same ||
        row.failed ||
        row.quarantined ||
        row.failures !== 0 ||
        !proof.success ||
        !shown.success ||
        !sent.success ||
        proof.data.uuid !== at(n) ||
        sent.data.uuid !== at(n - 1) ||
        shown.data.uuid !== at(n - 2) ||
        Date.parse(sent.data.timestamp) > Date.parse(proof.data.timestamp)
      )
        return use(repo, null);
      // Hold the question revision until the conditional suspended -> closed write.
      await tx
        .select({ id: asksTable.id })
        .from(asksTable)
        .where(eq(asksTable.id, askId))
        .for("update");
      return use(repo, {
        chat,
        lineId: proof.data.lineId,
        startedAt: proof.data.startedAt,
        questionAt: shown.data.timestamp,
        questionText: shown.data.message.content[0].text,
        at: sent.data.timestamp,
        text: sent.data.message.content[0].text,
      });
    })
  );
  return result ?? decline();
}
