import { describe, expect, test } from "bun:test";
import { CommitMsgHook } from "./commit-msg";

const TITLE = "fix(mt#4747): Keep label lines in PR text";
const COMMIT_MSG_PATH = "/fake/COMMIT_EDITMSG";

function runHook(message: string) {
  return new CommitMsgHook(COMMIT_MSG_PATH, {
    readFileSync: () => message,
    execSync: () => "task/mt-4747",
  }).run();
}

describe("commit body that opens with a label line (mt#4747)", () => {
  test.each(["Before:", "After:", "pass:"])("accepts a body starting with %p", async (label) => {
    const result = await runHook(`${TITLE}\n\n${label}\nthe line was dropped`);

    expect(result.errors).toEqual([]);
    expect(result.success).toBe(true);
  });

  test("still refuses a body that repeats the title", async () => {
    const result = await runHook(`${TITLE}\n\nKeep label lines in PR text`);

    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain("appears to be duplicated");
  });
});

describe("a commit that raises a time limit (mt#5969)", () => {
  const RAISED = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-const LINT_TIMEOUT_MS = 15_000;",
    "+const LINT_TIMEOUT_MS = 60_000;",
  ].join("\n");

  function commit(message: string, git: { merging?: boolean; fails?: boolean } = {}) {
    return new CommitMsgHook(COMMIT_MSG_PATH, {
      readFileSync: () => message,
      execSync: (command) => {
        if (command.includes("MERGE_HEAD")) return git.merging ? "merging\n" : "no\n";
        if (command.startsWith("git diff --cached -U0")) {
          if (git.fails) throw new Error("git is not available");
          return RAISED;
        }
        return "task/mt-4747";
      },
    }).run();
  }

  test("is refused when the message does not say why", async () => {
    const result = await commit(TITLE);
    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain("src/a.ts: LINT_TIMEOUT_MS 15000 -> 60000");
  });

  test("passes with a cause", async () => {
    const reason = "Limit raised: the lint step now covers the scripts folder too";
    expect((await commit(`${TITLE}\n\n${reason}`)).errors).toEqual([]);
  });

  test("is not asked for while a merge is committed", async () => {
    expect((await commit(TITLE, { merging: true })).errors).toEqual([]);
  });

  test("passes when git cannot say what changed", async () => {
    expect((await commit(TITLE, { fails: true })).errors).toEqual([]);
  });

  test("reads renamed files with -M --diff-filter=MR and an enlarged maxBuffer", async () => {
    let diffCmd = "";
    let diffMaxBuffer: number | undefined;
    await new CommitMsgHook(COMMIT_MSG_PATH, {
      readFileSync: () => TITLE,
      execSync: (command, options) => {
        if (command.includes("MERGE_HEAD")) return "no\n";
        if (command.startsWith("git diff --cached -U0")) {
          diffCmd = command;
          diffMaxBuffer = options?.maxBuffer;
          return "";
        }
        return "task/mt-4747";
      },
    }).run();
    expect(diffCmd).toContain("-M");
    expect(diffCmd).toContain("--diff-filter=MR");
    expect(diffMaxBuffer).toBeGreaterThan(1024 * 1024);
  });
});
