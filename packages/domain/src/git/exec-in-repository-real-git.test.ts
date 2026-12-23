/* eslint-disable custom/no-real-fs-in-tests -- real git repositories in temporary folders: a fake git service that accepts any text cannot show that a call runs git (mt#6040) */
/**
 * The calls that ran git commands without the word `git` (mt#6040), against
 * real repositories.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSessionsDir } from "@minsky/shared/paths";
import { GitService, checkoutFromParams, rebaseFromParams } from "../git";
import { readCurrentBranch } from "../context/components/project-context";
import { checkWorkspaceForUnsavedChanges } from "../session/session-cleanup";
import { deleteSessionImpl } from "../session/session-lifecycle-operations";
import { FakeSessionProvider } from "../session/fake-session-provider";
import { SessionStatus } from "../session/types";

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-604000000011";

let root: string;
let origin: string;
let repo: string;
let originalXdgStateHome: string | undefined;

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root },
  });
  if (!result.success) throw new Error(`git ${args.join(" ")}: ${String(result.stderr)}`);
  return String(result.stdout).trim();
}

const branchOf = (dir: string) => git(dir, "branch", "--show-current");
const read = (file: string) => readFileSync(join(repo, file)).toString();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mt6040-git-"));
  originalXdgStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = root;
  // Never run against a real sessions folder.
  if (!getSessionsDir().startsWith(root)) throw new Error("sessions dir not redirected");

  origin = join(root, "origin.git");
  repo = join(getSessionsDir(), SESSION_ID);
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "clone", origin, repo);
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "tracked.txt"), "committed\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "initial");
  git(repo, "push", "origin", "HEAD:main");
  git(repo, "checkout", "-b", "task/mt-6040");
  git(repo, "push", "origin", "task/mt-6040");
});

afterEach(() => {
  if (originalXdgStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = originalXdgStateHome;
  rmSync(root, { recursive: true, force: true });
});

describe("execInRepository (mt#6040)", () => {
  it("refuses a command that does not start with git, and names it", async () => {
    await expect(new GitService().execInRepository(repo, "status --porcelain")).rejects.toThrow(
      'does not start with "git": status --porcelain'
    );
  });

  it("reports a check that runs out of time as not deletable", async () => {
    // A git that is always too slow. With the real one a short limit is a race,
    // and a fast machine is done first (mt#6203). Only one second: the limit
    // stops the shell, but the call returns when git itself has ended.
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexec sleep 1\n", { mode: 0o755 });
    const savedPath = process.env.PATH ?? "";
    process.env.PATH = `${bin}:${savedPath}`;
    try {
      const check = await checkWorkspaceForUnsavedChanges(repo, new GitService(), 50);
      expect(check).toEqual({
        deletable: false,
        reason: expect.stringMatching(/^uncommitted-changes-check-failed: /),
      });
    } finally {
      process.env.PATH = savedPath;
    }
  });
});

describe("git checkout (mt#6040)", () => {
  it("switches branches", async () => {
    const result = await checkoutFromParams({ repo, branch: "main" });
    expect(result.switched).toBe(true);
    expect(branchOf(repo)).toBe("main");
  });

  it.each([".", "tracked.txt", "-f"])("keeps unsaved changes when asked for %p", async (name) => {
    writeFileSync(join(repo, "tracked.txt"), "unsaved\n");
    await expect(checkoutFromParams({ repo, branch: name })).rejects.toThrow();
    expect(read("tracked.txt")).toBe("unsaved\n");
  });

  it("runs no shell text hidden in a branch name", async () => {
    const marker = join(root, "injected");
    await expect(checkoutFromParams({ repo, branch: `main; touch ${marker}` })).rejects.toThrow();
    expect(existsSync(marker)).toBe(false);
  });

  it("asks for a repository instead of using the folder of all workspaces", async () => {
    await expect(checkoutFromParams({ branch: "main" })).rejects.toThrow("--repo or --session");
  });
});

describe("git rebase (mt#6040)", () => {
  it.each([true, false])("refuses and changes nothing (preview: %p)", async (preview) => {
    git(repo, "checkout", "main");
    writeFileSync(join(repo, "base.txt"), "base\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "base moves");
    git(repo, "checkout", "task/mt-6040");
    writeFileSync(join(repo, "own.txt"), "own\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "own work");
    writeFileSync(join(repo, "tracked.txt"), "unsaved\n");
    const head = git(repo, "rev-parse", "HEAD");

    await expect(rebaseFromParams({ repo, baseBranch: "main", preview })).rejects.toThrow(
      "switched off"
    );

    expect(read("tracked.txt")).toBe("unsaved\n");
    expect(branchOf(repo)).toBe("task/mt-6040");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });
});

describe("the branch fallback of the project context (mt#6040)", () => {
  it("reads the branch with git when the first way fails", async () => {
    const service = new GitService();
    const branch = await readCurrentBranch(
      {
        getCurrentBranch: async () => {
          throw new Error("first way fails");
        },
        execInRepository: (dir, command) => service.execInRepository(dir, command),
      },
      repo
    );
    expect(branch).toBe("task/mt-6040");
  });
});

describe("deleting a workspace (mt#6040)", () => {
  it("removes the folder and leaves the branch on the remote", async () => {
    const sessionProvider = new FakeSessionProvider({
      initialSessions: [
        {
          sessionId: SESSION_ID,
          repoName: "owner/repo",
          repoUrl: origin,
          branch: "task/mt-6040",
          createdAt: "2026-01-01T00:00:00.000Z",
          status: SessionStatus.PR_OPEN,
        },
      ],
    });

    const result = await deleteSessionImpl(
      { sessionId: SESSION_ID },
      {
        sessionDB: sessionProvider,
        gitService: new GitService(),
        resolveActor: async () => ({ verdict: "not-live" }) as never,
      }
    );

    expect(result.deleted).toBe(true);
    expect(existsSync(repo)).toBe(false);
    expect(git(origin, "branch", "--list", "task/mt-6040")).toContain("task/mt-6040");
  });
});
