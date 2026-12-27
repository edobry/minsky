/* eslint-disable custom/no-real-fs-in-tests -- real git repositories in temporary folders: a fake git that accepts any text cannot show what a shell does with a name (mt#6348) */
/**
 * Names that a shell reads as syntax, given to real git (mt#6348).
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { access, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { execAsync } from "@minsky/shared/exec";
import { GitService } from "../git";
import { mergePrImpl } from "./merge-pr-operations";
import { prWithDependenciesImpl } from "./pr-generation-operations";
import { cloneImpl } from "./clone-operations";
import { pullLatestWithDepsImpl } from "./git-with-deps";
import {
  gitCloneWithTimeout,
  gitFetchWithTimeout,
  gitMergeWithTimeout,
  gitPullWithTimeout,
  gitPushWithTimeout,
} from "../utils/git-exec";
import {
  ODD,
  commitFile,
  git,
  identify,
  makeRepoWithOrigin,
  makeRoot,
} from "./test-utils/odd-names-repo";

let root: string;

beforeEach(() => {
  root = makeRoot();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("merging a pull request branch", () => {
  it("merges into, pushes and deletes the branches it was given", async () => {
    const { repo, origin } = makeRepoWithOrigin(root);
    const base = `${ODD}-base`;
    const pr = `${ODD}-pr`;
    git(repo, "checkout", "-b", base);
    git(repo, "push", "-u", "origin", base);
    git(repo, "checkout", "-b", pr);
    commitFile(repo, "feature.txt", "feature\n", "add feature");
    git(repo, "push", "origin", pr);

    const gitService = new GitService();
    const result = await mergePrImpl(
      { repoPath: repo, prBranch: pr, baseBranch: base },
      {
        sessionDb: {} as never,
        getSessionWorkdir: () => repo,
        execInRepository: (workdir, command) => gitService.execInRepository(workdir, command),
      }
    );

    expect(git(origin, "rev-parse", base)).toBe(result.commitHash);
    expect(git(origin, "show", `${base}:feature.txt`)).toBe("feature");
    expect(git(origin, "branch", "--list", pr)).toBe("");
  });
});

describe("pull request text", () => {
  it("lists the commits and files of the branch against its upstream", async () => {
    const { repo } = makeRepoWithOrigin(root, join(root, ODD));
    const base = `base-${ODD}`;
    git(repo, "checkout", "-b", base);
    commitFile(repo, "base.txt", "base\n", "on the base branch");
    git(repo, "push", "-u", "origin", base);
    git(repo, "checkout", "-b", ODD, "--track", `origin/${base}`);
    commitFile(repo, "feature.txt", "feature\n", "add the odd feature");

    const { markdown } = await prWithDependenciesImpl(
      { repoPath: repo },
      {
        execAsync,
        getSession: async () => null,
        getSessionWorkdir: () => repo,
        ensureBaseDir: async () => {},
      }
    );

    expect(markdown).toContain("add the odd feature");
    expect(markdown).toContain("feature.txt");
    expect(markdown).not.toContain("base.txt");
  });
});

describe("cloning", () => {
  it("clones from, into and with a reference folder of such a name", async () => {
    const source = join(root, `source-${ODD}`);
    git(root, "init", "-b", "main", source);
    identify(source);
    commitFile(source, "tracked.txt", "committed\n", "initial");
    const workdir = join(root, `work-${ODD}`, "clone");

    await cloneImpl({ repoUrl: source, workdir, referenceRepo: source } as never, {
      execAsync,
      mkdir: async (path, options) => {
        await mkdir(path, options);
      },
      readdir,
      access,
      rm,
      generateSessionId: () => "session",
      ensureBaseDir: async () => {},
    });

    expect(existsSync(join(workdir, "tracked.txt"))).toBe(true);
  });
});

describe("fetching from a remote", () => {
  it("fetches the remote it was given", async () => {
    const { repo, origin } = makeRepoWithOrigin(root);
    git(repo, "remote", "add", ODD, origin);

    await pullLatestWithDepsImpl(repo, { execAsync } as never, ODD);

    expect(git(repo, "rev-parse", `${ODD}/main`)).toBe(git(repo, "rev-parse", "HEAD"));
  });
});

describe("the timed git helpers", () => {
  it("push, fetch, pull, merge and clone with such a branch and folder", async () => {
    const { repo, origin } = makeRepoWithOrigin(root, join(root, `repo-${ODD}`));
    git(repo, "checkout", "-b", ODD);
    commitFile(repo, "feature.txt", "feature\n", "add feature");

    await gitPushWithTimeout("origin", ODD, { workdir: repo });
    expect(git(origin, "rev-parse", ODD)).toBe(git(repo, "rev-parse", ODD));

    git(repo, "checkout", "main");
    await gitFetchWithTimeout("origin", ODD, { workdir: repo });
    await gitMergeWithTimeout(ODD, { workdir: repo });
    expect(existsSync(join(repo, "feature.txt"))).toBe(true);

    git(repo, "reset", "--hard", "origin/main");
    await gitPullWithTimeout("origin", ODD, { workdir: repo });
    expect(existsSync(join(repo, "feature.txt"))).toBe(true);

    const copy = join(root, `copy-${ODD}`);
    await gitCloneWithTimeout(origin, copy);
    expect(existsSync(join(copy, "tracked.txt"))).toBe(true);
  });
});
