// What the branch-freshness hook counts as the branch's own work (mt#6382): committed changes that
// are not pushed yet, and every name in the working tree in full. Runs the hook as Claude Code does,
// one process per call, against throwaway repositories with a bare `origin`.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
/* eslint-disable custom/no-real-fs-in-tests -- the hook runs real git in real folders */
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findPushedFilesMainChanged } from "./check-branch-fresh";
import { buildGitStateSnapshot } from "./inject-git-state";
import { execWithPath } from "./types";

const HOOK = join(import.meta.dir, "check-branch-fresh.ts");
const COMMIT = "mcp__minsky__session_commit";
const PR_CREATE = "mcp__minsky__session_pr_create";
/** Sorts first, so an unstaged change to it is the first line of the porcelain status. */
const FIRST = "a.txt";
const SPACED = "b with space.txt";
const UMLAUT = "c-\u00fc.txt";
const OWN = "own.txt";
const BRANCH = "task/mt-1";
const WORKSPACE = "workspace-under-test";
const TIMEOUT = 30_000;

const LINES = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
const withLine = (n: number, text: string): string =>
  `${LINES.map((line, i) => (i === n - 1 ? text : line)).join("\n")}\n`;

let base: string;
let root: string;
let dir: string;

/** The caller's environment without git's own variables, which a commit hook sets. */
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("GIT_")) env[name] = value;
  }
  delete env["MINSKY_SKIP_FRESHNESS"];
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
}

function git(...args: string[]): string {
  return gitIn(dir, ...args);
}

function gitIn(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", ...args], {
    cwd,
    env: cleanEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

function write(name: string, content: string): void {
  writeFileSync(join(dir, name), content);
}

function commitFile(name: string, content: string): void {
  write(name, content);
  git("add", "--", name);
  git("commit", "--quiet", "-m", `change ${name}`);
}

/** A newer commit on `main`, pushed from a second clone: the workspace's files stay as they are. */
function moveMain(name: string, content: string): void {
  const other = join(root, "other");
  git("clone", "--quiet", "--branch", "main", join(root, "origin.git"), other);
  mkdirSync(dirname(join(other, name)), { recursive: true });
  writeFileSync(join(other, name), content);
  gitIn(other, "add", "--", name);
  gitIn(other, "commit", "--quiet", "-m", `change ${name} on main`);
  gitIn(other, "push", "--quiet", "origin", "main");
  git("fetch", "--quiet", "origin");
}

interface HookRun {
  decision?: string;
  text: string;
}

function runHook(toolName = COMMIT, extraEnv: Record<string, string> = {}): HookRun {
  const stdin = JSON.stringify({
    session_id: "chat",
    cwd: root,
    tool_name: toolName,
    tool_input: { sessionId: WORKSPACE },
  });
  const run = Bun.spawnSync([process.execPath, HOOK], {
    // bun-types gives spawnSync no way to take bytes; bun does.
    stdin: new TextEncoder().encode(stdin) as unknown as "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...cleanEnv(),
      MINSKY_STATE_DIR: root,
      CLAUDE_PROJECT_DIR: join(import.meta.dir, "../.."),
      ...extraEnv,
    },
  });
  expect(run.exitCode).toBe(0);
  const stdout = run.stdout.toString();
  const output = stdout ? JSON.parse(stdout).hookSpecificOutput : {};
  return {
    decision: output.permissionDecision,
    text: output.permissionDecisionReason ?? output.additionalContext ?? "",
  };
}

/** The line under "Overlapping file(s)" that names a file, whole. */
const named = (file: string): string => `\n  ${file}\n`;

const inheritedGit: Record<string, string> = {};

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "minsky-fresh-unpushed-"));
  // In-process calls run git with this process's environment. A git hook sets these.
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith("GIT_") || value === undefined) continue;
    inheritedGit[name] = value;
    delete process.env[name];
  }
});

afterAll(() => {
  Object.assign(process.env, inheritedGit);
  rmSync(base, { recursive: true, force: true });
});

/** A workspace on a pushed branch that is level with `main`. */
beforeEach(() => {
  root = mkdtempSync(join(base, "case-"));
  dir = join(root, "sessions", WORKSPACE);
  const origin = join(root, "origin.git");
  mkdirSync(dir, { recursive: true });
  mkdirSync(origin);
  git("init", "--quiet", "--bare", origin);
  git("init", "--quiet");
  git("remote", "add", "origin", origin);
  git("checkout", "--quiet", "-b", "main");
  for (const name of [FIRST, SPACED, UMLAUT, OWN]) write(name, withLine(1, "line 1"));
  git("add", "-A");
  git("commit", "--quiet", "-m", "base");
  git("push", "--quiet", "origin", "main");
  git("checkout", "--quiet", "-b", BRANCH);
  git("push", "--quiet", "origin", BRANCH);
});

describe("AT1: a committed, unpushed change to a file main changed", () => {
  for (const tool of [COMMIT, PR_CREATE]) {
    test(
      `${tool} is held back and the file is named`,
      () => {
        commitFile(FIRST, withLine(1, "from the branch"));
        moveMain(FIRST, withLine(1, "from main"));

        const run = runHook(tool);

        expect(run.decision).toBe("deny");
        expect(run.text).toContain(named(FIRST));
      },
      TIMEOUT
    );
  }

  test(
    "with lines that merge cleanly, the overlap is seen and main is merged first",
    () => {
      commitFile(FIRST, withLine(1, "from the branch"));
      moveMain(FIRST, withLine(20, "from main"));

      const run = runHook();

      expect(run.decision).toBeUndefined();
      expect(run.text).toContain("auto-merged 1 commit(s)");
    },
    TIMEOUT
  );

  test(
    "next to a pushed change that main did not touch",
    () => {
      commitFile(OWN, withLine(1, "pushed"));
      git("push", "--quiet", "origin", BRANCH);
      commitFile(FIRST, withLine(1, "from the branch"));
      moveMain(FIRST, withLine(1, "from main"));

      const run = runHook();

      expect(run.decision).toBe("deny");
      expect(run.text).toContain(named(FIRST));
    },
    TIMEOUT
  );
});

describe("AT2: an unstaged change to a file main changed is read by its whole name", () => {
  for (const [kind, file] of [
    ["on the first status line", FIRST],
    ["with a space in its name", SPACED],
    ["with a non-ASCII name", UMLAUT],
  ] as const) {
    test(
      `${kind}: held back and named`,
      () => {
        write(file, withLine(2, "not committed"));
        moveMain(file, withLine(20, "from main"));

        const run = runHook();

        expect(run.decision).toBe("deny");
        expect(run.text).toContain(named(file));
      },
      TIMEOUT
    );
  }
});

describe("AT3: no file is shared", () => {
  test(
    "committed and uncommitted work beside main's change is allowed, with nothing merged",
    () => {
      commitFile(FIRST, withLine(1, "from the branch"));
      write(SPACED, withLine(2, "not committed"));
      moveMain(OWN, withLine(1, "from main"));
      const head = git("rev-parse", "HEAD");

      const run = runHook();

      expect(run.decision).toBeUndefined();
      expect(run.text).toContain("none of those commits touch files this branch changes");
      expect(git("rev-parse", "HEAD")).toBe(head);
    },
    TIMEOUT
  );

  test(
    "a merge of main that is not pushed yet brings no work of the branch",
    () => {
      commitFile(FIRST, withLine(1, "from the branch"));
      moveMain(OWN, withLine(1, "from main"));
      git("merge", "--quiet", "--no-edit", "origin/main");

      expect(runHook().decision).toBeUndefined();
    },
    TIMEOUT
  );
});

describe("a new file in a new folder that main also added", () => {
  test(
    "is held back and named",
    () => {
      const file = "new-folder/new.txt";
      moveMain(file, "from main\n");
      mkdirSync(join(dir, "new-folder"));
      write(file, "not tracked yet\n");

      const run = runHook();

      expect(run.decision).toBe("deny");
      expect(run.text).toContain(named(file));
    },
    TIMEOUT
  );
});

// The hook helper finds git where `PATH` does not; a shell would not.
describe("with a PATH that holds no programs", () => {
  const emptyPath = (): Record<string, string> => {
    const empty = join(root, "no-programs");
    mkdirSync(empty);
    return { PATH: empty };
  };

  test(
    "a branch behind main with no shared file is allowed",
    () => {
      commitFile(OWN, "committed, not pushed\n");
      moveMain(FIRST, withLine(20, "from main"));

      const run = runHook(COMMIT, emptyPath());

      expect(run.decision).toBeUndefined();
      expect(run.text).toContain("none of those commits touch files this branch changes");
    },
    TIMEOUT
  );

  test(
    "a shared file is held back and named",
    () => {
      commitFile(FIRST, withLine(1, "from the branch"));
      moveMain(FIRST, withLine(1, "from main"));

      const run = runHook(COMMIT, emptyPath());

      expect(run.decision).toBe("deny");
      expect(run.text).toContain(named(FIRST));
    },
    TIMEOUT
  );
});

describe("a rename of a file main changed", () => {
  const RENAMED = "renamed.txt";
  const cases: Array<[string, () => void]> = [
    ["staged", () => git("mv", FIRST, RENAMED)],
    [
      "not staged",
      () => {
        renameSync(join(dir, FIRST), join(dir, RENAMED));
        git("add", "--intent-to-add", "--", RENAMED);
      },
    ],
  ];

  for (const [state, rename] of cases) {
    test(
      `${state}: held back and the old name is named`,
      () => {
        moveMain(FIRST, withLine(20, "from main"));
        rename();

        const run = runHook();

        expect(run.decision).toBe("deny");
        expect(run.text).toContain(named(FIRST));
      },
      TIMEOUT
    );
  }
});

// A clean tree, so the overlap shows as a merge of main, which follows the rename.
describe("a pushed rename of a file main changed", () => {
  test(
    "is seen as an overlap and main is merged first",
    () => {
      moveMain(FIRST, withLine(20, "from main"));
      git("mv", FIRST, "renamed.txt");
      git("commit", "--quiet", "-m", "rename");
      git("push", "--quiet", "origin", BRANCH);

      const run = runHook();

      expect(run.decision).toBeUndefined();
      expect(run.text).toContain("auto-merged 1 commit(s)");
    },
    TIMEOUT
  );
});

describe("finding what the push sends", () => {
  const onTheRemoteBranch = (args: string[]): boolean =>
    args.some((arg) => arg.startsWith("refs/remotes/origin/task/"));

  for (const command of ["rev-parse", "merge-base"]) {
    test(
      `a ${command} of the remote branch that times out fails the comparison`,
      async () => {
        commitFile(FIRST, withLine(1, "from the branch"));
        moveMain(FIRST, withLine(20, "from main"));
        const exec: typeof execWithPath = (cmd, options) =>
          cmd.includes(command) && onTheRemoteBranch(cmd)
            ? { exitCode: 1, stdout: "", stderr: "", timedOut: true }
            : execWithPath(cmd, options);

        const found = findPushedFilesMainChanged(dir, "origin/main", Date.now(), exec);

        await expect(found).rejects.toThrow("timed out");
      },
      TIMEOUT
    );
  }

  test(
    "without a remote branch, what the branch holds beyond main is compared",
    async () => {
      git("checkout", "--quiet", "-b", "task/mt-2");
      commitFile(FIRST, withLine(1, "from the branch"));
      moveMain(FIRST, withLine(20, "from main"));

      expect(await findPushedFilesMainChanged(dir, "origin/main", Date.now())).toEqual([FIRST]);
    },
    TIMEOUT
  );
});

describe("the git state added to a prompt reads status by column too", () => {
  test("a first line that is unstaged is counted as modified, not as staged", () => {
    write("a.txt", withLine(2, "not committed"));

    const snapshot = buildGitStateSnapshot(dir, 10_000);

    expect(snapshot?.modified).toBe(1);
    expect(snapshot?.staged).toBe(0);
  });
});
