import { describe, expect, test } from "bun:test";
import { createPartialMock } from "../../../src/utils/test-utils/mocking";
import { FakeGitService } from "./git/fake-git-service";
import type { RepositoryBackend } from "./repository/index";
import { FakeSessionProvider } from "./session/fake-session-provider";
import { mergeSessionPr } from "./session/session-merge-operations";
import { approveSessionPr } from "./session/session-pr-approval-operations";
import { FakeTaskService } from "./tasks/fake-task-service";
import { mergeTurnForTest } from "./session/merge-turn/testing";

const session = "test-session";
const taskId = "265";
const prBranch = `pr/${session}`;
const deletePr = `git branch -d '${prBranch}'`;
const deleteTask = `git branch -d '${taskId}'`;
const timestamp = "2026-01-01T00:00:00Z";
const mergeInfo = { commitHash: "abcdef123456", mergedBy: "test-user", mergeDate: timestamp };
const mergeParams = { session, json: true, cleanupSession: false };

function fixture(prApproved: boolean) {
  const gitService = new FakeGitService();
  gitService.setCommandResponse("git branch --format", [prBranch, taskId, "main"].join("\n"));
  const sessionDB = new FakeSessionProvider({
    initialSessions: [
      {
        sessionId: session,
        repoName: "test-repo",
        repoUrl: "https://gitlab.com/example/test-repo.git",
        taskId,
        prBranch,
        prApproved,
        createdAt: timestamp,
      },
    ],
  });
  const taskService = new FakeTaskService({
    initialTasks: [{ id: taskId, title: "Test", status: "IN-REVIEW" }],
  });
  const approvals: (string | number)[] = [];
  const callsBeforeMerge: string[] = [];
  const commands = () => gitService.recordedCommands.map(({ command }) => command);
  const backend = createPartialMock<RepositoryBackend>({
    pr: createPartialMock<RepositoryBackend["pr"]>({
      merge: async () => {
        callsBeforeMerge.push(...commands());
        return mergeInfo;
      },
    }),
    review: createPartialMock<RepositoryBackend["review"]>({
      approve: async (prNumber) => {
        approvals.push(prNumber);
        return { reviewId: "review", approvedBy: "reviewer", approvedAt: timestamp, prNumber };
      },
    }),
  });
  // Return a plain object so Promise resolution cannot synthesize a mock then() method.
  const createRepositoryBackend = async () => ({ ...backend });
  return {
    deps: {
      gitService,
      sessionDB,
      mergeTurn: mergeTurnForTest(),
      taskService,
      createRepositoryBackend,
      createRepositoryBackendForSession: createRepositoryBackend,
    },
    approvals,
    commands,
    callsBeforeMerge,
  };
}

describe("Local branch cleanup", () => {
  test("a successful merge deletes the PR branch and the existing task branch afterwards", async () => {
    const { deps, commands, callsBeforeMerge } = fixture(true);
    const result = await mergeSessionPr(mergeParams, deps);

    expect(result).toMatchObject({ session, taskId, mergeInfo });
    expect(callsBeforeMerge).toEqual([]);
    expect(commands().filter((command) => command.startsWith("git branch -d "))).toEqual([
      deletePr,
      deleteTask,
    ]);
  });

  test("a PR deletion error leaves the merge successful and still attempts the task branch", async () => {
    const { deps, commands } = fixture(true);
    deps.gitService.setCommandError(deletePr, new Error("Cannot delete checked out branch"));

    const result = await mergeSessionPr(mergeParams, deps);

    expect(result).toMatchObject({ session, taskId, mergeInfo });
    expect(commands()).toContain(deletePr);
    expect(commands()).toContain(deleteTask);
    expect(commands()).not.toContain(`git branch -D '${prBranch}'`);
  });

  for (const approved of [false, true]) {
    test(`approval preserves branches when already approved is ${approved}`, async () => {
      const { deps, commands, approvals } = fixture(approved);
      const result = await approveSessionPr({ session, json: true }, deps);

      expect(result).toMatchObject({ session, taskId, prBranch, wasAlreadyApproved: approved });
      expect(approvals).toEqual(approved ? [] : [prBranch]);
      expect(commands()).toEqual([]);
    });
  }
});
