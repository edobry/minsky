/**
 * Which `Agent` call launched a worker's conversation, from the stored records (mt#5792).
 *
 * Both tables hold it. `agent_spawns` gets it at ingest from the launch result in the parent's
 * chat; `subagent_invocations` gets it from the hooks when the worker stops. The first is asked
 * first: older rows of the second were closed by the stamp in the prompt, which after a refused
 * launch named the refused call.
 */

import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { DispatchStamp } from "@minsky/shared/dispatch-stamp";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../errors/index";
import { agentSpawnsTable } from "../storage/schemas/agent-spawns-schema";
import { subagentInvocationsTable } from "../storage/schemas/subagent-invocations-schema";
import { WORKER_CONVERSATION_PREFIX } from "./turn-extractor";

/** The stored launch of a conversation, or null when it is not a worker's or not known. */
export async function findWorkerLaunch(
  db: PostgresJsDatabase,
  conversationId: string
): Promise<DispatchStamp | null> {
  // Costs an ordinary conversation nothing: only a worker's id has the prefix.
  if (!conversationId.startsWith(WORKER_CONVERSATION_PREFIX)) return null;

  try {
    const [spawn] = await db
      .select({
        parentAgentSessionId: agentSpawnsTable.parentAgentSessionId,
        parentToolUseId: agentSpawnsTable.parentToolUseId,
      })
      .from(agentSpawnsTable)
      .where(
        and(
          eq(agentSpawnsTable.childAgentSessionId, conversationId),
          isNotNull(agentSpawnsTable.parentToolUseId)
        )
      )
      .orderBy(sql`${agentSpawnsTable.spawnedAt} DESC NULLS LAST`)
      .limit(1);
    const fromSpawn = toLaunch(spawn);
    if (fromSpawn) return fromSpawn;

    // The hooks store the harness's own id, which has no prefix.
    const harnessId = conversationId.slice(WORKER_CONVERSATION_PREFIX.length);
    const [invocation] = await db
      .select({
        parentAgentSessionId: subagentInvocationsTable.parentAgentSessionId,
        parentToolUseId: subagentInvocationsTable.parentToolUseId,
      })
      .from(subagentInvocationsTable)
      .where(
        and(
          inArray(subagentInvocationsTable.agentSessionId, [harnessId, conversationId]),
          isNotNull(subagentInvocationsTable.parentToolUseId)
        )
      )
      .orderBy(desc(subagentInvocationsTable.startedAt))
      .limit(1);
    return toLaunch(invocation);
  } catch (err) {
    log.warn("findWorkerLaunch: lookup failed; falling back to the prompt's own markers", {
      conversationId,
      error: getLoggableErrorSummary(err),
    });
    return null;
  }
}

function toLaunch(
  row: { parentAgentSessionId: string | null; parentToolUseId: string | null } | undefined
): DispatchStamp | null {
  if (!row?.parentAgentSessionId || !row.parentToolUseId) return null;
  return { parentAgentSessionId: row.parentAgentSessionId, parentToolUseId: row.parentToolUseId };
}
