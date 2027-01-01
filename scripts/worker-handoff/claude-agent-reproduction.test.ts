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

const ordinary = () => new ChildWork(session, cwd, role);

test("ordinary publication needs a healthy child even without a reproduction plan", () => {
  for (const action of ["session_update", "session_commit", "git_push", "session_pr_create"]) {
    const call = { ...commit, tool_name: `mcp__minsky__${action}` };
    expect(ordinary().beforePublication(call)).toBeTrue();
    const failed = ordinary();
    failed.record({ ...before, tool_name: "mcp__minsky__validate_typecheck" });
    expect(failed.beforePublication(call)).toBeFalse();
    expect(failed.check(child)).toBeUndefined();
  }
});

test("a publication veto names the actual cause and remains binding for the return", () => {
  const cases = [
    { change: { tool_name: "mcp__minsky__session_pr_merge" }, reason: "publication-duty-mismatch" },
    { change: { agent_type: "reviewer" }, reason: "wrong-role-or-context" },
    { change: { agent_id: "" }, reason: "missing-child-fields" },
    { change: {}, reason: "owner-or-evidence-changed", current: false },
    { change: {}, reason: "unconfirmed-reproduction", planned: true },
  ];
  for (const example of cases) {
    const failures: string[] = [];
    const work = new ChildWork(
      session,
      cwd,
      role,
      (_, why) => {
        if (why) failures.push(why);
      },
      example.planned ? plan : undefined
    );
    expect(
      work.beforePublication({ ...commit, ...example.change }, example.current ?? true)
    ).toBeFalse();
    expect(failures).toEqual([example.reason]);
    expect(work.beforePublication(commit)).toBeFalse();
    expect(failures).toEqual([example.reason]);
    expect(work.check(child)).toBeUndefined();
  }
});

test("parent actions stay forbidden before and after a successful reproduction", () => {
  for (const tool_name of [
    "mcp__minsky__session_pr_merge",
    "mcp__minsky__session_pr_approve",
    "mcp__minsky__session_pr_review_submit",
    "mcp__github__pull_request_review_write",
    "mcp__other__session_commit",
  ]) {
    for (const create of [ordinary, expected]) {
      const guarded = create();
      const missed = create();
      if (create === expected) {
        for (const work of [guarded, missed]) {
          work.record(before);
          work.record(after);
          expect(work.reproductionProof()).toBeDefined();
        }
      }
      expect(guarded.beforePublication({ ...commit, tool_name })).toBeFalse();
      expect(guarded.check(child)).toBeUndefined();
      missed.record({ ...commit, tool_name, hook_event_name: "PostToolUse" });
      expect(missed.check(child)).toBeUndefined();
    }
  }
});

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

test("a separate denial or failed nested tool result survives later correct tools", () => {
  const sample = {
    hook_event_name: "PostToolUse",
    session_id: session,
    cwd: "/assigned",
    agent_id: child,
    agent_type: "implementer",
    tool_use_id: "read",
    tool_name: "mcp__minsky__session_read_file",
    tool_response: { success: true },
  };
  for (const bad of [
    { hook_event_name: "PermissionDenied" },
    { hook_event_name: "PostToolUseFailure" },
    { agent_id: "another" },
    { agent_type: "reviewer" },
    { session_id: "elsewhere" },
    { cwd: "/other" },
    { tool_response: { success: false } },
    { tool_response: { isError: true } },
    { tool_response: { result: { exitCode: 1 } } },
    { tool_response: { content: [{ type: "text", text: '{"timedOut":true}' }] } },
  ]) {
    const work = new ChildWork(session, "/assigned", "implementer");
    work.record({ ...sample, ...bad });
    work.record({ ...sample, tool_use_id: "another" });
    expect(work.check(child)).toBeUndefined();
  }
  const work = new ChildWork(session, "/assigned", "implementer");
  work.record(sample);
  expect(work.check(child)).toEqual(["session_read_file"]);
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
