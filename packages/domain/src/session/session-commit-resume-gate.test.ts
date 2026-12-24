/**
 * A second `sessionCommit` on a clean tree pushes what an earlier call committed and could not
 * push (mt#3049). It must ask what the first call asked before that push (mt#6360).
 *
 * Real temporary repositories and the real mass-deletion gate: the gate reads git's own diff.
 */
import { describe, test, expect, afterAll, beforeAll } from "bun:test";
/* eslint-disable custom/no-real-fs-in-tests -- real git repositories are the thing under test */
import { chmod, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { execSync } from "child_process";
import { sessionCommit, MassDeletionGuardError } from "./session-commands";
import { DEFAULT_MASS_DELETION_THRESHOLD } from "../git/commit-deletion-stats";
import { DESTRUCTIVE_OVERRIDE_REASON_ENV_VAR } from "../safety/destructive-override";
import { FakeSessionProvider } from "./fake-session-provider";
import { makeTmpCleanGitRepo } from "./test-utils/git-repo-fixtures";

const SESSION_ID = "resume-gate-session";
const BRANCH = "task/made-up";
const FILE_COUNT = DEFAULT_MASS_DELETION_THRESHOLD + 5;

const tmpDirs: string[] = [];
let ambientOverride: string | undefined;

// The claim under test is about a call with no override of any kind.
beforeAll(() => {
  ambientOverride = process.env[DESTRUCTIVE_OVERRIDE_REASON_ENV_VAR];
  delete process.env[DESTRUCTIVE_OVERRIDE_REASON_ENV_VAR];
});

afterAll(async () => {
  if (ambientOverride !== undefined) {
    process.env[DESTRUCTIVE_OVERRIDE_REASON_ENV_VAR] = ambientOverride;
  }
  for (const dir of tmpDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, command: string): string {
  return execSync(`git ${command}`, { cwd, stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();
}

async function write(dir: string, name: string, content: string): Promise<void> {
  await writeFile(join(dir, name), content);
}

/** A repository on `BRANCH` with one pushed commit and a bare `origin` of its own. */
async function makeRepoWithRemote(): Promise<string> {
  const repo = await makeTmpCleanGitRepo({
    prefix: "minsky-resume-gate-",
    branch: BRANCH,
    disableGpgSign: true,
  });
  const bare = await mkdtemp(join(tmpdir(), "minsky-resume-gate-bare-"));
  tmpDirs.push(repo, bare);
  git(bare, "init --bare");
  git(repo, `remote add origin "${bare}"`);
  git(repo, `push origin ${BRANCH}`);
  return repo;
}

/** Leaves a merge waiting for its commit, whose result deletes `FILE_COUNT` files of the branch. */
async function startMassDeletingMerge(repo: string): Promise<void> {
  for (let i = 0; i < FILE_COUNT; i++) await write(repo, `made-up-${i}.txt`, String(i));
  git(repo, "add -A");
  git(repo, 'commit -m "add made-up files"');
  git(repo, `push origin ${BRANCH}`);

  git(repo, "checkout -b other");
  git(repo, "rm -q made-up-*.txt");
  git(repo, 'commit -m "remove made-up files"');
  git(repo, `checkout ${BRANCH}`);
  git(repo, "merge --no-ff --no-commit other");
}

/** Parks an uncommitted made-up file the way a workspace update does. */
async function parkUpdateStash(repo: string): Promise<void> {
  await write(repo, "parked.txt", "uncommitted work");
  git(repo, "add parked.txt");
  git(repo, 'stash push -m "minsky session update"');
}

function commit(repo: string, extra: { overrideReason?: string; all?: boolean } = {}) {
  const sessionProvider = new FakeSessionProvider({
    initialSessions: [
      {
        sessionId: SESSION_ID,
        repoName: "made-up-repo",
        repoUrl: "https://example.invalid/made-up.git",
        createdAt: new Date().toISOString(),
      },
    ],
    sessionWorkdir: repo,
  });
  return sessionCommit(
    { session: SESSION_ID, message: "chore: finish the merge", ...extra },
    sessionProvider
  );
}

async function errorOf(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
    return undefined;
  } catch (error) {
    return error;
  }
}

const remoteHead = (repo: string) =>
  git(repo, `ls-remote origin refs/heads/${BRANCH}`).slice(0, 40);
const localHead = (repo: string) => git(repo, "rev-parse HEAD");

describe("sessionCommit retry on a clean tree: the mass-deletion gate", () => {
  test("AT1: a merge the gate refused is not pushed by a second call", async () => {
    const repo = await makeRepoWithRemote();
    await startMassDeletingMerge(repo);
    const pushedBefore = remoteHead(repo);

    const first = await errorOf(commit(repo, { all: true }));
    expect(first).toBeInstanceOf(MassDeletionGuardError);
    expect(remoteHead(repo)).toBe(pushedBefore);
    expect(git(repo, "status --porcelain")).toBe("");

    const second = await errorOf(commit(repo, { all: true }));

    expect({
      secondCallRefused: second instanceof MassDeletionGuardError,
      remoteTookTheMerge: remoteHead(repo) === localHead(repo),
    }).toEqual({ secondCallRefused: true, remoteTookTheMerge: false });
    const refusal = second as MassDeletionGuardError;
    expect(refusal.message).toBe((first as MassDeletionGuardError).message);
    expect(refusal.message).toContain("overrideReason");
    expect(refusal.deletionCount).toBe(FILE_COUNT);
    // The commit is kept.
    expect(git(repo, "log -1 --format=%s")).toBe("chore: finish the merge");
  });

  test("a second call with an override reason pushes the refused merge", async () => {
    const repo = await makeRepoWithRemote();
    await startMassDeletingMerge(repo);
    await errorOf(commit(repo, { all: true }));

    const result = await commit(repo, { overrideReason: "made-up files, removed on purpose" });

    expect(result.resumedPush).toBe(true);
    expect(result.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
  });

  test("a retry names a stash an earlier update parked, and leaves it parked", async () => {
    const repo = await makeRepoWithRemote();
    await parkUpdateStash(repo);
    await startMassDeletingMerge(repo);
    await errorOf(commit(repo, { all: true }));

    const result = await commit(repo, { overrideReason: "made-up files, removed on purpose" });

    expect(result.pushed).toBe(true);
    expect(result.stashRestore).toMatchObject({
      restored: false,
      stashRef: "stash@{0}",
      parkedFiles: ["parked.txt"],
    });
    expect(result.message).toContain("git stash pop stash@{0}");
    expect(git(repo, "stash list")).toContain("minsky session update");
    expect(git(repo, "status --porcelain")).toBe("");
  });

  test("a second call with nothing left to push names the parked stash too", async () => {
    const repo = await makeRepoWithRemote();
    await parkUpdateStash(repo);

    const result = await commit(repo);

    expect(result.nothingToCommit).toBe(true);
    expect(result.stashRestore?.restored).toBe(false);
    expect(result.message).toContain("git stash pop stash@{0}");
  });

  test("AT2: after a push refused by a hook that was then repaired, the retry pushes", async () => {
    const repo = await makeRepoWithRemote();
    const hook = join(repo, ".git", "hooks", "pre-push");
    await writeFile(hook, "#!/bin/sh\nexit 1\n");
    await chmod(hook, 0o755);
    await write(repo, "made-up.txt", "content");
    git(repo, "add -A");

    const refused = await commit(repo, { all: true });
    expect(refused.pushed).toBe(false);

    await writeFile(hook, "#!/bin/sh\nexit 0\n");
    const retried = await commit(repo);

    expect(retried.resumedPush).toBe(true);
    expect(retried.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
  });
});
