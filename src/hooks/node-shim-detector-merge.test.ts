/**
 * The node-shim check against a real repository's staged state (mt#4949).
 *
 * The defect was in WHICH lines the check read: the whole staged file, so a
 * merge of main into a task branch blocked on a line main already carried
 * (mt#5456: main's `evals/agent/profile.py` runs an upstream test command).
 * Only a real repository mid-merge can exercise that.
 */
/* eslint-disable custom/no-real-fs-in-tests -- the defect is in how the runner reads a real repository's merge state (`MERGE_HEAD`) and its staged diffs; a per-run mkdtemp keeps the rule's fixed-path race from applying. */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { execGitWithTimeout } from "@minsky/domain/utils/git-exec";
import { runNodeShimCheck } from "./node-shim-detector";

const MAIN_LINE = "test = ['sh', '-c', 'npx mocha']"; // node-shim-allow: fixture for the pattern under test
const NEW_LINE = 'execSync("npm run build");'; // node-shim-allow: fixture for the pattern under test

const PROFILE = "evals/profile.py";

/** Git's repository-local variables, which a hook can carry; a nested repo must not inherit them. */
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
  repo = mkdtempSync(join(tmpdir(), "mt4949-nodeshim-"));
  git("init", "-q", "-b", "main");
  write(PROFILE, "profile = {}\n");
  write("conflict.txt", "base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");

  // main gains a line naming an upstream command (committed there, by whatever route).
  write(PROFILE, `profile = {}\n${MAIN_LINE}\n`);
  write("conflict.txt", "main side\n");
  git("commit", "-q", "-am", "main work");

  git("checkout", "-q", "-b", "task", "HEAD~1");
  write("conflict.txt", "task side\n");
  git("commit", "-q", "-am", "task work");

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

describe("node-shim check during a merge (mt#4949)", () => {
  // A single patch larger than executeCommand's 10 MiB stdout limit against
  // each parent. The main branch's shim should still be ignored.
  const largeSource = `"${"x".repeat(1024)}";\n`.repeat(11 * 1024);

  test("an oversized staged merge passes when the only shim came from main", async () => {
    expect(git("rev-parse", "MERGE_HEAD")).toBe(git("rev-parse", "main"));
    expect(git("ls-files", "--unmerged")).toBe("");
    write("z.ts", largeSource);
    git("add", "z.ts");
    expect(await runNodeShimCheck(repo)).toMatchObject({ success: true, exitCode: 0 });
  });

  test("a shim on the last line of an oversized merge still blocks", async () => {
    write("z.ts", largeSource + NEW_LINE);
    git("add", "z.ts");
    expect(await runNodeShimCheck(repo)).toMatchObject({
      success: false,
      message: "Node.js shims found in 1 location(s)",
    });
  });

  test("a line the merged-in parent already has does not block the merge", async () => {
    // Precondition of the defect: the HEAD-only diff sees main's line as added.
    expect(git("diff", "--cached", "--", PROFILE)).toContain(`+${MAIN_LINE}`);
    const result = await runNodeShimCheck(repo);
    expect(result.success).toBe(true);
  });

  test("a line written while resolving the merge still blocks", async () => {
    write("conflict.txt", `${NEW_LINE}\n`);
    write("conflict.ts", `${NEW_LINE}\n`);
    git("add", "conflict.ts");
    const result = await runNodeShimCheck(repo);
    expect(result.success).toBe(false);
    expect(result.message).toContain("1 location(s)");
  });

  test("an ordinary commit adding the same line still blocks", async () => {
    git("merge", "--abort");
    write(PROFILE, `profile = {}\n${MAIN_LINE}\n`);
    git("add", PROFILE);
    const result = await runNodeShimCheck(repo);
    expect(result.success).toBe(false);
  });

  test("a pre-existing line in a file edited for another reason does not block", async () => {
    git("merge", "--abort");
    git("checkout", "-q", "main");
    write(PROFILE, `profile = {'x': 1}\n${MAIN_LINE}\n`);
    git("add", PROFILE);
    expect(await runNodeShimCheck(repo)).toMatchObject({ success: true });
  });

  test("a branch named MERGE_HEAD does not turn an ordinary commit into a merge", async () => {
    git("merge", "--abort");
    git("branch", "MERGE_HEAD", "main");
    write(PROFILE, `profile = {}\n${MAIN_LINE}\n`);
    git("add", PROFILE);
    expect((await runNodeShimCheck(repo)).success).toBe(false);
  });
});

test("a failed diff mentioning CONFLICT preserves Git's error with a resolved index", async () => {
  expect(git("ls-files", "--unmerged")).toBe("");
  await expect(
    execGitWithTimeout("diff", "diff --cached CONFLICT-no-such-revision --", {
      workdir: repo,
      timeout: 15000,
    })
  ).rejects.toThrow(/Git diff failed:.*bad revision 'CONFLICT-no-such-revision'/s);
});

test("a failed second-parent diff blocks the check and reports the Git error", async () => {
  // Force a bad revision after main's shim has been found against HEAD.
  const missing = "a".repeat(git("rev-parse", "HEAD").trim().length);
  write(".git/MERGE_HEAD", `${missing}\n`);
  const result = await runNodeShimCheck(repo);
  expect(result.success).toBe(false);
  expect(result.message).toContain(missing);
  expect(result.message).not.toContain("Merge Conflicts Detected");
});

describe("joined hunks in a merge (mt#4949 R1)", () => {
  test("a violation after context lines keeps its line number against both parents", async () => {
    rmSync(repo, { recursive: true, force: true });
    repo = mkdtempSync(join(tmpdir(), "mt4949-nodeshim-ctx-"));
    const lines = ["l1", "l2", "l3", "l4", "l5", "l6"];
    git("init", "-q", "-b", "main");
    git("config", "diff.interHunkContext", "5");
    write("src/a.ts", `${lines.join("\n")}\n`);
    write("conflict.txt", "base\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    write("src/a.ts", `${["l1", "main2", ...lines.slice(2)].join("\n")}\n`);
    write("conflict.txt", "main side\n");
    git("commit", "-q", "-am", "main work");
    git("checkout", "-q", "-b", "task", "HEAD~1");
    write("conflict.txt", "task side\n");
    git("commit", "-q", "-am", "task work");
    try {
      git("merge", "-q", "main");
    } catch {
      // intentional-swallow: the conflict leaves MERGE_HEAD set.
    }
    write("conflict.txt", "resolved\n");
    write("src/a.ts", `${["l1", "main2", "l3", "l4", NEW_LINE, "l6"].join("\n")}\n`);
    git("add", "conflict.txt", "src/a.ts");
    // Precondition: against HEAD git joins the two changes with context lines.
    expect(git("diff", "--cached", "-U0", "--", "src/a.ts")).toContain(" l3");

    const result = await runNodeShimCheck(repo);
    expect(result.success).toBe(false);
    expect(result.message).toContain("1 location(s)");
  });
});
