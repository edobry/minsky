import { describe, expect, test } from "bun:test";
import type { VerifiedTaskConversation } from "./task-conversation-identity";
import { TaskStatus } from "./taskConstants";
import { planTaskOwnershipWrite, TaskOwnershipError } from "./task-ownership-write";
import type { TaskOwnershipErrorReason, TaskOwnershipWriteArgs } from "./task-ownership-write";
import type { TaskStatusSnapshot } from "./types";

const TASK_ID = "mt#1";
const PROJECT = "project-a";
const OTHER_PROJECT = "project-b";
const OWNER = "a".repeat(64);
const OTHER = "b".repeat(64);
const OWNED_BY_ANOTHER = "owned-by-another-conversation";
const OWNER_UNKNOWN = "owner-unknown";
const PROJECT_MISMATCH = "project-mismatch";
const UNVERIFIED = "unverified-conversation";

const { READY, IN_PROGRESS, IN_REVIEW, BLOCKED, DONE, PLANNING, CLOSED, TODO } = TaskStatus;

const owner: VerifiedTaskConversation = {
  conversationId: OWNER,
  projectId: PROJECT,
  harness: "claude_code",
  agentSessionId: "11111111-1111-4111-8111-111111111111",
};
const other: VerifiedTaskConversation = {
  conversationId: OTHER,
  projectId: PROJECT,
  harness: "codex",
  agentSessionId: "22222222-2222-4222-8222-222222222222",
};

function snapshot(
  status: TaskStatus | null,
  overrides: Partial<TaskStatusSnapshot> = {}
): TaskStatusSnapshot {
  return { status, kind: "implementation", projectId: PROJECT, ...overrides };
}

function stored(
  status: TaskStatus | null,
  ownerConversationId: string | null = null
): TaskOwnershipWriteArgs["current"] {
  return { ...snapshot(status), ownerConversationId };
}

function plan(args: Omit<TaskOwnershipWriteArgs, "taskId">) {
  return planTaskOwnershipWrite({ taskId: TASK_ID, ...args });
}

function refusal(args: Omit<TaskOwnershipWriteArgs, "taskId">): TaskOwnershipError {
  try {
    plan(args);
  } catch (error) {
    if (error instanceof TaskOwnershipError) return error;
    throw error;
  }
  throw new Error("Expected the ownership write to be refused");
}

describe("planTaskOwnershipWrite", () => {
  describe("binding", () => {
    test("creates the verified binding when an unowned task starts", () => {
      expect(
        plan({
          current: stored(READY),
          expected: snapshot(READY),
          status: IN_PROGRESS,
          verified: owner,
        })
      ).toEqual({ action: "write", ownerConversationId: OWNER, binding: owner });
    });

    test.each([IN_REVIEW, BLOCKED])("keeps the binding when the owner resumes from %s", (from) => {
      expect(plan({ current: stored(from, OWNER), status: IN_PROGRESS, verified: owner })).toEqual({
        action: "write",
        ownerConversationId: OWNER,
        binding: "keep",
      });
    });

    test.each([IN_REVIEW, BLOCKED])("keeps the owner's binding on a move to %s", (status) => {
      expect(plan({ current: stored(IN_PROGRESS, OWNER), status, verified: other })).toEqual({
        action: "write",
        ownerConversationId: OWNER,
        binding: "keep",
      });
    });

    test.each([TODO, PLANNING, READY, DONE, CLOSED])(
      "deletes the binding when a move to %s releases the task",
      (status) => {
        expect(plan({ current: stored(IN_PROGRESS, OWNER), status, verified: null })).toEqual({
          action: "write",
          ownerConversationId: null,
          binding: null,
        });
      }
    );

    test("does not bind the caller when an unowned task moves to review", () => {
      expect(plan({ current: stored(IN_PROGRESS), status: IN_REVIEW, verified: owner })).toEqual({
        action: "write",
        ownerConversationId: null,
        binding: null,
      });
    });

    test("deletes a leftover binding when a released status is repeated", () => {
      expect(plan({ current: stored(DONE, OWNER), status: DONE, verified: null })).toEqual({
        action: "write",
        ownerConversationId: null,
        binding: null,
      });
    });

    test("lets another conversation claim a task after its release", () => {
      const release = plan({
        current: stored(IN_PROGRESS, OWNER),
        status: READY,
        verified: owner,
      });
      if (release.action !== "write") throw new Error("Expected the release to write");

      expect(
        plan({
          current: stored(READY, release.ownerConversationId),
          status: IN_PROGRESS,
          verified: other,
        })
      ).toEqual({ action: "write", ownerConversationId: OTHER, binding: other });
    });
  });

  describe("replay", () => {
    test("does not write when the owner repeats a start", () => {
      expect(
        plan({
          current: stored(IN_PROGRESS, OWNER),
          expected: snapshot(IN_PROGRESS),
          status: IN_PROGRESS,
          verified: owner,
        })
      ).toEqual({ action: "replay", ownerConversationId: OWNER });
    });

    test.each([OWNER, null])("does not write when BLOCKED is repeated with owner %p", (held) => {
      expect(plan({ current: stored(BLOCKED, held), status: BLOCKED, verified: null })).toEqual({
        action: "replay",
        ownerConversationId: held,
      });
    });
  });

  describe("two starts that observed the same READY task", () => {
    const observed = snapshot(READY);

    /** The task row as the second start reads it once the first one has committed. */
    function afterOwnerStarted(): TaskOwnershipWriteArgs["current"] {
      const first = plan({
        current: stored(READY),
        expected: observed,
        status: IN_PROGRESS,
        verified: owner,
      });
      if (first.action !== "write") throw new Error("Expected the first start to write");
      return stored(IN_PROGRESS, first.ownerConversationId);
    }

    test("replays for the conversation that already won", () => {
      expect(
        plan({
          current: afterOwnerStarted(),
          expected: observed,
          status: IN_PROGRESS,
          verified: owner,
        })
      ).toEqual({ action: "replay", ownerConversationId: OWNER });
    });

    test("names the winner to the conversation that lost", () => {
      const error = refusal({
        current: afterOwnerStarted(),
        expected: observed,
        status: IN_PROGRESS,
        verified: other,
      });

      expect(error).toMatchObject({
        reason: OWNED_BY_ANOTHER,
        taskId: TASK_ID,
        ownerConversationId: OWNER,
      });
      expect(error.message).toContain(OWNER);
    });

    test("refuses a late start without a verified conversation", () => {
      const error = refusal({
        current: afterOwnerStarted(),
        expected: observed,
        status: IN_PROGRESS,
        verified: null,
      });

      expect(error.reason).toBe(UNVERIFIED);
    });

    test("refuses a late start when the running task has no recorded owner", () => {
      const error = refusal({
        current: stored(IN_PROGRESS),
        expected: observed,
        status: IN_PROGRESS,
        verified: owner,
      });

      expect(error).toMatchObject({ reason: OWNER_UNKNOWN, ownerConversationId: null });
    });
  });

  describe("stale snapshots", () => {
    test.each([IN_REVIEW, BLOCKED, PLANNING, DONE])(
      "does not start a task that moved from READY to %s",
      (status) => {
        expect(
          plan({
            current: stored(status, OWNER),
            expected: snapshot(READY),
            status: IN_PROGRESS,
            verified: owner,
          })
        ).toEqual({ action: "stale" });
      }
    );

    test("does not release a task whose status changed", () => {
      expect(
        plan({
          current: stored(IN_REVIEW, OWNER),
          expected: snapshot(IN_PROGRESS),
          status: READY,
          verified: owner,
        })
      ).toEqual({ action: "stale" });
    });

    test("reports a target status that another writer already reached as stale", () => {
      expect(
        plan({
          current: stored(BLOCKED, OWNER),
          expected: snapshot(IN_PROGRESS),
          status: BLOCKED,
          verified: owner,
        })
      ).toEqual({ action: "stale" });
    });

    const changedFields: Array<[string, Partial<TaskStatusSnapshot>]> = [
      ["project", { projectId: OTHER_PROJECT }],
      ["unset project", { projectId: null }],
      ["kind", { kind: "state-ops" }],
    ];

    for (const [field, overrides] of changedFields) {
      test.each([READY, IN_PROGRESS])(
        `is stale before ownership is judged when the ${field} differs from %s`,
        (expectedStatus) => {
          expect(
            plan({
              current: stored(IN_PROGRESS, OWNER),
              expected: snapshot(expectedStatus, overrides),
              status: IN_PROGRESS,
              verified: other,
            })
          ).toEqual({ action: "stale" });
        }
      );
    }
  });

  describe("tasks without a stored status", () => {
    test("does not treat an unset status as TODO", () => {
      expect(
        plan({
          current: stored(null),
          expected: snapshot(TODO),
          status: PLANNING,
          verified: null,
        })
      ).toEqual({ action: "stale" });
    });

    test("writes a move that matches the unset status", () => {
      expect(
        plan({
          current: stored(null),
          expected: snapshot(null),
          status: PLANNING,
          verified: null,
        })
      ).toEqual({ action: "write", ownerConversationId: null, binding: null });
    });

    test("refuses a start because work may already be under way", () => {
      expect(refusal({ current: stored(null), status: IN_PROGRESS, verified: owner }).reason).toBe(
        OWNER_UNKNOWN
      );
    });
  });

  describe("refused starts", () => {
    test.each([IN_PROGRESS, IN_REVIEW, BLOCKED])(
      "does not adopt a %s task without a recorded owner",
      (status) => {
        expect(
          refusal({ current: stored(status), status: IN_PROGRESS, verified: owner })
        ).toMatchObject({ reason: OWNER_UNKNOWN, ownerConversationId: null });
      }
    );

    test("names the owner of a blocked task to another conversation", () => {
      const error = refusal({
        current: stored(BLOCKED, OWNER),
        status: IN_PROGRESS,
        verified: other,
      });

      expect(error).toMatchObject({ reason: OWNED_BY_ANOTHER, ownerConversationId: OWNER });
    });

    test("does not claim a task without a verified conversation", () => {
      expect(
        refusal({ current: stored(READY), status: IN_PROGRESS, verified: null })
      ).toMatchObject({ reason: UNVERIFIED, ownerConversationId: null });
    });

    test("hides the owner from a conversation verified for another project", () => {
      const error = refusal({
        current: stored(IN_PROGRESS, OWNER),
        status: IN_PROGRESS,
        verified: { ...other, projectId: OTHER_PROJECT },
      });

      expect(error).toMatchObject({ reason: PROJECT_MISMATCH, ownerConversationId: null });
      expect(error.message).not.toContain(OWNER);
      expect(error.message).not.toContain(PROJECT);
    });
  });
});

describe("TaskOwnershipError", () => {
  const adapterReasons: TaskOwnershipErrorReason[] = ["unsupported-backend", "invalid-transition"];

  test.each(adapterReasons)("carries the adapter reason %s", (reason) => {
    const error = new TaskOwnershipError(TASK_ID, reason, null);

    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      name: "TaskOwnershipError",
      reason,
      taskId: TASK_ID,
      ownerConversationId: null,
    });
    expect(error.message).toContain(TASK_ID);
  });

  test("drops an owner passed with a project mismatch", () => {
    const error = new TaskOwnershipError(TASK_ID, PROJECT_MISMATCH, OWNER);

    expect(error.ownerConversationId).toBeNull();
    expect(error.message).not.toContain(OWNER);
  });
});
