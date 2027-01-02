import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { buildPresenceClaimRepository, type AnnotatedPresenceClaim } from "../../presence/index";
import { presenceClaimsTable } from "../../storage/schemas/presence-claims-schema";
import { systemEventsTable } from "../../storage/schemas/system-events-schema";
import { postgresSessions } from "../../storage/schemas/session-schema";
import { isAllProjects, type ProjectScope } from "../../project/scope";
import { getLoggableErrorSummary } from "../../errors/index";
import { log } from "@minsky/shared/logger";
import { TRUNCATION_PROBE_ROW } from "./constants";
import type { TaskPeerEvidencePort } from "./port";
import type { CompactPeerEvent, CompactTaskWorkspace } from "./types";
import { toPresenceClaim } from "../../presence/repository";

function partitionRows<T extends { taskKey: string; rn: number }>(
  rows: T[],
  perTaskLimit: number
): {
  byTask: Map<string, T[]>;
  truncatedByTask: Map<string, boolean>;
} {
  const byTask = new Map<string, T[]>();
  const truncatedByTask = new Map<string, boolean>();
  for (const row of rows) {
    if (row.rn <= perTaskLimit) {
      const list = byTask.get(row.taskKey) ?? [];
      list.push(row);
      byTask.set(row.taskKey, list);
    }
    if (row.rn > perTaskLimit) {
      truncatedByTask.set(row.taskKey, true);
    }
  }
  return { byTask, truncatedByTask };
}

export function createDrizzleTaskPeerEvidencePort(db: PostgresJsDatabase): TaskPeerEvidencePort {
  return {
    async readClaimsBatch(subjectIds, staleThresholdMs) {
      if (subjectIds.length === 0) {
        return { available: true, bySubject: new Map(), operations: 0 };
      }
      try {
        const repo = buildPresenceClaimRepository(db);
        if (!repo) {
          return {
            available: false,
            error: "presence repository unavailable",
            bySubject: new Map(),
            operations: 1,
          };
        }
        const rows = await db
          .select()
          .from(presenceClaimsTable)
          .where(
            and(
              eq(presenceClaimsTable.subjectKind, "task"),
              inArray(presenceClaimsTable.subjectId, [...subjectIds])
            )
          )
          .orderBy(desc(presenceClaimsTable.lastRefreshedAt));

        const staleThreshold = new Date(Date.now() - staleThresholdMs);
        const bySubject = new Map<string, AnnotatedPresenceClaim[]>();
        for (const subjectId of subjectIds) {
          bySubject.set(subjectId, []);
        }
        for (const row of rows) {
          const annotated: AnnotatedPresenceClaim = {
            ...toPresenceClaim(row),
            stale: row.lastRefreshedAt < staleThreshold,
          };
          const bucket = bySubject.get(row.subjectId);
          if (bucket) {
            bucket.push(annotated);
          }
        }
        return { available: true, bySubject, operations: 1 };
      } catch (err: unknown) {
        log.warn("[tasks.peer.evidence] claims batch read failed", {
          error: getLoggableErrorSummary(err),
        });
        return {
          available: false,
          error: getLoggableErrorSummary(err),
          bySubject: new Map(),
          operations: 1,
        };
      }
    },

    async readEventsBatch(qualifiedTaskIds, perTaskLimit, eventTypes) {
      if (qualifiedTaskIds.length === 0) {
        return {
          available: true,
          byTask: new Map(),
          truncatedByTask: new Map(),
          operations: 0,
        };
      }
      const innerLimit = perTaskLimit + TRUNCATION_PROBE_ROW;
      try {
        const taskIdCol = systemEventsTable.relatedTaskId;
        const taskIn = sql`${taskIdCol} in (${sql.join(
          qualifiedTaskIds.map((id) => sql`${id}`),
          sql`, `
        )})`;
        const typeIn = sql`${systemEventsTable.eventType} in (${sql.join(
          eventTypes.map((t) => sql`${t}`),
          sql`, `
        )})`;
        const rows = await db.execute<Record<string, unknown>>(sql`
          select id, event_type, created_at, actor, related_task_id, related_session_id, rn
          from (
            select
              ${systemEventsTable.id},
              ${systemEventsTable.eventType},
              ${systemEventsTable.createdAt},
              ${systemEventsTable.actor},
              ${systemEventsTable.relatedTaskId},
              ${systemEventsTable.relatedSessionId},
              row_number() over (
                partition by ${taskIdCol}
                order by ${systemEventsTable.createdAt} desc, ${systemEventsTable.id} desc
              ) as rn
            from ${systemEventsTable}
            where ${taskIn}
              and ${typeIn}
          ) ranked
          where rn <= ${innerLimit}
        `);

        type Ranked = CompactPeerEvent & { taskKey: string; rn: number };
        const ranked: Ranked[] = rows.map((row) => ({
          taskKey: String(row.related_task_id ?? ""),
          rn: Number(row.rn),
          id: String(row.id),
          eventType: String(row.event_type),
          createdAt: new Date(String(row.created_at)).toISOString(),
          actor: row.actor ? String(row.actor) : undefined,
          actorUnknown: !row.actor,
          relatedSessionId: row.related_session_id ? String(row.related_session_id) : undefined,
        }));
        const { byTask: grouped, truncatedByTask } = partitionRows(ranked, perTaskLimit);
        const byTask = new Map<string, readonly CompactPeerEvent[]>();
        for (const [taskId, list] of grouped) {
          byTask.set(
            taskId,
            list.map(({ taskKey: _t, rn: _r, ...rest }) => rest)
          );
        }
        return { available: true, byTask, truncatedByTask, operations: 1 };
      } catch (err: unknown) {
        log.warn("[tasks.peer.evidence] events batch read failed", {
          error: getLoggableErrorSummary(err),
        });
        return {
          available: false,
          error: getLoggableErrorSummary(err),
          byTask: new Map(),
          truncatedByTask: new Map(),
          operations: 1,
        };
      }
    },

    async readWorkspacesBatch(qualifiedTaskIds, perTaskLimit, projectScope) {
      if (qualifiedTaskIds.length === 0) {
        return {
          available: true,
          byTask: new Map(),
          truncatedByTask: new Map(),
          operations: 0,
        };
      }
      const innerLimit = perTaskLimit + TRUNCATION_PROBE_ROW;
      const scope = projectScope as ProjectScope | undefined;
      const scopeFilter: SQL | undefined =
        scope && !isAllProjects(scope) ? eq(postgresSessions.projectId, scope) : undefined;

      try {
        const taskIdCol = postgresSessions.taskId;
        const taskIn = sql`${taskIdCol} in (${sql.join(
          qualifiedTaskIds.map((id) => sql`${id}`),
          sql`, `
        )})`;
        const whereClause = scopeFilter !== undefined ? sql`${taskIn} and ${scopeFilter}` : taskIn;

        const rows = await db.execute<Record<string, unknown>>(sql`
          select session_id, status, project_id, created_at, last_activity_at, task_id, rn
          from (
            select
              ${postgresSessions.sessionId},
              ${postgresSessions.status},
              ${postgresSessions.projectId},
              ${postgresSessions.createdAt},
              ${postgresSessions.lastActivityAt},
              ${postgresSessions.taskId},
              row_number() over (
                partition by ${taskIdCol}
                order by ${postgresSessions.lastActivityAt} desc nulls last,
                  ${postgresSessions.createdAt} desc,
                  ${postgresSessions.sessionId} asc
              ) as rn
            from ${postgresSessions}
            where ${whereClause}
          ) ranked
          where rn <= ${innerLimit}
        `);

        type Ranked = CompactTaskWorkspace & { taskKey: string; rn: number };
        const ranked: Ranked[] = rows.map((row) => ({
          taskKey: String(row.task_id ?? ""),
          rn: Number(row.rn),
          sessionId: String(row.session_id),
          status: row.status ? String(row.status) : undefined,
          projectId: row.project_id ? String(row.project_id) : undefined,
          createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : undefined,
          lastActivityAt: row.last_activity_at
            ? new Date(String(row.last_activity_at)).toISOString()
            : undefined,
        }));
        const { byTask: grouped, truncatedByTask } = partitionRows(ranked, perTaskLimit);
        const byTask = new Map<string, readonly CompactTaskWorkspace[]>();
        for (const [taskId, list] of grouped) {
          byTask.set(
            taskId,
            list.map(({ taskKey: _t, rn: _r, ...rest }) => rest)
          );
        }
        return { available: true, byTask, truncatedByTask, operations: 1 };
      } catch (err: unknown) {
        log.warn("[tasks.peer.evidence] workspaces batch read failed", {
          error: getLoggableErrorSummary(err),
        });
        return {
          available: false,
          error: getLoggableErrorSummary(err),
          byTask: new Map(),
          truncatedByTask: new Map(),
          operations: 1,
        };
      }
    },
  };
}
