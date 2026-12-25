import { eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";
import type { ConversationId } from "../ids";
import { agentSpawnsTable as spawns } from "../storage/schemas/agent-spawns-schema";
import { agentTranscriptsTable as chats } from "../storage/schemas/agent-transcripts-schema";
import { agentTranscriptTurnsTable as turns } from "../storage/schemas/agent-transcript-turns-schema";
import { agentToolCallProjectionTable as projection } from "../storage/schemas/agent-tool-call-projection-schema";
import { findAgentToolCalls } from "./agent-tool-call-shape";
import {
  extractAgentKind,
  extractChildSessionIdFromMetadata,
  extractSpawnType,
} from "./agent-spawns-pipeline";
import { lockChat, referencesForAppend } from "./stored-transcript";
import { ToolCallProjectionPipeline } from "./tool-call-projection-pipeline";
import { planTranscriptRestore, type RestoreInput } from "./transcript-restore-plan";
import { readSnapshot, restoreDatabase } from "./transcript-restore-snapshot";
import { extractTurns, WORKER_CONVERSATION_PREFIX } from "./turn-extractor";
import { classifyWriteOutcome, writeTurnsOfLines } from "./turn-writer";
import { withWorkerLaunch } from "./user-line-origin";

function refuse(): never {
  throw new Error("Transcript restore refused");
}

// For an existing call, a resolved child is evidence that cannot be reconstructed
// from timing. Keep it and never infer a new child from neighboring conversations.
function planSpawns(
  id: ConversationId,
  input: RestoreInput,
  candidate: RestoreInput["readable"],
  stored: (typeof spawns.$inferSelect)[]
) {
  const existing = new Map(stored.map((row) => [row.parentToolUseId, row]));
  const seen = new Set<string>();
  const rows: (typeof spawns.$inferInsert)[] = [];
  const before = new Map<string, number>();
  for (const turn of extractTurns(withWorkerLaunch(input.readable, input.launch))) {
    for (const call of findAgentToolCalls(turn.toolCalls)) {
      if (!call.id || before.has(call.id)) refuse();
      before.set(call.id, turn.turnIndex);
    }
  }
  for (const row of stored) {
    if (!row.parentToolUseId || before.get(row.parentToolUseId) !== row.parentTurnIndex) refuse();
  }
  for (const turn of extractTurns(withWorkerLaunch(candidate, input.launch))) {
    for (const call of findAgentToolCalls(turn.toolCalls)) {
      const key = call.id;
      if (typeof key !== "string" || !key.trim() || seen.has(key)) refuse();
      seen.add(key);
      const child = extractChildSessionIdFromMetadata(call);
      const kept = existing.get(key)?.childAgentSessionId;
      if (child && kept && kept !== child) refuse();
      rows.push({
        parentAgentSessionId: id,
        parentToolUseId: key,
        parentTurnIndex: turn.turnIndex,
        childAgentSessionId: kept ?? child,
        spawnType: extractSpawnType(call),
        agentKind: extractAgentKind(call),
        spawnedAt: turn.endedAt,
      });
    }
  }
  for (const key of before.keys()) if (!seen.has(key)) refuse();
  return rows;
}

type Db = PostgresJsDatabase;
async function inspect(
  tx: Db,
  id: ConversationId,
  countTokens: (text: string) => number,
  locked: boolean
) {
  const mode = locked ? "locked" : "preview";
  const { inputs } = await readSnapshot(tx, [id], mode);
  const input = inputs.get(id);
  if (!input) refuse();
  const plan = planTranscriptRestore(input, countTokens);
  if (plan.counts.ambiguousTurns) refuse();

  // Include changes to dependent rows (even a newly computed embedding) without
  // copying vectors into the approval. Acquire row locks only on the write path.
  const version = sql<string>`xmin::text`;
  const turnQuery = tx
    .select({
      turnIndex: turns.turnIndex,
      userText: turns.userText,
      assistantText: turns.assistantText,
      userOrigin: turns.userOrigin,
      toolCalls: turns.toolCalls,
      startedAt: turns.startedAt,
      endedAt: turns.endedAt,
      isSpawnBoundary: turns.isSpawnBoundary,
      version,
    })
    .from(turns)
    .where(eq(turns.agentSessionId, id))
    .orderBy(turns.turnIndex);
  const linksQuery = tx
    .select({ index: projection.turnIndex, ordinal: projection.ordinal, version })
    .from(projection)
    .where(eq(projection.agentSessionId, id))
    .orderBy(projection.turnIndex, projection.ordinal);
  const spawnQuery = tx
    .select()
    .from(spawns)
    .where(eq(spawns.parentAgentSessionId, id))
    .orderBy(spawns.parentToolUseId);
  const turnVersions = await (locked ? turnQuery.for("update") : turnQuery);
  const linkVersions = await (locked ? linksQuery.for("update") : linksQuery);
  const stored = await (locked ? spawnQuery.for("update") : spawnQuery);
  // A divergent stored turn may carry a later redaction or a child link
  // that re-extraction from the readable transcript cannot recover.
  const prior = extractTurns(withWorkerLaunch(input.readable, input.launch));
  for (const { version: _version, ...turn } of turnVersions) {
    if (!Bun.deepEquals(turn, prior[turn.turnIndex])) refuse();
  }
  const lines = plan.candidate();
  const spawnRows = planSpawns(id, input, lines, stored);
  const snapshot = { input, stored, turnVersions, linkVersions, counts: plan.counts };
  return { snapshot, lines, spawnRows };
}

type Inspection = Awaited<ReturnType<typeof inspect>>;
async function apply(tx: Db, id: ConversationId, { snapshot, lines, spawnRows }: Inspection) {
  if (!snapshot.counts.missingLines) return;
  const updated = await tx
    .update(chats)
    .set({ transcript: lines, ...referencesForAppend(lines).update })
    .where(eq(chats.agentSessionId, id))
    .returning({ id: chats.agentSessionId });
  if (updated.length !== 1) refuse();

  // Writers normally retain partial progress and emit diagnostic details.
  // Here any error aborts the outer transaction without publishing the input.
  const silent = { warn: () => {}, error: () => {} };
  const result = await writeTurnsOfLines(
    tx,
    id,
    withWorkerLaunch(lines, snapshot.input.launch),
    silent
  );
  if (!result.extracted || classifyWriteOutcome(result).bucket === "errored") refuse();
  const links = await new ToolCallProjectionPipeline(tx, "default", silent).runForSession(id);
  if (
    links.turnsErrored ||
    links.firstError !== undefined ||
    links.orphanDeleteFailed ||
    links.skippedNonArray
  )
    refuse();

  if (spawnRows.length) {
    const written = await tx
      .insert(spawns)
      .values(spawnRows)
      .onConflictDoUpdate({
        target: [spawns.parentAgentSessionId, spawns.parentToolUseId],
        set: {
          parentTurnIndex: sql`excluded.parent_turn_index`,
          childAgentSessionId: sql`excluded.child_agent_session_id`,
          agentKind: sql`excluded.agent_kind`,
          spawnType: sql`excluded.spawn_type`,
          spawnedAt: sql`excluded.spawned_at`,
        },
        setWhere: sql`${spawns.childAgentSessionId} IS NULL OR ${spawns.childAgentSessionId} = excluded.child_agent_session_id`,
      })
      .returning({ id: spawns.parentToolUseId });
    if (written.length !== spawnRows.length) refuse();
  }
}

/** Prepare one in-process proposal. Only counts serialize. Explicit execution
 * is bound to this database, conversation and exact snapshot. No scheduler
 * or other entry point invokes it. Use a trusted local tokenizer only. */
export async function prepareTranscriptRestore(
  source: { readonly $client: Sql },
  id: ConversationId,
  countTokens: (text: string) => number,
  afterLock?: () => Promise<void>
) {
  try {
    if (typeof id !== "string" || !id.trim() || id.includes("\0")) refuse();
    // Incoming spawn and hook writers do not hold the worker's lock. Even
    // locking a known launch cannot exclude a new, higher-priority one.
    if (id.startsWith(WORKER_CONVERSATION_PREFIX)) refuse();
    const db = restoreDatabase(source);
    const { snapshot } = await db.transaction((tx) => inspect(tx, id, countTokens, false), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
    return {
      counts: Object.freeze({ ...snapshot.counts }),
      async execute() {
        try {
          return await db.transaction(
            async (tx) => {
              // READ COMMITTED sees any append committed while waiting for the lock.
              await lockChat(tx, id);
              await afterLock?.();
              await tx
                .select({ id: chats.agentSessionId })
                .from(chats)
                .where(eq(chats.agentSessionId, id))
                .for("update");
              const current = await inspect(tx, id, countTokens, true);
              if (!Bun.deepEquals(current.snapshot, snapshot)) refuse();
              await apply(tx, id, current);
              return current.snapshot.counts;
            },
            { isolationLevel: "read committed", accessMode: "read write" }
          );
        } catch {
          return refuse();
        }
      },
    };
  } catch {
    return refuse();
  }
}
