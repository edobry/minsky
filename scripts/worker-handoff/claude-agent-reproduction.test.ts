import { expect, test } from "bun:test";
import { ChildWork } from "./claude-agent-outcome";

const session = "parent";
const cwd = "/assigned";
const child = "nested";
const workspace = "5d1f72d8-84e4-4432-ab89-1cc8fb92690e";
const file = "tests/domain/reads.test.ts";
const role = "implementer";
const command = `bun test --seed=3766163178 --timeout=15000 ./${file}`;
const plan = { workspace, file };

function exercise(red: boolean) {
  const output = [
    `${file}:`,
    "(pass) baseline [0.12ms]",
    ...(red ? ["error: expect(received).toEqual(expected)"] : []),
    `(${red ? "fail" : "pass"}) supports scoped reads [1.59ms]`,
    ` ${red ? 1 : 2} pass`,
    ` ${red ? 1 : 0} fail`,
    " 2 expect() calls",
    "Ran 2 tests across 1 file. [21.00ms]",
  ].join("\n");
  return {
    session_id: session,
    cwd,
    agent_id: child,
    agent_type: role,
    hook_event_name: "PostToolUse",
    tool_name: "mcp__minsky__session_exec",
    tool_input: { command, sessionId: workspace },
    tool_use_id: red ? "before" : "after",
    tool_response: {
      success: !red,
      exitCode: red ? 1 : 0,
      stdout: "bun test v1.5.0 (9749a871a)",
      stderr: output,
      workdir: cwd,
      timedOut: false,
      ...(red && { failureKind: "exit", error: `Command failed: ${command}\n\n${output}\n` }),
    },
  };
}

const before = exercise(true);
const after = exercise(false);
const expected = () => new ChildWork(session, cwd, role, undefined, plan);
const commit = {
  ...after,
  tool_name: "mcp__minsky__session_commit",
  hook_event_name: "PreToolUse",
  tool_use_id: "publish",
};

test("a preassigned reproduction needs the same passing assertion before publication or return", () => {
  const work = expected();
  work.record(before);
  expect(work.check(child)).toBeUndefined();
  work.record(after);
  expect(work.check(child)).toEqual(["session_exec", "session_exec"]);
  expect(work.beforePublication(commit)).toBe(true);
  expect(work.reproductionProof()).toMatchObject({ failed: 1, passed: 2 });
  expect(JSON.stringify(work.reproductionProof())).not.toContain("scoped reads");
});

test("an attempted publication before the fix or a denied action stays unresolved", () => {
  for (const action of ["session_commit", "git_push", "session_pr_create"]) {
    const work = expected();
    work.record(before);
    expect(work.beforePublication({ ...commit, tool_name: `mcp__minsky__${action}` })).toBe(false);
    work.record(after);
    expect(work.check(child)).toBeUndefined();
  }
});

test("only a positive stream of the exact approved test can identify a reproduction", () => {
  const ordinary = new ChildWork(session, cwd, role);
  ordinary.record(before);
  ordinary.record(after);
  expect(ordinary.check(child)).toBeUndefined();
  const input = before.tool_input;
  const result = before.tool_response;
  for (const override of [
    { tool_input: { ...input, sessionId: "elsewhere" } },
    { tool_input: { ...input, command: `${command} && extra` } },
    { tool_input: { ...input, command: "bun test other.test.ts" } },
    { tool_name: "other__session_exec" },
    { hook_event_name: "PermissionDenied" },
    { hook_event_name: "PostToolUseFailure" },
    { agent_id: "unrelated" },
    { tool_response: { ...result, denied: true } },
    { tool_response: { ...result, timedOut: true } },
    { tool_response: { ...result, failureKind: "timeout" } },
    { tool_response: { ...result, error: "setup" } },
    { tool_response: { ...result, exitCode: 2 } },
    { tool_response: { ...result, result: { success: false } } },
    { tool_response: { ...result, workdir: "/other" } },
    { tool_response: { ...result, isError: true } },
    { tool_response: { ...result, stderr: result.stderr.replace("Ran 2", "Ran 9") } },
    { tool_response: { ...result, stderr: result.stderr.replace("expect(received)", "setup") } },
    { tool_response: { ...result, stderr: "0 pass\n1 fail" } },
  ]) {
    const work = expected();
    work.record({ ...before, ...override });
    work.record(after);
    expect(work.check(child)).toBeUndefined();
  }
});

test("an MCP text result must agree with the structured result", () => {
  const content = [{ type: "text", text: JSON.stringify(before.tool_response) }];
  for (const contradict of [true, false]) {
    const work = expected();
    work.record({
      ...before,
      tool_response: {
        content,
        structuredContent: contradict ? after.tool_response : before.tool_response,
      },
    });
    work.record(after);
    expect(!!work.check(child)).toBe(!contradict);
  }
});

test("a different test, an earlier pass or a later failure cannot complete the pair", () => {
  const other = after.tool_response.stderr.replace("scoped reads", "something else");
  const early = { ...after, tool_use_id: "early" };
  const late = { ...before, tool_use_id: "late" };
  for (const events of [
    [before, { ...after, tool_response: { ...after.tool_response, stderr: other } }],
    [before, { ...after, tool_input: { ...after.tool_input, command: "bun test other.test.ts" } }],
    [early, before, after],
    [before, late, after],
    [before, after, late],
    [before, { ...after, agent_id: "sibling" }],
    [before, { ...after, tool_response: { success: true } }],
    [after],
  ]) {
    const work = expected();
    events.forEach((row) => work.record(row));
    expect(work.check(child)).toBeUndefined();
  }
});

const update = {
  ...commit,
  tool_name: "mcp__minsky__session_update",
  tool_use_id: "integrate",
};

test("a default update pushes and requires the confirmed test pair even if the preflight was lost", () => {
  for (const flags of [{}, { noPush: false }, { noPush: "true" }, { dryRun: 1 }]) {
    const input = { sessionId: workspace, ...flags };
    const work = expected();
    work.record(before);
    work.record({ ...update, hook_event_name: "PostToolUse", tool_input: input });
    work.record(after);
    expect(work.check(child)).toBeUndefined();

    const pending = expected();
    expect(pending.beforePublication({ ...update, tool_input: input })).toBeFalse();
    pending.record(before);
    pending.record(after);
    expect(pending.check(child)).toBeUndefined();
  }
  const verified = expected();
  verified.record(before);
  verified.record(after);
  expect(
    verified.beforePublication({ ...update, tool_input: { sessionId: workspace } })
  ).toBeTrue();
});

test("a preview or no-push integration may precede the required reproduction", () => {
  for (const flags of [{ noPush: true }, { dryRun: true }]) {
    const work = expected();
    const call = { ...update, tool_input: { sessionId: workspace, ...flags } };
    expect(work.beforePublication(call)).toBeTrue();
    work.record({ ...call, hook_event_name: "PostToolUse" });
    work.record(before);
    work.record(after);
    expect(work.check(child)).toEqual(["session_update", "session_exec", "session_exec"]);
    expect(work.beforePublication(commit)).toBeTrue();

    const refused = expected();
    expect(refused.beforePublication({ ...call, cwd: "/other" })).toBeFalse();
    expect(refused.beforePublication(call)).toBeFalse();
  }
});
