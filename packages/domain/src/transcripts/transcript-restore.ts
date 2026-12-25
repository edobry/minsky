import { eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";
import type { ConversationId } from "../ids";
import { agentSpawnsTable as spawns } from "../storage/schemas/agent-spawns-schema";
import { agentTranscriptsTable as chats } from "../storage/schemas/agent-transcripts-schema";
import { agentToolCallProjectionTable as projection } from "../storage/schemas/agent-tool-call-projection-schema";
import { readRestoreDependencies } from "./transcript-restore-dependencies";
import { lockChat, referencesForAppend } from "./stored-transcript";
import { ToolCallProjectionPipeline } from "./tool-call-projection-pipeline";
import { planTranscriptRestore } from "./transcript-restore-plan";
import { readSnapshot, restoreDatabase } from "./transcript-restore-snapshot";
import { WORKER_CONVERSATION_PREFIX } from "./turn-extractor";
import { classifyWriteOutcome, writeTurnsOfLines } from "./turn-writer";
import { withWorkerLaunch } from "./user-line-origin";

function refuse(): never {
  throw new Error("Transcript restore refused");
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
  const dependencies = await readRestoreDependencies(tx, [id], locked);
  const linksQuery = tx
    .select({ index: projection.turnIndex, ordinal: projection.ordinal, version })
    .from(projection)
    .where(eq(projection.agentSessionId, id))
    .orderBy(projection.turnIndex, projection.ordinal);
  const linkVersions = await (locked ? linksQuery.for("update") : linksQuery);
  const lines = plan.candidate();
  const { stored, turnVersions, spawnRows } = dependencies(id, input, lines);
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
