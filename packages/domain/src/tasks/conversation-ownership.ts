import { isValidTaskStatus, TaskStatus } from "./taskConstants";

/** The task row fields the decision reads. Read them under the same check that guards the write. */
export interface TaskOwnershipState {
  status: TaskStatus | null;
  projectId: string | null;
  ownerConversationId: string | null;
}

/** An identity the server resolved itself. Never build one from values a caller sent. */
export interface VerifiedConversation {
  /** Stable Minsky conversation id, not the provider's own id. */
  conversationId: string;
  projectId: string;
}

/** `ownerConversationId` is always the owner the task has once the decision is applied. */
export type ConversationOwnershipDecision =
  /** Write the status and this owner together. */
  | { outcome: "accepted"; ownerConversationId: string | null }
  /** The task already has this status and owner. */
  | { outcome: "unchanged"; ownerConversationId: string | null }
  /** Write neither the status nor the owner. */
  | {
      outcome: "refused";
      reason: "unverified-conversation" | "project-mismatch";
      ownerConversationId: string | null;
    }
  | {
      outcome: "refused";
      reason: "owned-by-another-conversation";
      ownerConversationId: string;
    }
  | { outcome: "refused"; reason: "owner-unknown"; ownerConversationId: null };

/** Whether a task in this status carries the claim of the conversation working on it. */
const STATUS_HOLDS_CLAIM: Record<TaskStatus, boolean> = {
  [TaskStatus.TODO]: false,
  [TaskStatus.PLANNING]: false,
  [TaskStatus.READY]: false,
  [TaskStatus.IN_PROGRESS]: true,
  [TaskStatus.IN_REVIEW]: true,
  [TaskStatus.BLOCKED]: true,
  [TaskStatus.DONE]: false,
  [TaskStatus.CLOSED]: false,
};

/** Only an explicit start can create active work with an owner. */
export function canCreateWithoutOwner(status: string): boolean {
  return isValidTaskStatus(status) && !STATUS_HOLDS_CLAIM[status];
}

/**
 * Decide who owns a task after a status transition that the lifecycle guards already allowed.
 *
 * Only a move to IN-PROGRESS can set an owner, and only that move can be refused here.
 */
export function decideConversationOwnership(
  current: TaskOwnershipState,
  nextStatus: TaskStatus,
  verified: VerifiedConversation | null
): ConversationOwnershipDecision {
  const currentOwner = isBlank(current.ownerConversationId) ? null : current.ownerConversationId;

  if (nextStatus === TaskStatus.IN_PROGRESS) {
    return decideStart(current, currentOwner, verified);
  }

  const nextOwner = STATUS_HOLDS_CLAIM[nextStatus] ? currentOwner : null;
  const isReplay = current.status === nextStatus && currentOwner === nextOwner;
  return { outcome: isReplay ? "unchanged" : "accepted", ownerConversationId: nextOwner };
}

function decideStart(
  current: TaskOwnershipState,
  currentOwner: string | null,
  verified: VerifiedConversation | null
): ConversationOwnershipDecision {
  if (!verified || isBlank(verified.conversationId) || isBlank(verified.projectId)) {
    return {
      outcome: "refused",
      reason: "unverified-conversation",
      ownerConversationId: currentOwner,
    };
  }

  if (verified.projectId !== current.projectId) {
    return { outcome: "refused", reason: "project-mismatch", ownerConversationId: currentOwner };
  }

  if (currentOwner === null) {
    // Work may already be under way in a conversation nobody recorded, so a claim here could
    // take it over. An unknown status gets the same answer.
    if (current.status === null || STATUS_HOLDS_CLAIM[current.status]) {
      return { outcome: "refused", reason: "owner-unknown", ownerConversationId: null };
    }
    return { outcome: "accepted", ownerConversationId: verified.conversationId };
  }

  if (currentOwner !== verified.conversationId) {
    return {
      outcome: "refused",
      reason: "owned-by-another-conversation",
      ownerConversationId: currentOwner,
    };
  }

  const isReplay = current.status === TaskStatus.IN_PROGRESS;
  return { outcome: isReplay ? "unchanged" : "accepted", ownerConversationId: currentOwner };
}

function isBlank(value: string | null): boolean {
  return value === null || value.trim() === "";
}
