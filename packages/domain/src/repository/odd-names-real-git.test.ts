/* eslint-disable custom/no-real-fs-in-tests -- real git repositories in temporary folders: only a real shell shows what it does with a name (mt#6348) */
/**
 * The GitHub backend's local git calls with a branch and folder named `fix(a)&b` (mt#6348).
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GitHubBackend } from "./github";
import { ensureBranchPushedForPr } from "./github-pr-operations";
import { execGitWithTimeout } from "../utils/git-exec";
import { RepositoryBackendType } from "./index";
import { FakeSessionProvider } from "../session/fake-session-provider";
import { normalizeRepositoryURI } from "../repository-uri";
import { findFilesToScan } from "../git/find-files-to-scan";
import { ODD, git, makeRepoWithOrigin, makeRoot } from "../git/test-utils/odd-names-repo";

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-634800000002";
const REPO_URL = "https://github.com/example/example.git";

let root: string;
let originalXdgStateHome: string | undefined;

beforeEach(() => {
  root = makeRoot();
  originalXdgStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(root, ODD);
});

afterEach(() => {
  if (originalXdgStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = originalXdgStateHome;
  rmSync(root, { recursive: true, force: true });
});

describe("GitHub backend branches", () => {
  it("creates, leaves, returns to and reports the branch", async () => {
    const repoName = normalizeRepositoryURI(REPO_URL);
    const workdir = join(root, ODD, "minsky", repoName, "sessions", SESSION_ID);
    mkdirSync(dirname(workdir), { recursive: true });
    makeRepoWithOrigin(root, workdir);
    const sessionDB = new FakeSessionProvider({
      initialSessions: [
        {
          sessionId: SESSION_ID,
          repoName,
          repoUrl: REPO_URL,
          createdAt: new Date().toISOString(),
        } as never,
      ],
    });
    const backend = new GitHubBackend(
      { type: RepositoryBackendType.GITHUB, repoUrl: REPO_URL },
      sessionDB
    );

    await backend.branch(SESSION_ID, ODD);
    expect(git(workdir, "branch", "--show-current")).toBe(ODD);

    git(workdir, "checkout", "main");
    await backend.checkout(ODD);
    expect(git(workdir, "branch", "--show-current")).toBe(ODD);

    const status = await backend.getStatus();
    expect(status.branch).toBe(ODD);
  });
});

describe("the push before a pull request", () => {
  it("pushes the branch it was given", async () => {
    const { repo, origin } = makeRepoWithOrigin(root);
    git(repo, "checkout", "-b", ODD);

    await ensureBranchPushedForPr({ workdir: repo, sourceBranch: ODD } as never, {
      execGit: execGitWithTimeout,
      assertPushAllowed: async () => {},
    });

    expect(git(origin, "rev-parse", ODD)).toBe(git(repo, "rev-parse", "HEAD"));
  });
});

describe("validating the repository", () => {
  it("asks for the address as written, running nothing in it", async () => {
    // A stand-in `curl`, so that nothing leaves the machine.
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "curl"), "#!/bin/sh\nprintf 200\n");
    chmodSync(join(bin, "curl"), 0o755);
    const mark = join(root, "PWNED");
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const backend = new GitHubBackend(
        {
          type: RepositoryBackendType.GITHUB,
          repoUrl: REPO_URL,
          github: { owner: "example", repo: `$(touch ${mark})` },
        },
        new FakeSessionProvider()
      );

      expect((await backend.validate()).valid).toBe(true);
      expect(existsSync(mark)).toBe(false);
    } finally {
      process.env.PATH = path;
    }
  });
});

describe("finding files by pattern", () => {
  it("takes the pattern as a pattern only", async () => {
    writeFileSync(join(root, "notes.txt"), "text\n");

    expect(await findFilesToScan(root, "*.txt")).toEqual(["./notes.txt"]);
    await findFilesToScan(root, "$(touch PWNED)");
    expect(existsSync(join(root, "PWNED"))).toBe(false);
  });
});
