import { describe, expect, test } from "bun:test";
import { evaluateChangeAttribution } from "./role-support-evaluation";
import {
  appendConflictBundle,
  failedPushBundle,
  g25DocumentCommitBundle,
} from "./__fixtures__/change-attribution/synthetic-cases";

function roleLevel(
  answer: ReturnType<typeof evaluateChangeAttribution>,
  role: string
): string | undefined {
  return answer.roles.find((r) => r.role === role)?.level;
}

function roleWorker(
  answer: ReturnType<typeof evaluateChangeAttribution>,
  role: string
): string | null | undefined {
  return answer.roles.find((r) => r.role === role)?.workerId;
}

describe("per-role support from synthetic evidence", () => {
  test("G25: verified commit attempt establishes committed_by despite peer workspace links", () => {
    const answer = evaluateChangeAttribution(g25DocumentCommitBundle);
    expect(roleLevel(answer, "filed_by")).toBe("observed");
    expect(roleWorker(answer, "filed_by")).toBe("worker-a1");
    expect(roleLevel(answer, "committed_by")).toBe("observed");
    expect(roleWorker(answer, "committed_by")).toBe("worker-a1");
    expect(answer.workOrigin).toBe("direct");
  });

  test("local commit succeeds and push fails: one committer, push not credited as authorship", () => {
    const answer = evaluateChangeAttribution(failedPushBundle);
    expect(roleLevel(answer, "committed_by")).toBe("observed");
    expect(roleWorker(answer, "committed_by")).toBe("worker-push");
    const pushRoles = answer.roles.filter((r) => r.role === "committed_by");
    expect(pushRoles).toHaveLength(1);
  });

  test("rejected append without freshness withholds disputed pairs", () => {
    const answer = evaluateChangeAttribution(appendConflictBundle);
    expect(answer.roles).toHaveLength(0);
    expect(answer.workOrigin).toBeNull();
  });

  test("hash printed by a history read earns no committed_by credit", () => {
    const answer = evaluateChangeAttribution({
      ...g25DocumentCommitBundle,
      commitAttempts: [],
      toolPairs: [
        {
          callId: "call-log",
          conversationId: "conv-read",
          toolName: "git_log",
          status: "verified",
          operationSucceeded: true,
          workerId: "worker-reader",
        },
      ],
    });
    expect(roleLevel(answer, "committed_by")).toBe("unknown");
  });
});
