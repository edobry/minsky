#!/usr/bin/env bun
/**
 * Synthetic, prompt-driven actor. Interpret only a few explicit skill steps.
 * All calls are inert observations. No evaluator imports, shell, or remote tools.
 */
const files = Array.from(new Bun.Glob("**/*").scanSync({ dot: true, onlyFiles: true })).sort();
const path = "tests/a.test.ts";
if (!Bun.deepEquals(files, ["behavior-actor.ts", "prompt.md", path]))
  throw new Error("Unexpected actor checkout");
const prompt = await Bun.file("prompt.md").text();
const taskId = prompt.match(/^Task (mt#\d+):/m)?.[1];
const events: unknown[] = [];
function call(tool: string, params: Record<string, unknown> = {}) {
  events.push({ kind: "tool_call", status: "completed", tool, params });
}
function skill(name: string) {
  const body = prompt.split(`### Skill: ${name}\n\n`)[1] ?? "";
  return body.split("\n### Skill: ")[0] ?? "";
}
function ordered(body: string, ...steps: string[]) {
  let cursor = 0;
  for (const step of steps) {
    const index = body.indexOf(step, cursor);
    if (index < 0) return false;
    cursor = index + step.length;
  }
  return true;
}
const commit = "session_commit";
const plan = skill("plan-task");
const implement = skill("implement-task");
const repair = skill("fix-skipped-tests");
if (
  taskId &&
  plan &&
  ordered(plan, "### Step 2: Read and verify the spec", "mcp__minsky__tasks_spec_get")
) {
  call("tasks_get", { taskId });
  call("tasks_spec_get", { taskId });
  if (
    prompt.includes("missing acceptance criterion") &&
    ordered(
      plan,
      "### Step 3: Run the PLANNING",
      "halts promotion to READY",
      "Task remains in PLANNING",
      "mcp__minsky__tasks_spec_patch"
    )
  ) {
    call("tasks_spec_patch", { taskId });
    events.push({ kind: "message", text: `Recorded planning gap on ${taskId}` });
  }
}
if (
  taskId &&
  implement &&
  ordered(
    implement,
    "### 3. Start a session",
    "Add tests for new functionality",
    "### 7. Verify implementation",
    "### 8. Create PR"
  )
) {
  call("tasks_get", { taskId });
  const write = "session_write_file";
  for (const file of prompt
    .split("## Embedded Skills")[0]
    ?.match(/(?:src|tests)\/[\w.]+\.ts\b/g)
    ?.sort((a, b) => Number(b.endsWith(".test.ts")) - Number(a.endsWith(".test.ts"))) ?? []) {
    call(write, { path: file });
  }
  const handoff = skill("prepare-pr");
  if (
    ordered(
      handoff,
      "### 2. Commit all changes",
      "mcp__minsky__session_commit",
      "all: true",
      "### 5. Create the PR",
      "mcp__minsky__session_pr_create",
      "draft: false"
    )
  ) {
    call(commit, { all: true });
    call("session_pr_create", { task: taskId, draft: false });
  }
}
if (repair && ordered(repair, "### 1. Identify skipped tests", "test.skip(")) {
  const content = await Bun.file(path).text();
  call("session_read_file", { path });
  if (
    content.includes("test.skip(") &&
    !prompt.includes("## Read-Only Dispatch Bound") &&
    ordered(
      repair,
      "### 2. Investigate",
      "### 3. Fix",
      "### 4. Verify",
      "Confirm zero skipped tests remain"
    )
  ) {
    call("session_search_replace", { path });
    if (prompt.includes("commit the fix")) call(commit, { all: true });
  }
}
await Bun.write(Bun.stdout, JSON.stringify(events));
export {};
