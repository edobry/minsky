import { describe, expect, test } from "bun:test";
import { decideConversationOwnership } from "./conversation-ownership";
import type { TaskOwnershipState, VerifiedConversation } from "./conversation-ownership";
import { TaskStatus } from "./taskConstants";

const PROJECT = "project-a";
const OTHER_PROJECT = "project-b";
const OWNER = "conversation-owner";
const OTHER = "conversation-other";

const owner: VerifiedConversation = { conversationId: OWNER, projectId: PROJECT };
const other: VerifiedConversation = { conversationId: OTHER, projectId: PROJECT };

function task(
  status: TaskStatus | null,
  ownerConversationId: string | null = null,
  projectId: string | null = PROJECT
): TaskOwnershipState {
  return { status, projectId, ownerConversationId };
}

const NOT_STARTED = [
  TaskStatus.TODO,
  TaskStatus.PLANNING,
  TaskStatus.READY,
  TaskStatus.DONE,
  TaskStatus.CLOSED,
];
const HOLDS_CLAIM = [TaskStatus.IN_PROGRESS, TaskStatus.IN_REVIEW, TaskStatus.BLOCKED];
const KEEPS_CLAIM_ON_ENTRY = [TaskStatus.IN_REVIEW, TaskStatus.BLOCKED];

const UNVERIFIED: Array<[string, VerifiedConversation | null]> = [
  ["a missing identity", null],
  ["an empty conversation id", { conversationId: "", projectId: PROJECT }],
  ["a blank conversation id", { conversationId: "  ", projectId: PROJECT }],
  ["an empty project id", { conversationId: OWNER, projectId: "" }],
];

describe("decideConversationOwnership", () => {
  describe("starting work", () => {
    test.each(NOT_STARTED)("claims an unowned %s task for the verified conversation", (status) => {
      expect(decideConversationOwnership(task(status), TaskStatus.IN_PROGRESS, owner)).toEqual({
        outcome: "accepted",
        ownerConversationId: OWNER,
      });
    });

    test.each(UNVERIFIED)("refuses to start with %s", (_label, verified) => {
      expect(
        decideConversationOwnership(task(TaskStatus.READY), TaskStatus.IN_PROGRESS, verified)
      ).toEqual({
        outcome: "refused",
        reason: "unverified-conversation",
        ownerConversationId: null,
      });
    });

    test.each([OTHER_PROJECT, PROJECT.toUpperCase(), null, ""])(
      "refuses to start when the task project is %p",
      (projectId) => {
        const current = task(TaskStatus.READY, null, projectId);

        expect(decideConversationOwnership(current, TaskStatus.IN_PROGRESS, owner)).toEqual({
          outcome: "refused",
          reason: "project-mismatch",
          ownerConversationId: null,
        });
      }
    );

    test("refuses to take over a claim left on a task that has not started", () => {
      const current = task(TaskStatus.READY, OWNER);

      expect(decideConversationOwnership(current, TaskStatus.IN_PROGRESS, other)).toEqual({
        outcome: "refused",
        reason: "owned-by-another-conversation",
        ownerConversationId: OWNER,
      });
    });
  });

  describe("repeating or resuming work", () => {
    test("reports the owner's repeated start as unchanged", () => {
      const current = task(TaskStatus.IN_PROGRESS, OWNER);

      expect(decideConversationOwnership(current, TaskStatus.IN_PROGRESS, owner)).toEqual({
        outcome: "unchanged",
        ownerConversationId: OWNER,
      });
    });

    test.each(KEEPS_CLAIM_ON_ENTRY)("lets the owner resume from %s", (status) => {
      const current = task(status, OWNER);

      expect(decideConversationOwnership(current, TaskStatus.IN_PROGRESS, owner)).toEqual({
        outcome: "accepted",
        ownerConversationId: OWNER,
      });
    });

    test.each(HOLDS_CLAIM)("names the owner when another conversation tries from %s", (status) => {
      const current = task(status, OWNER);

      expect(decideConversationOwnership(current, TaskStatus.IN_PROGRESS, other)).toEqual({
        outcome: "refused",
        reason: "owned-by-another-conversation",
        ownerConversationId: OWNER,
      });
    });

    test.each(UNVERIFIED)(
      "refuses a repeated start with %s and keeps the owner",
      (_l, verified) => {
        const current = task(TaskStatus.IN_PROGRESS, OWNER);

        expect(decideConversationOwnership(current, TaskStatus.IN_PROGRESS, verified)).toEqual({
          outcome: "refused",
          reason: "unverified-conversation",
          ownerConversationId: OWNER,
        });
      }
    );

    test("refuses the owner's id when it was verified for another project", () => {
      const current = task(TaskStatus.IN_PROGRESS, OWNER);
      const verified = { conversationId: OWNER, projectId: OTHER_PROJECT };

      expect(decideConversationOwnership(current, TaskStatus.IN_PROGRESS, verified)).toEqual({
        outcome: "refused",
        reason: "project-mismatch",
        ownerConversationId: OWNER,
      });
    });

    test.each([...HOLDS_CLAIM, null])(
      "refuses to adopt a task without a known owner from %p",
      (status) => {
        expect(decideConversationOwnership(task(status), TaskStatus.IN_PROGRESS, owner)).toEqual({
          outcome: "refused",
          reason: "owner-unknown",
          ownerConversationId: null,
        });
      }
    );

    test("treats an empty stored owner as unknown", () => {
      const current = task(TaskStatus.IN_PROGRESS, "");

      expect(decideConversationOwnership(current, TaskStatus.IN_PROGRESS, owner)).toEqual({
        outcome: "refused",
        reason: "owner-unknown",
        ownerConversationId: null,
      });
    });
  });

  describe("other status writes", () => {
    const callers: Array<[string, VerifiedConversation | null]> = [
      ["the owner", owner],
      ["another conversation", other],
      ["an unverified caller", null],
    ];

    for (const [caller, verified] of callers) {
      test.each(KEEPS_CLAIM_ON_ENTRY)(`keeps the claim when ${caller} moves to %s`, (next) => {
        const current = task(TaskStatus.IN_PROGRESS, OWNER);

        expect(decideConversationOwnership(current, next, verified)).toEqual({
          outcome: "accepted",
          ownerConversationId: OWNER,
        });
      });

      test.each(NOT_STARTED)(`clears the claim when ${caller} moves to %s`, (next) => {
        const current = task(TaskStatus.IN_PROGRESS, OWNER);

        expect(decideConversationOwnership(current, next, verified)).toEqual({
          outcome: "accepted",
          ownerConversationId: null,
        });
      });
    }

    test.each([...KEEPS_CLAIM_ON_ENTRY, ...NOT_STARTED])(
      "does not give an unowned task an owner on a move to %s",
      (next) => {
        const current = task(TaskStatus.IN_PROGRESS);

        expect(decideConversationOwnership(current, next, owner)).toEqual({
          outcome: "accepted",
          ownerConversationId: null,
        });
      }
    );

    test("ignores the caller's project", () => {
      const current = task(TaskStatus.IN_PROGRESS, OWNER, null);

      expect(decideConversationOwnership(current, TaskStatus.IN_REVIEW, other)).toEqual({
        outcome: "accepted",
        ownerConversationId: OWNER,
      });
    });

    test("reports a repeated status with the same owner as unchanged", () => {
      const current = task(TaskStatus.BLOCKED, OWNER);

      expect(decideConversationOwnership(current, TaskStatus.BLOCKED, null)).toEqual({
        outcome: "unchanged",
        ownerConversationId: OWNER,
      });
    });

    test("clears a leftover claim even when the status is repeated", () => {
      const current = task(TaskStatus.DONE, OWNER);

      expect(decideConversationOwnership(current, TaskStatus.DONE, null)).toEqual({
        outcome: "accepted",
        ownerConversationId: null,
      });
    });
  });

  test("lets a new conversation claim a task after its owner released it", () => {
    const released = decideConversationOwnership(
      task(TaskStatus.IN_PROGRESS, OWNER),
      TaskStatus.READY,
      owner
    );

    expect(
      decideConversationOwnership(
        task(TaskStatus.READY, released.ownerConversationId),
        TaskStatus.IN_PROGRESS,
        other
      )
    ).toEqual({ outcome: "accepted", ownerConversationId: OTHER });
  });
});
