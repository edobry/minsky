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
      expect(result.remoteState?.message).toContain("ahead of origin/");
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
