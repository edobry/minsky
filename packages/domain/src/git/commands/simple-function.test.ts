import { describe, expect, test } from "bun:test";
import { GitService } from "../../git";

const workdir = "/tmp/test";
const session = "test-session";
const repoUrl = "https://github.com/test/repo";

describe("Git command entry points", () => {
  test("exposes clone, branch, commit and push on the real service", () => {
    const service = new GitService(workdir);
    for (const operation of [service.clone, service.branch, service.commit, service.push]) {
      expect(operation).toBeFunction();
    }
  });

  test("clone uses the requested destination and keeps the caller's workspace id", async () => {
    const commands: string[] = [];
    const result = await new GitService(workdir).cloneWithDependencies(
      { repoUrl, workdir, session },
      {
        ensureBaseDir: async () => {},
        mkdir: async () => {},
        access: async () => {},
        readdir: async () => [],
        rm: async () => {},
        generateSessionId: () => "generated",
        execAsync: async (command) => {
          commands.push(command);
          return { stdout: "", stderr: "" };
        },
      }
    );

    expect(result).toEqual({ workdir, session });
    expect(commands).toEqual([`git clone '${repoUrl}' '${workdir}'`]);
  });
});
