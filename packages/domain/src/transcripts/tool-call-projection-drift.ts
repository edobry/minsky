import { inArray, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { ConversationId } from "../ids";
import { agentToolCallProjectionTable as projection } from "../storage/schemas/agent-tool-call-projection-schema";
import { agentTranscriptTurnsTable as turns } from "../storage/schemas/agent-transcript-turns-schema";
import {
  DEFAULT_PROJECT_ALL_BATCH_SIZE,
  deriveProjectionRows,
  sameRow,
  type ProjectionRow,
  type TurnRow,
} from "./tool-call-projection-pipeline";

type Position = Pick<ProjectionRow, "turnIndex" | "ordinal">;
type Source = TurnRow & { nonArray?: boolean };

interface ToolDifference {
  toolName: string;
  server: string | null;
  sourceOnly: Position[];
  projectionOnly: Position[];
  /** Subset of projectionOnly whose parent turn no longer exists. */
  missingTurns: Position[];
}

const key = ({ turnIndex, ordinal }: Position) => `${turnIndex}:${ordinal}`;

/**
 * Compare one conversation. Position is unique on both sides, so matching
 * each slot separately preserves repeated calls. A changed slot contributes
 * to both directions, even for changes only to the fingerprint or timestamp.
 * A malformed non-array source is unknowable, as in the writer's orphan guard.
 */
export function compareToolCallProjection(
  source: readonly Source[],
  stored: readonly ProjectionRow[]
) {
  const present = new Set(source.map((row) => row.turnIndex));
  const skipped = new Set(
    source
      .filter((row) => row.nonArray || (row.toolCalls !== null && !Array.isArray(row.toolCalls)))
      .map((row) => row.turnIndex)
  );
  const remaining = new Map(stored.map((row) => [key(row), row]));
  const byTool = new Map<string, ToolDifference>();
  function record(row: ProjectionRow, side: "sourceOnly" | "projectionOnly") {
    const { server, toolName, turnIndex, ordinal } = row;
    const id = JSON.stringify([server, toolName]);
    let diff = byTool.get(id);
    if (!diff) {
      diff = { server, toolName, sourceOnly: [], projectionOnly: [], missingTurns: [] };
      byTool.set(id, diff);
    }
    diff[side].push({ turnIndex, ordinal });
    if (side === "projectionOnly" && !present.has(turnIndex))
      diff.missingTurns.push({ turnIndex, ordinal });
  }
  for (const turn of source) {
    for (const row of deriveProjectionRows(turn)) {
      const slot = key(row);
      if (sameRow(row, remaining.get(slot))) remaining.delete(slot);
      else record(row, "sourceOnly");
    }
  }
  for (const row of remaining.values()) {
    if (!skipped.has(row.turnIndex)) record(row, "projectionOnly");
  }
  return { skippedNonArray: skipped.size, differences: [...byTool.values()] };
}

/**
 * One bounded page, in supplied order with duplicate IDs collapsed. Use a
 * database handle so both reads share a read-only, repeatable snapshot.
 * The report contains only conversation IDs, tool identities, positions and
 * skipped counts. Absence on both sides is an empty comparison.
 */
export async function detectToolCallProjectionDrift(
  db: PostgresJsDatabase,
  conversationIds: readonly ConversationId[]
) {
  const ids = [...new Set(conversationIds)];
  if (!ids.length) return [];
  if (ids.length > DEFAULT_PROJECT_ALL_BATCH_SIZE)
    throw new RangeError("Projection comparison exceeds one page");
  const { source, stored } = await db.transaction(
    async (tx) => {
      const source = await tx
        .select({
          agentSessionId: turns.agentSessionId,
          turnIndex: turns.turnIndex,
          toolCalls: turns.toolCalls,
          startedAt: turns.startedAt,
          endedAt: turns.endedAt,
          // postgres-js decodes both JSON null and SQL NULL as null.
          nonArray: sql<boolean>`${turns.toolCalls} IS NOT NULL AND jsonb_typeof(${turns.toolCalls}) <> 'array'`,
        })
        .from(turns)
        .where(inArray(turns.agentSessionId, ids))
        .orderBy(turns.agentSessionId, turns.turnIndex);
      const stored = await tx
        .select()
        .from(projection)
        .where(inArray(projection.agentSessionId, ids))
        .orderBy(projection.agentSessionId, projection.turnIndex, projection.ordinal);
      return { source, stored };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" }
  );
  const sources = Map.groupBy(source, (row) => row.agentSessionId);
  const projections = Map.groupBy(stored, (row) => row.agentSessionId);
  return ids.map((conversationId) => ({
    conversationId,
    ...compareToolCallProjection(
      sources.get(conversationId) ?? [],
      projections.get(conversationId) ?? []
    ),
  }));
}
