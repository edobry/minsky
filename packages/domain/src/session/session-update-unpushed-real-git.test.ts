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
