/**
 * What the mass-deletion gate judges once more than the newest commit is waiting for its push.
 *
 * A second `sessionCommit` on a clean tree pushes what an earlier call committed and could not
 * push (mt#3049). It must ask what the first call asked before that push (mt#6360). A second call
 * that makes a new commit pushes the earlier one with it, so the gate judges both (mt#6371).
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
const REMOVE_ALL = "rm -q made-up-*.txt";
const MERGE_MAIN = "merge --no-ff --no-commit origin/main";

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

async function addMadeUpFiles(repo: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) await write(repo, `made-up-${i}.txt`, String(i));
  git(repo, "add -A");
  git(repo, 'commit -m "add made-up files"');
}

/** Commits the removal of the made-up files `from` to `to` (exclusive). */
function removeMadeUpFiles(repo: string, from: number, to: number, subject: string): void {
  const names = Array.from({ length: to - from }, (_, i) => `made-up-${from + i}.txt`);
  git(repo, `rm -q ${names.join(" ")}`);
  git(repo, `commit -m "${subject}"`);
}

/** `BRANCH`, never pushed, cut from a pushed `main` that holds `fileCount` made-up files. */
async function makeBranchFromMain(fileCount: number): Promise<string> {
  const repo = await makeTmpCleanGitRepo({
    prefix: "minsky-resume-gate-",
    branch: "main",
    disableGpgSign: true,
  });
  const bare = await mkdtemp(join(tmpdir(), "minsky-resume-gate-bare-"));
  tmpDirs.push(repo, bare);
  git(bare, "init --bare");
  git(repo, `remote add origin "${bare}"`);
  await addMadeUpFiles(repo, fileCount);
  git(repo, "push origin main");
  git(repo, `checkout -b ${BRANCH}`);
  return repo;
}

/** Main removes the made-up files `from` to `to` and pushes that; the branch stays as it is. */
function cleanUpMain(repo: string, from: number, to: number): void {
  git(repo, "checkout main");
  removeMadeUpFiles(repo, from, to, "clean up main");
  git(repo, "push origin main");
  git(repo, `checkout ${BRANCH}`);
}

/** Leaves a merge waiting for its commit, whose result deletes `FILE_COUNT` files of the branch. */
async function startMassDeletingMerge(repo: string): Promise<void> {
  await addMadeUpFiles(repo, FILE_COUNT);
  git(repo, `push origin ${BRANCH}`);

  git(repo, "checkout -b other");
  git(repo, REMOVE_ALL);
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

function commit(
  repo: string,
  extra: { overrideReason?: string; all?: boolean; noFiles?: boolean } = {}
) {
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

describe("sessionCommit after a refusal: the mass-deletion gate and the next commit", () => {
  /** A pushed branch whose next commit, deleting `FILE_COUNT` files, the gate has refused. */
  async function refusedDeletion() {
    const repo = await makeRepoWithRemote();
    await addMadeUpFiles(repo, FILE_COUNT);
    git(repo, `push origin ${BRANCH}`);
    const pushedBefore = remoteHead(repo);
    git(repo, REMOVE_ALL);

    const refusal = await errorOf(commit(repo, { all: true }));
    expect(refusal).toBeInstanceOf(MassDeletionGuardError);
    return { repo, pushedBefore, refusedCommit: git(repo, "rev-parse --short HEAD") };
  }

  test("AT1a: one more small commit does not push the refused one", async () => {
    const { repo, pushedBefore, refusedCommit } = await refusedDeletion();
    await write(repo, "small.txt", "small");

    const second = await errorOf(commit(repo, { all: true }));

    expect({
      secondCallRefused: second instanceof MassDeletionGuardError,
      remoteMoved: remoteHead(repo) !== pushedBefore,
      remoteIsAtTheNewHead: remoteHead(repo) === localHead(repo),
    }).toEqual({ secondCallRefused: true, remoteMoved: false, remoteIsAtTheNewHead: false });
    expect((second as Error).message).toContain("overrideReason");
    expect((second as Error).message).toContain(refusedCommit);
  });

  test("a later commit that brings the files back is pushed: the remote loses nothing", async () => {
    const { repo } = await refusedDeletion();
    git(repo, "checkout HEAD~1 -- .");

    const result = await commit(repo, { all: true });

    expect(result.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
  });

  test("AT1b: an empty commit does not push the refused one", async () => {
    const { repo, pushedBefore, refusedCommit } = await refusedDeletion();

    const second = await errorOf(commit(repo, { noFiles: true }));

    expect({
      secondCallRefused: second instanceof MassDeletionGuardError,
      remoteMoved: remoteHead(repo) !== pushedBefore,
      remoteIsAtTheNewHead: remoteHead(repo) === localHead(repo),
    }).toEqual({ secondCallRefused: true, remoteMoved: false, remoteIsAtTheNewHead: false });
    expect((second as Error).message).toContain("overrideReason");
    expect((second as Error).message).toContain(refusedCommit);
  });
});

describe("sessionCommit: the mass-deletion gate judges the sum of the unpushed commits", () => {
  const OVER_HALF = Math.floor(DEFAULT_MASS_DELETION_THRESHOLD / 2) + 1;

  test("AT2: several commits that together stay under the threshold are pushed", async () => {
    const repo = await makeBranchFromMain(DEFAULT_MASS_DELETION_THRESHOLD);
    git(repo, `push origin ${BRANCH}`);
    removeMadeUpFiles(repo, 0, 40, "first part");
    removeMadeUpFiles(repo, 40, 80, "second part");
    await write(repo, "small.txt", "small");

    const result = await commit(repo, { all: true });

    expect(result.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
  });

  test("several commits that only together pass the threshold are refused, and named", async () => {
    const repo = await makeBranchFromMain(2 * OVER_HALF);
    git(repo, `push origin ${BRANCH}`);
    const pushedBefore = remoteHead(repo);
    removeMadeUpFiles(repo, 0, OVER_HALF, "first part");
    removeMadeUpFiles(repo, OVER_HALF, 2 * OVER_HALF, "second part");
    await write(repo, "small.txt", "small");

    const refusal = await errorOf(commit(repo, { all: true }));

    expect(refusal).toBeInstanceOf(MassDeletionGuardError);
    expect((refusal as MassDeletionGuardError).deletionCount).toBe(2 * OVER_HALF);
    expect((refusal as Error).message).toContain(`"first part" (${OVER_HALF} file(s))`);
    expect((refusal as Error).message).toContain(`"second part" (${OVER_HALF} file(s))`);
    expect(remoteHead(repo)).toBe(pushedBefore);
  });

  test("deletions that were pushed before are not counted again", async () => {
    const repo = await makeBranchFromMain(2 * OVER_HALF);
    git(repo, `push origin ${BRANCH}`);
    removeMadeUpFiles(repo, 0, OVER_HALF, "first part");
    git(repo, `push origin ${BRANCH}`);
    removeMadeUpFiles(repo, OVER_HALF, 2 * OVER_HALF, "second part");

    const result = await commit(repo);

    expect(result.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
  });
});

describe("sessionCommit: the mass-deletion gate and commits that main already holds", () => {
  test("AT3: a merge of main that brings main's large deletion is pushed", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT);
    await write(repo, "own.txt", "own work");
    git(repo, "add -A");
    git(repo, 'commit -m "own work"');
    git(repo, `push origin ${BRANCH}`);
    cleanUpMain(repo, 0, FILE_COUNT);
    git(repo, MERGE_MAIN);

    const merged = await commit(repo, { all: true });
    expect(merged.pushed).toBe(true);

    await write(repo, "next.txt", "after the update");
    const next = await commit(repo, { all: true });
    expect(next.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
  });

  test("AT3: a fast-forward to main that brings main's large deletion is pushed", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT);
    git(repo, `push origin ${BRANCH}`);
    cleanUpMain(repo, 0, FILE_COUNT);
    git(repo, "merge --ff-only origin/main");

    const result = await commit(repo);

    expect(result.resumedPush).toBe(true);
    expect(result.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(git(repo, "rev-parse origin/main"));
  });

  test("a branch far behind a cleaned-up main pushes an ordinary commit", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT);
    git(repo, `push origin ${BRANCH}`);
    cleanUpMain(repo, 0, FILE_COUNT);
    await write(repo, "own.txt", "own work");

    const result = await commit(repo, { all: true });

    expect(result.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
  });

  test("a merge of main that drops files main still has is refused, counting only those", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT + 10);
    git(repo, `push origin ${BRANCH}`);
    const pushedBefore = remoteHead(repo);
    cleanUpMain(repo, 0, 10);
    git(repo, MERGE_MAIN);
    git(repo, "rm -q -f made-up-*.txt");

    const refusal = await errorOf(commit(repo, { all: true }));

    expect(refusal).toBeInstanceOf(MassDeletionGuardError);
    expect((refusal as MassDeletionGuardError).deletionCount).toBe(FILE_COUNT);
    expect(remoteHead(repo)).toBe(pushedBefore);
  });
});

describe("sessionCommit: the mass-deletion gate without a remote branch to compare with", () => {
  /** The large deletion is refused, and so is the small commit after it. */
  async function expectBothRefused(repo: string): Promise<void> {
    git(repo, REMOVE_ALL);
    expect(await errorOf(commit(repo, { all: true }))).toBeInstanceOf(MassDeletionGuardError);
    await write(repo, "small.txt", "small");
    const second = await errorOf(commit(repo, { all: true }));
    expect(second).toBeInstanceOf(MassDeletionGuardError);
    expect((second as MassDeletionGuardError).deletionCount).toBe(FILE_COUNT);
    expect(remoteHead(repo)).toBe("");
  }

  function forgetRemoteBranches(repo: string): void {
    git(repo, "update-ref -d refs/remotes/origin/main");
    expect(git(repo, "for-each-ref refs/remotes")).toBe("");
  }

  test("a first push is compared with the commit the branch was cut from", async () => {
    await expectBothRefused(await makeBranchFromMain(FILE_COUNT));
  });

  test("a first push of ordinary work passes, also after main's large deletion was merged", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT);
    await write(repo, "own.txt", "own work");
    git(repo, "add -A");
    git(repo, 'commit -m "own work"');
    cleanUpMain(repo, 0, FILE_COUNT);
    git(repo, MERGE_MAIN);

    const result = await commit(repo, { all: true });

    expect(result.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
  });

  test("without remote-tracking refs it is compared with the local main", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT);
    forgetRemoteBranches(repo);
    await expectBothRefused(repo);
  });

  test("without remote-tracking refs and a local main every commit is judged", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT);
    forgetRemoteBranches(repo);
    git(repo, "branch -D main");
    await expectBothRefused(repo);
  });

  test("without remote-tracking refs an ordinary commit is pushed", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT);
    forgetRemoteBranches(repo);
    git(repo, "branch -D main");
    await write(repo, "own.txt", "own work");

    const result = await commit(repo, { all: true });

    expect(result.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
  });
});
