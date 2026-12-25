import { and, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import type { Sql } from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { DispatchStamp } from "@minsky/shared/dispatch-stamp";
import type { ConversationId } from "../ids";
import { agentSpawnsTable as spawns } from "../storage/schemas/agent-spawns-schema";
import { agentTranscriptsTable as chats } from "../storage/schemas/agent-transcripts-schema";
import { subagentInvocationsTable as hooks } from "../storage/schemas/subagent-invocations-schema";
import { transcriptLinesTable as lines } from "../storage/schemas/transcript-lines-schema";
import type { RestoreInput } from "./transcript-restore-plan";
import type { RawTurnLine } from "./transcript-source";
import { WORKER_CONVERSATION_PREFIX } from "./turn-extractor";

const CLAUDE = "claude_code";

/** Supply when constructing a dedicated postgres-js client, before any connection is opened. */
export const previewClientOptions = Object.freeze({ debug: false, onnotice: () => {} });

// Same preference and key forms as findWorkerLaunch, in the bulk transcript read.
// Never fall back after a database error, or log query parameters.
export async function readSnapshot(
  tx: PostgresJsDatabase,
  selection: ConversationId[] | { after: ConversationId | null; limit: number },
  modeName: "preview" | "locked"
): Promise<{
  inputs: Map<ConversationId, RestoreInput>;
  excluded: { unsupportedHarness: number; missingData: number; unsafe: number };
  pending: number;
  size: number;
  last: ConversationId | undefined;
}> {
  // A nested Drizzle transaction can be a savepoint, ignoring the requested modes.
  const [mode] = await tx.execute(sql`SELECT current_setting('transaction_read_only') AS ro,
    current_setting('transaction_isolation') AS isolation`);
  if (
    modeName === "preview"
      ? mode?.ro !== "on" || mode.isolation !== "repeatable read"
      : mode?.ro !== "off" || mode.isolation !== "read committed"
  )
    throw new Error("Unsafe snapshot");

  const id = chats.agentSessionId;
  const worker = sql`starts_with(${id}, ${WORKER_CONVERSATION_PREFIX})`;
  const spawn = tx
    .select({
      parent: spawns.parentAgentSessionId,
      tool: spawns.parentToolUseId,
    })
    .from(spawns)
    .where(and(worker, eq(spawns.childAgentSessionId, id), isNotNull(spawns.parentToolUseId)))
    .orderBy(sql`${spawns.spawnedAt} DESC NULLS LAST`)
    .limit(1)
    .as("spawn");
  const hook = tx
    .select({
      parent: hooks.parentAgentSessionId,
      tool: hooks.parentToolUseId,
    })
    .from(hooks)
    .where(
      and(
        worker,
        sql`${hooks.agentSessionId} IN (${id}, substr(${id}, ${WORKER_CONVERSATION_PREFIX.length + 1}))`,
        isNotNull(hooks.parentToolUseId)
      )
    )
    .orderBy(sql`${hooks.startedAt} DESC`)
    .limit(1)
    .as("hook");
  const query = tx
    .select({
      id,
      harness: chats.harness,
      // Drizzle can decode a JSON string containing serialized JSON a second time.
      readable:
        sql<unknown>`CASE WHEN jsonb_typeof(${chats.transcript}) = 'array' THEN ${chats.transcript} END`.mapWith(
          chats.transcript
        ),
      missing: sql<boolean>`${chats.transcript} IS NULL`,
      waiting: sql<boolean>`${chats.ingestedAt} < ${chats.lastIngestedJsonlTimestamp}`,
      spawn: { parent: spawn.parent, tool: spawn.tool },
      hook: { parent: hook.parent, tool: hook.tool },
    })
    .from(chats)
    .leftJoinLateral(spawn, sql`true`)
    .leftJoinLateral(hook, sql`true`);
  const rows = Array.isArray(selection)
    ? await query.where(inArray(id, selection))
    : await query
        .where(selection.after === null ? undefined : gt(id, selection.after))
        .orderBy(id)
        .limit(selection.limit);

  const eligible = rows.filter(
    (row) => row.harness === CLAUDE && !row.waiting && Array.isArray(row.readable)
  );
  const captureQuery = tx
    .select({
      id: lines.agentSessionId,
      lineOrdinal: lines.lineOrdinal,
      line: sql<unknown>`CASE WHEN jsonb_typeof(${lines.line}) = 'object' THEN ${lines.line} END`.mapWith(
        lines.line
      ),
      lineType: lines.lineType,
    })
    .from(lines)
    .where(
      inArray(
        lines.agentSessionId,
        eligible.map((row) => row.id)
      )
    )
    .orderBy(lines.agentSessionId, lines.lineOrdinal);
  const captured = await (modeName === "locked" ? captureQuery.for("share") : captureQuery);
  const grouped = Map.groupBy(captured, (row) => row.id);
  let pending = 0;
  const excluded = {
    unsupportedHarness: 0,
    missingData: Array.isArray(selection) ? selection.length - rows.length : 0,
    unsafe: 0,
  };
  const inputs = new Map<ConversationId, RestoreInput>();
  for (const row of rows) {
    const capture = grouped.get(row.id);
    if (row.harness !== CLAUDE) excluded.unsupportedHarness++;
    else if (row.waiting) pending++;
    else if (row.missing) excluded.missingData++;
    else if (!Array.isArray(row.readable) || !row.readable.every(validLine)) excluded.unsafe++;
    else if (!capture) excluded.missingData++;
    else {
      const records: RestoreInput["captured"][number][] = [];
      for (const { line, lineOrdinal, lineType } of capture) {
        if (validLine(line) && line.type === lineType) records.push({ line, lineOrdinal });
      }
      if (records.length !== capture.length) excluded.unsafe++;
      else
        inputs.set(row.id, {
          captured: records,
          readable: row.readable,
          launch: launch(row.spawn) ?? launch(row.hook),
        });
    }
  }
  return { inputs, excluded, pending, size: rows.length, last: rows.at(-1)?.id };
}

function launch(
  value: { parent: string | null; tool: string | null } | null
): DispatchStamp | null {
  return value?.parent && value.tool
    ? { parentAgentSessionId: value.parent, parentToolUseId: value.tool }
    : null;
}

function validLine(value: unknown): value is RawTurnLine {
  return (
    typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
  );
}

export function restoreDatabase(source: { readonly $client: Sql }, onStatement?: () => void) {
  // Do not inherit a Drizzle logger, which would receive the bound IDs.
  // Use a dedicated, unmodified postgres-js handle with the quiet defaults
  // above. Reject driver query debugging, notice sinks and result transforms.
  const client = source.$client;
  const { debug, onnotice, transform, types } = client.options;
  if (
    debug !== false ||
    onnotice !== previewClientOptions.onnotice ||
    transform.column.from ||
    transform.column.to ||
    transform.row.from ||
    transform.value.from ||
    transform.value.to ||
    Object.keys(types).length
  )
    throw new Error("Unsafe preview client");
  return drizzle(client, {
    logger: onStatement
      ? {
          logQuery() {
            onStatement();
          },
        }
      : false,
  });
}
