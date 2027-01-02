import { and, eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { tasksTable } from "../storage/schemas/task-embeddings";
import {
  WORK_PACKAGE_KIND,
  workPackageTransfersTable,
} from "../storage/schemas/work-package-schema";
import { refreshTransfersSectionAfterWrite } from "./work-package-transfers-projection";
import { getLoggableErrorSummary } from "../errors/index";
import { taskConversationOwnersTable } from "../storage/schemas/task-conversation-owners";
import { resolveTaskConversation, type TaskOwnershipConfig } from "./task-conversation-identity";
import { clearTaskOwner, lockTaskForOwnership } from "./task-ownership-store";
import { planTaskOwnershipWrite, TaskOwnershipError } from "./task-ownership-write";
import { TaskStatus } from "./taskConstants";

/**
 * Work-package claim/release (ADR-046, mt#2911).
 *
 * Only a conditional READY → IN-PROGRESS update can claim a package.
 * With conversation ownership enabled, the same transaction records its
 * verified owner separately from the caller-supplied audit label.
 * A release clears both and records a transfer. Claims add no transfer.
 */

// The kind constant lives on the schema (mt#5143) so the transfers projection
// can read it without importing this module, which imports the projection.
export { WORK_PACKAGE_KIND };

/** The subset of a task row the refusal diagnosis reads. */
export interface ClaimDiagnosticRow {
  kind: string;
  status: string | null;
  claimedBy: string | null;
}

export type WorkPackageClaimOutcome =
  | {
      ok: true;
      taskId: string;
      claimedBy: string;
      claimedAt: Date;
      ownerConversationId?: string;
      replayed?: true;
    }
  | {
      ok: false;
      taskId: string;
      reason: TaskOwnershipError["reason"];
      message: string;
      ownerConversationId: string | null;
    }
  | { ok: false; taskId: string; reason: "not-found"; message: string }
  | { ok: false; taskId: string; reason: "wrong-kind"; kind: string; message: string }
  | {
      ok: false;
      taskId: string;
      reason: "not-claimable";
      status: string | null;
      holder: string | null;
      message: string;
    };

export type WorkPackageReleaseOutcome =
  | { ok: false; taskId: string; reason: "verified-owner"; message: string }
  | {
      ok: true;
      taskId: string;
      previousHolder: string | null;
      transferSeq: number;
    }
  | { ok: false; taskId: string; reason: "not-found"; message: string }
  | { ok: false; taskId: string; reason: "wrong-kind"; kind: string; message: string }
  | {
      ok: false;
      taskId: string;
      reason: "not-claimed";
      status: string | null;
      message: string;
    };

/**
 * Why a claim's conditional UPDATE matched zero rows, from a follow-up read.
 *
 * Pure: the CAS already decided the outcome — this only names it for the
 * caller, which is why it is extracted rather than inlined (`testing-standards
 * §Testable Design`). A row that is claimable here but was not when the UPDATE
 * ran means the state changed between the two statements; report the row we
 * saw, which is the freshest fact available.
 */
export function explainClaimRefusal(
  taskId: string,
  row: ClaimDiagnosticRow | undefined
): WorkPackageClaimOutcome {
  if (!row) {
    return { ok: false, taskId, reason: "not-found", message: `Task ${taskId} does not exist.` };
  }
  if (row.kind !== WORK_PACKAGE_KIND) {
    return {
      ok: false,
      taskId,
      reason: "wrong-kind",
      kind: row.kind,
      message:
        `Task ${taskId} is kind "${row.kind}", not a work package. ` +
        `Claiming applies only to kind "${WORK_PACKAGE_KIND}"; use session_start / tasks_status_set for ordinary tasks.`,
    };
  }
  const holderClause = row.claimedBy
    ? ` It is held by ${row.claimedBy}.`
    : row.status === "IN-PROGRESS"
      ? " It is claimed, but the holder was not recorded."
      : "";
  return {
    ok: false,
    taskId,
    reason: "not-claimable",
    status: row.status,
    holder: row.claimedBy,
    message:
      `Work package ${taskId} is not claimable: status is ${row.status ?? "unset"}, ` +
      `and only READY packages can be claimed.${holderClause}`,
  };
}

/** Sibling of explainClaimRefusal for the release path. */
export function explainReleaseRefusal(
  taskId: string,
  row: ClaimDiagnosticRow | undefined
): WorkPackageReleaseOutcome {
  if (!row) {
    return { ok: false, taskId, reason: "not-found", message: `Task ${taskId} does not exist.` };
  }
  if (row.kind !== WORK_PACKAGE_KIND) {
    return {
      ok: false,
      taskId,
      reason: "wrong-kind",
      kind: row.kind,
      message: `Task ${taskId} is kind "${row.kind}", not a work package — nothing to release.`,
    };
  }
  return {
    ok: false,
    taskId,
    reason: "not-claimed",
    status: row.status,
    message:
      `Work package ${taskId} is not claimed: status is ${row.status ?? "unset"}, ` +
      `and only an IN-PROGRESS (claimed) package can be released.`,
  };
}

/**
 * Best-effort `task.status_changed` emission, INSIDE the domain path
 * deliberately (PR #3503 R1): the claim/release CAS bypasses
 * `tasks.status.set` by design, so if emission lived in any one adapter the
 * other callers (the cockpit routes, a future sweep) would silently blind the
 * event-ledger peer probes. Never throws — the ledger is informational and
 * must not affect the claim outcome. Exported for the lifecycle siblings in
 * `work-package-lifecycle.ts` (mt#5132), which write the same CAS shape.
 */
export async function emitStatusChanged(
  db: PostgresJsDatabase,
  payload: { taskId: string; previousStatus: string; newStatus: string; via: string }
): Promise<void> {
  try {
    const { DrizzleEventEmitter } = await import("../events/emitter");
    await new DrizzleEventEmitter(db).emit({
      eventType: "task.status_changed",
      payload,
      relatedTaskId: payload.taskId,
    });
  } catch (err: unknown) {
    const { log } = await import("@minsky/shared/logger");
    log.warn("task.status_changed: event emission failed (best-effort, swallowed)", {
      taskId: payload.taskId,
      error: getLoggableErrorSummary(err),
    });
  }
}

async function readDiagnosticRow(
  db: PostgresJsDatabase,
  taskId: string
): Promise<ClaimDiagnosticRow | undefined> {
  const rows = await db
    .select({
      kind: tasksTable.kind,
      status: tasksTable.status,
      claimedBy: tasksTable.claimedBy,
    })
    .from(tasksTable)
    .where(eq(tasksTable.id, taskId))
    .limit(1);
  return rows[0];
}

/**
 * Claim a READY work package for `claimedBy`.
 *
 * The WHERE carries id + kind + status so the write is the whole decision:
 * zero rows back means "not yours", and the diagnostic read afterwards only
 * explains which way it wasn't.
 */
export async function claimWorkPackage(
  db: PostgresJsDatabase,
  args: { taskId: string; claimedBy: string },
  now: Date = new Date(),
  ownership?: TaskOwnershipConfig
): Promise<WorkPackageClaimOutcome> {
  const { taskId, claimedBy } = args;
  const outcome = ownership
    ? await claimForConversation(db, taskId, claimedBy, now, ownership)
    : await recordClaim(db, taskId, claimedBy, now);
  if (outcome.ok && !outcome.replayed) {
    await emitStatusChanged(db, {
      taskId,
      previousStatus: "READY",
      newStatus: "IN-PROGRESS",
      via: "work-package.claim",
    });
  }
  return outcome;
}

async function recordClaim(
  db: PostgresJsDatabase,
  taskId: string,
  claimedBy: string,
  now: Date
): Promise<WorkPackageClaimOutcome> {
  const updated = await db
    .update(tasksTable)
    .set({ status: "IN-PROGRESS", claimedBy, claimedAt: now, updatedAt: now })
    .where(
      and(
        eq(tasksTable.id, taskId),
        eq(tasksTable.kind, WORK_PACKAGE_KIND),
        eq(tasksTable.status, "READY")
      )
    )
    .returning({ id: tasksTable.id });
  if (updated.length === 1) return { ok: true, taskId, claimedBy, claimedAt: now };
  return explainClaimRefusal(taskId, await readDiagnosticRow(db, taskId));
}

/** The recorded audit label may be caller-supplied. It never authorizes a claim or a retry. */
async function claimForConversation(
  db: PostgresJsDatabase,
  taskId: string,
  claimedBy: string,
  now: Date,
  ownership: TaskOwnershipConfig
): Promise<WorkPackageClaimOutcome> {
  const verified = await resolveTaskConversation(taskId, ownership.source);
  try {
    return await db.transaction(async (tx): Promise<WorkPackageClaimOutcome> => {
      const locked = await lockTaskForOwnership(tx, taskId);
      if (
        !locked ||
        locked.task.kind !== WORK_PACKAGE_KIND ||
        (locked.task.status !== "READY" && locked.task.status !== "IN-PROGRESS")
      ) {
        return explainClaimRefusal(taskId, locked?.task);
      }
      const plan = planTaskOwnershipWrite({
        taskId,
        current: locked.current,
        status: TaskStatus.IN_PROGRESS,
        verified,
      });
      if (plan.action === "stale" || !plan.ownerConversationId)
        return explainClaimRefusal(taskId, locked.task);
      const { ownerConversationId } = plan;
      if (plan.action === "replay") {
        const prior = locked.task;
        if (!prior.claimedBy || !prior.claimedAt) return explainClaimRefusal(taskId, prior);
        return {
          ok: true,
          taskId,
          claimedBy: prior.claimedBy,
          claimedAt: prior.claimedAt,
          ownerConversationId,
          replayed: true,
        };
      }
      if (!plan.binding || plan.binding === "keep") return explainClaimRefusal(taskId, locked.task);
      const recorded = await recordClaim(tx, taskId, claimedBy, now);
      if (!recorded.ok) return recorded;
      await tx
        .insert(taskConversationOwnersTable)
        .values({ taskId, ...plan.binding, claimedAt: now });
      return { ...recorded, ownerConversationId };
    });
  } catch (error) {
    if (!(error instanceof TaskOwnershipError)) throw error;
    const { reason, message, ownerConversationId } = error;
    return { ok: false, taskId, reason, message, ownerConversationId };
  }
}

/**
 * Release a claimed work package back to READY, appending the transfer-log
 * entry (origin "release") that re-offers it.
 *
 * The UPDATE is the same CAS shape as the claim, so a concurrent release (or a
 * completed/closed package) simply matches zero rows and is explained, never
 * clobbered. The transfer append runs in the same transaction: `seq` is
 * max+1 per package, and the (package, seq) primary key turns a same-instant
 * duplicate into a rollback of a release whose UPDATE could not have matched
 * anyway.
 */
export async function releaseWorkPackage(
  db: PostgresJsDatabase,
  args: { taskId: string; byConversation: string | null; notes?: string },
  now: Date = new Date(),
  options?: { ownership?: TaskOwnershipConfig; automatic?: boolean }
): Promise<WorkPackageReleaseOutcome> {
  const { taskId, byConversation, notes } = args;
  const outcome: WorkPackageReleaseOutcome = await db.transaction(async (tx) => {
    // A process exit or an idle presence record cannot release a verified owner.
    if (options?.ownership && options.automatic) {
      const locked = await lockTaskForOwnership(tx, taskId);
      if (locked?.binding) {
        return {
          ok: false,
          taskId,
          reason: "verified-owner",
          message: "This package belongs to a verified conversation.",
        };
      }
    }
    const before = await tx
      .select({
        kind: tasksTable.kind,
        status: tasksTable.status,
        claimedBy: tasksTable.claimedBy,
      })
      .from(tasksTable)
      .where(eq(tasksTable.id, taskId))
      .limit(1);

    const updated = await tx
      .update(tasksTable)
      .set({ status: "READY", claimedBy: null, claimedAt: null, updatedAt: now })
      .where(
        and(
          eq(tasksTable.id, taskId),
          eq(tasksTable.kind, WORK_PACKAGE_KIND),
          eq(tasksTable.status, "IN-PROGRESS")
        )
      )
      .returning({ id: tasksTable.id });

    if (updated.length !== 1) {
      return explainReleaseRefusal(taskId, before[0]);
    }

    if (options?.ownership) await clearTaskOwner(tx, taskId);

    const seqRows = await tx
      .select({
        next: sql<number>`coalesce(max(${workPackageTransfersTable.seq}), 0) + 1`,
      })
      .from(workPackageTransfersTable)
      .where(eq(workPackageTransfersTable.packageTaskId, taskId));
    const transferSeq = seqRows[0]?.next ?? 1;

    await tx.insert(workPackageTransfersTable).values({
      packageTaskId: taskId,
      seq: transferSeq,
      origin: "release",
      byConversation,
      notes: notes ?? null,
      createdAt: now,
    });

    return {
      ok: true,
      taskId,
      previousHolder: before[0]?.claimedBy ?? null,
      transferSeq,
    };
  });

  if (outcome.ok) {
    // After the transaction, so a rolled-back release never emits — and the
    // spec's `## Transfers` projection is refreshed best-effort (mt#5143): a
    // failed re-render is logged, never allowed to undo the release.
    await emitStatusChanged(db, {
      taskId,
      previousStatus: "IN-PROGRESS",
      newStatus: "READY",
      via: "work-package.release",
    });
    await refreshTransfersSectionAfterWrite(db, taskId, "work-package.release", now);
  }
  return outcome;
}
