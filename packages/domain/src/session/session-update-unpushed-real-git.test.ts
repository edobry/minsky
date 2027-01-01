/* eslint-disable custom/no-real-fs-in-tests -- real git repositories in temporary folders: only a real remote shows whether a push arrived */
/**
 * What `session_update` says and does about a branch that is ahead of its remote (mt#6396).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { GitService } from "../git";
import { makeRoot } from "../git/test-utils/odd-names-repo";
import { FakeSessionProvider } from "./fake-session-provider";
import { updateSessionImpl } from "./session-update-operations";
import { describeUnpushed, mayPublish, readBranchState } from "./session-update-unpushed";
import { SessionStatus } from "./types";

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-639600000001";
const BRANCH = "task/mt-6396";
const TIMEOUT = 30_000;
const DRY_RUN_CONFLICT = "Dry run detected conflicts";
const gitService = new GitService();

const inheritedGit: Record<string, string> = {};
let initial: string | undefined;
let root: string;
let repo: string;
let origin: string;

beforeAll(() => {
  // Parent hooks can redirect the index, and host config can rewrite a local push URL.
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith("GIT_") || value === undefined) continue;
    inheritedGit[name] = value;
    delete process.env[name];
  }
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});

afterAll(() => {
  try {
    if (initial) rmSync(initial, { recursive: true, force: true });
  } finally {
    delete process.env.GIT_CONFIG_GLOBAL;
    delete process.env.GIT_CONFIG_NOSYSTEM;
    Object.assign(process.env, inheritedGit);
  }
});

// The test preload supplies the process startup environment when env is omitted.
// Pass the same isolated settings to every fixture command, including the first clone.
function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      TMPDIR: process.env.TMPDIR,
      LANG: "C",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_TERMINAL_PROMPT: "0",
    },
    timeout: TIMEOUT,
  });
  if (!result.success) throw new Error(`git ${args[0]}: ${String(result.stderr)}`);
  return String(result.stdout).trim();
}

function identify(checkout: string): void {
  git(checkout, "config", "user.email", "test@example.com");
  git(checkout, "config", "user.name", "Test");
  git(checkout, "config", "commit.gpgsign", "false");
}

function commitFile(checkout: string, file: string, content: string, message: string): void {
  writeFileSync(join(checkout, file), content);
  git(checkout, "add", "-A");
  git(checkout, "commit", "-m", message);
}

/** A published topic with a local, unpushed merge of the other checkout's main. */
function createHistory(dir: string) {
  const { checkout, remote, other } = pathsIn(dir);
  git(dir, "init", "--bare", "-b", "main", remote);
  git(dir, "clone", remote, checkout);
  identify(checkout);
  git(checkout, "checkout", "-B", "main");
  commitFile(checkout, "tracked.txt", "committed\n", "initial");
  git(checkout, "push", "-u", "origin", "main");
  git(checkout, "checkout", "-b", BRANCH);
  commitFile(checkout, "feature.txt", "feature\n", "add the feature");
  git(checkout, "push", "origin", BRANCH);
  git(dir, "clone", "--no-hardlinks", remote, other);
  identify(other);
  commitFile(other, "main.txt", "main\n", "change main");
  git(other, "push", "origin", "main");
  git(checkout, "fetch", "origin");
  git(checkout, "merge", "--no-edit", "origin/main");
}

function pathsIn(dir: string) {
  return {
    checkout: join(dir, "repo"),
    remote: join(dir, "origin.git"),
    other: join(dir, "other"),
  };
}

// Both clones store absolute origin paths. Neither may fetch from or publish to the seed.
function prepareHistory(dir: string) {
  if (!initial) {
    const seed = makeRoot();
    try {
      createHistory(seed);
      initial = seed;
    } catch (error) {
      rmSync(seed, { recursive: true, force: true });
      throw error;
    }
  }
  return copyHistory(initial, dir);
}

function copyHistory(source: string, dir: string) {
  cpSync(source, dir, { recursive: true });
  const history = pathsIn(dir);
  for (const clone of [history.checkout, history.other]) {
    git(clone, "remote", "set-url", "origin", history.remote);
    // Every case can publish first. Require exactly one effective destination in each direction.
    if (
      git(clone, "remote", "get-url", "--all", "origin") !== history.remote ||
      git(clone, "remote", "get-url", "--push", "--all", "origin") !== history.remote
    ) {
      throw new Error("unexpected fixture origin");
    }
  }
  return history;
}

beforeEach(() => {
  root = makeRoot();
  ({ checkout: repo, remote: origin } = prepareHistory(root));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// A push adds objects. It cannot show whether the old files still share a writable inode.
function expectPrivateTree(dir: string, db: string) {
  expect(lstatSync(db).isDirectory()).toBe(true);
  expect(existsSync(join(db, "commondir"))).toBe(false);
  expect(existsSync(join(db, "objects", "info", "alternates"))).toBe(false);
  const shared = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((file) => {
    const entry = lstatSync(join(dir, file));
    return !entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1);
  });
  expect(shared).toEqual([]);
}

function expectStartingHistory({ checkout, remote, other }: ReturnType<typeof pathsIn>) {
  for (const clone of [checkout, other]) {
    expectPrivateTree(clone, join(clone, ".git"));
    expect(git(clone, "remote", "get-url", "--all", "origin")).toBe(remote);
    expect(git(clone, "remote", "get-url", "--push", "--all", "origin")).toBe(remote);
    expect(git(clone, "status", "--porcelain")).toBe("");
    expect(git(clone, "config", "--local", "user.name")).toBe("Test");
  }
  expectPrivateTree(remote, remote);
  expect(existsSync(join(remote, "hooks", "pre-receive"))).toBe(false);
  const tips = git(remote, "rev-parse", BRANCH, "main");
  expect(git(checkout, "branch", "--show-current")).toBe(BRANCH);
  expect(git(checkout, "rev-parse", "HEAD^@")).toBe(tips);
  expect(git(checkout, "rev-parse", `origin/${BRANCH}`, "origin/main")).toBe(tips);
  expect(git(checkout, "rev-parse", "main")).toBe(git(checkout, "rev-parse", "HEAD^1^"));
  expect(git(other, "branch", "--show-current")).toBe("main");
  expect(git(other, "rev-parse", "HEAD")).toBe(git(remote, "rev-parse", "main"));
}

describe("independent starting histories", () => {
  it("rejects a copied push destination before handing a fixture to any case", () => {
    // set-url changes the fetch URL, but a separate push URL can still point at the source.
    const source = mkdtempSync(join(root, "source-"));
    const { other, remote } = prepareHistory(source);
    git(other, "config", "remote.origin.pushurl", remote);
    const destination = mkdtempSync(join(root, "copy-"));
    expect(() => copyHistory(source, destination)).toThrow("unexpected fixture origin");
  });

  it("keeps both checkouts and the remote private across earlier and later cases", () => {
    const another = () => prepareHistory(mkdtempSync(join(root, "peer-")));
    const peer = another();
    const other = join(root, "other");
    expectStartingHistory({ checkout: repo, remote: origin, other });
    const peerTips = git(peer.remote, "rev-parse", BRANCH, "main");

    git(repo, "config", "user.name", "Changed");
    commitFile(repo, "private.txt", "one case\n", "advance the topic");
    git(repo, "push", "origin", BRANCH);
    expect(git(origin, "rev-parse", BRANCH)).toBe(git(repo, "rev-parse", "HEAD"));

    const refuse = join(origin, "hooks", "pre-receive");
    writeFileSync(refuse, "#!/bin/sh\necho private-refusal >&2\nexit 1\n");
    chmodSync(refuse, 0o755);
    commitFile(other, "trunk.txt", "one case\n", "advance main");
    expect(() => git(other, "push", "origin", "main")).toThrow("private-refusal");
    expect(git(origin, "rev-parse", "main")).toBe(git(other, "rev-parse", "HEAD^"));

    expect(git(peer.remote, "rev-parse", BRANCH, "main")).toBe(peerTips);
    expectStartingHistory(peer);
    expectStartingHistory(another());
    if (!initial) throw new Error("missing initial history");
    expectStartingHistory(pathsIn(initial));
  });
});

function update(extra: Record<string, unknown> = {}, service = gitService) {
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
    { sessionDB, gitService: service, getCurrentSession: async () => undefined }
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

describe("a separate publication remote", () => {
  const remote = "mirror";
  const mirrorRef = `refs/remotes/${remote}/${BRANCH}`;
  // Refuse any push from the update, including if a guard is accidentally removed.
  class RefusePush extends GitService {
    override async push(): Promise<never> {
      throw new Error("Unexpected publication attempt");
    }
  }
  const checkedUpdate = (params: Record<string, unknown> = {}) =>
    update({ remote, ...params }, new RefusePush());

  function addMirror(source: string): string {
    const mirror = join(root, "mirror.git");
    git(root, "clone", "--bare", source, mirror);
    git(repo, "remote", "add", remote, mirror);
    return mirror;
  }

  function advanceOrigin(): void {
    const other = join(root, "other");
    commitFile(other, "next.txt", "next", "advance origin");
    git(origin, "fetch", other, "main:main");
  }

  for (const force of [false, true]) {
    const source = force ? "local main" : "origin/main";
    it(`previews and integrates ${source} despite a shadowing tag and different mirror`, async () => {
      const mirror = addMirror(origin);
      const mirrorBefore = git(mirror, "rev-parse", BRANCH);
      // Only the selected publication remote can redirect this push.
      git(repo, "config", "remote.origin.push", `refs/heads/${BRANCH}:refs/heads/other`);
      git(repo, "checkout", "main");
      commitFile(repo, "local.txt", "local", "advance local main");
      git(repo, "checkout", BRANCH);
      advanceOrigin();
      const before = localHead();
      const expected = git(force ? repo : origin, "rev-parse", "main");
      expect(git(mirror, "rev-parse", "main")).not.toBe(expected);
      // An abbreviated merge source resolves to this tag instead of the selected branch.
      git(repo, "tag", force ? "main" : "origin/main", before);

      const preview = await checkedUpdate({ force, dryRun: true });
      expect(localHead()).toBe(before);
      const result = await checkedUpdate({ force, noPush: true });

      expect(preview.remoteState?.pushed).toBe(false);
      expect(result.remoteState?.pushed).toBe(false);
      expect(git(repo, "rev-parse", "HEAD^2")).toBe(expected);
      expect(git(mirror, "rev-parse", BRANCH)).toBe(mirrorBefore);
    });

    it(`predicts a conflict on ${source} even when a same-name tag is clean`, async () => {
      addMirror(origin);
      const file = "tracked.txt";
      const other = join(root, "other");
      commitFile(other, file, "base\n", "change the selected base");
      if (force) git(repo, "fetch", other, "main:main");
      else git(origin, "fetch", other, "main:main");
      commitFile(repo, file, "topic\n", "change the same file");
      const before = localHead();
      git(repo, "tag", force ? "main" : "origin/main", before);

      await expect(checkedUpdate({ force, dryRun: true })).rejects.toThrow(DRY_RUN_CONFLICT);

      expect(localHead()).toBe(before);
    });
  }

  it("allows preview and merge without publication despite split URLs and a push mapping", async () => {
    const mirror = addMirror(origin);
    const before = localHead();
    const published = remoteHead();
    git(repo, "config", "remote.origin.pushurl", mirror);
    git(repo, "config", "remote.origin.push", `refs/heads/${BRANCH}:refs/heads/other`);
    advanceOrigin();
    const service = new RefusePush();

    await update({ dryRun: true }, service);
    expect(localHead()).toBe(before);
    await update({ noPush: true }, service);

    expect(git(repo, "rev-parse", "HEAD^2")).toBe(git(origin, "rev-parse", "main"));
    expect(remoteHead()).toBe(published);
    expect(git(mirror, "branch", "--list", "other")).toBe("");
  });

  it("reports a stale mirror tip even when its tracking ref equals HEAD", async () => {
    const mirror = addMirror(origin);
    git(repo, "config", "remote.mirror.fetch", "+refs/heads/main:refs/remotes/mirror/main");
    git(repo, "update-ref", mirrorRef, localHead());
    expect(git(mirror, "rev-parse", BRANCH)).not.toBe(localHead());

    const result = await checkedUpdate();

    expect(result.remoteState).toMatchObject({ pushed: false });
    expect(result.remoteState?.message).toContain("could not be read");
    expect(result.remoteState?.aheadCount).toBeUndefined();
  });

  for (const multiple of [false, true]) {
    const configuration = multiple ? "multiple push URLs" : "a separate push URL";
    it(`refuses ${configuration} before merging`, async () => {
      const mirror = addMirror(origin);
      const key = "remote.mirror.pushurl";
      if (multiple) git(repo, "config", "--add", key, mirror);
      git(repo, "config", "--add", key, origin);
      const before = localHead();
      advanceOrigin();

      await expect(checkedUpdate()).rejects.toThrow("one matching fetch and push URL");

      expect(localHead()).toBe(before);
    });
  }

  it("refuses a configured push that redirects the checked branch before merging", async () => {
    const mirror = addMirror(origin);
    const before = localHead();
    const mapping = `refs/heads/${BRANCH}:refs/heads/other`;
    git(repo, "config", "remote.mirror.push", mapping);
    advanceOrigin();
    // Reproduce the unqualified source-only refspec used by pushImpl without publishing.
    const plan = git(repo, "push", "--dry-run", "--porcelain", remote, BRANCH);
    expect(plan.split("\n").some((line) => line.split("\t")[1] === mapping)).toBe(true);

    for (const force of [false, true]) {
      await expect(checkedUpdate({ force })).rejects.toThrow("custom push mapping");
    }

    expect(localHead()).toBe(before);
    expect(git(repo, "for-each-ref", "--format=%(refname)", mirrorRef)).toBe("");
    expect(git(mirror, "branch", "--list", "other")).toBe("");
  });

  it("refuses an origin fetch that leaves the integration base stale", async () => {
    addMirror(origin);
    advanceOrigin();
    const topicOnly = `+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`;
    git(repo, "config", "remote.origin.fetch", topicOnly);
    const before = localHead();
    expect(git(origin, "rev-parse", "main")).not.toBe(git(repo, "rev-parse", "origin/main"));

    for (const dryRun of [true, false]) {
      await expect(checkedUpdate({ dryRun, noPush: true })).rejects.toThrow("origin/main");
      expect(localHead()).toBe(before);
    }
  });

  function addFiles(workdir: string): void {
    const blob = git(workdir, "rev-parse", "HEAD:tracked.txt");
    const files = Array.from({ length: 101 }, (_, i) => `file-${i}.txt`);
    const entries = files.flatMap((name) => ["--cacheinfo", "100644", blob, name]);
    git(workdir, "update-index", "--add", ...entries);
    git(workdir, "commit", "-m", "add files");
  }

  const deletionRefusal = "deletes 101 tracked file(s)";

  for (const force of [false, true]) {
    const source = force ? "refs/heads/release" : "refs/remotes/origin/release";
    it(`protects files introduced only on ${source} and dropped from the merge`, async () => {
      const mirror = addMirror(origin);
      const before = git(mirror, "rev-parse", BRANCH);
      const other = join(root, "other");
      addFiles(other);
      git(force ? repo : origin, "fetch", other, "main:release");
      if (!force) git(repo, "fetch", "origin");
      git(repo, "merge", "--no-edit", "-s", "ours", source);

      await expect(checkedUpdate({ branch: "release", force })).rejects.toThrow(deletionRefusal);

      expect(git(mirror, "rev-parse", BRANCH)).toBe(before);
    });
  }

  it("protects files from an independently rooted release merged into the topic", async () => {
    const mirror = addMirror(origin);
    const before = git(mirror, "rev-parse", BRANCH);
    const other = join(root, "other");
    git(other, "checkout", "--orphan", "release");
    git(other, "commit", "-m", "start an independent release");
    addFiles(other);
    git(origin, "fetch", other, "release:release");
    git(repo, "fetch", "origin");
    git(repo, "merge", "--allow-unrelated-histories", "--no-edit", "-s", "ours", "origin/release");

    await expect(checkedUpdate({ branch: "release" })).rejects.toThrow(deletionRefusal);

    expect(git(mirror, "rev-parse", BRANCH)).toBe(before);
  });

  it("protects files from origin/main that a merge dropped before publishing to a mirror", async () => {
    const mirror = addMirror(origin);
    const before = git(mirror, "rev-parse", BRANCH);
    const other = join(root, "other");
    addFiles(other);
    git(origin, "fetch", other, "main:main");
    git(repo, "fetch", "origin");
    git(repo, "merge", "--no-edit", "-s", "ours", "origin/main");

    await expect(checkedUpdate()).rejects.toThrow(deletionRefusal);

    expect(git(mirror, "rev-parse", BRANCH)).toBe(before);
  });

  function publishFilesAndAdvanceTopic(): string {
    const other = join(root, "other");
    addFiles(other);
    git(origin, "fetch", other, "main:main");
    git(repo, "fetch", "origin");
    git(repo, "merge", "--no-edit", "origin/main");
    git(origin, "fetch", repo, `${BRANCH}:${BRANCH}`);
    git(other, "add", "-u");
    git(other, "commit", "-m", "remove the files from main");
    commitFile(repo, "topic.txt", "independent", "advance topic");
    return other;
  }

  it("protects origin when a forced update imports deletions from unpublished local main", async () => {
    const other = publishFilesAndAdvanceTopic();
    const before = remoteHead();
    git(repo, "fetch", other, "main:main");

    await expect(checkedUpdate({ remote: "origin", force: true })).rejects.toThrow(deletionRefusal);

    expect(remoteHead()).toBe(before);
  });

  it("allows an ordinary update to bring origin's own removals back to origin", async () => {
    const other = publishFilesAndAdvanceTopic();
    const before = remoteHead();
    git(origin, "fetch", other, "main:main");

    // The injected push stops the update after both checks allow publication.
    await expect(checkedUpdate({ remote: "origin" })).rejects.toThrow(
      "Unexpected publication attempt"
    );

    expect(remoteHead()).toBe(before);
  });

  it("protects the mirror when origin removed the files after the mirror forked", async () => {
    const other = join(root, "other");
    addFiles(other);
    git(origin, "fetch", other, "main:main");
    git(repo, "fetch", "origin");
    git(repo, "merge", "--no-edit", "origin/main");
    const before = localHead();
    const mirror = addMirror(repo);
    git(other, "add", "-u");
    git(other, "commit", "-m", "remove the files from main");
    git(origin, "fetch", other, "main:main");
    commitFile(repo, "topic.txt", "independent", "advance topic");

    await expect(checkedUpdate()).rejects.toThrow(deletionRefusal);

    expect(git(mirror, "rev-parse", BRANCH)).toBe(before);
  });

  it("checks all 101 mirror deletions even when origin already contains HEAD", async () => {
    addFiles(repo);
    const before = localHead();
    const mirror = addMirror(repo);
    git(repo, "add", "-u");
    git(repo, "commit", "-m", "delete files on topic");
    git(origin, "fetch", repo, `${BRANCH}:${BRANCH}`);
    git(repo, "fetch", "origin");
    expect(remoteHead()).toBe(localHead());

    await expect(checkedUpdate()).rejects.toThrow(deletionRefusal);

    expect(git(mirror, "rev-parse", BRANCH)).toBe(before);
  });
});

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
      DRY_RUN_CONFLICT
    );
  });

  for (const keepTag of [false, true]) {
    for (const remote of ["origin", "mirror"]) {
      it(`refuses a stale deleted base for both preview and update via ${remote} (tag retained: ${keepTag})`, async () => {
        const branch = "retired";
        git(origin, "branch", branch, "main");
        git(repo, "config", "fetch.prune", "false");
        git(repo, "fetch", "origin");
        if (remote !== "origin") git(repo, "remote", "add", remote, origin);
        git(origin, "branch", "-D", branch);
        if (keepTag) git(origin, "tag", branch, "main");
        const before = localHead();
        const options = { branch, remote, noPush: true };
        const refusal = "couldn't find remote ref refs/heads/retired";

        await expect(update({ ...options, dryRun: true })).rejects.toThrow(refusal);
        await expect(update(options)).rejects.toThrow(refusal);

        expect(localHead()).toBe(before);
        expect(git(repo, "rev-parse", "origin/retired")).toBe(git(origin, "rev-parse", "main"));
      });
    }
  }

  it("checks the fresh origin base used by a smart update even with a separate push remote", async () => {
    const mirror = join(root, "mirror.git");
    git(root, "clone", "--bare", origin, mirror);
    git(repo, "remote", "add", "mirror", mirror);
    advanceMain();
    commitFile(repo, file, "local\n", "change locally");
    const before = localHead();
    const options = { noPush: true, remote: "mirror" };

    await expect(update({ ...options, dryRun: true })).rejects.toThrow(DRY_RUN_CONFLICT);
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
  for (const change of ["deleted", "advanced"]) {
    it(`refuses a destination ${change} after the checks and before Git starts pushing`, async () => {
      const before = remoteHead();
      const intermediate = localHead();
      git(origin, "fetch", repo, BRANCH);
      commitFile(repo, "final.txt", "final", "advance beyond the intermediate tip");
      const destination = `refs/heads/${BRANCH}`;
      class RacingPush extends GitService {
        override async push(...args: Parameters<GitService["push"]>) {
          // The intermediate commit is an ancestor of the outgoing commit. A normal
          // fast-forward check alone would accept both this advance and recreation.
          if (change === "deleted") git(origin, "update-ref", "-d", destination, before);
          else git(origin, "update-ref", destination, intermediate, before);
          return super.push(...args);
        }
      }

      await expect(update({}, new RacingPush())).rejects.toThrow("Failed to push");

      if (change === "deleted") expect(onRemote()).toBe(false);
      else expect(remoteHead()).toBe(intermediate);
    });
  }

  it("still refuses a non-fast-forward with a matching destination and a forced merge", async () => {
    const other = join(root, "other");
    git(other, "checkout", BRANCH);
    commitFile(other, "peer.txt", "other", "advance the remote branch independently");
    git(other, "push", "origin", BRANCH);
    const before = remoteHead();

    await expect(update({ force: true })).rejects.toThrow("Failed to push");

    expect(remoteHead()).toBe(before);
  });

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
