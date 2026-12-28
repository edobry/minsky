/**
 * mt#5381: the doc-task-id check in a MERGE commit.
 *
 * `git diff --cached` compares the index to HEAD, the first parent only, so a
 * merge that brings in the other parent's docs lines reported every one of them
 * as newly added. These tests build a real two-branch repo and run the check
 * mid-merge, because the defect lived in which diff base the runner chose — a
 * property no diff-text fixture can exercise.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the defect is in how the runner reads a real repository's merge state (`MERGE_HEAD`) and its two staged diffs; a per-run mkdtemp keeps the rule's fixed-path race from applying. */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { keepViolationsAddedVsBothParents, runDocTaskIdCheck } from "./doc-task-id-detector";

/**
 * Git's repository-local variables, which a hook can carry; a nested test repo
 * must not inherit them. Taken from git itself, so the list cannot drift.
 */
const REPO_LOCAL_GIT_ENV = execFileSync("git", ["rev-parse", "--local-env-vars"], {
  encoding: "utf-8",
})
  .split("\n")
  .filter(Boolean);

let repo: string;

function git(...args: string[]): string {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !REPO_LOCAL_GIT_ENV.includes(k)) env[k] = v;
  }
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: repo, env, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }
  );
}

function write(rel: string, text: string): void {
  mkdirSync(join(repo, rel, ".."), { recursive: true });
  writeFileSync(join(repo, rel), text);
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "mt5381-doctaskid-"));
  git("init", "-q", "-b", "main");
  write("docs/guide.md", "# Guide\n\nIntro.\n");
  write("conflict.txt", "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");

  // `main` gains a docs line that cites a task ID — legitimate on main.
  write("docs/guide.md", "# Guide\n\nIntro.\n\nShipped by mt#1.\n");
  write("conflict.txt", "main side\n");
  git("commit", "-q", "-am", "main work");

  // The task branch diverged from base and touches the same conflict file.
  git("checkout", "-q", "-b", "task", "HEAD~1");
  write("conflict.txt", "task side\n");
  git("commit", "-q", "-am", "task work");

  // Merge main into the task branch; the conflict stops it before commit.
  try {
    git("merge", "-q", "main");
  } catch {
    // intentional-swallow: the conflict is the point — it leaves MERGE_HEAD set.
  }
  write("conflict.txt", "resolved\n");
  git("add", "conflict.txt");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("doc-task-id check during a merge (mt#5381)", () => {
  // Each parent's diff exceeds the 10 MiB command buffer, including a
  // single line long enough to cross many pipe reads.
  const largeGuide = `# Guide\n${"x".repeat(11 * 1024 * 1024)}\n`;

  test("an oversized staged merge passes when only main added a citation", async () => {
    write("docs/z.md", largeGuide);
    git("add", "docs/z.md");
    expect(await runDocTaskIdCheck(repo)).toEqual({
      success: true,
      exitCode: 0,
      message: "Doc task-ID check passed",
    });
  });

  test("an oversized merge blocks a citation at the end of the staged patch", async () => {
    write("docs/z.md", `${largeGuide}Resolved per mt#22.`);
    git("add", "docs/z.md");
    expect(await runDocTaskIdCheck(repo)).toMatchObject({
      success: false,
      message: "Doc task-ID check failed: 1 added line(s) cite a task ID",
    });
  });

  test("AT2: a task-ID line the merged-in parent already has does not block", async () => {
    expect(git("rev-parse", "-q", "--verify", "MERGE_HEAD").trim().length).toBeGreaterThan(0);
    // The HEAD-only diff DOES see main's line as added — the precondition of the defect.
    expect(git("diff", "--cached", "--", "docs/guide.md")).toContain("+Shipped by mt#1.");

    const result = await runDocTaskIdCheck(repo);
    expect(result.success).toBe(true);
  });

  test("AT2: a task-ID line written while resolving the merge still blocks", async () => {
    write("docs/guide.md", "# Guide\n\nIntro.\n\nShipped by mt#1.\n\nResolved per mt#2.\n");
    git("add", "docs/guide.md");

    const result = await runDocTaskIdCheck(repo);
    expect(result.success).toBe(false);
    expect(result.message).toContain("1 added line(s)");
  });

  test("a citation in a Git-quoted documentation path still blocks", async () => {
    git("config", "core.quotePath", "true");
    write("docs/café.md", "See mt#22.\n");
    git("add", "docs/café.md");
    expect(git("diff", "--cached", "--", "docs/café.md")).toContain('+++ "b/docs/caf');
    expect(await runDocTaskIdCheck(repo)).toMatchObject({
      success: false,
      message: "Doc task-ID check failed: 1 added line(s) cite a task ID",
    });
  });

  test("a non-merge commit still blocks a new task-ID line", async () => {
    git("merge", "--abort");
    write("docs/guide.md", "# Guide\n\nIntro.\n\nSee mt#3.\n");
    git("add", "docs/guide.md");

    const result = await runDocTaskIdCheck(repo);
    expect(result.success).toBe(false);
  });
});

describe("a ref named MERGE_HEAD is not a merge (mt#5381 R1)", () => {
  test("an ordinary commit still blocks a line that a `MERGE_HEAD` branch also carries", async () => {
    git("merge", "--abort");
    // A branch literally named MERGE_HEAD, pointing at main — which carries the
    // very line the ordinary commit below adds, at the same line number.
    git("branch", "MERGE_HEAD", "main");
    write("docs/guide.md", "# Guide\n\nIntro.\n\nShipped by mt#1.\n");
    git("add", "docs/guide.md");

    const result = await runDocTaskIdCheck(repo);
    expect(result.success).toBe(false);
    expect(result.message).toContain("1 added line(s)");
  });
});

describe("keepViolationsAddedVsBothParents (mt#5381)", () => {
  test("AT1: keeps a line added against both parents, drops one only HEAD lacks", () => {
    const shared = { filePath: "docs/a.md", line: 4, ids: ["mt#2"] };
    const fromOtherParent = { filePath: "docs/a.md", line: 9, ids: ["mt#1"] };
    expect(keepViolationsAddedVsBothParents([shared, fromOtherParent], [shared])).toEqual([shared]);
  });

  test("the key is file AND line, so a same-line hit in another file does not match", () => {
    const a = { filePath: "docs/a.md", line: 4, ids: ["mt#2"] };
    const b = { filePath: "docs/b.md", line: 4, ids: ["mt#2"] };
    expect(keepViolationsAddedVsBothParents([a], [b])).toEqual([]);
  });
});
