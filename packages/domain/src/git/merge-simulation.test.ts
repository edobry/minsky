/* eslint-disable custom/no-real-fs-in-tests -- integration: real git state-machine tests */
/**
 * Regression tests for simulateMergeImpl HEAD restoration (mt#1217).
 *
 * The bug: finally-block checked out targetBranch (a remote-tracking ref like
 * `origin/main`) instead of restoring the caller's original HEAD, detaching HEAD
 * on every dry-run path.
 *
 * These tests use real git repos (temp dirs) because the invariant under test
 * is the git working-tree state-machine.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { execFileSync } from "child_process";
import { execAsync } from "@minsky/shared/exec";
import { simulateMergeImpl } from "./merge-simulation";

// ---------------------------------------------------------------------------
// Helpers (same idiom as merge-abort.integration.test.ts)
// ---------------------------------------------------------------------------

const gitEnv = (cwd: string) => ({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  HOME: cwd,
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore", env: gitEnv(cwd) });
}

function gitOut(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv(cwd) })
    .toString()
    .trim();
}

async function initRepo(dir: string): Promise<void> {
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "test@test.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "commit.gpgsign", "false");
}

async function writeCommit(
  dir: string,
  filename: string,
  content: string,
  message: string
): Promise<string> {
  await writeFile(join(dir, filename), content);
  git(dir, "add", filename);
  git(dir, "commit", "-m", message);
  return gitOut(dir, "rev-parse", "HEAD");
}

interface TestRepos {
  origin: string;
  workspace: string;
  session: string;
}

/**
 * Set up a bare origin and a working clone. The clone has:
 *  - `main` tracking `origin/main`
 *  - `session` branch (checked out) with at least one commit ahead of main
 *  - `origin/main` advanced past the session branch's base (diverged)
 */
async function setupDivergedRepos(rootDir: string): Promise<TestRepos> {
  const origin = join(rootDir, "origin.git");
  const session = join(rootDir, "session");

  // Init bare origin
  execFileSync("git", ["init", "--bare", "-b", "main", origin], {
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });

  // Init a temp workspace to make the initial commit and push
  const workspace = join(rootDir, "workspace");
  execFileSync("git", ["clone", origin, workspace], {
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });
  await initRepo(workspace);
  await writeCommit(workspace, "README.md", "initial\n", "chore: initial commit");
  git(workspace, "push", "origin", "main");

  // Clone session repo and create session branch
  execFileSync("git", ["clone", origin, session], {
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });
  await initRepo(session);
  git(session, "checkout", "-b", "session");

  // Add a commit on session branch (before main diverges)
  await writeCommit(session, "session.txt", "session work\n", "feat: session work");
  git(session, "push", "-u", "origin", "session");

  // Advance main in workspace and push (diverges from session base)
  await writeCommit(workspace, "upstream.txt", "upstream\n", "feat: upstream change");
  git(workspace, "push", "origin", "main");

  // Fetch in session repo so origin/main is up-to-date
  git(session, "fetch", "origin");

  return { origin, workspace, session };
}

// ---------------------------------------------------------------------------
// Test lifecycle
// ---------------------------------------------------------------------------

let rootDir: string;
let repos: TestRepos;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "minsky-sim-"));
  repos = await setupDivergedRepos(rootDir);
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("simulateMergeImpl — HEAD restoration (mt#1217)", () => {
  it("no-conflict path: HEAD is restored to session branch after simulation", async () => {
    const { session } = repos;

    // Confirm we're on session before the call
    expect(gitOut(session, "symbolic-ref", "--short", "HEAD")).toBe("session");

    // No conflicting changes — merge should succeed cleanly
    const conflicts = await simulateMergeImpl(session, "session", "origin/main");

    expect(conflicts).toHaveLength(0);

    // Critical regression assertion: must still be on 'session', not detached
    const headRef = gitOut(session, "symbolic-ref", "--short", "HEAD");
    expect(headRef).toBe("session");
  });

  it("conflict path: HEAD is restored to session branch even when conflicts exist", async () => {
    const { session, workspace } = repos;

    // Create a UU (both-modified) conflict: both sides modify a pre-existing file.
    // First push the shared file to origin/main from workspace.
    await writeCommit(workspace, "shared.txt", "original content\n", "feat: add shared file");
    git(workspace, "push", "origin", "main");

    // Fetch in session so session branch has the shared file in its history
    git(session, "fetch", "origin");
    // Merge origin/main into session so session has the shared file
    git(session, "merge", "origin/main");

    // Now both sides modify shared.txt with different content
    await writeCommit(workspace, "shared.txt", "base version\n", "feat: base changes shared");
    git(workspace, "push", "origin", "main");

    await writeCommit(session, "shared.txt", "session version\n", "feat: session changes shared");

    // Fetch so origin/main is current in the session repo
    git(session, "fetch", "origin");

    expect(gitOut(session, "symbolic-ref", "--short", "HEAD")).toBe("session");

    const conflicts = await simulateMergeImpl(session, "session", "origin/main");

    // Should have detected conflict(s)
    expect(conflicts.length).toBeGreaterThan(0);

    // Critical regression assertion: must still be on 'session'
    const headRef = gitOut(session, "symbolic-ref", "--short", "HEAD");
    expect(headRef).toBe("session");
  });

  it("detached-HEAD caller: HEAD is restored to original SHA after simulation", async () => {
    const { session } = repos;

    // Detach HEAD at the current session commit
    const sha = gitOut(session, "rev-parse", "HEAD");
    git(session, "checkout", "--detach", sha);

    // Verify detached state
    let isDetached = false;
    try {
      gitOut(session, "symbolic-ref", "--short", "HEAD");
    } catch {
      isDetached = true;
    }
    expect(isDetached).toBe(true);

    await simulateMergeImpl(session, sha, "origin/main");

    // After simulation HEAD should still be detached at the same SHA
    const restoredSha = gitOut(session, "rev-parse", "HEAD");
    expect(restoredSha).toBe(sha);

    // Confirm still detached (symbolic-ref should throw)
    let stillDetached = false;
    try {
      gitOut(session, "symbolic-ref", "--short", "HEAD");
    } catch {
      stillDetached = true;
    }
    expect(stillDetached).toBe(true);
  });
});

const TASK_BRANCH = "session";
const TARGET = "origin/main";
const SHARED_FILE = "README.md";
const LOCAL_FILE = "local.txt";
const UNTRACKED = "untracked.txt";
const INSPECTION_FAILURE = new Error("conflict inspection timed out");

async function divergeOnReadme({ session, workspace }: TestRepos): Promise<void> {
  await writeCommit(workspace, SHARED_FILE, "upstream\n", "upstream edit");
  git(workspace, "push", "origin", "main");
  git(session, "fetch", "origin");
  await writeCommit(session, SHARED_FILE, "local\n", "local edit");
}

async function addCallerChanges(repo: string, stage = true): Promise<void> {
  if (stage) {
    await writeFile(join(repo, LOCAL_FILE), "staged\n");
    git(repo, "add", LOCAL_FILE);
    await writeFile(join(repo, LOCAL_FILE), "unstaged\n");
  }
  await writeFile(join(repo, UNTRACKED), "keep\n");
}

async function callerState(repo: string) {
  return {
    branch: gitOut(repo, "branch", "--show-current"),
    commit: gitOut(repo, "rev-parse", "HEAD"),
    index: gitOut(repo, "ls-files", "--stage"),
    worktree: gitOut(repo, "diff", "--binary"),
    status: gitOut(repo, "status", "--porcelain"),
    untracked: await Bun.file(join(repo, UNTRACKED)).text(),
    merging: await Bun.file(join(repo, ".git", "MERGE_HEAD")).exists(),
  };
}

/**
 * Gives the caller's repository hooks that write their name to a log outside every worktree. The
 * post-checkout one also changes a tracked file, as a hook that regenerates committed files does.
 */
async function installHooks(repo: string): Promise<string> {
  const hooks = join(rootDir, "hooks");
  const fired = join(rootDir, "fired.log");
  await mkdir(hooks);
  for (const name of ["post-checkout", "post-index-change", "pre-merge-commit", "post-merge"]) {
    const change = name === "post-checkout" ? `echo regenerated >> ${SHARED_FILE}\n` : "";
    await writeFile(join(hooks, name), `#!/bin/sh\necho ${name} >> '${fired}'\n${change}`, {
      mode: 0o755,
    });
  }
  git(repo, "config", "core.hooksPath", hooks);
  return fired;
}

describe("simulateMergeImpl — the caller's git hooks (mt#6353)", () => {
  // The direction of a real update: the target is the task branch, main is merged into it.
  it("merges into the committed tree although a post-checkout hook changes a tracked file", async () => {
    const { session, workspace } = repos;
    await writeCommit(workspace, SHARED_FILE, "upstream\n", "upstream edit");
    git(workspace, "push", "origin", "main");
    git(session, "fetch", "origin");
    const fired = await installHooks(session);

    expect(await simulateMergeImpl(session, TARGET, TASK_BRANCH)).toEqual([]);

    expect((await Bun.file(fired).exists()) ? await Bun.file(fired).text() : "").toBe("");
  });

  it("still reports a real conflict as a conflict", async () => {
    const { session } = repos;
    await divergeOnReadme(repos);
    await installHooks(session);

    const conflicts = await simulateMergeImpl(session, TARGET, TASK_BRANCH);

    expect(conflicts.map((file) => file.path)).toEqual([SHARED_FILE]);
  });

  it("says the prediction could not run when git refuses the trial merge without a conflict", async () => {
    const { session, workspace } = repos;
    await writeCommit(workspace, SHARED_FILE, "upstream\n", "upstream edit");
    git(workspace, "push", "origin", "main");
    git(session, "fetch", "origin");

    const prediction = simulateMergeImpl(session, TARGET, TASK_BRANCH, {
      tempRoot: rootDir,
      exec: async (command, options) => {
        // The assertion below reads git's own message, which is translated in other locales.
        const env = { ...process.env, LC_ALL: "C" };
        const result = await execAsync(command, { ...options, env });
        if (command.includes("worktree add")) {
          const [name] = (await readdir(rootDir)).filter((n) => n.startsWith("minsky-merge-"));
          await writeFile(join(rootDir, name ?? "missing", SHARED_FILE), "changed meanwhile\n");
        }
        return result;
      },
    });

    const failure = await prediction.catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    if (!(failure instanceof Error)) throw new Error("the prediction did not reject");
    // The caller's own words come first: git's advice must not stand alone as the message.
    expect(failure.message).toMatch(
      /^The merge prediction could not run in its temporary worktree\. The caller's workspace was not changed\./
    );
    expect(failure.cause).toBeInstanceOf(Error);
    expect(String(failure.cause)).toMatch(
      /local changes to the following files would be overwritten by merge:\s+README\.md/
    );
  });
});

describe("simulateMergeImpl — caller isolation (mt#5740)", () => {
  it("refuses an inherited index that would redirect the merge into the caller", async () => {
    const { session } = repos;
    await divergeOnReadme(repos);
    const index = gitOut(session, "ls-files", "--stage");
    const previousIndex = process.env.GIT_INDEX_FILE;

    try {
      process.env.GIT_INDEX_FILE = join(session, ".git", "index");
      await expect(simulateMergeImpl(session, TASK_BRANCH, TARGET)).rejects.toThrow(
        "GIT_INDEX_FILE"
      );
    } finally {
      if (previousIndex === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = previousIndex;
    }

    expect(gitOut(session, "ls-files", "--stage")).toBe(index);
  });

  it.each(["attached", "detached", "partially staged"])(
    "preserves a dirty %s caller when analysis rejects",
    async (mode) => {
      const { session } = repos;
      await divergeOnReadme(repos);
      if (mode === "detached") git(session, "switch", "--detach");
      await addCallerChanges(session, mode === "partially staged");
      const before = await callerState(session);
      const checkouts = gitOut(session, "worktree", "list", "--porcelain");
      const source = mode === "detached" ? before.commit : TASK_BRANCH;

      await expect(
        simulateMergeImpl(session, source, TARGET, {
          analyzeConflictFiles: async (dir) => {
            expect(gitOut(dir, "status", "--porcelain")).toContain(`UU ${SHARED_FILE}`);
            throw INSPECTION_FAILURE;
          },
        })
      ).rejects.toBe(INSPECTION_FAILURE);

      expect(await callerState(session)).toEqual(before);
      expect(gitOut(session, "worktree", "list", "--porcelain")).toBe(checkouts);
    }
  );

  it("keeps both versions of a partially staged file on a clean merge", async () => {
    const { session } = repos;
    await addCallerChanges(session);
    const before = await callerState(session);

    expect(await simulateMergeImpl(session, TASK_BRANCH, TARGET)).toEqual([]);

    expect(await callerState(session)).toEqual(before);
  });

  it("reports failed removal after inspecting a conflict against the caller's HEAD", async () => {
    const { session } = repos;
    await divergeOnReadme(repos);

    await expect(
      simulateMergeImpl(session, "HEAD", TARGET, {
        tempRoot: rootDir,
        analyzeConflictFiles: async (dir) => {
          expect(gitOut(dir, "status", "--porcelain")).toContain(`UU ${SHARED_FILE}`);
          git(session, "worktree", "lock", dir);
          return [];
        },
      })
    ).rejects.toThrow("Failed to remove detached merge worktree");

    expect(gitOut(session, "branch", "--show-current")).toBe(TASK_BRANCH);
    expect(gitOut(session, "status", "--porcelain")).toBe("");
  });

  it("reports analysis and removal failures while the next push still updates the task branch", async () => {
    const { session, origin } = repos;
    await divergeOnReadme(repos);
    const originalHead = gitOut(session, "rev-parse", "HEAD");
    let locked = "";

    // Lock the disposable worktree so Git itself refuses removal. The fixture
    // root owns this directory even if the test exits before the lock is released.
    const failure = await simulateMergeImpl(session, TASK_BRANCH, TARGET, {
      tempRoot: rootDir,
      analyzeConflictFiles: async (dir) => {
        git(session, "worktree", "lock", dir);
        locked = dir;
        throw INSPECTION_FAILURE;
      },
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) throw failure;
    expect(failure.errors[0]).toBe(INSPECTION_FAILURE);
    expect(failure.message).toContain(INSPECTION_FAILURE.message);
    expect(locked).not.toBe("");
    expect(failure.message).toContain(locked);
    expect(failure.message).toContain("remove");
    expect(gitOut(session, "rev-parse", "HEAD")).toBe(originalHead);
    expect(gitOut(session, "branch", "--show-current")).toBe(TASK_BRANCH);
    expect(gitOut(session, "status", "--porcelain")).toBe("");

    const next = await writeCommit(session, LOCAL_FILE, "real work\n", "follow-up");
    git(session, "push", "origin", "HEAD");
    expect(gitOut(origin, "rev-parse", TASK_BRANCH)).toBe(next);
    expect(gitOut(origin, "branch", "--format=%(refname:short)")).toBe(`main\n${TASK_BRANCH}`);
  });
});
