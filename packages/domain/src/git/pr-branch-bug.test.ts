import { describe, expect, it } from "bun:test";
import { SessionPRParametersSchema } from "../schemas/session-schemas";
import { FakeSessionProvider } from "../session/fake-session-provider";
import { sessionPrImpl } from "../session/session-pr-operations";
import { checkPrBranchExists } from "../session/session-update-operations";
import { FakeGitService } from "./fake-git-service";

const workspace = "task-md#357";
const branch = `pr/${workspace}`;
const workdir = "/work";
const localRef = "refs/heads/";

describe("PR branch prefixes", () => {
  it("shows why passing a prefixed branch to the lookup would search under pr/pr/", async () => {
    const git = new FakeGitService();
    await checkPrBranchExists(workspace, git, workdir, branch);
    expect(git.recordedCommands[0]?.command).toContain(`'${localRef}pr/pr/task-md#357' `);
  });

  it("looks up an ordinary workspace branch with one prefix", async () => {
    const git = new FakeGitService();
    await checkPrBranchExists(workspace, git, workdir);
    expect(git.recordedCommands[0]?.command).toContain(`'${localRef}${branch}' `);
  });

  it("rejects creation from an existing PR branch before looking for another PR", async () => {
    const gitService = new FakeGitService({ defaultBranch: branch });
    const params = SessionPRParametersSchema.parse({ title: "Change", body: "Details" });

    await expect(
      sessionPrImpl(
        params,
        { gitService, sessionDB: new FakeSessionProvider() },
        { interface: "mcp", workingDirectory: workdir }
      )
    ).rejects.toThrow(`from PR branch '${branch}'`);
    expect(gitService.recordedCommands).toEqual([]);
  });
});
