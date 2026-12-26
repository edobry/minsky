import { expect, test } from "bun:test";
import { runStandingGoal, type StandingGoalDeps } from "./standing-goal";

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
