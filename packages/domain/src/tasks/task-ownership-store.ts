import { and, eq, type SQL } from "drizzle-orm";
import { tasksTable } from "../storage/schemas/task-embeddings";
import { taskConversationOwnersTable as owners } from "../storage/schemas/task-conversation-owners";
import type { MinskyBackendDb } from "./minskyTaskBackend";
import { resolveTaskConversation, type TaskOwnershipConfig } from "./task-conversation-identity";
import { taskOwnerView } from "./task-owner-view";
import { planTaskOwnershipWrite, TaskOwnershipError } from "./task-ownership-write";
import { isValidTaskStatus, TaskStatus } from "./taskConstants";
import { getWorkflow, isKnownKind } from "./workflows";
import type { Task, TaskStatusSnapshot, StatusWriteOutcome } from "./types";

type StoredTask = typeof tasksTable.$inferSelect;
type StoredBinding = typeof owners.$inferSelect;
type TaskTransaction = Pick<MinskyBackendDb, "select" | "insert" | "update" | "delete">;

/** Project both sides of the claim from one snapshot, including for bulk reads. */
export async function readTasksWithOwners(
  db: Pick<MinskyBackendDb, "select">,
  filter: SQL | undefined,
  mapTask: (row: StoredTask) => Task
): Promise<Task[]> {
  const rows: { task: StoredTask; binding: StoredBinding | null }[] = await db
    .select({ task: tasksTable, binding: owners })
    .from(tasksTable)
    .leftJoin(owners, eq(tasksTable.id, owners.taskId))
    .where(filter);
  return rows.map(({ task, binding }) => ({
    ...mapTask(task),
    ...taskOwnerView(task, binding),
  }));
}

/**
 * Serialize on the task, including when no binding exists yet. The binding
 * needs its own read AFTER the lock: a competing transaction may have
 * committed while we waited for the task, after the first statement began.
 */
export async function lockTaskForOwnership(tx: TaskTransaction, id: string) {
  const [task]: StoredTask[] = await tx
    .select()
    .from(tasksTable)
    .where(eq(tasksTable.id, id))
    .for("update");
  if (!task) return null;
  const { status, kind, projectId } = task;
  if ((status !== null && !isValidTaskStatus(status)) || !isKnownKind(kind)) {
    throw new TaskOwnershipError(id, "invalid-transition");
  }
  const [binding]: StoredBinding[] = await tx.select().from(owners).where(eq(owners.taskId, id));
  return {
    task,
    binding,
    current: { status, kind, projectId, ownerConversationId: binding?.conversationId ?? null },
  };
}

export async function clearTaskOwner(tx: Pick<TaskTransaction, "delete">, taskId: string) {
  await tx.delete(owners).where(eq(owners.taskId, taskId));
}

/** Existing command gates decide who may make a transition. Recheck the locked state as well. */
function permitsStatus(current: TaskStatusSnapshot, status: TaskStatus, checked: boolean) {
  if (current.status === null) return false;
  // Only the checked workspace start can make the implementation READY transition.
  if (
    current.kind === "implementation" &&
    current.status === TaskStatus.READY &&
    status === TaskStatus.IN_PROGRESS
  )
    return checked;
  return getWorkflow(current.kind).transitions[current.status]?.includes(status) === true;
}

export async function writeTaskStatusWithOwner(
  db: MinskyBackendDb,
  config: TaskOwnershipConfig,
  taskId: string,
  status: TaskStatus,
  expected?: TaskStatusSnapshot,
  at?: Date
): Promise<StatusWriteOutcome> {
  const verified =
    status === TaskStatus.IN_PROGRESS ? await resolveTaskConversation(taskId, config.source) : null;
  return db.transaction(async (tx) => {
    const locked = await lockTaskForOwnership(tx, taskId);
    if (!locked) return { recordsAffected: 0 };
    const { current } = locked;
    const plan = planTaskOwnershipWrite({ taskId, current, expected, status, verified });
    if (plan.action === "stale") return { recordsAffected: 0 };
    const { ownerConversationId } = plan;
    if (plan.action === "replay")
      return { recordsAffected: 0, ownerConversationId, replayed: true };
    if (!permitsStatus(current, status, expected !== undefined)) {
      throw new TaskOwnershipError(taskId, "invalid-transition");
    }
    const now = at ?? config.now?.() ?? new Date();
    const workspace = expected?.planningWorkspace?.predicate(taskId, current.projectId);
    const updated: { id: string }[] = await tx
      .update(tasksTable)
      .set({ status, updatedAt: now })
      .where(and(eq(tasksTable.id, taskId), workspace))
      .returning({ id: tasksTable.id });
    if (updated.length === 0 && workspace) return { recordsAffected: 0 };
    if (updated.length !== 1) throw new Error(`Status write failed for locked task ${taskId}`);
    if (plan.binding === null) {
      if (locked.binding) await clearTaskOwner(tx, taskId);
    } else if (plan.binding !== "keep") {
      await tx.insert(owners).values({ taskId, ...plan.binding, claimedAt: now });
    }
    return { recordsAffected: 1, ownerConversationId };
  });
}
