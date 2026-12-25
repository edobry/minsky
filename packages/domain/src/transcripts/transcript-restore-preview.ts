import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Sql } from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { DispatchStamp } from "@minsky/shared/dispatch-stamp";
import type { ConversationId } from "../ids";
import { agentSpawnsTable as spawns } from "../storage/schemas/agent-spawns-schema";
import { agentTranscriptsTable as chats } from "../storage/schemas/agent-transcripts-schema";
import { subagentInvocationsTable as hooks } from "../storage/schemas/subagent-invocations-schema";
import { transcriptLinesTable as lines } from "../storage/schemas/transcript-lines-schema";
import {
  planTranscriptRestore,
  totalRestoreCounts,
  type RestoreCounts,
} from "./transcript-restore-plan";
import type { RawTurnLine } from "./transcript-source";
import { WORKER_CONVERSATION_PREFIX } from "./turn-extractor";
import { DEFAULT_EXTRACT_ALL_BATCH_SIZE } from "./turn-writer";

const CLAUDE = "claude_code";

/** Supply when constructing a dedicated postgres-js client, before any connection is opened. */
export const previewClientOptions = Object.freeze({ debug: false, onnotice: () => {} });

// Same preference and key forms as findWorkerLaunch, in the bulk transcript read.
// Never fall back after a database error, or log query parameters.
async function readSnapshot(tx: PostgresJsDatabase, ids: ConversationId[]) {
  // A nested Drizzle transaction can be a savepoint, ignoring the requested modes.
  const [mode] = await tx.execute(sql`SELECT current_setting('transaction_read_only') AS ro,
    current_setting('transaction_isolation') AS isolation`);
  if (mode?.ro !== "on" || mode.isolation !== "repeatable read") throw new Error("Unsafe snapshot");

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
  const rows = await tx
    .select({
      id,
      harness: chats.harness,
      readable: chats.transcript,
      missing: sql<boolean>`${chats.transcript} IS NULL`,
      waiting: sql<boolean>`${chats.ingestedAt} < ${chats.lastIngestedJsonlTimestamp}`,
      spawn: { parent: spawn.parent, tool: spawn.tool },
      hook: { parent: hook.parent, tool: hook.tool },
    })
    .from(chats)
    .leftJoinLateral(spawn, sql`true`)
    .leftJoinLateral(hook, sql`true`)
    .where(inArray(id, ids));

  const eligible = rows.filter(
    (row) => row.harness === CLAUDE && !row.waiting && Array.isArray(row.readable)
  );
  const captured = await tx
    .select({
      id: lines.agentSessionId,
      lineOrdinal: lines.lineOrdinal,
      line: lines.line,
    })
    .from(lines)
    .where(
      inArray(
        lines.agentSessionId,
        eligible.map((row) => row.id)
      )
    )
    .orderBy(lines.agentSessionId, lines.lineOrdinal);
  return { rows, grouped: Map.groupBy(captured, (row) => row.id) };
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

/** One caller-selected extraction batch. No repair, waiting-line flush or provider access.
 * A contiguous capture cannot establish whether the end of the source file was captured.
 * Only use a local tokenizer. Results count incremental embedding work, excluding backlog.
 */
export async function previewTranscriptRestore(
  source: { readonly $client: Sql },
  requested: readonly ConversationId[],
  countTokens: (text: string) => number,
  onStatement?: () => void
) {
  const ids = [...new Set(requested)];
  if (
    !ids.length ||
    ids.length > DEFAULT_EXTRACT_ALL_BATCH_SIZE ||
    ids.some((id) => typeof id !== "string" || !id.trim() || id.includes("\0"))
  )
    throw new Error("Invalid preview batch");

  try {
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
    const db = drizzle(client, {
      logger: onStatement
        ? {
            logQuery() {
              onStatement();
            },
          }
        : false,
    });
    const { rows, grouped } = await db.transaction((tx) => readSnapshot(tx, ids), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
    const excluded = { unsupportedHarness: 0, missingData: ids.length - rows.length, unsafe: 0 };
    const reports: RestoreCounts[] = [];
    for (const row of rows) {
      const capture = grouped.get(row.id);
      if (row.harness !== CLAUDE) excluded.unsupportedHarness++;
      else if (row.waiting) excluded.unsafe++;
      else if (row.missing) excluded.missingData++;
      else if (!Array.isArray(row.readable) || !row.readable.every(validLine)) excluded.unsafe++;
      else if (!capture) excluded.missingData++;
      else {
        let tokenFailure = false;
        try {
          const captured = capture.map(({ line, lineOrdinal }) => {
            if (!validLine(line)) throw new Error("Invalid capture");
            return { line, lineOrdinal };
          });
          reports.push(
            planTranscriptRestore(
              {
                captured,
                readable: row.readable,
                launch: launch(row.spawn) ?? launch(row.hook),
              },
              (text) => {
                // The planner hides tokenizer exceptions. Keep operational failures
                // separate from unsafe input even when the tokenizer throws.
                tokenFailure = true;
                const count = countTokens(text);
                tokenFailure = !Number.isSafeInteger(count) || count < 0;
                return count;
              }
            ).counts
          );
        } catch (error) {
          if (tokenFailure) throw error;
          // intentional-swallow: the exclusion count is public, planner inputs and errors are private.
          excluded.unsafe++;
        }
      }
    }
    return { counts: totalRestoreCounts(reports), excluded };
  } catch {
    throw new Error("Transcript preview failed");
  }
}
