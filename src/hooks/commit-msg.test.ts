import { describe, expect, test } from "bun:test";
import { CommitMsgHook } from "./commit-msg";

const TITLE = "fix(mt#4747): Keep label lines in PR text";

function runHook(message: string) {
  return new CommitMsgHook("/fake/COMMIT_EDITMSG", {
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
