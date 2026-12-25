import { describe, expect, test } from "bun:test";
import { FakeGitService } from "./git/fake-git-service";
import type { RepositoryBackend } from "./repository/index";
import { FakeSessionProvider } from "./session/fake-session-provider";
import { sessionPrImpl } from "./session/session-pr-operations";
import { TASK_STATUS } from "./tasks";
import { FakeTaskService } from "./tasks/fake-task-service";

describe("GitService Task Status Update", () => {
  test("creating a PR moves only the bound task into review and returns its receipt", async () => {
    const taskId = "mt#815";
    const sessionId = "test-session";
    const taskService = new FakeTaskService({
      initialTasks: [
        { id: taskId, title: "Bound", status: TASK_STATUS.IN_PROGRESS },
        { id: "mt#816", title: "Waiting", status: TASK_STATUS.TODO },
        { id: "mt#817", title: "Finished", status: TASK_STATUS.DONE },
      ],
    });
    const sessionDB = new FakeSessionProvider({
      initialSessions: [
        {
          sessionId,
          taskId,
          repoName: "test-repo",
          repoUrl: "https://example.invalid/test/repo.git",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const gitService = new FakeGitService();
    gitService.getCurrentBranch = async () => "task/mt-815";
    gitService.hasUncommittedChanges = async () => false;
    let statusAtCreation: string | undefined;
    const backend = {
      pr: {
        create: async () => {
          statusAtCreation = await taskService.getTaskStatus(taskId);
          return { number: 1, url: "https://example.invalid/test/repo/pull/1" };
        },
      },
    };

    const result = await sessionPrImpl(
      {
        sessionId,
        title: "test: Check task updates",
        body: "Test the review transition.",
        debug: false,
        noStatusUpdate: false,
        autoResolveDeleteConflicts: false,
        skipConflictCheck: false,
      } as Parameters<typeof sessionPrImpl>[0],
      {
        gitService,
        taskService,
        sessionDB,
        updateSession: async () => ({}) as never,
        createRepositoryBackend: async () => backend as unknown as RepositoryBackend,
      },
      { interface: "mcp", workingDirectory: "/fixture/work" }
    );

    expect(statusAtCreation).toBe(TASK_STATUS.IN_PROGRESS);
    expect(result.statusTransition).toEqual({
      from: TASK_STATUS.IN_PROGRESS,
      to: TASK_STATUS.IN_REVIEW,
      succeeded: true,
    });
    expect(await taskService.getTaskStatus(taskId)).toBe(TASK_STATUS.IN_REVIEW);
    expect(await taskService.getTaskStatus("mt#816")).toBe(TASK_STATUS.TODO);
    expect(await taskService.getTaskStatus("mt#817")).toBe(TASK_STATUS.DONE);
  });
});
