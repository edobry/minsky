import { describe, expect, it } from "bun:test";
import { ValidationError } from "@minsky/domain/errors/index";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { resolveSessionContext } from "@minsky/domain/session/session-context-resolver";
import { TEST_PATHS } from "../../../utils/test-utils/test-constants";

const { MINSKY_MAIN_WORKSPACE: main, MINSKY_SESSIONS_TASK: checkout } = TEST_PATHS;
const detectedId = "task#150";
const explicitId = "other-workspace";

function options(cwd: string) {
  const sessionProvider = new FakeSessionProvider({
    initialSessions: [detectedId, explicitId].map((sessionId) => ({
      sessionId,
      repoName: "test-repo",
      repoUrl: main,
      createdAt: "2026-01-01T00:00:00Z",
    })),
  });
  return {
    cwd,
    sessionProvider,
    getCurrentSessionContextFn: async (path: string) =>
      path === checkout ? { sessionId: detectedId } : null,
    getCurrentSessionFn: async () => undefined,
  };
}

describe("Workspace argument resolution", () => {
  it("uses the detected workspace when the caller omits the argument in a checkout", async () => {
    const result = await resolveSessionContext(options(checkout));
    expect(result).toMatchObject({
      sessionId: detectedId,
      workingDirectory: checkout,
      resolvedBy: "auto-detection",
    });
  });

  it("rejects an omitted argument in the main checkout without a detected workspace", async () => {
    await expect(resolveSessionContext(options(main))).rejects.toThrow(ValidationError);
  });

  it("requires an explicit argument in both directories when detection is disabled", async () => {
    for (const cwd of [main, checkout]) {
      const strict = { ...options(cwd), allowAutoDetection: false };
      await expect(resolveSessionContext(strict)).rejects.toThrow(ValidationError);
      await expect(
        resolveSessionContext({ ...strict, sessionId: explicitId })
      ).resolves.toMatchObject({
        sessionId: explicitId,
        resolvedBy: "explicit-session",
      });
    }
  });

  it("honors an explicit argument even when the checkout identifies another workspace", async () => {
    for (const cwd of [main, checkout]) {
      const result = await resolveSessionContext({ ...options(cwd), sessionId: explicitId });
      expect(result).toMatchObject({
        sessionId: explicitId,
        workingDirectory: cwd,
        resolvedBy: "explicit-session",
      });
    }
  });
});
