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
import { GitService, checkoutFromParams, mergeFromParams } from "../git";
import { ConflictType } from "./conflict-detection-types";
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

describe("previews leave the caller's folder alone (mt#6163)", () => {
  /** Files, index, branch, commit, branches, stashes and worktrees of the repository. */
  const snapshot = () => ({
    status: git(repo, "status", "--porcelain=v1", "--untracked-files=all"),
    staged: git(repo, "diff", "--cached"),
    unstaged: git(repo, "diff"),
    untracked: read("untracked.txt"),
    branch: branchOf(repo),
    head: git(repo, "rev-parse", "HEAD"),
    branches: git(repo, "branch", "--list"),
    stashes: git(repo, "stash", "list"),
    worktrees: git(repo, "worktree", "list"),
  });

  /** `other` changes tracked.txt; the caller has staged, unstaged and untracked work. */
  function prepare(dirty = true): void {
    git(repo, "checkout", "-b", "other");
    writeFileSync(join(repo, "tracked.txt"), "other\n");
    writeFileSync(join(repo, "other.txt"), "other\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "other work");
    git(repo, "checkout", "task/mt-6040");
    writeFileSync(join(repo, "own.txt"), "own\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "own work");
    if (!dirty) return;
    writeFileSync(join(repo, "staged.txt"), "staged\n");
    git(repo, "add", "staged.txt");
    writeFileSync(join(repo, "own.txt"), "unsaved\n");
    writeFileSync(join(repo, "untracked.txt"), "untracked\n");
  }

  function deleteTrackedFile() {
    git(repo, "rm", "--quiet", "tracked.txt");
    git(repo, "commit", "-m", "delete the file", "--", "tracked.txt");
  }

  it("refuses automatic deletion resolution without consuming unrelated staged work", async () => {
    prepare();
    deleteTrackedFile();
    const before = snapshot();

    await expect(
      mergeFromParams({ repo, sourceBranch: "other", autoResolve: true })
    ).rejects.toThrow("clean index");

    expect(snapshot()).toEqual(before);
  });

  it("retains our deletion and takes clean incoming edits in a two-parent merge", async () => {
    prepare(false);
    deleteTrackedFile();
    const ours = git(repo, "rev-parse", "HEAD");
    const theirs = git(repo, "rev-parse", "other");

    const result = await mergeFromParams({ repo, sourceBranch: "other", autoResolve: true });

    expect(result).toMatchObject({ merged: true, conflicts: false });
    expect(git(repo, "show", "-s", "--format=%P", "HEAD")).toBe(`${ours} ${theirs}`);
    expect(git(repo, "ls-files", "--", "tracked.txt")).toBe("");
    expect(read("other.txt")).toBe("other\n");
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("checkout --preview", async () => {
    prepare();
    const before = snapshot();

    const result = await checkoutFromParams({ repo, branch: "other", preview: true });

    expect(snapshot()).toEqual(before);
    expect(result.switched).toBe(false);
  });

  it("merge --preview without conflicts", async () => {
    prepare();
    const before = snapshot();

    const result = await mergeFromParams({ repo, sourceBranch: "other", preview: true });

    expect(snapshot()).toEqual(before);
    expect(result).toMatchObject({ merged: false, conflicts: false });
  });

  it("merge --preview with a content conflict", async () => {
    prepare();
    writeFileSync(join(repo, "tracked.txt"), "mine\n");
    git(repo, "commit", "-m", "conflicting work", "--", "tracked.txt");
    const before = snapshot();

    const result = await mergeFromParams({
      repo,
      sourceBranch: "other",
      preview: true,
    });

    expect(snapshot()).toEqual(before);
    expect(result).toMatchObject({ merged: false, conflicts: true });
  });

  // The one preview that could write: resolving a delete conflict runs
  // `git rm` and a commit, which would take the staged work with it.
  it("merge --preview of a deleted file, when asked to resolve conflicts", async () => {
    prepare();
    git(repo, "rm", "--quiet", "tracked.txt");
    git(repo, "commit", "-m", "delete the file", "--", "tracked.txt");
    const before = snapshot();

    const result = await mergeFromParams({
      repo,
      sourceBranch: "other",
      preview: true,
      autoResolve: true,
    });

    expect(result.prediction?.conflictType).toBe(ConflictType.DELETE_MODIFY);
    expect(snapshot()).toEqual(before);
    expect(result).toMatchObject({ merged: false, conflicts: true });
  });

  describe("a branch name with shell characters", () => {
    const NAME = "fix(a)&b";

    it("checkout --preview reads it as a branch", async () => {
      prepare();
      git(repo, "branch", NAME, "other");
      const before = snapshot();

      const result = await checkoutFromParams({ repo, branch: NAME, preview: true });

      expect(snapshot()).toEqual(before);
      expect(result.warning?.wouldLoseChanges).toBe(false);
    });

    it("merge --preview reads it as a branch", async () => {
      prepare();
      git(repo, "branch", NAME, "other");
      const before = snapshot();

      const result = await mergeFromParams({ repo, sourceBranch: NAME, preview: true });

      expect(snapshot()).toEqual(before);
      expect(result).toMatchObject({ merged: false, conflicts: false });
    });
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
