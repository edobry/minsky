import { inArray, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { ConversationId } from "../ids";
import { agentSpawnsTable as spawns } from "../storage/schemas/agent-spawns-schema";
import { agentTranscriptTurnsTable as turns } from "../storage/schemas/agent-transcript-turns-schema";
import { findAgentToolCalls } from "./agent-tool-call-shape";
import {
  extractAgentKind,
  extractChildSessionIdFromMetadata,
  extractSpawnType,
} from "./agent-spawns-pipeline";

import type { RestoreInput } from "./transcript-restore-plan";
import { extractTurns } from "./turn-extractor";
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
  const proposed = extractTurns(withWorkerLaunch(candidate, input.launch));
  // The writer refuses a non-empty replacement that yields no turns.
  if (candidate.length > input.readable.length && proposed.length === 0) refuse();
  for (const turn of proposed) {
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

export async function readRestoreDependencies(
  tx: PostgresJsDatabase,
  ids: ConversationId[],
  locked: boolean
) {
  const version = sql<string>`xmin::text`;
  const turnQuery = tx
    .select({
      id: turns.agentSessionId,
      turnIndex: turns.turnIndex,
      userText: turns.userText,
      assistantText: turns.assistantText,
      userOrigin: turns.userOrigin,
      toolCalls: turns.toolCalls,
      // An encoded string can decode to the expected array. Check the database
      // type before comparing. SQL NULL means the turn has no tool calls.
      validCalls: sql<boolean>`${turns.toolCalls} IS NULL OR jsonb_typeof(${turns.toolCalls}) = 'array'`,
      startedAt: turns.startedAt,
      endedAt: turns.endedAt,
      isSpawnBoundary: turns.isSpawnBoundary,
      version,
    })
    .from(turns)
    .where(inArray(turns.agentSessionId, ids))
    .orderBy(turns.turnIndex);

  const spawnQuery = tx
    .select()
    .from(spawns)
    .where(inArray(spawns.parentAgentSessionId, ids))
    .orderBy(spawns.parentToolUseId);
  const turnVersions = await (locked ? turnQuery.for("update") : turnQuery);

  const stored = await (locked ? spawnQuery.for("update") : spawnQuery);
  const byId = Map.groupBy(turnVersions, (row) => row.id);
  const spawnMap = Map.groupBy(stored, (row) => row.parentAgentSessionId);
  return (id: ConversationId, input: RestoreInput, candidate: RestoreInput["readable"]) => {
    const versions = byId.get(id) ?? [];
    const records = spawnMap.get(id) ?? [];
    // A divergent turn may have a later redaction or child link.
    const prior = extractTurns(withWorkerLaunch(input.readable, input.launch));
    for (const { id: _id, version: _version, validCalls, ...turn } of versions) {
      if (!validCalls || !Bun.deepEquals(turn, prior[turn.turnIndex])) refuse();
    }
    return {
      stored: records,
      turnVersions: versions,
      spawnRows: planSpawns(id, input, candidate, records),
    };
  };
}
