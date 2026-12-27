/* eslint-disable custom/no-real-fs-in-tests -- real git repositories in temporary folders: a fake git service that accepts any text cannot show that a call runs git (mt#6040) */
/**
 * The calls that ran git commands without the word `git` (mt#6040), against
 * real repositories.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from "bun:test";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execAsync } from "@minsky/shared/exec";
import { getSessionsDir } from "@minsky/shared/paths";
import { GitService, checkoutFromParams, mergeFromParams } from "../git";
import { analyzeConflictFiles, autoResolveDeleteConflicts } from "./conflict-analysis-operations";
import { ConflictDetectionService } from "./conflict-detection";
import { ConflictType } from "./conflict-detection-types";
import { readCurrentBranch } from "../context/components/project-context";
import { checkWorkspaceForUnsavedChanges } from "../session/session-cleanup";
import { deleteSessionImpl } from "../session/session-lifecycle-operations";
import { FakeSessionProvider } from "../session/fake-session-provider";
import { SessionStatus } from "../session/types";

const TASK_BRANCH = "task/mt-6040";
const TRACKED_FILE = "tracked.txt";
const CONTENTS = "committed\n";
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

function pathsIn(dir: string, checkout = join(dir, "checkout")) {
  return { dir, checkout, remote: join(dir, "origin.git") };
}

type History = ReturnType<typeof pathsIn>;

function createHistory({ dir, checkout, remote }: History) {
  git(dir, "init", "--bare", "-b", "main", remote);
  git(dir, "clone", remote, checkout);
  git(checkout, "config", "user.email", "test@example.com");
  git(checkout, "config", "user.name", "Test");
  git(checkout, "config", "commit.gpgsign", "false");
  writeFileSync(join(checkout, TRACKED_FILE), CONTENTS);
  git(checkout, "add", "-A");
  git(checkout, "commit", "-m", "initial");
  git(checkout, "push", "origin", "HEAD:main");
  git(checkout, "checkout", "-b", TASK_BRANCH);
  git(checkout, "push", "origin", TASK_BRANCH);
}

// Build the common history once. Only deep copies of both repositories reach a case.
let initial: History | undefined;

function prepareHistory({ checkout, remote }: History) {
  if (!initial) {
    const seed = pathsIn(mkdtempSync(join(tmpdir(), "mt6040-seed-")));
    try {
      createHistory(seed);
      initial = seed;
    } catch (error) {
      rmSync(seed.dir, { recursive: true, force: true });
      throw error;
    }
  }
  cpSync(initial.checkout, checkout, { recursive: true });
  cpSync(initial.remote, remote, { recursive: true });
  git(checkout, "remote", "set-url", "origin", remote);
}

afterAll(() => {
  if (initial) rmSync(initial.dir, { recursive: true, force: true });
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mt6040-git-"));
  originalXdgStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = root;
  // Never run against a real sessions folder.
  if (!getSessionsDir().startsWith(root)) throw new Error("sessions dir not redirected");

  const pair = pathsIn(root, join(getSessionsDir(), SESSION_ID));
  origin = pair.remote;
  repo = pair.checkout;
  prepareHistory(pair);
});

afterEach(() => {
  if (originalXdgStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = originalXdgStateHome;
  rmSync(root, { recursive: true, force: true });
});

// Pushing adds objects. It would leave a hard-linked object from the original history
// untouched, so compare the actual files in both stores of the seed and every copy.
function expectPrivateObjects(...histories: History[]) {
  const seen = new Set<string>();
  for (const { checkout, remote } of histories) {
    for (const store of [join(checkout, ".git", "objects"), join(remote, "objects")]) {
      expect(existsSync(join(store, "info", "alternates"))).toBe(false);
      const before = seen.size;
      for (const path of readdirSync(store, { recursive: true, encoding: "utf8" })) {
        const entry = lstatSync(join(store, path), { bigint: true });
        if (entry.isDirectory()) continue;
        expect(entry.isFile()).toBe(true);
        const identity = `${entry.dev}:${entry.ino}`;
        expect(seen.has(identity)).toBe(false);
        seen.add(identity);
      }
      expect(seen.size).toBeGreaterThan(before);
    }
  }
}

describe("independent starting histories", () => {
  it("keeps the other checkouts and origins clean after a commit and push", () => {
    const another = () => {
      const pair = pathsIn(mkdtempSync(join(root, "another-")));
      prepareHistory(pair);
      return pair;
    };
    const other = another();
    expect(git(repo, "remote", "get-url", "--push", "origin")).toBe(origin);
    writeFileSync(join(repo, TRACKED_FILE), "only in the first checkout\n");
    git(repo, "config", "user.name", "Changed");
    git(repo, "commit", "-am", "change in one checkout");
    git(repo, "push", "origin", TASK_BRANCH);
    const changed = git(repo, "rev-parse", "HEAD");
    expect(git(origin, "rev-parse", TASK_BRANCH)).toBe(changed);

    const later = another();
    for (const { checkout, remote } of [other, later]) {
      const head = git(checkout, "rev-parse", "HEAD");
      expect(head).not.toBe(changed);
      expect(git(checkout, "remote", "get-url", "--push", "origin")).toBe(remote);
      expect(git(remote, "rev-parse", TASK_BRANCH)).toBe(head);
      expect(git(checkout, "rev-parse", "main")).toBe(head);
      expect(branchOf(checkout)).toBe(TASK_BRANCH);
      expect(git(checkout, "config", "--local", "user.name")).toBe("Test");
      expect(git(checkout, "config", "--local", "user.email")).toBe("test@example.com");
      expect(git(checkout, "config", "--local", "commit.gpgsign")).toBe("false");
      expect(readFileSync(join(checkout, TRACKED_FILE), "utf8")).toBe(CONTENTS);
      expect(git(checkout, "status", "--porcelain")).toBe("");
    }
    if (!initial) throw new Error("missing original history");
    expectPrivateObjects(initial, pathsIn(root, repo), other, later);
  });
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

  it("keeps a concurrent edit staged when it arrives just before the merge commit", async () => {
    prepare(false);
    deleteTrackedFile();
    expect(() => git(repo, "merge", "--no-commit", "other")).toThrow();
    const conflicts = await analyzeConflictFiles(repo);
    const local = "own.txt";
    const run: typeof execAsync = (command, options) => {
      // mt#6514: another writer stages after verification, before Git starts the commit.
      if (command === "git commit --no-edit") {
        writeFileSync(join(repo, local), "staged by another writer\n");
        git(repo, "add", local);
        writeFileSync(join(repo, local), "further unstaged work\n");
      }
      return execAsync(command, options);
    };

    const resolved = await autoResolveDeleteConflicts(repo, conflicts, run);

    expect(resolved).toBe(true);
    expect(git(repo, "show", `HEAD:${local}`)).toBe("own");
    expect(git(repo, "show", "HEAD:other.txt")).toBe("other");
    expect(git(repo, "show", `:${local}`)).toBe("staged by another writer");
    expect(read(local)).toBe("further unstaged work\n");
    expect(git(repo, "status", "--porcelain")).toBe(`MM ${local}`);
  });

  // mt#6514: porcelain names start at the root even when --repo names a child directory.
  it("resolves a root deletion without removing the same name under --repo", async () => {
    prepare(false);
    deleteTrackedFile();
    const nested = join(repo, "nested");
    mkdirSync(nested);
    const peer = "nested/tracked.txt";
    writeFileSync(join(repo, peer), "unrelated\n");
    git(repo, "add", peer);
    git(repo, "commit", "-m", "add a nested namesake");

    const result = await mergeFromParams({
      repo: nested,
      sourceBranch: "other",
      autoResolve: true,
    });

    expect(result).toMatchObject({ merged: true, conflicts: false });
    expect(git(repo, "ls-files", "--", "tracked.txt", peer)).toBe(peer);
    expect(read(peer)).toBe("unrelated\n");
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("checks staged work outside a subdirectory even with relative diffs configured", async () => {
    prepare(false);
    deleteTrackedFile();
    const nested = join(repo, "nested");
    mkdirSync(nested);
    git(repo, "config", "diff.relative", "true");
    expect(() => git(repo, "merge", "--no-commit", "other")).toThrow();
    const conflicts = await analyzeConflictFiles(repo);
    const head = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "own.txt"), "new staged work\n");
    git(repo, "add", "own.txt");
    const index = git(repo, "ls-files", "--stage");

    await expect(autoResolveDeleteConflicts(nested, conflicts)).rejects.toThrow();

    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "ls-files", "--stage")).toBe(index);
  });

  const ignoredName = "other.txt";
  const privateWork = "ignored local work\n";
  function writeIgnoredWork(name: string) {
    writeFileSync(join(repo, ".git/info/exclude"), `${name}\n`);
    writeFileSync(join(repo, name), privateWork);
    expect(git(repo, "status", "--porcelain")).toBe("");
  }

  async function expectIgnoredWorkPreserved(merge: () => Promise<unknown>) {
    writeIgnoredWork(ignoredName);
    const head = git(repo, "rev-parse", "HEAD");

    const outcome = await merge().catch((error: unknown) => error);

    expect(read(ignoredName)).toBe(privateWork);
    expect(outcome).toBeInstanceOf(Error);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "status", "--porcelain")).toBe("");
  }

  it("keeps ignored work when the caller forces literal pathspecs", async () => {
    prepare(false);

    await expectIgnoredWorkPreserved(() =>
      new ConflictDetectionService().mergeWithConflictPrevention(repo, "other", "HEAD", {
        autoResolveDeleteConflicts: true,
        env: { GIT_LITERAL_PATHSPECS: "1" },
      })
    );
  });

  it.each(["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS"])(
    "resolves the exact root path under %s",
    async (key) => {
      prepare(false);
      deleteTrackedFile();

      const result = await new ConflictDetectionService().mergeWithConflictPrevention(
        repo,
        "other",
        "HEAD",
        { autoResolveDeleteConflicts: true, env: { [key]: "1" } }
      );

      expect(result).toMatchObject({ merged: true, conflicts: false });
      expect(git(repo, "ls-files", "--", "tracked.txt")).toBe("");
      expect(read(ignoredName)).toBe("other\n");
    }
  );

  it("keeps a staged case variant when the caller forces case-insensitive pathspecs", async () => {
    prepare(false);
    git(repo, "checkout", "other");
    deleteTrackedFile();
    git(repo, "checkout", "task/mt-6040");
    writeFileSync(join(repo, "tracked.txt"), "ours\n");
    git(repo, "commit", "-m", "modify locally", "--", "tracked.txt");
    expect(() => git(repo, "merge", "--no-commit", "other")).toThrow();
    const conflicts = await analyzeConflictFiles(repo);
    // Stage the case variant directly so this works on a case-insensitive volume.
    git(repo, "config", "core.ignorecase", "false");
    const blob = git(repo, "rev-parse", "HEAD:own.txt");
    git(repo, "update-index", "--add", "--cacheinfo", `100644,${blob},TRACKED.txt`);
    const index = git(repo, "ls-files", "--stage");
    const head = git(repo, "rev-parse", "HEAD");

    await expect(
      autoResolveDeleteConflicts(repo, conflicts, undefined, { GIT_ICASE_PATHSPECS: "1" })
    ).rejects.toThrow();

    expect(git(repo, "ls-files", "--stage")).toBe(index);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  it.each(["clean", "mixed", "deletion", "skipped"])(
    "preserves ignored work on a %s prediction with automatic resolution",
    async (prediction) => {
      prepare(false);
      if (prediction === "mixed" || prediction === "deletion") deleteTrackedFile();
      if (prediction === "mixed") {
        git(repo, "checkout", "other");
        writeFileSync(join(repo, "own.txt"), "conflicting addition\n");
        git(repo, "add", "own.txt");
        git(repo, "commit", "-m", "add a second conflict");
        git(repo, "checkout", "task/mt-6040");
      }

      await expectIgnoredWorkPreserved(() =>
        ConflictDetectionService.mergeWithConflictPrevention(repo, "other", "HEAD", {
          autoResolveDeleteConflicts: true,
          skipConflictCheck: prediction === "skipped",
        })
      );
    }
  );

  it.each(["clean", "deletion"])(
    "merges a %s prediction alongside unrelated ignored work",
    async (prediction) => {
      prepare(false);
      if (prediction === "deletion") deleteTrackedFile();
      const localName = "other.txt.local";
      writeIgnoredWork(localName);

      const result = await mergeFromParams({ repo, sourceBranch: "other", autoResolve: true });

      expect(result).toMatchObject({ merged: true, conflicts: false });
      expect(read(localName)).toBe(privateWork);
      expect(read(ignoredName)).toBe("other\n");
      expect(git(repo, "status", "--porcelain")).toBe("");
    }
  );

  it.each(["private.txt", "checked-in.txt"])(
    "checks for collisions within ignored directories containing %s",
    async (name) => {
      prepare(false);
      git(repo, "checkout", "other");
      const folder = "output";
      mkdirSync(join(repo, folder));
      const incoming = `${folder}/checked-in.txt`;
      git(repo, "mv", ignoredName, incoming);
      git(repo, "commit", "-m", "move into output");
      git(repo, "checkout", "task/mt-6040");
      mkdirSync(join(repo, folder));
      const local = `${folder}/${name}`;
      writeFileSync(join(repo, ".git/info/exclude"), `${folder}/\n`);
      writeFileSync(join(repo, local), privateWork);

      const merge = mergeFromParams({ repo, sourceBranch: "other", autoResolve: true });

      if (local === incoming) {
        await expect(merge).rejects.toThrow("overwrite ignored work");
      } else {
        expect(await merge).toMatchObject({ merged: true, conflicts: false });
        expect(read(incoming)).toBe("other\n");
      }
      expect(read(local)).toBe(privateWork);
    }
  );

  it("refuses to replace an ignored directory containing private work with a file", async () => {
    prepare(false);
    mkdirSync(join(repo, ignoredName));
    const local = `${ignoredName}/private.txt`;
    writeIgnoredWork(local);

    await expect(
      mergeFromParams({ repo, sourceBranch: "other", autoResolve: true })
    ).rejects.toThrow("overwrite ignored work");

    expect(read(local)).toBe(privateWork);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("preserves ignored work on a fast-forward update with automatic resolution", async () => {
    const current = branchOf(repo);
    git(repo, "checkout", "-b", "incoming");
    writeFileSync(join(repo, ignoredName), "incoming\n");
    git(repo, "add", ignoredName);
    git(repo, "commit", "-m", "track previously ignored name");
    git(repo, "push", "origin", "HEAD:main");
    git(repo, "checkout", current);

    await expectIgnoredWorkPreserved(() =>
      ConflictDetectionService.smartSessionUpdate(repo, current, "main", {
        autoResolveConflicts: true,
      })
    );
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
