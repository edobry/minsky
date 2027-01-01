import { eq, is, sql } from "drizzle-orm";
import { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { postgresSessions } from "../../storage/schemas/session-schema";
import { validateQualifiedTaskId } from "../../tasks/task-id-utils";
import { DrizzleSessionRepository } from "../drizzle-session-repository";
import type { SessionRecord } from "../types";

export type TaskWorkspaceReservation =
  | { kind: "reserved"; workspaceId: string }
  | { kind: "existing"; workspaceId: string }
  | { kind: "busy" };

interface ReservationTransaction {
  tryLock(taskId: string): Promise<boolean>;
  findWorkspace(taskId: string): Promise<string | undefined>;
  insert(record: SessionRecord): Promise<void>;
}

export interface TaskReservationStore {
  transaction(
    decide: (tx: ReservationTransaction) => Promise<TaskWorkspaceReservation>
  ): Promise<TaskWorkspaceReservation>;
}

/**
 * Pass the identity returned by the task service after ownership checks.
 * Only the caller receiving "reserved" has created a new workspace. In particular,
 * a previous commit with a lost reply is an existing workspace, even for the same ID.
 */
export async function reserveTaskWorkspace(
  store: TaskReservationStore,
  proposal: SessionRecord
): Promise<TaskWorkspaceReservation> {
  // Lock, query, insertion and return must refer to the same proposal across awaits.
  const record = structuredClone(proposal);
  const taskId = record.taskId && validateQualifiedTaskId(record.taskId);
  if (!taskId || /\s/.test(taskId) || !record.sessionId?.trim() || !record.projectId?.trim()) {
    throw new Error("Invalid workspace reservation identity");
  }
  record.taskId = taskId;
  return store.transaction(async (tx) => {
    if (!(await tx.tryLock(taskId))) return { kind: "busy" };
    const existing = await tx.findWorkspace(taskId);
    if (existing !== undefined) return { kind: "existing", workspaceId: existing };
    await tx.insert(record);
    return { kind: "reserved", workspaceId: record.sessionId };
  });
}

/** All competing workspace starts must use this path for their final insert. */
export function postgresTaskReservationStore(db: PostgresJsDatabase): TaskReservationStore {
  // Drizzle also accepts a transaction here structurally. That handle releases
  // a savepoint, so its caller could roll back after we authorized a launch.
  if (!is(db, PostgresJsDatabase)) {
    throw new Error("Workspace reservation requires a top-level Postgres database");
  }
  return {
    transaction(decide) {
      return db.transaction(
        async (tx) => {
          const workspaces = new DrizzleSessionRepository(tx);
          return decide({
            async tryLock(taskId) {
              // The lock ends at transaction completion, including on a pooled connection.
              // A hash collision can only make an unrelated caller report "busy".
              const key = `minsky:workspace-task:${taskId}`;
              const rows = await tx.execute<{ acquired: boolean }>(
                sql`select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as acquired`
              );
              return rows[0]?.acquired === true;
            },
            async findWorkspace(taskId) {
              // A separate READ COMMITTED statement after lock acquisition sees the
              // previous winner. Match the global task check in startSessionImpl.
              const [row] = await tx
                .select({ workspaceId: postgresSessions.sessionId })
                .from(postgresSessions)
                .where(eq(postgresSessions.taskId, taskId))
                .limit(1);
              return row?.workspaceId;
            },
            insert: (record) =>
              workspaces.addSession(record, async (candidate) => {
                const key = `minsky:workspace-number:${candidate}`;
                const rows = await tx.execute<{ acquired: boolean }>(
                  sql`select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as acquired`
                );
                if (rows[0]?.acquired !== true) return false;
                // A writer can commit after the proposal but before we take the lock.
                // Read again in a new statement while we hold it through commit.
                const [taken] = await tx
                  .select({ shortId: postgresSessions.shortId })
                  .from(postgresSessions)
                  .where(eq(postgresSessions.shortId, candidate))
                  .limit(1);
                return taken === undefined;
              }),
          });
        },
        { isolationLevel: "read committed" }
      );
    },
  };
}
