/**
 * What `sessionCommit` does when main moves between the freshness hook and the push (mt#6363).
 *
 * Real temporary repositories with a bare `origin`: the check reads git's own diffs. The hook's part
 * is played by `hookAllows`, which writes the marker with the function the hook itself uses.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
/* eslint-disable custom/no-real-fs-in-tests -- real git repositories are the thing under test */
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { basename, dirname, join, relative } from "path";
import { execFileSync, execSync } from "child_process";
import { FreshnessCasError, sessionCommit } from "./session-commands";
import { FRESHNESS_MARKER_FILENAME, writeFreshnessMarker } from "./freshness-marker";
import { FakeSessionProvider } from "./fake-session-provider";
import { makeTmpCleanGitRepo } from "./test-utils/git-repo-fixtures";

const SESSION_ID = "freshness-session";
const BRANCH = "task/made-up";
const MAIN_REF = "origin/main";
const OVERRIDE = "MINSKY_SKIP_FRESHNESS";
const SHARED = "shared.txt";
const OWN = "own.txt";
const UNRELATED = "unrelated.txt";
const BRANCH_TEXT = "from the branch\n";

const tmpDirs: string[] = [];
let ambientOverride: string | undefined;
const inheritedGit = new Map<string, string>();

function setOverride(value: string | undefined): void {
  if (value === undefined) delete process.env[OVERRIDE];
  else process.env[OVERRIDE] = value;
}

let previousPreparations: number;
let firstRequests: readonly [Promise<string>, Promise<string>];

// The tests also run in the pre-push hook of a commit that was itself made under the override.
beforeAll(async () => {
  ambientOverride = process.env[OVERRIDE];
  setOverride(undefined);
  // A parent hook can supply its own index. Inherited config can also redirect the first
  // push, before we have a copy to check. child_process uses this file's live environment.
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_") || value === undefined) continue;
    inheritedGit.set(key, value);
    delete process.env[key];
  }
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_ALLOW_PROTOCOL = "file";
  process.env.GIT_TERMINAL_PROMPT = "0";
  // Request both copies before shuffle order can give another case a warm template.
  previousPreparations = preparations;
  firstRequests = [makeRepo(), makeRepo()];
  // Join both copies for cleanup. Surface failures in the isolation case so other tests can run.
  await Promise.allSettled(firstRequests);
});

afterAll(async () => {
  try {
    for (const dir of tmpDirs) await rm(dir, { recursive: true, force: true });
  } finally {
    setOverride(ambientOverride);
    delete process.env.GIT_CONFIG_GLOBAL;
    delete process.env.GIT_CONFIG_NOSYSTEM;
    delete process.env.GIT_ALLOW_PROTOCOL;
    delete process.env.GIT_TERMINAL_PROMPT;
    for (const [key, value] of inheritedGit) process.env[key] = value;
  }
});

function git(cwd: string, command: string): string {
  return execSync(`git ${command}`, { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 })
    .toString()
    .trim();
}

const write = (repo: string, name: string, content: string) => writeFile(join(repo, name), content);

/** Register the root before any Git operation, so that a failed setup is removed too. */
async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "minsky-freshness-"));
  tmpDirs.push(root);
  return root;
}

/** The bare `origin` that belongs to a checkout: its sibling under the same root. */
const originOf = (repo: string) => join(dirname(repo), "origin.git");

let preparations = 0;

/** A pushed `main` with three files, and `BRANCH`, cut from it and pushed. */
async function prepareInitialHistory(): Promise<string> {
  preparations++;
  const root = await fixtureRoot();
  const repo = await makeTmpCleanGitRepo({
    // makeTmpCleanGitRepo resolves the prefix below tmpdir().
    prefix: join(basename(root), "checkout-"),
    branch: "main",
    disableGpgSign: true,
  });
  const bare = originOf(repo);
  await mkdir(bare);
  git(bare, "init --bare");
  execFileSync("git", ["remote", "add", "origin", bare], { cwd: repo, timeout: 15_000 });
  for (const name of [SHARED, OWN, UNRELATED]) await write(repo, name, "first\n");
  git(repo, "add -A");
  git(repo, 'commit -m "made-up files"');
  git(repo, "push origin main");
  git(repo, `checkout -b ${BRANCH}`);
  git(repo, `push origin ${BRANCH}`);
  return repo;
}

// Only copies of this history reach a test: nothing writes to the template.
function sharedHistory(prepare: () => Promise<string>) {
  let initial: Promise<string> | undefined;
  return () => {
    initial ??= prepare().catch((error: unknown) => {
      initial = undefined;
      throw error;
    });
    return initial;
  };
}
const initialHistory = sharedHistory(prepareInitialHistory);

/** A writable checkout of the initial history, with a bare `origin` of its own. */
async function makeRepo(): Promise<string> {
  const template = await initialHistory();
  const root = await fixtureRoot();
  const repo = join(root, "checkout");
  const bare = originOf(repo);
  await cp(template, repo, { recursive: true });
  await cp(originOf(template), bare, { recursive: true });
  execFileSync("git", ["remote", "set-url", "origin", bare], { cwd: repo, timeout: 15_000 });
  // A copy that still points elsewhere must not reach a test, which would write there.
  const targets = git(repo, "remote -v");
  if (targets !== `origin\t${bare} (fetch)\norigin\t${bare} (push)`) {
    throw new Error(`The copy at ${repo} does not fetch from and push to its own origin`);
  }
  return repo;
}

/** Main changes one file and pushes that. The branch stays as it is. */
async function moveMain(repo: string, file: string, content = "from main\n"): Promise<void> {
  git(repo, "checkout main");
  await write(repo, file, content);
  git(repo, "add -A");
  git(repo, `commit -m "main changes ${file}"`);
  git(repo, "push origin main");
  git(repo, `checkout ${BRANCH}`);
}

function hookAllows(repo: string, sha = git(repo, `rev-parse ${MAIN_REF}`)): void {
  const written = writeFreshnessMarker(repo, {
    mainRef: MAIN_REF,
    sha,
    toolName: "mcp__minsky__session_commit",
    ts: "2026-01-01T00:00:00.000Z",
  });
  expect(written.ok).toBe(true);
}

/** One call of the commit tool: its result, or the error it threw. */
async function commit(repo: string) {
  const sessionProvider = new FakeSessionProvider({
    initialSessions: [
      {
        sessionId: SESSION_ID,
        repoName: "made-up-repo",
        repoUrl: "https://example.invalid/made-up.git",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    sessionWorkdir: repo,
  });
  try {
    const result = await sessionCommit(
      { session: SESSION_ID, message: "chore: made-up change", all: true },
      sessionProvider
    );
    return { result, error: undefined };
  } catch (error) {
    return { result: undefined, error };
  }
}

const remoteIsAtHead = (repo: string) =>
  git(repo, `ls-remote origin refs/heads/${BRANCH}`).slice(0, 40) === git(repo, "rev-parse HEAD");

/** The branch changes `SHARED`, main does so too after the hook has allowed the call. */
async function makeRefusedCommit(): Promise<{ repo: string; error: unknown }> {
  const repo = await makeRepo();
  hookAllows(repo);
  await moveMain(repo, SHARED);
  await write(repo, SHARED, BRANCH_TEXT);
  const { error } = await commit(repo);
  return { repo, error };
}

const SHARED_STORAGE = "shared storage";

/**
 * Every file under a checkout's root (config, objects, refs, markers, working files, origin), with
 * the root's own path left out. A link or `alternates` file, which could carry a write to another
 * root, reads as `SHARED_STORAGE`.
 */
async function filesOf(repo: string): Promise<Record<string, string>> {
  const root = dirname(repo);
  const files: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name);
    const own = entry.isFile() && entry.name !== "alternates" && (await lstat(path)).nlink === 1;
    // The template's checkout folder has a generated name; the copies' is "checkout".
    const name = relative(root, path).replace(basename(repo), "checkout");
    files[name] = own
      ? (await readFile(path, "latin1")).replaceAll(root, "<root>")
      : SHARED_STORAGE;
  }
  return files;
}

describe("copies of the initial Git history", () => {
  test("a failed preparation is shared once and the next caller can recover", async () => {
    const failure = new Error("initial setup failed");
    let attempts = 0;
    const history = sharedHistory(async () => {
      if (++attempts === 1) throw failure;
      return "ready";
    });
    const pair = [history(), history()];
    expect(attempts).toBe(1);
    for (const request of pair) await expect(request).rejects.toBe(failure);
    expect(await history()).toBe("ready");
    expect(await history()).toBe("ready");
    expect(attempts).toBe(2);
  });

  test("concurrent and later copies share one preparation and nothing writable", async () => {
    expect(previousPreparations).toBe(0);
    const [first, second] = await Promise.all(firstRequests);
    expect(preparations).toBe(1);
    // Read the template after the two requests have prepared it.
    const template = await initialHistory();
    const initial = await filesOf(template);
    expect(new Set([template, first, second].map(dirname)).size).toBe(3);
    expect(Object.values(initial)).not.toContain(SHARED_STORAGE);
    expect(await filesOf(first)).toEqual(initial);
    expect(await filesOf(second)).toEqual(initial);

    // Ask Git where the branch is: how it stores a ref is its own affair.
    const pushedHead = (repo: string) => git(originOf(repo), `rev-parse refs/heads/${BRANCH}`);
    const previousHead = git(first, "rev-parse HEAD");
    expect(pushedHead(first)).toBe(previousHead);

    git(first, "config user.name Changed");
    hookAllows(first);
    await write(first, OWN, BRANCH_TEXT);
    git(first, 'commit -am "change in one copy"');
    git(first, `push origin ${BRANCH}`);

    const newHead = git(first, "rev-parse HEAD");
    expect(newHead).not.toBe(previousHead);
    expect(pushedHead(first)).toBe(newHead);
    const changed = await filesOf(first);
    for (const name of [
      "checkout/.git/config",
      `checkout/.git/${FRESHNESS_MARKER_FILENAME}`,
      `checkout/${OWN}`,
    ]) {
      expect(changed[name]).not.toBe(initial[name]);
    }
    const later = await makeRepo();
    expect(preparations).toBe(1);
    const repos = [template, first, second, later];
    const roots = repos.map(dirname);
    expect(new Set(roots).size).toBe(4);
    for (const direction of ["", "--push"]) {
      const origins = repos.map((repo) => git(repo, `remote get-url ${direction} origin`));
      expect(origins.map(dirname)).toEqual(roots);
    }
    for (const untouched of [second, template, later]) {
      expect(await filesOf(untouched)).toEqual(initial);
    }
  });
});

describe("sessionCommit when main moved after the freshness hook", () => {
  test("AT1: main changed no file of the push: the push goes through", async () => {
    const repo = await makeRepo();
    hookAllows(repo);
    await moveMain(repo, UNRELATED);
    await write(repo, OWN, BRANCH_TEXT);

    const { result, error } = await commit(repo);

    expect({ error, pushed: result?.pushed, remoteIsAtHead: remoteIsAtHead(repo) }).toEqual({
      error: undefined,
      pushed: true,
      remoteIsAtHead: true,
    });
  });

  test("AT2: main changed a file of the push: refused on the first and on a second call", async () => {
    const { repo, error } = await makeRefusedCommit();
    expect(remoteIsAtHead(repo)).toBe(false);
    expect(git(repo, "status --porcelain")).toBe("");

    // The hook runs again before the second call and compares with the main of now.
    hookAllows(repo);
    const second = await commit(repo);

    expect({
      firstRefused: error instanceof FreshnessCasError,
      secondRefused: second.error instanceof FreshnessCasError,
      remoteIsAtHead: remoteIsAtHead(repo),
    }).toEqual({ firstRefused: true, secondRefused: true, remoteIsAtHead: false });
    for (const { message } of [error as Error, second.error as Error]) {
      expect(message).toContain(SHARED);
      expect(message).not.toContain(UNRELATED);
    }
  });

  test("a second call with one more commit does not carry the refused one along", async () => {
    const { repo } = await makeRefusedCommit();
    await write(repo, OWN, "one more change\n");
    hookAllows(repo);

    const { error } = await commit(repo);

    expect(error).toBeInstanceOf(FreshnessCasError);
    expect(remoteIsAtHead(repo)).toBe(false);
  });

  test("once main is merged in, the refused commit is pushed", async () => {
    const { repo } = await makeRefusedCommit();
    git(repo, `merge -X ours --no-edit ${MAIN_REF}`);
    hookAllows(repo);

    const { result } = await commit(repo);

    expect(result?.pushed).toBe(true);
    expect(remoteIsAtHead(repo)).toBe(true);
  });

  // Was: a missing marker alone pushed it. The hook also writes none when it ran out of time.
  test("a hook that did not run (no marker) does not end a refusal", async () => {
    const { repo } = await makeRefusedCommit();

    for (let call = 2; call <= 3; call++) {
      const { error } = await commit(repo);
      expect(error).toBeInstanceOf(FreshnessCasError);
      expect((error as Error).message).toContain(SHARED);
    }
    expect(remoteIsAtHead(repo)).toBe(false);

    git(repo, `merge -X ours --no-edit ${MAIN_REF}`);
    expect((await commit(repo)).result?.pushed).toBe(true);
  });

  test("the hook's override in the tool's environment ends a refusal", async () => {
    const { repo } = await makeRefusedCommit();
    setOverride("1");
    try {
      expect((await commit(repo)).result?.pushed).toBe(true);
    } finally {
      setOverride(undefined);
    }
    expect(remoteIsAtHead(repo)).toBe(true);
  });

  test("without a marker and without a refusal the check is skipped", async () => {
    const repo = await makeRepo();
    await moveMain(repo, SHARED);
    await write(repo, SHARED, BRANCH_TEXT);

    expect((await commit(repo)).result?.pushed).toBe(true);
  });

  test("a file that only a merge of main brought does not count as a file of the push", async () => {
    const repo = await makeRepo();
    await write(repo, OWN, BRANCH_TEXT);
    git(repo, 'commit -am "own work"');
    await moveMain(repo, UNRELATED, "main, once\n");
    git(repo, `merge --no-edit ${MAIN_REF}`);
    hookAllows(repo);
    await moveMain(repo, UNRELATED, "main, twice\n");
    await write(repo, OWN, "from the branch, again\n");

    const { result, error } = await commit(repo);

    expect(error).toBeUndefined();
    expect(result?.pushed).toBe(true);
  });

  test("a file of an earlier unpushed commit counts", async () => {
    const repo = await makeRepo();
    await write(repo, SHARED, BRANCH_TEXT);
    git(repo, 'commit -am "not pushed yet"');
    hookAllows(repo);
    await moveMain(repo, SHARED);
    await write(repo, OWN, BRANCH_TEXT);

    const { error } = await commit(repo);

    expect(error).toBeInstanceOf(FreshnessCasError);
    expect((error as Error).message).toContain(SHARED);
  });

  test("a comparison that fails refuses, also on a second call", async () => {
    const repo = await makeRepo();
    // No such commit here, so git cannot say what main changed since.
    hookAllows(repo, "a".repeat(40));
    await moveMain(repo, UNRELATED);
    await write(repo, OWN, BRANCH_TEXT);

    const first = await commit(repo);
    hookAllows(repo);
    const second = await commit(repo);

    expect(first.error).toBeInstanceOf(FreshnessCasError);
    expect(second.error).toBeInstanceOf(FreshnessCasError);
    expect(remoteIsAtHead(repo)).toBe(false);
  });
});
