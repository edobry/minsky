/**
 * What `sessionCommit` does when main moves between the freshness hook and the push (mt#6363).
 *
 * Real temporary repositories with a bare `origin`: the check reads git's own diffs. The hook's part
 * is played by `hookAllows`, which writes the marker with the function the hook itself uses.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
/* eslint-disable custom/no-real-fs-in-tests -- real git repositories are the thing under test */
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { execSync } from "child_process";
import { FreshnessCasError, sessionCommit } from "./session-commands";
import { writeFreshnessMarker } from "./freshness-marker";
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

function setOverride(value: string | undefined): void {
  if (value === undefined) delete process.env[OVERRIDE];
  else process.env[OVERRIDE] = value;
}

// The tests also run in the pre-push hook of a commit that was itself made under the override.
beforeAll(() => {
  ambientOverride = process.env[OVERRIDE];
  setOverride(undefined);
});

afterAll(async () => {
  setOverride(ambientOverride);
  for (const dir of tmpDirs) await rm(dir, { recursive: true, force: true });
});

function git(cwd: string, command: string): string {
  return execSync(`git ${command}`, { cwd, stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();
}

const write = (repo: string, name: string, content: string) => writeFile(join(repo, name), content);

/** A pushed `main` with three files, and `BRANCH`, cut from it and pushed. */
async function makeRepo(): Promise<string> {
  const repo = await makeTmpCleanGitRepo({
    prefix: "minsky-freshness-",
    branch: "main",
    disableGpgSign: true,
  });
  const bare = await mkdtemp(join(tmpdir(), "minsky-freshness-bare-"));
  tmpDirs.push(repo, bare);
  git(bare, "init --bare");
  git(repo, `remote add origin "${bare}"`);
  for (const name of [SHARED, OWN, UNRELATED]) await write(repo, name, "first\n");
  git(repo, "add -A");
  git(repo, 'commit -m "made-up files"');
  git(repo, "push origin main");
  git(repo, `checkout -b ${BRANCH}`);
  git(repo, `push origin ${BRANCH}`);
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
