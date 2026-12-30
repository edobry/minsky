import { test, expect } from "bun:test";
import { deliverClaudeAgent } from "./claude-agent";
import { fixture, packet, prompt, trace } from "./claude-agent-fixture";
import { checkReviewInput } from "./claude-agent-review";
import { withClaudeHooks } from "./claude-agent-bridge";

test("a task identifier without the assigned diff would require posting, so withhold before consumption", async () => {
  for (const reviewDiff of [undefined, "/tmp/unrelated.diff"]) {
    const input = packet();
    input.agentType = input.handoff.launch.subagent_type = "reviewer";
    const { route, observed, host } = fixture(input, prompt);
    Object.assign(route, { deliverable: "findings", publicationControlled: false, reviewDiff });
    const result = await deliverClaudeAgent(input, host);
    expect(result).toMatchObject({
      state: "unavailable",
      reason: expect.stringContaining("assigned diff"),
    });
    expect(observed.consumed).toBe(0);
    expect(observed.calls).toBe(0);
  }
});

test("private findings register the live veto on review submission and reject a posted result", async () => {
  const input = packet();
  input.agentType = input.handoff.launch.subagent_type = "auditor";
  const { route, host, evidence, lease } = fixture(input, prompt);
  route.deliverable = "findings";
  route.publicationControlled = false;
  const run = lease.run;
  let denied = false;
  lease.run = async (value, observer) => {
    await run(value, observer);
    await withClaudeHooks(observer, async ({ settings }) => {
      const rule = JSON.parse(settings).hooks.PreToolUse[0].matcher;
      denied = new RegExp(rule).test("mcp__minsky__session_pr_review_submit");
    });
    const report: Record<string, unknown> = {
      ...evidence,
      tools: [...evidence.tools.slice(0, 3), "session_pr_review_submit"],
    };
    for (const key of ["commit", "remote", "prHead", "draft"]) delete report[key];
    return report;
  };
  const result = await deliverClaudeAgent(input, host);
  expect(denied).toBeTrue();
  expect(result.state).toBe("reconcile");
});

test("the private pre-action check actually refuses the submission before the named effect", async () => {
  const input = packet();
  const { route, host, lease } = fixture(input, prompt);
  route.deliverable = "findings";
  route.publicationControlled = false;
  let exit: number | undefined;
  lease.run = async (_input, observer) => {
    await withClaudeHooks(observer, async ({ settings, executable, address }) => {
      const name = "mcp__minsky__session_pr_review_submit";
      const matcher = new RegExp(JSON.parse(settings).hooks.PreToolUse[0].matcher);
      expect(matcher.test(name)).toBeTrue();
      expect(matcher.test("mcp__minsky__session_pr_review_context")).toBeFalse();
      expect(matcher.test("mcp__minsky__session_read_file")).toBeFalse();
      const row = { ...trace(prompt).before, tool_name: name, tool_input: {} };
      const relay = Bun.spawn([process.execPath, executable, address], {
        stdin: new Blob([JSON.stringify(row)]),
        stdout: "pipe",
        stderr: "pipe",
      });
      exit = await relay.exited;
    });
  };
  expect((await deliverClaudeAgent(input, host)).state).toBe("reconcile");
  expect(exit).toBe(2);
});

test("diff section approval uses an independent exact assigned path", () => {
  const file = "/tmp/review.diff";
  expect(checkReviewInput("reviewer", `Review ${file} lines 12–47.`, file)).toBeTrue();
  for (const token of [`${file}.backup`, `/parent${file}`, `${file}/subdir`]) {
    expect(checkReviewInput("reviewer", `Review ${token} here.`, file)).toBeFalse();
  }
  expect(checkReviewInput("auditor", file, file)).toBeFalse();
});

test("private findings stop a default update and public review actions before execution", async () => {
  const input = packet();
  input.agentType = input.handoff.launch.subagent_type = "auditor";
  const { route, host, lease } = fixture(input, prompt);
  Object.assign(route, { deliverable: "findings", publicationControlled: false });
  const reached: string[] = [];
  let refusal: number | undefined;
  lease.run = async (_input, observer) => {
    await withClaudeHooks(observer, async ({ settings, executable, address }) => {
      const matcher = new RegExp(JSON.parse(settings).hooks.PreToolUse[0].matcher);
      for (const action of [
        "session_update",
        "session_pr_approve",
        "session_pr_check_run_submit",
        "session_pr_close",
        "session_pr_merge",
        "session_pr_review_dismiss",
        "session_pr_review_thread_resolve",
      ]) {
        const name = `mcp__minsky__${action}`;
        if (!matcher.test(name)) reached.push(action);
      }
      for (const read of ["session_pr_checks", "session_pr_review_context", "git_status"]) {
        expect(matcher.test(`mcp__minsky__${read}`)).toBeFalse();
      }
      const row = {
        ...trace(prompt).before,
        tool_name: "mcp__minsky__session_update",
        tool_input: {},
      };
      if (matcher.test(row.tool_name)) {
        const relay = Bun.spawn([process.execPath, executable, address], {
          stdin: new Blob([JSON.stringify(row)]),
          stdout: "pipe",
          stderr: "pipe",
        });
        refusal = await relay.exited;
      }
    });
  };
  expect((await deliverClaudeAgent(input, host)).state).toBe("reconcile");
  expect(reached).toEqual([]);
  expect(refusal).toBe(2);
});
