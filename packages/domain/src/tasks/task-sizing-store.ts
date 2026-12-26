import { eq, inArray, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { subagentInvocationsTable as invocations } from "../storage/schemas/subagent-invocations-schema";
import { systemEventsTable as events } from "../storage/schemas/system-events-schema";
import { tasksTable as tasks, taskSpecsTable as specs } from "../storage/schemas/task-embeddings";
import { taskRelationshipsTable as edges } from "../storage/schemas/task-relationships";
import { TaskStatus } from "./taskConstants";
import { SIZING_SPEC_LIMIT, SIZING_TITLE_LIMIT, type SizingInput } from "./task-sizing-features";

/**
 * One statement for the caller's selected IDs. Read one extra character to
 * detect overflow. Prior implementation launches and status history are
 * exclusion checks only, never fitted inputs. Both have task-id indexes.
 */
export async function readSizingInputs(
  db: PostgresJsDatabase,
  ids: readonly string[]
): Promise<ReadonlyMap<string, SizingInput>> {
  if (!ids.length) return new Map();
  const graph = db
    .select({
      id: edges.fromTaskId,
      dependencies: sql<number>`count(*) filter (where ${edges.type} = 'depends')::int`.as(
        "dependencies"
      ),
      parent: sql<boolean>`bool_or(${edges.type} = 'parent')`.as("has_parent"),
    })
    .from(edges)
    .where(inArray(edges.fromTaskId, ids))
    .groupBy(edges.fromTaskId)
    .as("graph");
  const rows = await db
    .select({
      id: tasks.id,
      kind: tasks.kind,
      status: tasks.status,
      title: sql<string | null>`left(${tasks.title}, ${SIZING_TITLE_LIMIT + 1})`,
      spec: sql<string | null>`left(${specs.content}, ${SIZING_SPEC_LIMIT + 1})`,
      parent: sql<boolean>`coalesce(${graph.parent}, false)`,
      dependencies: sql<number>`coalesce(${graph.dependencies}, 0)`,
      started: sql<boolean>`exists (
      select 1 from ${invocations}
      where ${invocations.taskId} = ${tasks.id} and ${invocations.agentType} = 'implementer'
    ) or exists (
      select 1 from ${events}
      where ${events.relatedTaskId} = ${tasks.id} and ${events.eventType} = 'task.status_changed'
        and ${events.payload}->>'newStatus' in (${TaskStatus.IN_PROGRESS}, ${TaskStatus.IN_REVIEW}, ${TaskStatus.DONE})
    )`,
    })
    .from(tasks)
    .leftJoin(specs, eq(specs.taskId, tasks.id))
    .leftJoin(graph, eq(graph.id, tasks.id))
    .where(inArray(tasks.id, ids));
  return new Map(rows.map(({ id, ...row }) => [id, row]));
}
