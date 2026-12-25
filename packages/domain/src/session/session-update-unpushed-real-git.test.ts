/* eslint-disable custom/no-real-fs-in-tests -- real git repositories in temporary folders: only a real remote shows whether a push arrived */
/**
 * What `session_update` says and does about a branch that is ahead of its remote (mt#6396).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitService } from "../git";
import {
  commitFile,
  git,
  identify,
  makeRepoWithOrigin,
  makeRoot,
} from "../git/test-utils/odd-names-repo";
import { FakeSessionProvider } from "./fake-session-provider";
import { updateSessionImpl } from "./session-update-operations";
import { describeUnpushed, mayPublish, readBranchState } from "./session-update-unpushed";
import { SessionStatus } from "./types";

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-639600000001";
const BRANCH = "task/mt-6396";
const TIMEOUT = 30_000;
const gitService = new GitService();

const inheritedGit: Record<string, string> = {};
let root: string;
let repo: string;
let origin: string;

beforeAll(() => {
  // A git hook that runs the tests sets these, and they would redirect every command below.
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith("GIT_") || value === undefined) continue;
    inheritedGit[name] = value;
    delete process.env[name];
  }
});

afterAll(() => {
  Object.assign(process.env, inheritedGit);
});

/** A workspace on a pushed branch that holds a merge of `main` which is not pushed. */
beforeEach(() => {
  root = makeRoot();
  ({ repo, origin } = makeRepoWithOrigin(root));
  git(repo, "checkout", "-b", BRANCH);
  commitFile(repo, "feature.txt", "feature\n", "add the feature");
  git(repo, "push", "origin", BRANCH);
  const other = join(root, "other");
  git(root, "clone", origin, other);
  identify(other);
  commitFile(other, "main.txt", "main\n", "change main");
  git(other, "push", "origin", "main");
  git(repo, "fetch", "origin");
  git(repo, "merge", "--no-edit", "origin/main");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function update(extra: Record<string, unknown> = {}) {
  const sessionDB = new FakeSessionProvider({
    initialSessions: [
      {
        sessionId: SESSION_ID,
        repoName: "repo",
        repoUrl: origin,
        createdAt: new Date().toISOString(),
        branch: BRANCH,
        status: SessionStatus.CREATED,
      } as never,
    ],
  });
  sessionDB.getSessionWorkdir = async () => repo;
  return updateSessionImpl(
    { sessionId: SESSION_ID, remote: "origin", noStash: true, ...extra } as never,
    { sessionDB, gitService, getCurrentSession: async () => undefined }
  );
}

const localHead = () => git(repo, "rev-parse", "HEAD");
const remoteHead = () => git(origin, "rev-parse", BRANCH);
const onRemote = () => git(origin, "branch", "--list", BRANCH) !== "";

/** `main` takes the branch's own change, as a squash merge does, and the branch merges `main`. */
function mergeBranchIntoMain(): void {
  const other = join(root, "other");
  commitFile(other, "feature.txt", "feature\n", "add the feature (squashed)");
  git(other, "push", "origin", "main");
  git(repo, "fetch", "origin");
  git(repo, "merge", "--no-edit", "origin/main");
}

describe("an update never pushes what main already holds, or creates a remote branch", () => {
  for (const skipIfAlreadyMerged of [false, true]) {
    it(
      `does not push a branch whose content is all in main (skipIfAlreadyMerged ${skipIfAlreadyMerged})`,
      async () => {
        mergeBranchIntoMain();
        const before = remoteHead();

        const result = await update({ skipIfAlreadyMerged });

        expect(remoteHead()).toBe(before);
        expect(result.remoteState?.pushed).toBe(false);
        expect(result.remoteState?.message).toContain("No push is needed");
      },
      TIMEOUT
    );
  }

  it(
    "does not recreate a deleted remote branch whose content is all in main",
    async () => {
      mergeBranchIntoMain();
      git(origin, "branch", "-D", BRANCH);
      git(repo, "update-ref", "-d", `refs/remotes/origin/${BRANCH}`);

      const result = await update({ skipIfAlreadyMerged: true });

      expect(onRemote()).toBe(false);
      expect(result.remoteState?.pushed).toBe(false);
      expect(result.remoteState?.message).toContain("does not exist");
    },
    TIMEOUT
  );

  for (const pruned of [false, true]) {
    it(
      `does not recreate a deleted remote branch (tracking ref ${pruned ? "pruned" : "left over"})`,
      async () => {
        git(origin, "branch", "-D", BRANCH);
        if (pruned) git(repo, "update-ref", "-d", `refs/remotes/origin/${BRANCH}`);

        const result = await update();

        expect(onRemote()).toBe(false);
        expect(result.remoteState?.pushed).toBe(false);
        expect(result.remoteState?.message).toContain(`origin/${BRANCH} does not exist`);
        expect(result.remoteState?.message).toContain("check whether its pull request was merged");
      },
      TIMEOUT
    );
  }
});

describe("an update that merges main", () => {
  it(
    "does not bring back a deleted remote branch after a squash merge",
    async () => {
      const other = join(root, "other");
      commitFile(other, "feature.txt", "feature\n", "add the feature (squashed)");
      commitFile(other, "later.txt", "later\n", "main goes on");
      git(other, "push", "origin", "main");
      git(origin, "branch", "-D", BRANCH);

      const result = await update();

      expect(git(repo, "rev-list", "--count", "HEAD..origin/main")).toBe("0");
      expect(onRemote()).toBe(false);
      expect(result.remoteState?.message).toContain("No push is needed");
    },
    TIMEOUT
  );
});

describe("when the remote cannot be asked for the branch", () => {
  it(
    "publishes nothing and says that it could not tell",
    async () => {
      const service = new GitService();
      const query = { workdir: repo, remote: "origin", branch: BRANCH, baseBranch: "main" };
      const state = await readBranchState(query, {
        execInRepository: (dir, command, options) =>
          command.startsWith("git ls-remote")
            ? Promise.reject(new Error("unreachable"))
            : service.execInRepository(dir, command, options),
      });

      expect(state.remoteBranchExists).toBeNull();
      expect(mayPublish(state)).toBe(false);
      expect(describeUnpushed(query, state, false)?.message).toContain("could not be read");
    },
    TIMEOUT
  );
});

describe("merge prediction during an update", () => {
  const file = "tracked.txt";
  const predictionFailure = "Cannot isolate merge simulation while GIT_INDEX_FILE is set";

  function advanceMain() {
    const other = join(root, "other");
    commitFile(other, file, "upstream\n", "change upstream");
    git(other, "push", "origin", "main");
  }

  afterEach(() => {
    delete process.env.GIT_INDEX_FILE;
  });

  it("stops on a prediction failure unless explicitly asked to skip it", async () => {
    advanceMain();
    const before = localHead();
    // Select this disposable repo's own index. The real merge can use it,
    // while a trial worktree must refuse to share it.
    process.env.GIT_INDEX_FILE = join(repo, ".git", "index");

    await expect(update({ noPush: true })).rejects.toThrow(predictionFailure);
    expect(localHead()).toBe(before);
    await expect(update({ dryRun: true, skipConflictCheck: true })).rejects.toThrow(
      predictionFailure
    );
    expect(localHead()).toBe(before);

    await update({ noPush: true, skipConflictCheck: true });

    expect(git(repo, "rev-parse", "HEAD^1")).toBe(before);
    expect(git(repo, "rev-parse", "HEAD^2")).toBe(git(origin, "rev-parse", "main"));
  });

  it("still reports Git's own conflict after skipping prediction", async () => {
    advanceMain();
    commitFile(repo, file, "local\n", "change locally");
    process.env.GIT_INDEX_FILE = join(repo, ".git", "index");

    await expect(update({ noPush: true, skipConflictCheck: true })).rejects.toThrow(file);

    expect(git(repo, "status", "--porcelain")).toBe(`UU ${file}`);
    expect(git(repo, "rev-parse", "MERGE_HEAD")).toBe(git(origin, "rev-parse", "main"));
  });

  it("previews the local branch used by a forced update", async () => {
    git(repo, "checkout", "main");
    commitFile(repo, file, "local main\n", "advance only the local base");
    git(repo, "checkout", BRANCH);
    commitFile(repo, file, "workspace\n", "change locally");

    await expect(update({ dryRun: true, force: true, noPush: true })).rejects.toThrow(
      "Dry run detected conflicts"
    );
  });

  for (const remote of ["origin", "mirror"]) {
    it(`refuses a stale deleted base for both preview and update via ${remote}`, async () => {
      const branch = "retired";
      git(origin, "branch", branch, "main");
      git(repo, "config", "fetch.prune", "false");
      git(repo, "fetch", "origin");
      if (remote !== "origin") git(repo, "remote", "add", remote, origin);
      git(origin, "branch", "-D", branch);
      const before = localHead();
      const options = { branch, remote, noPush: true };
      const refusal = "couldn't find remote ref retired";

      await expect(update({ ...options, dryRun: true })).rejects.toThrow(refusal);
      await expect(update(options)).rejects.toThrow(refusal);

      expect(localHead()).toBe(before);
      expect(git(repo, "rev-parse", "origin/retired")).toBe(git(origin, "rev-parse", "main"));
    });
  }

  it("checks the fresh origin base used by a smart update even with a separate push remote", async () => {
    const mirror = join(root, "mirror.git");
    git(root, "clone", "--bare", origin, mirror);
    git(repo, "remote", "add", "mirror", mirror);
    advanceMain();
    commitFile(repo, file, "local\n", "change locally");
    const before = localHead();
    const options = { noPush: true, remote: "mirror" };

    await expect(update({ ...options, dryRun: true })).rejects.toThrow(
      "Dry run detected conflicts"
    );
    expect(localHead()).toBe(before);
    await expect(update(options)).rejects.toThrow(file);
    expect(git(repo, "rev-parse", "MERGE_HEAD")).toBe(git(origin, "rev-parse", "main"));
  });

  it("previews the same merge as the update when only the workspace has a merge driver", async () => {
    advanceMain();
    git(repo, "config", "merge.keep-local.driver", "true");
    commitFile(repo, ".gitattributes", `${file} merge=keep-local\n`, "use a local driver");
    commitFile(repo, file, "local\n", "change locally");
    const before = localHead();

    await update({ dryRun: true, noPush: true });
    expect(localHead()).toBe(before);
    await update({ noPush: true });

    expect(git(repo, "rev-parse", "HEAD^2")).toBe(git(origin, "rev-parse", "main"));
    expect(git(repo, "show", `HEAD:${file}`)).toBe("local");
  });
});

describe("a dry run of an update", () => {
  it(
    "names a branch that is ahead of its remote, and pushes nothing",
    async () => {
      const before = remoteHead();

      const result = await update({ dryRun: true });

      expect(remoteHead()).toBe(before);
      expect(result.remoteState?.pushed).toBe(false);
      expect(result.remoteState?.message).toContain(`ahead of origin/${BRANCH}`);
      expect(result.remoteState?.message).toContain("NOT pushed: this is a dry run.");
    },
    TIMEOUT
  );
});

describe("AT4: an update of a branch that is ahead of its remote", () => {
  it(
    "pushes the merge and says so",
    async () => {
      const result = await update();

      expect(remoteHead()).toBe(localHead());
      expect(result.remoteState?.pushed).toBe(true);
      expect(result.remoteState?.message).toContain(`origin/${BRANCH}`);
    },
    TIMEOUT
  );

  it(
    "says nothing about it when everything is published",
    async () => {
      git(repo, "push", "origin", BRANCH);

      expect((await update()).remoteState).toBeUndefined();
    },
    TIMEOUT
  );

  it(
    "with noPush, names the state and leaves the remote alone",
    async () => {
      const before = remoteHead();

      const result = await update({ noPush: true });

      expect(remoteHead()).toBe(before);
      expect(result.remoteState?.pushed).toBe(false);
      expect(result.remoteState?.message).toContain("NOT pushed: noPush is set.");
    },
    TIMEOUT
  );

  it(
    "AT3: fails when the remote refuses the push",
    async () => {
      const refuse = join(origin, "hooks", "pre-receive");
      writeFileSync(refuse, "#!/bin/sh\nexit 1\n");
      chmodSync(refuse, 0o755);
      const before = remoteHead();

      await expect(update()).rejects.toThrow();
      expect(remoteHead()).toBe(before);
    },
    TIMEOUT
  );
});
