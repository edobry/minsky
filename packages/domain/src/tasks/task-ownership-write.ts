import { decideConversationOwnership } from "./conversation-ownership";
import type { ConversationOwnershipDecision } from "./conversation-ownership";
import type { VerifiedTaskConversation } from "./task-conversation-identity";
import { TaskStatus } from "./taskConstants";
import type { TaskStatusSnapshot } from "./types";

export interface TaskOwnershipWriteArgs {
  taskId: string;
  /** The stored task and its owner, read together under the lock that also guards the write. */
  current: TaskStatusSnapshot & { ownerConversationId: string | null };
  /** What the caller saw before the lock. Omit it for a write that depends on no earlier read. */
  expected?: TaskStatusSnapshot;
  status: TaskStatus;
  verified: VerifiedTaskConversation | null;
}

/** `ownerConversationId` is always the owner the task has once the plan is carried out. */
export type TaskOwnershipWritePlan =
  /** The task is not what the caller saw. Write nothing. */
  | { action: "stale" }
  /** The task already has this status and owner. Write nothing and report success. */
  | { action: "replay"; ownerConversationId: string | null }
  /** Write the status and the binding in one transaction. */
  | {
      action: "write";
      ownerConversationId: string | null;
      /** A conversation to record, `"keep"` to leave the row and its claim time, `null` to delete. */
      binding: VerifiedTaskConversation | "keep" | null;
    };

export type TaskOwnershipErrorReason =
  | Extract<ConversationOwnershipDecision, { outcome: "refused" }>["reason"]
  /** The task's backend cannot store an owner. */
  | "unsupported-backend"
  /** The task's workflow does not allow the status change. */
  | "invalid-transition";

export class TaskOwnershipError extends Error {
  readonly taskId: string;
  readonly reason: TaskOwnershipErrorReason;
  /** Always null for a project mismatch, so one project never learns another's owner. */
  readonly ownerConversationId: string | null;

  constructor(
    taskId: string,
    reason: TaskOwnershipErrorReason,
    ownerConversationId: string | null = null
  ) {
    const visibleOwner = reason === "project-mismatch" ? null : ownerConversationId;
    super(describeRefusal(taskId, reason, visibleOwner));
    this.name = "TaskOwnershipError";
    this.taskId = taskId;
    this.reason = reason;
    this.ownerConversationId = visibleOwner;
  }
}

/**
 * Plan a status write together with the ownership change it causes.
 *
 * The caller holds the task lock, has checked the workflow separately and carries the plan out in
 * the same transaction.
 *
 * @throws {TaskOwnershipError} when the ownership policy refuses the write
 */
export function planTaskOwnershipWrite(args: TaskOwnershipWriteArgs): TaskOwnershipWritePlan {
  const { taskId, current, expected, status, verified } = args;

  if (expected && isStale(current, expected, status)) return { action: "stale" };

  const decision = decideConversationOwnership(current, status, verified);
  if (decision.outcome === "refused") {
    throw new TaskOwnershipError(taskId, decision.reason, decision.ownerConversationId);
  }

  const { ownerConversationId } = decision;
  if (decision.outcome === "unchanged") return { action: "replay", ownerConversationId };
  if (ownerConversationId === null) return { action: "write", ownerConversationId, binding: null };

  const isRetained = ownerConversationId === current.ownerConversationId;
  return { action: "write", ownerConversationId, binding: isRetained ? "keep" : verified };
}

function isStale(
  current: TaskStatusSnapshot,
  expected: TaskStatusSnapshot,
  status: TaskStatus
): boolean {
  if (current.kind !== expected.kind || current.projectId !== expected.projectId) return true;
  if (current.status === expected.status) return false;

  // A start that lost a race is judged against the registered owner instead: the policy only
  // replays or refuses a start on a task already in progress, so this can never cause a write.
  return !(status === TaskStatus.IN_PROGRESS && current.status === TaskStatus.IN_PROGRESS);
}

function describeRefusal(
  taskId: string,
  reason: TaskOwnershipErrorReason,
  ownerConversationId: string | null
): string {
  switch (reason) {
    case "unverified-conversation":
      return `Cannot start ${taskId}: the conversation making this request could not be verified.`;
    case "project-mismatch":
      return `Cannot start ${taskId}: this conversation was verified for a different project.`;
    case "owned-by-another-conversation":
      return (
        `Cannot start ${taskId}: conversation ${ownerConversationId ?? "(unknown)"} owns it. ` +
        `Continue there, or release the task first.`
      );
    case "owner-unknown":
      return (
        `Cannot start ${taskId}: work may already be under way and no owner is recorded. ` +
        `Check for that work, then release the task before claiming it.`
      );
    case "unsupported-backend":
      return `Cannot start ${taskId}: its task backend cannot record which conversation owns it.`;
    case "invalid-transition":
      return `Cannot change ${taskId}: its workflow does not allow this status change.`;
  }
}
