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
import { chmod, cp, mkdir, mkdtemp, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { basename, join } from "path";
import { execFileSync, execSync } from "child_process";
import { sessionCommit } from "./session-commands";
import { MassDeletionGuardError } from "./mass-deletion-gate";
import { updateSessionImpl } from "./session-update-operations";
import { sessionPrImpl } from "./session-pr-operations";
import { createPullRequest } from "../repository/github-pr-operations";
import type { RepositoryBackend } from "../repository/index";
import { MinskyError } from "../errors/index";
import { createGitService } from "../git";
import { DEFAULT_MASS_DELETION_THRESHOLD } from "../git/commit-deletion-stats";
import { DESTRUCTIVE_OVERRIDE_REASON_ENV_VAR } from "../safety/destructive-override";
import { FakeSessionProvider } from "./fake-session-provider";
import { makeTmpCleanGitRepo } from "./test-utils/git-repo-fixtures";

const SESSION_ID = "resume-gate-session";
const BRANCH = "task/made-up";
const FILE_COUNT = DEFAULT_MASS_DELETION_THRESHOLD + 5;
/** The message of every commit that the tool under test makes. */
const COMMIT_SUBJECT = "chore: finish the merge";
const OVERRIDE_REASON = "made-up files, removed on purpose";
const PUSH_MAIN = "push origin main";
const REMOVE_ALL = "rm -q made-up-*.txt";
const STATUS_PORCELAIN = "status --porcelain";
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
async function preparePushedBranch() {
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
  return { repo, bare };
}

async function addMadeUpFiles(repo: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) await write(repo, `made-up-${i}.txt`, String(i));
  git(repo, "add -A");
  git(repo, 'commit --allow-empty -m "add made-up files"');
}

async function commitOwnWork(repo: string): Promise<void> {
  await write(repo, "own.txt", "own work");
  git(repo, "add -A");
  git(repo, 'commit -m "own work"');
}

/** Commits the removal of the made-up files `from` to `to` (exclusive). */
function removeMadeUpFiles(repo: string, from: number, to: number, subject: string): void {
  const names = Array.from({ length: to - from }, (_, i) => `made-up-${from + i}.txt`);
  git(repo, `rm -q ${names.join(" ")}`);
  git(repo, `commit -m "${subject}"`);
}

/** Register the parent before any Git operations so failed setup also gets cleaned up. */
async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "minsky-resume-gate-"));
  tmpDirs.push(root);
  return root;
}

async function prepareBranchFromMain(fileCount: number) {
  const root = await fixtureRoot();
  const repo = await makeTmpCleanGitRepo({
    // makeTmpCleanGitRepo resolves the prefix below tmpdir().
    prefix: join(basename(root), "checkout-"),
    branch: "main",
    disableGpgSign: true,
  });
  const bare = join(root, "origin.git");
  await mkdir(bare);
  git(bare, "init --bare");
  execFileSync("git", ["remote", "add", "origin", bare], { cwd: repo });
  await addMadeUpFiles(repo, fileCount);
  git(repo, PUSH_MAIN);
  git(repo, `checkout -b ${BRANCH}`);
  return { repo, bare };
}

// Build each distinct starting history once per file. Even the first test gets a copy:
// a push, hook or config change must never reach another case or the source repository.
function privateCheckouts(prepare: () => Promise<{ repo: string; bare: string }>) {
  let initial: ReturnType<typeof prepare> | undefined;
  return async () => {
    // Share this attempt, including its failure, but let a later caller prepare a new history.
    initial ??= prepare().catch((error: unknown) => {
      initial = undefined;
      throw error;
    });
    const seed = await initial;
    const root = await fixtureRoot();
    const repo = join(root, "checkout");
    const bare = join(root, "origin.git");
    await cp(seed.repo, repo, { recursive: true });
    await cp(seed.bare, bare, { recursive: true });
    execFileSync("git", ["remote", "set-url", "origin", bare], { cwd: repo });
    return repo;
  };
}

const makeRepoWithRemote = privateCheckouts(preparePushedBranch);
async function objectFileCount(repo: string, bare: string): Promise<number> {
  const options = { recursive: true, withFileTypes: true } as const;
  const local = await readdir(join(repo, ".git", "objects"), options);
  const remote = await readdir(join(bare, "objects"), options);
  return [...local, ...remote].filter((entry) => entry.isFile()).length;
}

let seedObjectFiles: number;
const copyInitialBranch = privateCheckouts(async () => {
  const seed = await prepareBranchFromMain(FILE_COUNT);
  // The seed is private to this factory. Count it before repacking so the comparison
  // uses the exact same commits and remote without building a second test repository.
  seedObjectFiles = await objectFileCount(seed.repo, seed.bare);
  // Pack once before copying. Each case still owns every object, including its remote.
  for (const dir of [seed.repo, seed.bare]) {
    git(dir, "repack -ad");
  }
  return seed;
});

/** `BRANCH`, never pushed, cut from a pushed `main` that holds `fileCount` made-up files. */
async function makeBranchFromMain(fileCount: number): Promise<string> {
  if (fileCount === FILE_COUNT) return copyInitialBranch();
  return (await prepareBranchFromMain(fileCount)).repo;
}

/** Main removes the made-up files `from` to `to` and pushes that; the branch stays as it is. */
function cleanUpMain(repo: string, from: number, to: number): void {
  git(repo, "checkout main");
  removeMadeUpFiles(repo, from, to, "clean up main");
  git(repo, PUSH_MAIN);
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

function makeSessionProvider(repo: string): FakeSessionProvider {
  return new FakeSessionProvider({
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
}

function commit(
  repo: string,
  extra: { overrideReason?: string; all?: boolean; noFiles?: boolean } = {}
) {
  return sessionCommit(
    { session: SESSION_ID, message: COMMIT_SUBJECT, ...extra },
    makeSessionProvider(repo)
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

describe("copies of the initial Git history", () => {
  test("one history per factory supplies private checkouts and private push targets", async () => {
    let builds = 0;
    let attempts = 0;
    const failure = new Error("first history preparation failed");
    const fresh = privateCheckouts(() => {
      attempts++;
      if (attempts === 1) return Promise.reject(failure);
      builds++;
      return prepareBranchFromMain(1);
    });
    const failed = await Promise.allSettled([fresh(), fresh()]);
    for (const result of failed) {
      if (result.status === "fulfilled") throw new Error("Expected the shared attempt to fail");
      expect(result.reason).toBe(failure);
    }
    expect(attempts).toBe(1);

    const requests = [fresh(), fresh()] as const;
    // Finish both copies before a failure can send the fixture to teardown.
    await Promise.allSettled(requests);
    const [first, second] = await Promise.all(requests);
    expect(builds).toBe(1);
    expect(first).not.toBe(second);
    const initial = localHead(second);
    const checkOrigin = (repo: string) => {
      const origin = join(repo, "..", "origin.git");
      expect(git(repo, "remote get-url --all origin")).toBe(origin);
      expect(git(repo, "remote get-url --push --all origin")).toBe(origin);
    };
    checkOrigin(first);
    checkOrigin(second);

    await commitOwnWork(first);
    git(first, `push origin ${BRANCH}`);
    git(first, "config user.name Changed");
    expect(remoteHead(first)).toBe(localHead(first));
    const later = await fresh();
    expect(new Set([first, second, later].map((repo) => join(repo, ".."))).size).toBe(3);
    checkOrigin(later);
    for (const repo of [second, later]) {
      expect(localHead(repo)).toBe(initial);
      expect(remoteHead(repo)).toBe("");
      expect(git(repo, "config --local user.name")).toBe("Test");
      expect(git(repo, STATUS_PORCELAIN)).toBe("");
    }
    expect(builds).toBe(1);
  });

  test("a local commit and push leave other checkouts and their origins unchanged", async () => {
    const first = await makeBranchFromMain(FILE_COUNT);
    const second = await makeBranchFromMain(FILE_COUNT);
    const initial = localHead(first);
    // Count loose objects in both private stores before the first case writes new ones.
    const stores = [first, join(first, "..", "origin.git")] as const;
    expect(await objectFileCount(first, stores[1])).toBeLessThan(seedObjectFiles);
    expect(stores.map((dir) => git(dir, "count-objects -v").split("\n")[0])).toEqual([
      "count: 0",
      "count: 0",
    ]);
    const assertFresh = (repo: string) => {
      expect(localHead(repo)).toBe(initial);
      expect(git(repo, "rev-parse refs/heads/main")).toBe(initial);
      expect(git(repo, "rev-parse origin/main")).toBe(initial);
      expect(git(repo, "ls-remote origin refs/heads/main").split("\t")[0]).toBe(initial);
      expect(git(repo, "branch --show-current")).toBe(BRANCH);
      expect(git(repo, STATUS_PORCELAIN)).toBe("");
      expect(git(repo, "show HEAD:made-up-0.txt")).toBe("0");
      expect(remoteHead(repo)).toBe("");
    };
    assertFresh(first);
    assertFresh(second);

    await commitOwnWork(first);
    git(first, `push origin ${BRANCH}`);

    expect(localHead(first)).not.toBe(initial);
    expect(remoteHead(first)).toBe(localHead(first));
    assertFresh(second);
    assertFresh(await makeBranchFromMain(FILE_COUNT));
  });
});

/** A workspace update as `session_update` runs it, with its real merge and its real push. */
async function update(repo: string): Promise<unknown> {
  return updateSessionImpl(
    {
      sessionId: SESSION_ID,
      noStash: false,
      noPush: false,
      force: false,
      skipConflictCheck: false,
      autoResolveDeleteConflicts: false,
      dryRun: false,
      skipIfAlreadyMerged: false,
    },
    {
      gitService: createGitService(),
      sessionDB: makeSessionProvider(repo),
      getCurrentSession: async () => undefined,
    }
  );
}

/** Main changes one made-up file that the branch does not touch, and pushes that. */
async function moveMain(repo: string): Promise<void> {
  git(repo, "checkout main");
  await write(repo, "on-main.txt", "from main");
  git(repo, "add -A");
  git(repo, 'commit -m "main moves"');
  git(repo, PUSH_MAIN);
  git(repo, `checkout ${BRANCH}`);
}

describe("updateSessionImpl: the mass-deletion gate before its push", () => {
  test("a workspace update does not push a commit the gate refused", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT);
    git(repo, `push origin ${BRANCH}`);
    const pushedBefore = remoteHead(repo);
    git(repo, REMOVE_ALL);
    expect(await errorOf(commit(repo, { all: true }))).toBeInstanceOf(MassDeletionGuardError);
    await moveMain(repo);

    const refusal = await errorOf(update(repo));

    expect({
      refused: refusal instanceof MassDeletionGuardError,
      remoteMoved: remoteHead(repo) !== pushedBefore,
    }).toEqual({ refused: true, remoteMoved: false });
    // The update has no override of its own, so the message names the call that has one.
    expect((refusal as Error).message).toContain("session_commit with overrideReason");

    const accepted = await commit(repo, { overrideReason: OVERRIDE_REASON });
    expect(accepted.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
  });

  test("an ordinary update after a large cleanup on main is pushed", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT);
    await commitOwnWork(repo);
    git(repo, `push origin ${BRANCH}`);
    cleanUpMain(repo, 0, FILE_COUNT);

    await update(repo);

    expect(git(repo, "ls-files")).not.toContain("made-up-");
    expect(remoteHead(repo)).toBe(localHead(repo));
  });
});

const REACHED_GITHUB = "made-up: this is where GitHub would be asked";

/**
 * A pull-request create with its real update, merge and pushes. It ends with `REACHED_GITHUB` where
 * the pull request would be opened, which is after the last push.
 */
async function createPr(repo: string): Promise<unknown> {
  const sessionDB = makeSessionProvider(repo);
  const github = {
    owner: "made-up",
    repo: "made-up-repo",
    getToken: async (): Promise<string> => {
      throw new MinskyError(REACHED_GITHUB);
    },
  };
  return sessionPrImpl(
    {
      sessionId: SESSION_ID,
      title: "fix: made-up change",
      body: "Made up",
      debug: false,
      noStatusUpdate: true,
      skipConflictCheck: false,
      autoResolveDeleteConflicts: false,
      draft: false,
    },
    {
      sessionDB,
      gitService: createGitService(),
      createRepositoryBackend: async () =>
        ({
          pr: {
            create: (options: { sourceBranch: string; session?: string }) =>
              createPullRequest(
                github,
                "fix: made-up change",
                "Made up",
                options.sourceBranch,
                "main",
                repo,
                options.session,
                false,
                async () => sessionDB
              ),
          },
        }) as unknown as RepositoryBackend,
    },
    { interface: "mcp", workingDirectory: repo }
  );
}

describe("a commit the mass-deletion gate refused reaches the remote on no path", () => {
  /** A pushed branch whose next commit, with `subject`, deletes `FILE_COUNT` files unpushed. */
  async function makeRefusedDeletion(subject = COMMIT_SUBJECT) {
    const repo = await makeBranchFromMain(FILE_COUNT);
    git(repo, `push origin ${BRANCH}`);
    const pushedBefore = remoteHead(repo);
    git(repo, REMOVE_ALL);
    git(repo, `commit -m "${subject}"`);
    return { repo, remoteMoved: () => remoteHead(repo) !== pushedBefore };
  }

  const paths = {
    commit: (repo: string) => commit(repo),
    update,
    create: createPr,
  };

  for (const mainMoves of [false, true]) {
    for (const name of ["commit", "update", "create"] as const) {
      test(`${name}, twice, ${mainMoves ? "after main moved" : "with main unmoved"}`, async () => {
        const { repo, remoteMoved } = await makeRefusedDeletion();
        if (mainMoves) await moveMain(repo);

        const outcomes: Array<{ refused: boolean; moved: boolean }> = [];
        for (let call = 1; call <= 2; call++) {
          const error = await errorOf(paths[name](repo));
          outcomes.push({ refused: error instanceof MassDeletionGuardError, moved: remoteMoved() });
        }

        // Updating the expectation (mt#6396): an update that has nothing to merge now pushes what
        // the branch holds, so the gate judges it and refuses every call. Old value for `update`:
        // [mainMoves, false] (silent success, nothing pushed); new value: [true, true].
        const refused = { refused: true, moved: false };
        expect(outcomes).toEqual([refused, refused]);
      });
    }
  }

  for (const subject of ["drop files already merged upstream", "drop files already in base"]) {
    test(`create refuses although the commit is called "${subject}"`, async () => {
      const { repo, remoteMoved } = await makeRefusedDeletion(subject);
      await moveMain(repo);

      const error = await errorOf(createPr(repo));

      expect({ refused: error instanceof MassDeletionGuardError, moved: remoteMoved() }).toEqual({
        refused: true,
        moved: false,
      });
      expect((error as Error).message).toContain(subject);
      // It comes from the update, so nothing went on to the push that create makes itself.
      expect((error as Error).message).toStartWith("session_update:");
    });
  }

  test("create goes on once the commit was pushed with an override reason", async () => {
    const { repo } = await makeRefusedDeletion();
    expect(await errorOf(createPr(repo))).toBeInstanceOf(MassDeletionGuardError);
    await commit(repo, { overrideReason: OVERRIDE_REASON });

    expect(((await errorOf(createPr(repo))) as Error).message).toContain(REACHED_GITHUB);
  });

  test("create pushes ordinary work, also after a large cleanup on main", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT);
    await commitOwnWork(repo);
    cleanUpMain(repo, 0, FILE_COUNT);

    expect(((await errorOf(createPr(repo))) as Error).message).toContain(REACHED_GITHUB);
    expect(remoteHead(repo)).toBe(localHead(repo));
  });
});

describe("sessionCommit retry on a clean tree: the mass-deletion gate", () => {
  test("AT1: a merge the gate refused is not pushed by a second call", async () => {
    const repo = await makeRepoWithRemote();
    await startMassDeletingMerge(repo);
    const pushedBefore = remoteHead(repo);

    const first = await errorOf(commit(repo, { all: true }));
    expect(first).toBeInstanceOf(MassDeletionGuardError);
    expect(remoteHead(repo)).toBe(pushedBefore);
    expect(git(repo, STATUS_PORCELAIN)).toBe("");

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
    expect(git(repo, "log -1 --format=%s")).toBe(COMMIT_SUBJECT);
  });

  test("a second call with an override reason pushes the refused merge", async () => {
    const repo = await makeRepoWithRemote();
    await startMassDeletingMerge(repo);
    await errorOf(commit(repo, { all: true }));

    const result = await commit(repo, { overrideReason: OVERRIDE_REASON });

    expect(result.resumedPush).toBe(true);
    expect(result.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
  });

  test("a retry names a stash an earlier update parked, and leaves it parked", async () => {
    const repo = await makeRepoWithRemote();
    await parkUpdateStash(repo);
    await startMassDeletingMerge(repo);
    await errorOf(commit(repo, { all: true }));

    const result = await commit(repo, { overrideReason: OVERRIDE_REASON });

    expect(result.pushed).toBe(true);
    expect(result.stashRestore).toMatchObject({
      restored: false,
      stashRef: "stash@{0}",
      parkedFiles: ["parked.txt"],
    });
    expect(result.message).toContain("git stash pop stash@{0}");
    expect(git(repo, "stash list")).toContain("minsky session update");
    expect(git(repo, STATUS_PORCELAIN)).toBe("");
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

  test("files that only unpushed commits ever held are not counted: the push takes them from nobody", async () => {
    const repo = await makeBranchFromMain(0);
    git(repo, `push origin ${BRANCH}`);
    await addMadeUpFiles(repo, FILE_COUNT);
    removeMadeUpFiles(repo, 0, FILE_COUNT, "remove them again");

    const result = await commit(repo);

    expect(result.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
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
    await commitOwnWork(repo);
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

describe("sessionCommit: the mass-deletion gate and files main moved or added since the last push", () => {
  const MOVE_ALL = "mv made-up kept-by-main";
  const REMOVE_MOVED = "rm -q -r -f kept-by-main";

  /**
   * A pushed branch, and a main that since then moved a folder of `FILE_COUNT` files or added one.
   * Either way main holds them in `kept-by-main`, and the branch has not merged that yet.
   */
  async function prepareMainWithFolder(how: "moved" | "added") {
    const { repo, bare } = await prepareBranchFromMain(0);
    git(repo, "checkout main");
    const addFolder = async (folder: string) => {
      await mkdir(join(repo, folder));
      for (let i = 0; i < FILE_COUNT; i++) await write(repo, `${folder}/${i}.txt`, `content ${i}`);
      git(repo, "add -A");
      git(repo, `commit -m "add ${folder}"`);
    };
    if (how === "moved") await addFolder("made-up");
    git(repo, PUSH_MAIN);
    git(repo, `checkout ${BRANCH}`);
    git(repo, "merge --ff-only main");
    await commitOwnWork(repo);
    git(repo, `push origin ${BRANCH}`);

    git(repo, "checkout main");
    if (how === "moved") {
      git(repo, MOVE_ALL);
      git(repo, 'commit -m "move the folder"');
    } else {
      await addFolder("kept-by-main");
    }
    git(repo, PUSH_MAIN);
    git(repo, `checkout ${BRANCH}`);
    return { repo, bare };
  }

  const mainHoldsNewFolder = {
    moved: privateCheckouts(() => prepareMainWithFolder("moved")),
    added: privateCheckouts(() => prepareMainWithFolder("added")),
  };

  async function expectRefused(repo: string, namedSubject: string): Promise<void> {
    const pushedBefore = remoteHead(repo);
    const refusal = await errorOf(commit(repo, { all: true }));
    expect({
      refused: refusal instanceof MassDeletionGuardError,
      remoteMoved: remoteHead(repo) !== pushedBefore,
    }).toEqual({ refused: true, remoteMoved: false });
    expect((refusal as MassDeletionGuardError).deletionCount).toBe(FILE_COUNT);
    expect((refusal as Error).message).toContain(`"${namedSubject}" (${FILE_COUNT} file(s))`);
  }

  for (const how of ["moved", "added"] as const) {
    test(`files main ${how}: a merge of main that drops them is refused`, async () => {
      const repo = await mainHoldsNewFolder[how]();
      git(repo, MERGE_MAIN);
      git(repo, REMOVE_MOVED);
      // Without a change of its own the merge would leave a clean tree, and nothing to commit.
      await write(repo, "small.txt", "small");
      await expectRefused(repo, COMMIT_SUBJECT);
    });

    test(`files main ${how}: an unpushed merge and then their deletion is refused`, async () => {
      const repo = await mainHoldsNewFolder[how]();
      git(repo, 'merge --no-ff -m "update from main" origin/main');
      git(repo, REMOVE_MOVED);
      git(repo, 'commit -m "drop the folder"');
      await write(repo, "small.txt", "small");
      await expectRefused(repo, "drop the folder");
    });

    test(`files main ${how}: a merge of main that keeps them is pushed`, async () => {
      const repo = await mainHoldsNewFolder[how]();
      git(repo, MERGE_MAIN);

      const result = await commit(repo, { all: true });

      expect(result.pushed).toBe(true);
      expect(remoteHead(repo)).toBe(localHead(repo));
    });
  }

  test("files main added are not taken for the new place of similar files the branch deletes", async () => {
    const repo = await mainHoldsNewFolder.added();
    await mkdir(join(repo, "branch-only"));
    for (let i = 0; i < FILE_COUNT; i++) {
      await write(repo, `branch-only/${i}.txt`, `content ${i}`);
    }
    git(repo, "add -A");
    git(repo, 'commit -m "files only the branch has"');
    git(repo, `push origin ${BRANCH}`);
    git(repo, 'merge --no-ff -m "update from main" origin/main');
    git(repo, "rm -q -r branch-only");

    await expectRefused(repo, COMMIT_SUBJECT);
  });

  test("a large deletion that was already pushed is not counted again after a merge of main", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT);
    removeMadeUpFiles(repo, 0, FILE_COUNT, "approved and pushed");
    git(repo, `push origin ${BRANCH}`);
    git(repo, "checkout main");
    await write(repo, "main-moves-on.txt", "main");
    git(repo, "add -A");
    git(repo, 'commit -m "main moves on"');
    git(repo, PUSH_MAIN);
    git(repo, `checkout ${BRANCH}`);
    git(repo, MERGE_MAIN);

    const result = await commit(repo, { all: true });

    expect(result.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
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
    await commitOwnWork(repo);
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

  test("without remote-tracking refs and a local main the newest commit is judged", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT);
    forgetRemoteBranches(repo);
    git(repo, "branch -D main");
    git(repo, REMOVE_ALL);

    expect(await errorOf(commit(repo, { all: true }))).toBeInstanceOf(MassDeletionGuardError);
    expect(remoteHead(repo)).toBe("");
  });

  // Before, every commit of the history was judged here, which refused this one.
  test("without both, an ordinary commit is pushed although the history deleted many files", async () => {
    const repo = await makeBranchFromMain(FILE_COUNT);
    removeMadeUpFiles(repo, 0, FILE_COUNT, "clean up long ago");
    forgetRemoteBranches(repo);
    git(repo, "branch -D main");
    await write(repo, "own.txt", "own work");

    const result = await commit(repo, { all: true });

    expect(result.pushed).toBe(true);
    expect(remoteHead(repo)).toBe(localHead(repo));
  });
});
