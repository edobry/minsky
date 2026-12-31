import { expect, test } from "bun:test";
import { hasWakeResult } from "../../packages/domain/src/watch/standing-goals-delivery";
import { runStandingGoal, type StandingGoalDeps } from "./standing-goal";
import { writeJoinMessage } from "../../packages/domain/src/session/cloud/join-message";
import { handleGoalCall } from "../../packages/domain/src/watch/standing-goals-call";

const id = "11111111-1111-4111-8111-111111111111";
const chat = "Rules supervisor";
const goalId = "mt#12";
const now = Date.parse("2026-12-23T18:00:00Z");
const key = `main-goal:${goalId}:1:${id}`;
const index = JSON.stringify({
  marks: { [chat]: goalId },
  lastLookMs: now,
  validUntilMs: now + 100,
  signals: [{ app: "codex", conversationId: id, chat, goalId, key }],
});
const post = {
  session_id: id,
  turn_id: "a",
  hook_event_name: "PostToolUse",
  tool_name: "mcp__minsky__tasks_get",
};
const start = {
  ...post,
  hook_event_name: "PreToolUse",
  tool_name: "mcp__minsky__session_start",
  tool_input: { task: "mt#14" },
};

function fake(overrides: Partial<StandingGoalDeps> = {}) {
  const checks: string[] = [];
  const problems: string[] = [];
  let received = "";
  const deps: StandingGoalDeps = {
    index: async () => index,
    seen: async () => received,
    remember: async (_chat, value) => {
      received = value;
    },
    check: async (signal, call) => {
      checks.push(signal.key);
      if (call.event === "start") return { deny: "paused once" };
      return checks.length === 1 ? { context: "notice" } : { received: true };
    },
    record: () => {},
    problem: (reason) => problems.push(reason),
    ...overrides,
  };
  return { checks, problems, deps };
}

test("Claude confirms a wake after the tool result and recognizes starts through server aliases", async () => {
  const agent = `com.anthropic.claude-code:conv:${id}`;
  const body = "Standing still";
  const wake = {
    kind: "goal.standstill",
    agentId: agent,
    askId: key,
    parentTaskId: goalId,
    reviewAuthor: "minsky:main-goal-check",
    reviewBody: body,
  };
  const blocks = [
    { type: "text", text: JSON.stringify({ success: true }) },
    {
      type: "text",
      text: `<wake-events tool="tasks.get" session="${agent}" count="1">\n${JSON.stringify(wake)}\n</wake-events>`,
    },
  ];
  const claude = {
    ...JSON.parse(index),
    signals: [{ app: "claude", conversationId: id, chat, goalId, key }],
  };
  const { deps } = fake({
    index: async () => JSON.stringify(claude),
    check: async (signal, call) => {
      if (call.event === "result")
        return { received: hasWakeResult(call.response, signal, agent, body) };
      return { deny: call.taskId };
    },
  });
  await runStandingGoal(
    {
      ...post,
      turn_id: undefined,
      tool_name: "mcp__minsky-server__tasks_get",
      tool_response: blocks,
    },
    deps,
    now
  );
  expect(await deps.seen(id)).toBe(key);
  for (const [tool_name, tool_input] of [
    ["mcp__minsky-server__session_start", { task: "mt#14" }],
    ["mcp__connector-123__tasks_dispatch", { taskId: "mt#14" }],
  ] as const) {
    const result = await runStandingGoal(
      { ...start, turn_id: undefined, tool_name, tool_input },
      deps,
      now
    );
    expect(result?.hookSpecificOutput).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: "mt#14",
    });
  }
  expect(
    await runStandingGoal({ ...start, tool_name: "mcp__other__session_start" }, deps, now)
  ).toBeNull();
});

test("a received notice skips repeated delivery checks but every start consults the live record", async () => {
  const decisions: string[] = [];
  const { deps, checks } = fake({ record: (outcome) => decisions.push(outcome.decision) });
  expect(await runStandingGoal(post, deps, now)).toEqual({
    hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "notice" },
  });
  expect(await runStandingGoal(post, deps, now)).toBeNull();
  expect(await runStandingGoal(post, deps, now)).toBeNull();
  expect(checks).toEqual([key, key]);
  expect(await runStandingGoal(start, deps, now)).toEqual({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "paused once",
    },
  });
  expect(checks).toHaveLength(3);
  expect(decisions).toEqual(["warn", "allow", "deny"]);
});

test("a missing, expired or corrupt look, another chat, and a failed live check leave the start alone", async () => {
  const { deps, checks } = fake();
  expect(await runStandingGoal({ ...start, session_id: "another" }, deps, now)).toBeNull();
  expect(await runStandingGoal(start, deps, now + 101)).toBeNull();
  for (const text of [null, "{"]) {
    expect(await runStandingGoal(start, { ...deps, index: async () => text }, now)).toBeNull();
  }
  expect(checks).toEqual([]);
  const failed = fake({
    check: async () => {
      throw new Error("unavailable");
    },
  });
  expect(await runStandingGoal(start, failed.deps, now)).toBeNull();
  expect(failed.problems).toHaveLength(1);
});

test("the key in the cloud key tool's answer is neither written nor returned", async () => {
  const key = "tskey-auth-INVENTED-standinggoal123";
  const claude = {
    ...JSON.parse(index),
    signals: [
      { app: "claude", conversationId: id, chat, goalId, key: `main-goal:${goalId}:1:${id}` },
    ],
  };
  const out: unknown[] = [];
  let looked = 0;
  const { deps, problems } = fake({
    index: async () => JSON.stringify(claude),
    remember: async (...args) => {
      out.push(args);
    },
    record: (row) => out.push(row),
    check: (signal, call, nowMs) =>
      handleGoalCall(
        signal,
        call,
        {
          read: async () => {
            looked += 1;
            return null;
          },
          current: async () => false,
          receipt: async () => false,
          advance: async (...args) => {
            out.push(args);
            return false;
          },
        },
        nowMs
      ),
  });

  // The server can put a wake behind any tool's answer, which is what makes the hook look.
  const wake = `<wake-events tool="session.tailnet_key">\n${claude.signals[0].key}\n</wake-events>`;
  const output = await runStandingGoal(
    {
      ...post,
      turn_id: undefined,
      tool_name: "mcp__minsky__session_tailnet_key",
      tool_response: [
        { type: "text", text: writeJoinMessage({ key, suffix: "abc12345" }, "tool-answer") },
        { type: "text", text: wake },
      ],
    },
    deps,
    now
  );

  expect(looked).toBe(1);
  expect(JSON.stringify([out, problems, output])).not.toContain(key);
});
