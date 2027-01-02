import { WORK_PACKAGE_KIND } from "../storage/schemas/work-package-schema";
import {
  taskConversationReference,
  validTaskConversationId,
  type VerifiedTaskConversation,
} from "./task-conversation-identity";
import { isValidTaskStatus, TaskStatus } from "./taskConstants";

/**
 * Who is working on a task, as far as the stored evidence supports.
 *
 * An absent `ownerConversationId` means the owner is not known. Only `null` means nobody owns it.
 */
export interface TaskOwnerView {
  ownerConversationId?: string | null;
  /** Where to reach the owner. Never present without `ownerConversationId`. */
  ownerAddress?: { conversationId: string; harness: string; agentSessionId: string };
  claimedAt?: Date;
}

interface OwnerViewTask {
  status: string | null;
  kind?: string | null;
  projectId?: string | null;
  claimedAt?: Date | null;
}

type TaskOwnerBinding = VerifiedTaskConversation & { claimedAt: Date };

const SUPPORTED_HARNESS: Record<VerifiedTaskConversation["harness"], true> = {
  claude_code: true,
  codex: true,
};

/**
 * Project a task and its trusted conversation binding, read together, into the owner fields.
 *
 * @param binding `undefined` when ownership was not read, `null` when it was read and none exists.
 */
export function taskOwnerView(
  task: OwnerViewTask,
  binding?: TaskOwnerBinding | null
): TaskOwnerView {
  const holdsClaim = statusHoldsClaim(task.status);

  if (!binding) {
    // Work can be under way in a conversation nobody recorded, so a missing binding proves the
    // task is free only when its status cannot carry a claim.
    if (binding === null && holdsClaim === false) return { ownerConversationId: null };
    return packageClaimTime(task);
  }

  if (!holdsClaim || !isUsableBinding(task, binding)) return {};

  const { conversationId, harness, agentSessionId } = binding;
  return {
    ownerConversationId: conversationId,
    ownerAddress: { conversationId, harness, agentSessionId },
    ...claimTime(binding.claimedAt),
  };
}

/** `null` when the status is missing or not one this version knows. */
function statusHoldsClaim(status: string | null): boolean | null {
  if (status === null || !isValidTaskStatus(status)) return null;
  switch (status) {
    case TaskStatus.IN_PROGRESS:
    case TaskStatus.IN_REVIEW:
    case TaskStatus.BLOCKED:
      return true;
    case TaskStatus.TODO:
    case TaskStatus.PLANNING:
    case TaskStatus.READY:
    case TaskStatus.DONE:
    case TaskStatus.CLOSED:
      return false;
  }
}

/** Bindings come from storage, so the values are checked even where the type already limits them. */
function isUsableBinding(task: OwnerViewTask, binding: TaskOwnerBinding): boolean {
  return (
    typeof binding.projectId === "string" &&
    binding.projectId.trim() !== "" &&
    binding.projectId === task.projectId &&
    Object.hasOwn(SUPPORTED_HARNESS, binding.harness) &&
    validTaskConversationId(binding.harness, binding.agentSessionId) &&
    taskConversationReference(binding) === binding.conversationId
  );
}

/** Work packages recorded a claim time before conversations were verified. It names no owner. */
function packageClaimTime(task: OwnerViewTask): Pick<TaskOwnerView, "claimedAt"> {
  const isClaimedPackage =
    task.kind === WORK_PACKAGE_KIND && task.status === TaskStatus.IN_PROGRESS;
  return isClaimedPackage ? claimTime(task.claimedAt) : {};
}

function claimTime(value: Date | null | undefined): Pick<TaskOwnerView, "claimedAt"> {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return {};
  return { claimedAt: new Date(value) };
}
