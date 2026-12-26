/**
 * Supplied full histories only. App and CLI share one harness and replay rules.
 * No file discovery or automatic capture. See antigravity-steps for observed fields
 * versus supplied conventions. Pass a trusted set of full-step keys separately on
 * every call; a record cannot authorize its own attribution. The same raw history
 * and annotations must project to the same immutable prefix.
 *
 * Only string user and planner prose enters turn search. Structured content,
 * system messages and GENERIC results remain on captured and transcript lines.
 * A result links by explicit ID and step key only, never by adjacency. Keep it
 * out of ordinary tool_result blocks, where a missing error can imply success.
 * The name index covers planner calls; supplied IDs and outcomes live on the
 * blocks and result lines, not in that index. Missing or invalid times, unsafe
 * keys and malformed batches fail before storage. PostgreSQL NULs are replaced.
 */
import { and, eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { z } from "zod";
import type { ConversationId } from "../ids";
import { sanitizeForPostgresDeep } from "../storage/postgres-text-safety";
import { agentTranscriptsTable as chats } from "../storage/schemas/agent-transcripts-schema";
import { transcriptLinesTable as captured } from "../storage/schemas/transcript-lines-schema";
import { readAntigravitySteps, type AntigravityStep } from "./antigravity-steps";
import { scrubText } from "./credential-scrubber";
import { lockChat, referencesForAppend } from "./stored-transcript";
import { writeCapturedLines } from "./transcript-line-capture";
import {
  ANTIGRAVITY_HARNESS,
  ConversationHarnessConflict,
  type RawTurnLine,
} from "./transcript-source";
import { WORKER_CONVERSATION_PREFIX } from "./turn-extractor";
import { classifyWriteOutcome, writeStoredTurns } from "./turn-writer";

const timestampSchema = z.string().datetime({ offset: true });

// Keep field context through arrays. Some detectors recognize an otherwise
// ordinary identifier only beside its header or environment variable name.
function scrubFields(value: unknown, field = ""): unknown {
  if (typeof value === "string") {
    const clean = scrubText(value).text;
    const prefix = `${field}: `;
    const contextual = scrubText(prefix + clean).text;
    if (!contextual.startsWith(prefix)) throw new Error("Unsafe Antigravity object key");
    return contextual.slice(prefix.length);
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((child) => scrubFields(child, field));
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      // Renaming a key could merge unrelated inputs.
      if (key === "__proto__" || key.includes("\u0000") || scrubText(key).redactions.length)
        throw new Error("Unsafe Antigravity object key");
      return [key, scrubFields(child, key)];
    })
  );
}

function lineOf(
  step: AntigravityStep,
  trustedHumanKeys?: ReadonlySet<string>
): RawTurnLine & { timestamp: string } {
  const { key, createdAt, origin, role, calls, content, ...metadata } = step;
  if (
    !createdAt ||
    !timestampSchema.safeParse(createdAt).success ||
    !Number.isFinite(Date.parse(createdAt))
  )
    throw new Error("Invalid Antigravity timestamp");
  const kind = origin === "human" && !trustedHumanKeys?.has(key) ? "unknown" : origin;
  const text = typeof content === "string" ? [{ type: "text", text: content }] : [];
  const raw = role !== "assistant" && role !== "user";
  const line = {
    type: role === "tool" ? "antigravity_result" : role,
    timestamp: createdAt,
    uuid: key,
    harness: ANTIGRAVITY_HARNESS,
    origin: { kind },
    antigravity: {
      ...metadata,
      ...(raw || typeof content !== "string" ? { content } : {}),
      ...(role !== "assistant" && calls.length ? { calls } : {}),
    },
    ...(raw
      ? {}
      : {
          message:
            role === "user"
              ? { content: text }
              : {
                  // A reader key preserves adjacent planner boundaries. It is not a tool ID.
                  id: key,
                  content: [...text, ...calls.map((call) => ({ type: "tool_use", ...call }))],
                },
        }),
  };
  const { value } = sanitizeForPostgresDeep(scrubFields(line));
  // Drop undefined fields exactly as JSONB does before comparing a replay.
  return JSON.parse(JSON.stringify(value));
}

export function projectAntigravityConversation(
  conversationId: string,
  records: Iterable<unknown>,
  trustedHumanKeys?: ReadonlySet<string>
) {
  if (
    typeof conversationId !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(conversationId) ||
    conversationId.startsWith(WORKER_CONVERSATION_PREFIX) ||
    scrubText(conversationId).redactions.length
  )
    throw new Error("Invalid Antigravity conversation identity");
  const { steps, diagnostics } = readAntigravitySteps(conversationId, records);
  if (diagnostics.malformed) throw new Error("Antigravity batch contains malformed records");
  return steps.map((step) => lineOf(step, trustedHumanKeys));
}

export async function ingestAntigravityConversation(
  db: PostgresJsDatabase,
  conversationId: ConversationId,
  records: Iterable<unknown>,
  trustedHumanKeys?: ReadonlySet<string>
) {
  const lines = projectAntigravityConversation(conversationId, records, trustedHumanKeys);
  return db.transaction(async (tx) => {
    await lockChat(tx, conversationId);
    const chat = eq(chats.agentSessionId, conversationId);
    // The advisory lock serializes transcript writers. A replay must work even
    // inside a read-only transaction, so do not lock the parent tuple for update.
    const version = sql<string>`xmin::text`;
    const [prior] = await tx
      .select({ harness: chats.harness, transcript: chats.transcript, version })
      .from(chats)
      .where(chat);
    if (prior && prior.harness !== ANTIGRAVITY_HARNESS) throw new ConversationHarnessConflict();
    const old = prior ? prior.transcript : [];
    if (!Array.isArray(old) || !Bun.deepEquals(old, lines.slice(0, old.length)))
      throw new Error("Changed Antigravity transcript prefix");
    const offset = old.length;
    const rows = await tx
      .select()
      .from(captured)
      .where(eq(captured.agentSessionId, conversationId))
      .orderBy(captured.lineOrdinal);
    if (
      rows.length !== offset ||
      rows.some(
        (row, i) =>
          row.lineOrdinal !== i ||
          row.lineType !== lines[i]?.type ||
          !Bun.deepEquals(row.line, lines[i])
      )
    )
      throw new Error("Changed Antigravity capture prefix");
    const added = lines.slice(offset);
    if (!added.length) return { conversationId, appended: 0 };
    const times = lines.map((line) => Date.parse(line.timestamp));
    const last = new Date(times.reduce((a, b) => Math.max(a, b)));
    const fields = {
      transcript: lines,
      ...referencesForAppend(lines).insert,
      startedAt: new Date(times.reduce((a, b) => Math.min(a, b))),
      lastIngestedJsonlTimestamp: last,
      ingestedAt: sql`GREATEST(clock_timestamp(), ${last.toISOString()}::timestamptz)`,
    };
    if (prior) {
      // Refuse to overwrite a concurrent change by a writer outside the lock.
      const updated = await tx
        .update(chats)
        .set(fields)
        .where(and(chat, eq(chats.harness, ANTIGRAVITY_HARNESS), eq(version, prior.version)))
        .returning({ id: chats.agentSessionId });
      if (!updated.length) throw new Error("Concurrent Antigravity transcript change");
    } else {
      const inserted = await tx
        .insert(chats)
        .values({ agentSessionId: conversationId, harness: ANTIGRAVITY_HARNESS, ...fields })
        .onConflictDoNothing({ target: chats.agentSessionId })
        .returning({ id: chats.agentSessionId });
      if (!inserted.length) throw new ConversationHarnessConflict();
    }
    await writeCapturedLines(
      tx,
      added.map((line, i) => ({
        agentSessionId: conversationId,
        lineOrdinal: offset + i,
        line,
        lineType: line.type,
      })),
      "reject"
    );
    if (lines.some((line) => line.type === "user" || line.type === "assistant")) {
      const { result } = await writeStoredTurns(tx, conversationId);
      if (result.nonEmptyYieldedZero || classifyWriteOutcome(result).bucket === "errored")
        throw new Error("Failed to persist Antigravity turns");
    }
    return { conversationId, appended: added.length };
  });
}
