import { describe, expect, test } from "bun:test";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import type { SessionDeps } from "@minsky/domain/session/session-service";
import { createSessionPrApproveCommand } from "../../../src/adapters/shared/commands/session/workflow-commands";
import { createPartialMock } from "../../../src/utils/test-utils/mocking";

const sessionId = "task335-session";
const taskId = "mt#335";
const prBranch = `pr/${sessionId}`;

function approvalCommand() {
  const sessionProvider = new FakeSessionProvider({
    initialSessions: [
      {
        sessionId,
        taskId,
        prBranch,
        prApproved: true,
        repoName: "example",
        repoUrl: "https://example.org/example.git",
        createdAt: "2025-01-31T19:02:53.000Z",
      },
    ],
  });
  return createSessionPrApproveCommand(async () => ({
    ...createPartialMock<SessionDeps>({ sessionProvider }),
  }));
}

describe("PR approval result", () => {
  test("returns the resolved workspace ID when approving by task", async () => {
    const response = await approvalCommand().execute({ task: taskId, json: true }, {});

    expect(response).toMatchObject({
      success: true,
      result: { sessionId, taskId, prBranch, wasAlreadyApproved: true },
    });
  });

  test("rejects a missing workspace instead of reporting success with an unknown ID", async () => {
    const request = approvalCommand().execute({ sessionId: "missing", json: true }, {});

    await expect(request).rejects.toThrow('Session "missing" not found');
  });
});

// Historical demonstration only. The retired approve-and-merge formatter
// consumed data.session. The current review-only command returns result.sessionId.
// Keeping the three old examples separate avoids prescribing the obsolete shape.
describe("Historical demonstration of the retired approval display", () => {
  const unknown = "Unknown";
  const approval = { session: sessionId };
  type LegacyResponse = { data?: typeof approval | null; result?: typeof approval };

  test("the old subcommand supplied data.session", () => {
    const response: LegacyResponse = { data: approval };
    expect(response.data?.session ?? unknown).toBe(sessionId);
    expect(response.data?.session ?? unknown).not.toBe(unknown);
    expect(response.result?.session ?? unknown).toBe(unknown);
  });

  test("null data fell back to Unknown", () => {
    const response: LegacyResponse = { data: null };
    expect(response.data?.session ?? unknown).toBe(unknown);
  });

  test("a result-only fixture would have hidden the wrong property access", () => {
    const response: LegacyResponse = { result: approval };
    expect(response.data?.session ?? unknown).toBe(unknown);
    expect(response.result?.session ?? unknown).toBe(sessionId);
  });
});
