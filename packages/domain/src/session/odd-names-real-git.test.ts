/* eslint-disable custom/no-real-fs-in-tests -- real git repositories in temporary folders: a fake git service that accepts any text cannot show what a shell does with a name (mt#6348) */
/**
 * Session operations on a branch named `fix(a)&b`, against real git (mt#6348).
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { getSessionsDir } from "@minsky/shared/paths";
import { GitService } from "../git";
import { cleanupLocalBranches } from "./session-branch-cleanup";
import { sessionPr } from "./commands/pr-command";
import { analyzePRStateIssues } from "./commands/repair-command";
import {
  checkPrBranchExists,
  extractPrDescription,
  updateSessionImpl,
} from "./session-update-operations";
import { sessionReviewImpl } from "./session-review-operations";
import { makeTmpCleanGitRepo } from "./test-utils/git-repo-fixtures";
import { FakeSessionProvider } from "./fake-session-provider";
import { SessionStatus } from "./types";
import {
  ODD,
  commitFile,
  git,
  identify,
  makeRepoWithOrigin,
  makeRoot,
} from "../git/test-utils/odd-names-repo";

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-634800000001";
const FEATURE_MESSAGE = "add the odd feature";
const gitService = new GitService();

let root: string;
let originalXdgStateHome: string | undefined;

beforeEach(() => {
  root = makeRoot();
  originalXdgStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = root;
  // Never run against a real sessions folder.
  if (!getSessionsDir().startsWith(root)) throw new Error("sessions dir not redirected");
});

afterEach(() => {
  if (originalXdgStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = originalXdgStateHome;
  rmSync(root, { recursive: true, force: true });
});

function sessionRecord(repoUrl: string, extra: Record<string, unknown> = {}) {
  return {
    sessionId: SESSION_ID,
    repoName: "repo",
    repoUrl,
    createdAt: new Date().toISOString(),
    branch: ODD,
    status: SessionStatus.CREATED,
    ...extra,
  };
}

/** A session workspace on the odd branch, with its origin. */
function makeSession() {
  const made = makeRepoWithOrigin(root, join(getSessionsDir(), SESSION_ID));
  git(made.repo, "checkout", "-b", ODD);
  commitFile(made.repo, "feature.txt", "feature\n", FEATURE_MESSAGE);
  return made;
}

const branches = (repo: string) => git(repo, "branch", "--format=%(refname:short)").split("\n");

describe("cleaning up after a merge", () => {
  it("deletes the pull request branch and the task branch", async () => {
    const { repo } = makeRepoWithOrigin(root);
    git(repo, "branch", `${ODD}-pr`);
    git(repo, "branch", `${ODD}-task`);

    await cleanupLocalBranches(gitService, repo, `${ODD}-pr`, `${ODD}-task`);

    expect(branches(repo)).toEqual(["main"]);
  });

  it("force-deletes branches that are not merged", async () => {
    const { repo } = makeRepoWithOrigin(root);
    for (const name of [`${ODD}-pr`, `${ODD}-task`]) {
      git(repo, "checkout", "-b", name, "main");
      commitFile(repo, "own.txt", `${name}\n`, "own commit");
    }
    git(repo, "checkout", "main");

    await cleanupLocalBranches(gitService, repo, `${ODD}-pr`, `${ODD}-task`);

    expect(branches(repo)).toEqual(["main"]);
  });
});

describe("recreating a pull request", () => {
  it("deletes the old pull request branch first", async () => {
    const { repo, origin } = makeSession();
    git(repo, "branch", `pr/${ODD}`);
    const sessionDB = new FakeSessionProvider({
      initialSessions: [sessionRecord(origin, { prState: { exists: true } }) as never],
    });
    sessionDB.getSessionWorkdir = async () => repo;

    await sessionPr(
      { session: SESSION_ID, title: "t" } as never,
      {
        sessionDB,
        gitService,
        sessionPrImpl: (async () => ({ prBranch: `pr/${ODD}`, baseBranch: "main" })) as never,
      } as never
    );

    expect(branches(repo)).not.toContain(`pr/${ODD}`);
  });
});

describe("checking a session's pull request state", () => {
  it("finds the branch that is there", async () => {
    const { repo, origin } = makeSession();
    const record = sessionRecord(origin, { prState: { branchName: ODD } });
    const sessionDB = new FakeSessionProvider({ initialSessions: [record as never] });
    sessionDB.getSessionWorkdir = async () => repo;

    const issues = await analyzePRStateIssues(record as never, sessionDB, gitService);

    expect(issues.map((issue) => issue.description)).not.toContain(
      "PR state references non-existent branch"
    );
  });
});

describe("an existing pr/ branch", () => {
  it("is found locally and read from there", async () => {
    const { repo } = makeSession();
    git(repo, "branch", `pr/${ODD}`);

    expect(await checkPrBranchExists(ODD, gitService, repo)).toBe(true);
    expect((await extractPrDescription(ODD, gitService, repo))?.title).toBe(FEATURE_MESSAGE);
  });

  it("is found on the remote and read from there", async () => {
    const { repo } = makeSession();
    git(repo, "push", "origin", `${ODD}:pr/${ODD}`);

    expect(await checkPrBranchExists(ODD, gitService, repo)).toBe(true);
    expect((await extractPrDescription(ODD, gitService, repo))?.title).toBe(FEATURE_MESSAGE);
  });
});

describe("reviewing a session from git alone", () => {
  async function review(repo: string, repoUrl: string) {
    const sessionDB = new FakeSessionProvider({
      initialSessions: [sessionRecord(repoUrl) as never],
    });
    sessionDB.getSessionWorkdir = async () => repo;
    return sessionReviewImpl({ sessionId: SESSION_ID, prBranch: ODD } as never, {
      sessionDB,
      gitService,
      taskService: {} as never,
      workspaceUtils: {} as never,
      getCurrentSession: async () => undefined,
    });
  }

  it("diffs the remote branches", async () => {
    const { repo } = makeSession();
    git(repo, "push", "origin", ODD);
    git(repo, "checkout", "main");

    const result = await review(repo, "not-a-forge");

    expect(result.diff).toContain("feature.txt");
  });

  it("diffs the local branches and reads the last message", async () => {
    const { repo } = makeSession();

    const result = await review(repo, "not-a-forge");

    expect(result.diff).toContain("feature.txt");
    expect(result.prDescription).toBe(FEATURE_MESSAGE);
  });
});

describe("updating a session whose remote branch moved", () => {
  it("refuses to push over the commits it does not have", async () => {
    const { repo, origin } = makeSession();
    git(repo, "push", "-u", "origin", ODD);
    const other = join(root, "other");
    git(root, "clone", origin, other);
    identify(other);
    git(other, "checkout", ODD);
    commitFile(other, "theirs.txt", "theirs\n", "their commit");
    git(other, "push", "origin", ODD);
    const theirs = git(other, "rev-parse", "HEAD");
    const sessionDB = new FakeSessionProvider({
      initialSessions: [sessionRecord(origin) as never],
    });
    sessionDB.getSessionWorkdir = async () => repo;

    const update = updateSessionImpl(
      { sessionId: SESSION_ID, remote: "origin", noStash: true } as never,
      { sessionDB, gitService, getCurrentSession: async () => undefined }
    );

    await expect(update).rejects.toThrow("has advanced");
    expect(git(origin, "rev-parse", ODD)).toBe(theirs);
  });
});

describe("the repository fixture", () => {
  it("starts on the branch it was given", async () => {
    const dir = await makeTmpCleanGitRepo({ prefix: "mt6348-", branch: ODD });
    try {
      expect(git(dir, "branch", "--show-current")).toBe(ODD);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
