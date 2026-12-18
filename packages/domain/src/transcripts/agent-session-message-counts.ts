/**
 * Per-session turn counts for transcript search results.
 *
 * Shared by TranscriptFtsService and TranscriptSimilarityService, which both
 * attach a `messageCount` to each hit's session metadata.
 */

import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { agentTranscriptTurnsTable } from "../storage/schemas/agent-transcript-turns-schema";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../errors/index";

/**
 * Fetch the turn count for each of the given agent session IDs in a single query.
 *
 * Failures are logged (under `logLabel`) and yield an empty map, so a count
 * lookup problem never fails the search that asked for it.
 *
 * @param logLabel - Identifies the calling service in the warning, e.g.
 *   `"TranscriptFtsService.getMessageCounts"`.
 */
export async function getMessageCounts(
  db: PostgresJsDatabase,
  sessionIds: string[],
  logLabel: string
): Promise<Map<string, number>> {
  if (sessionIds.length === 0) return new Map();

  try {
    const countRows = await db
      .select({
        agentSessionId: agentTranscriptTurnsTable.agentSessionId,
        count: sql<number>`count(*)::int`,
      })
      .from(agentTranscriptTurnsTable)
      .where(
        sql`${agentTranscriptTurnsTable.agentSessionId} = ANY(${sql.raw(
          `ARRAY[${sessionIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(",")}]`
        )})`
      )
      .groupBy(agentTranscriptTurnsTable.agentSessionId);

    return new Map(countRows.map((r) => [r.agentSessionId, r.count]));
  } catch (err) {
    log.warn(`${logLabel}: failed to fetch counts: ${getLoggableErrorSummary(err)}`);
    return new Map();
  }
}
