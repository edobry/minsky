// What the branch-freshness hook says about a merge of main it made (mt#6396): the merge is local,
// the remote branch is unchanged, and the message names the call that publishes it. Runs the hook as
// Claude Code does, one process per call, against throwaway repositories with a bare `origin`.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
/* eslint-disable custom/no-real-fs-in-tests -- the hook runs real git in real folders */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attemptCleanTreeAutoMerge, formatLocalMergeNote } from "./check-branch-fresh";
import { readFreshnessMarker } from "../../packages/domain/src/session/freshness-marker";
import { commitInFixture, FILE_ONLY } from "./test-support/branch-freshness-commit";

const HOOK = join(import.meta.dir, "check-branch-fresh.ts");
const COMMIT = "mcp__minsky__session_commit";
const PR_CREATE = "mcp__minsky__session_pr_create";
const PR_EDIT = "mcp__minsky__session_pr_edit";
const BRANCH = "task/mt-1";
const WORKSPACE = "workspace-under-test";
const SHARED = "a.txt";
const OTHER = "b.txt";
const NOT_PUSHED = "is NOT pushed";
const STILL_LOCAL = "local merge of origin/main not yet pushed";
const UNCHANGED = `origin/${BRANCH} is unchanged`;
const AUTO_MERGED = "auto-merged";
const TIMEOUT = 30_000;

const LINES = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
const withLine = (n: number, text: string): string =>
  `${LINES.map((line, i) => (i === n - 1 ? text : line)).join("\n")}\n`;

let base: string;
let root: string;
let dir: string;
let origin: string;
let other: string;

/** The caller's environment without git's own variables, which a commit hook sets. */
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("GIT_")) env[name] = value;
  }
  delete env["MINSKY_SKIP_FRESHNESS"];
  return { ...env, ...FILE_ONLY };
}

function gitIn(cwd: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", ...args], {
    cwd,
    timeout: TIMEOUT,
    env: cleanEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

const git = (...args: string[]): string => gitIn(dir, ...args);
const localHead = (): string => git("rev-parse", "HEAD");
const remoteHead = (): string => gitIn(origin, "rev-parse", BRANCH);

function commitIn(cwd: string, name: string, content: string): void {
  writeFileSync(join(cwd, name), content);
  gitIn(cwd, "add", "--", name);
  gitIn(cwd, "commit", "--quiet", "-m", `change ${name}`);
}

/** `count` newer commits on `main`, each changing a line of `name` that the branch left alone. */
function moveMain(count: number, name = SHARED, firstLine = 18): void {
  for (let i = 0; i < count; i++) {
    commitIn(other, name, withLine(firstLine + i, `from main ${i}`));
  }
  gitIn(other, "push", "--quiet", "origin", "main");
  git("fetch", "--quiet", "origin");
}

function runHook(
  tool: string,
  options: Record<string, unknown> = {}
): { decision?: string; text: string } {
  const stdin = JSON.stringify({
    session_id: "chat",
    cwd: root,
    tool_name: tool,
    tool_input: { sessionId: WORKSPACE, ...options },
  });
  const run = Bun.spawnSync([process.execPath, HOOK], {
    timeout: TIMEOUT,
    // bun-types gives spawnSync no way to take bytes; bun does.
    stdin: new TextEncoder().encode(stdin) as unknown as "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...cleanEnv(),
      MINSKY_STATE_DIR: root,
      CLAUDE_PROJECT_DIR: join(import.meta.dir, "../.."),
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

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "minsky-fresh-publish-"));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

/** A workspace on a pushed branch that changed `SHARED`, with no upstream set. */
beforeEach(() => {
  root = mkdtempSync(join(base, "case-"));
  dir = join(root, "sessions", WORKSPACE);
  origin = join(root, "origin.git");
  other = join(root, "other");
  mkdirSync(dir, { recursive: true });
  mkdirSync(origin);
  gitIn(origin, "init", "--quiet", "--bare");
  git("init", "--quiet");
  git("remote", "add", "origin", origin);
  git("checkout", "--quiet", "-b", "main");
  writeFileSync(join(dir, OTHER), withLine(1, "line 1"));
  git("add", "--", OTHER);
  commitIn(dir, SHARED, withLine(1, "line 1"));
  git("push", "--quiet", "origin", "main");
  gitIn(root, "clone", "--quiet", "--branch", "main", origin, other);
  git("checkout", "--quiet", "-b", BRANCH);
  commitIn(dir, SHARED, withLine(1, "from the branch"));
  git("push", "--quiet", "origin", BRANCH);
});

const PUBLISHED_BY: Array<[string, string]> = [
  [COMMIT, "If the commit is refused or the result lacks `pushed: true`, treat it as unpushed"],
  [PR_CREATE, "If the create fails, it may still be unpushed"],
  [PR_EDIT, `call mcp__minsky__git_push with session "${WORKSPACE}" to publish it`],
];

describe("AT1: the message about an automatic merge", () => {
  for (const upstream of [false, true]) {
    for (const [tool, publishing] of PUBLISHED_BY) {
      test(
        `${tool}, upstream ${upstream ? "set" : "not set"}: says local, and names what publishes`,
        () => {
          if (upstream) git("branch", "--quiet", "--set-upstream-to", `origin/${BRANCH}`);
          moveMain(3);
          const before = remoteHead();

          const run = runHook(tool);

          expect(run.decision).toBeUndefined();
          expect(localHead()).not.toBe(before);
          expect(remoteHead()).toBe(before);
          expect(run.text).toContain(`auto-merged 3 commit(s) from origin/main into the local`);
          expect(run.text).toContain(NOT_PUSHED);
          expect(run.text).toContain(UNCHANGED);
          expect(run.text).toContain(publishing);
          expect(run.text).not.toContain(`into origin/${BRANCH}`);
        },
        TIMEOUT
      );
    }
  }
});

describe("AT2: the next call", () => {
  test(
    "says the local merge is not pushed, not that it merged again",
    () => {
      moveMain(3);
      runHook(PR_EDIT);
      const merged = localHead();

      const second = runHook(PR_EDIT);

      expect(second.decision).toBeUndefined();
      expect(second.text).not.toContain(AUTO_MERGED);
      expect(second.text).toContain(STILL_LOCAL);
      expect(localHead()).toBe(merged);
    },
    TIMEOUT
  );

  test(
    "is silent once the merge is pushed",
    () => {
      moveMain(3);
      runHook(PR_EDIT);
      git("push", "--quiet", "origin", BRANCH);

      expect(runHook(PR_EDIT).text).toBe("");
    },
    TIMEOUT
  );

  test(
    "says so also when only an unpushed commit shared a file with main",
    () => {
      commitIn(dir, OTHER, withLine(1, "not pushed"));
      moveMain(1, OTHER);
      runHook(COMMIT);

      const second = runHook(COMMIT);

      expect(second.text).not.toContain(AUTO_MERGED);
      expect(second.text).toContain(STILL_LOCAL);
    },
    TIMEOUT
  );

  test(
    "counts only the commits it merges now when main moved again",
    () => {
      moveMain(2);
      runHook(PR_EDIT);
      moveMain(1, SHARED, 10);

      expect(runHook(PR_EDIT).text).toContain("auto-merged 1 commit(s)");
    },
    TIMEOUT
  );

  test(
    "with an edit in the working tree, holds the call back and names the push",
    () => {
      moveMain(3);
      runHook(PR_EDIT);
      writeFileSync(join(dir, SHARED), withLine(5, "edited after the merge"));

      const run = runHook(COMMIT);

      expect(run.decision).toBe("deny");
      expect(run.text).toContain("git_push");
      expect(run.text).not.toContain("session_update will NOT help");
    },
    TIMEOUT
  );
});

// mt#6913: measure publication at the receiver, independent of the tool receipt.
describe("an explicit all-files commit after local integration", () => {
  const options = { all: true, message: "fix(hooks): include all reviewed files" };
  const added = "added.txt";
  const corrected = withLine(5, "correction")
    .replace("line 1\n", "from the branch\n")
    .replace("line 18\n", "from main 0\n");

  for (const state of ["integrated", "missing", "advanced"] as const) {
    test(
      `checks the ${state} base`,
      async () => {
        gitIn(origin, "symbolic-ref", "HEAD", "refs/heads/main");
        gitIn(origin, "config", "core.logAllRefUpdates", "true");
        moveMain(1);
        const published = remoteHead();
        if (state !== "missing") git("merge", "--no-edit", "origin/main");
        const before = localHead();
        writeFileSync(join(dir, SHARED), corrected);
        writeFileSync(join(dir, OTHER), "staged correction\n");
        git("add", "--", OTHER);
        writeFileSync(join(dir, added), "new correction\n");
        const pending = git("status", "--porcelain");

        const run = runHook(COMMIT, options);

        expect(localHead()).toBe(before);
        expect(remoteHead()).toBe(published);
        expect(git("status", "--porcelain")).toBe(pending);
        if (state === "missing") {
          expect(run.decision).toBe("deny");
          return;
        }
        expect(run.decision).toBeUndefined();
        expect(run.text).toContain(STILL_LOCAL);
        expect(readFreshnessMarker(dir)).toMatchObject({
          mainRef: "origin/main",
          sha: git("rev-parse", "origin/main"),
          toolName: COMMIT,
        });
        if (state === "advanced") {
          moveMain(1, SHARED, 10);
          expect(await commitInFixture(root, dir, options.message)).toEqual({ refused: true });
          expect(remoteHead()).toBe(published);
          expect(git("rev-parse", "HEAD^")).toBe(before);
          expect(git("show", `HEAD:${added}`)).toBe("new correction");
          return;
        }

        expect(await commitInFixture(root, dir, options.message)).toEqual({
          commitHash: git("rev-parse", "--short", "HEAD"),
          pushed: true,
          unconfirmed: false,
        });
        expect(gitIn(origin, "reflog", "show", "--format=%H", BRANCH)).toBe(localHead());
        expect(remoteHead()).toBe(localHead());
        expect(gitIn(origin, "rev-parse", `${BRANCH}^`)).toBe(before);
        expect(gitIn(origin, "show", `${BRANCH}:${SHARED}`)).toBe(corrected.trim());
        expect(gitIn(origin, "show", `${BRANCH}:${OTHER}`)).toBe("staged correction");
        expect(gitIn(origin, "show", `${BRANCH}:${added}`)).toBe("new correction");
      },
      TIMEOUT
    );
  }
});

describe("AT3: a remote that refuses the push", () => {
  test(
    "nothing the hook says reports the merge as published",
    () => {
      const refuse = join(origin, "hooks", "pre-receive");
      moveMain(3);
      writeFileSync(refuse, "#!/bin/sh\nexit 1\n");
      chmodSync(refuse, 0o755);
      const before = remoteHead();

      const run = runHook(PR_EDIT);

      expect(remoteHead()).toBe(before);
      expect(run.text).toContain(NOT_PUSHED);
      expect(() => git("push", "origin", BRANCH)).toThrow();
      expect(runHook(PR_EDIT).text).toContain(STILL_LOCAL);
    },
    TIMEOUT
  );
});

describe("a failed fetch", () => {
  const MAY_BE_GONE = `origin/${BRANCH} may be gone`;

  test(
    "does not send the next call straight to a push",
    () => {
      moveMain(3);
      runHook(PR_EDIT);
      git("remote", "set-url", "origin", join(root, "no-such-remote.git"));

      const run = runHook(PR_EDIT);

      expect(run.text).toContain(STILL_LOCAL);
      expect(run.text).toContain(MAY_BE_GONE);
      expect(run.text).not.toContain("to publish it");
    },
    TIMEOUT
  );

  test(
    "says so in a denial too",
    () => {
      moveMain(3);
      runHook(PR_EDIT);
      writeFileSync(join(dir, SHARED), withLine(5, "edited after the merge"));
      git("remote", "set-url", "origin", join(root, "no-such-remote.git"));

      const run = runHook(COMMIT);

      expect(run.decision).toBe("deny");
      expect(run.text).toContain(MAY_BE_GONE);
      expect(run.text).not.toContain("Run git_push.");
    },
    TIMEOUT
  );
});

describe("a merge is reported as new only when HEAD moved", () => {
  const outcome = (headCommit: () => string | null) =>
    attemptCleanTreeAutoMerge("/made-up", "origin/task/mt-1", "origin/main", 3, Date.now(), {
      headCommit,
      isWorkingTreeClean: () => true,
      runMerge: () => ({ exitCode: 0 }),
      abortMerge: () => {},
      listConflictedFiles: () => [],
    });

  for (const [name, head] of [
    ["left HEAD where it was", "same"],
    ["has a HEAD that cannot be read", null],
  ] as const) {
    test(`a merge that ${name} is not reported as a new merge`, () => {
      expect(outcome(() => head)).toMatchObject({ merged: true, headMoved: false });
    });
  }

  test("a new merge whose commits could not be counted is named without a number", () => {
    const note = formatLocalMergeNote({ commits: 0 }, "origin/main", BRANCH, PR_EDIT, "ws#1");

    expect(note).toContain(`auto-merged origin/main into the local branch ${BRANCH}`);
    expect(note).not.toContain("commit(s)");
  });
});
