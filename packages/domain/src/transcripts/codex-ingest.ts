import { and, eq, exists, isNull, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { sanitizeForPostgresDeep } from "../storage/postgres-text-safety";
import { agentTranscriptsTable as chats } from "../storage/schemas/agent-transcripts-schema";
import { transcriptLinesTable as captured } from "../storage/schemas/transcript-lines-schema";
import { readField } from "./transcript-line-fields";
import type { ConversationId } from "../ids";
import { CODEX_REPLY } from "./codex-reply";
import { readCodexConversation, type CodexRolloutPart } from "./codex-rollout";
import { scrubValueDeep } from "./credential-scrubber";
import { lockChat, referencesForAppend } from "./stored-transcript";
import { writeCapturedLines } from "./transcript-line-capture";
import { isLinkWriterPlaceholderStub } from "./agent-transcript-link-stub";
import { CODEX_HARNESS, ConversationHarnessConflict } from "./transcript-source";
import { WORKER_CONVERSATION_PREFIX } from "./turn-extractor";
import { classifyWriteOutcome, writeStoredTurns } from "./turn-writer";

/**
 * Supply the whole ordered history on every call. Ordinals index the public
 * messages and decision boundaries of readCodexConversation, never the raw rollout. Its exclusions
 * (including reasoning, instructions, unsupported items and undated records)
 * neither occupy storage nor participate in prefix comparisons. In particular
 * this projection cannot resume a Codex process or detect changes to omissions.
 *
 * Find calls by tool name in agent_tool_call_projection. Join by conversation
 * and turn index, then read tool_calls[ordinal].id on the turn. Only a unique
 * ordered match with explicit outcome evidence has a tool_use_id on a result
 * in transcript_lines. Other retained outputs carry their supplied call_id as
 * evidence only. Exact prose search indexes neither arguments nor results.
 * When a later duplicate invalidates a stored match, prefix comparison rejects
 * the append just as it rejects drift from an older projection without tools.
 */
export async function ingestCodexConversation(
  db: PostgresJsDatabase,
  parts: readonly CodexRolloutPart[]
) {
  const id = readField(readField(parts[0]?.records[0], "payload"), "id");
  if (
    typeof id !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(id) ||
    id.startsWith(WORKER_CONVERSATION_PREFIX) ||
    scrubValueDeep(id).redactions.length
  ) {
    throw new Error("Invalid Codex conversation identity");
  }
  const result = await db.transaction(async (tx) => {
    // Keep the lock through the savepoint rollback and the failure stamp. A
    // rejected edit must not leave the prior reply usable by a waiting reader.
    await lockChat(tx, id);
    try {
      return { ok: true as const, value: await save(tx, parts) };
    } catch (error) {
      const hasReceipt = tx
        .select({ ordinal: captured.lineOrdinal })
        .from(captured)
        .where(and(eq(captured.agentSessionId, id), eq(captured.lineType, CODEX_REPLY)));
      await tx
        .update(chats)
        .set({
          ingestLastFailedAt: sql`clock_timestamp()`,
          ingestFailureCount: sql`${chats.ingestFailureCount}+1`,
          ingestLastError: "Codex reply evidence needs reconciliation",
        })
        .where(
          and(
            eq(chats.agentSessionId, id as ConversationId),
            eq(chats.harness, CODEX_HARNESS),
            isNull(chats.ingestLastFailedAt),
            exists(hasReceipt)
          )
        );
      return { ok: false as const, error };
    }
  });
  if (!result.ok) throw result.error;
  return result.value;
}

async function save(db: PostgresJsDatabase, parts: readonly CodexRolloutPart[]) {
  const { conversationId, lines: projected } = readCodexConversation(parts);
  const lines = projected.map((line) => {
    const { value } = sanitizeForPostgresDeep(scrubValueDeep(line).value);
    // Date.parse accepts trailing comments. Store only the timestamp itself.
    const timestamp = value.timestamp;
    if (
      !timestamp ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(timestamp)
    ) {
      throw new Error("Invalid Codex timestamp");
    }
    return { ...value, timestamp, harness: CODEX_HARNESS };
  });

  const position = {
    conversationId,
    through: lines.length,
    lastReplyOrdinal: lines.findLastIndex((line) => line.type === CODEX_REPLY),
  };
  return db.transaction(async (tx) => {
    const chat = eq(chats.agentSessionId, conversationId);
    const [prior] = await tx
      .select({ harness: chats.harness, transcript: chats.transcript })
      .from(chats)
      .where(chat)
      .for("update");
    if (prior && prior.harness !== CODEX_HARNESS) {
      if (!isLinkWriterPlaceholderStub(prior)) throw new ConversationHarnessConflict();
      await tx.update(chats).set({ harness: CODEX_HARNESS }).where(chat);
    }
    // Link-writer stubs leave transcript NULL; treat like [].
    const existing = prior?.transcript ?? [];
    if (!Array.isArray(existing) || !Bun.deepEquals(existing, lines.slice(0, existing.length))) {
      throw new Error("Changed Codex transcript prefix");
    }
    const offset = existing.length;
    if (prior) {
      const rows = await tx
        .select()
        .from(captured)
        .where(eq(captured.agentSessionId, conversationId))
        .orderBy(captured.lineOrdinal);
      if (
        rows.length !== offset ||
        rows.some(
          (row, index) =>
            row.lineOrdinal !== index ||
            row.lineType !== lines[index]?.type ||
            !Bun.deepEquals(row.line, lines[index])
        )
      ) {
        throw new Error("Changed Codex capture prefix");
      }
    }
    const added = lines.slice(offset);
    if (!added.length) return { ...position, appended: 0 };
    const times = lines.map((line) => Date.parse(line.timestamp));
    const last = new Date(times.reduce((a, b) => Math.max(a, b)));
    const fields = {
      transcript: lines,
      ...referencesForAppend(lines).insert,
      startedAt: new Date(times.reduce((a, b) => Math.min(a, b))),
      lastIngestedJsonlTimestamp: last,
      ingestedAt: sql`GREATEST(clock_timestamp(), ${last.toISOString()}::timestamptz)`,
    };
    if (prior) await tx.update(chats).set(fields).where(chat);
    else
      await tx
        .insert(chats)
        .values({ agentSessionId: conversationId, harness: CODEX_HARNESS, ...fields });
    await writeCapturedLines(
      tx,
      added.map((line, i) => ({
        agentSessionId: conversationId,
        lineOrdinal: offset + i,
        line,
        lineType: line.type,
      }))
    );
    const { result } = await writeStoredTurns(tx, conversationId);
    if (classifyWriteOutcome(result).bucket === "errored")
      throw new Error("Failed to persist Codex turns");
    return { ...position, appended: added.length };
  });
}
