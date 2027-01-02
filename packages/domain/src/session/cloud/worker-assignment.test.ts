import { describe, expect, test } from "bun:test";

import { writeWorkerAssignment } from "./worker-assignment";

const TEXT = writeWorkerAssignment({
  taskId: "mt#4242",
  title: "An invented task",
  instructions: "Keep the old name.",
});

describe("the assignment of a cloud worker", () => {
  test.each([
    ["who the worker is", "You are the implementer of the Minsky task mt#4242, An invented task."],
    ["that nobody answers", "Nobody answers questions here"],
    ["how to call Minsky", "bun scripts/cloud-workspace/minsky.ts"],
    ["the list of tools", "--list"],
    ["arguments from a file", "--args-file"],
    ["the task", "tasks_spec_get"],
    ["the memories", "memory_search"],
    ["the newest main", "newest main"],
    ["the branch", "claude/mt-4242"],
    ["the Git guard's exception", "MINSKY_HOOK_OVERRIDE=block-git-gh-cli"],
    ["that the exception is for nothing else", "and for nothing else"],
    ["test first", "test first"],
    ["the affected tests", "affected tests"],
    ["the type check", "type check"],
    ["the linter", "linter"],
    ["the ordinary hooks", "ordinary hooks"],
    ["the commit message", "Co-Authored-By: Claude <noreply@anthropic.com>"],
    ["the workspace", 'session_update with {"task":"mt#4242","branch":"claude/mt-4242"}'],
    ["the pull request", "session_pr_create"],
    ["the pull request's type", "`type` (feat, fix, docs, refactor, test or chore)"],
    ["the report", "## Worker report, <UTC time>"],
    ["its length", "at most 15 lines"],
    ["an early stop", "also when you stop early"],
    ["how the report is written", "tasks_spec_patch"],
    ["no merge", "Do not merge"],
    ["no secret", "print no secret"],
    ["no check off", "switch off or skip no hook, test or check"],
  ])("says %s", (_point, words) => {
    expect(TEXT).toContain(words);
  });

  test("ends with the caller's instructions", () => {
    expect(TEXT.endsWith("Keep the old name.")).toBe(true);
  });

  test("has no such part without instructions", () => {
    const plain = writeWorkerAssignment({ taskId: "mt#4242", title: "An invented task" });

    expect(plain).not.toContain("From the caller");
  });
});
