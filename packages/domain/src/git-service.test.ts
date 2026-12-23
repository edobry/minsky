import { describe, expect, test } from "bun:test";
import { GIT_COMMANDS } from "../../../src/utils/test-utils/test-constants";
import { GitService } from "./git";
import { execInRepositoryImpl, getStatusImpl } from "./git/git-core-operations";

const root = "/mock/base/dir";
const repo = "/mock/repo/path";
const workspace = "test-session";
const branchCommand = GIT_COMMANDS.REV_PARSE_ABBREV_REF_HEAD;

describe("GitService", () => {
  test("constructs a service with an explicit state root", () => {
    expect(new GitService(root)).toBeInstanceOf(GitService);
  });

  test("separates modified, untracked and deleted files from Git output", async () => {
    const status = await getStatusImpl(async (command) => {
      if (command.endsWith("diff --name-only")) {
        return { stdout: "file1.ts\nfile2.ts\n", stderr: "" };
      }
      if (command.endsWith("ls-files --others --exclude-standard")) {
        return { stdout: "newfile1.ts\nnewfile2.ts\n", stderr: "" };
      }
      if (command.endsWith("ls-files --deleted")) {
        return { stdout: "deletedfile1.ts\n", stderr: "" };
      }
      throw new Error(`Unexpected command: ${command}`);
    }, repo);

    expect(status).toEqual({
      modified: ["file1.ts", "file2.ts"],
      untracked: ["newfile1.ts", "newfile2.ts"],
      deleted: ["deletedfile1.ts"],
    });
  });

  test("puts a workspace directly under the state root's sessions directory", () => {
    expect(new GitService(root).getSessionWorkdir(workspace)).toBe(`${root}/sessions/${workspace}`);
  });

  test("runs the requested command in the specified repository", async () => {
    const calls: unknown[] = [];
    const branch = await execInRepositoryImpl(
      async (command, options) => {
        calls.push({ command, cwd: options?.cwd });
        return { stdout: "main", stderr: "" };
      },
      repo,
      branchCommand
    );

    expect(calls).toEqual([{ command: branchCommand, cwd: repo }]);
    expect(branch).toBe("main");
  });

  test("reports a failed repository command to the caller", async () => {
    const message = "Command execution failed";
    const execute = async (): Promise<never> => {
      throw new Error(message);
    };
    await expect(execInRepositoryImpl(execute, repo, branchCommand)).rejects.toThrow(message);
  });

  test("stores a task-based workspace by id without a repository component", () => {
    const id = "task#265";
    expect(new GitService(root).getSessionWorkdir(id)).toBe(`${root}/sessions/${id}`);
  });
});
