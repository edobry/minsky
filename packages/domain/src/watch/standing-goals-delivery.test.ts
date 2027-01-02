import { markPrompt } from "@minsky/shared/prompt-watermark";
import { expect, test } from "bun:test";
import {
  goalInvocation,
  selectSignal,
  hasWakeResult,
  hasCodexReceipt,
  type GoalSignal,
} from "./standing-goals-delivery";

const NOW = Date.parse("2026-12-26T10:00:00Z");
const ID = "11111111-1111-4111-8111-111111111111";
const CHAT = "Rules supervisor";
const APP = "codex";
const signal: GoalSignal = {
  chat: CHAT,
  app: APP,
  conversationId: ID,
  goalId: "mt#12",
  key: `main-goal:mt#12:1:${ID}:codex:rules:1`,
};
const memory = {
  lastLookMs: NOW,
  validUntilMs: NOW + 100,
  signals: [signal],
  marks: { [CHAT]: signal.goalId },
};

test("only a unique signal from a fresh, successful look reaches the exact main chat", () => {
  const caller = { app: APP, conversationId: ID } as const;
  expect(selectSignal(memory, caller, NOW)).toEqual(signal);
  expect(selectSignal(memory, { ...caller, app: "claude" }, NOW)).toBeNull();
  expect(selectSignal(memory, { ...caller, app: "grok" }, NOW)).toBeNull();
  expect(selectSignal(memory, { ...caller, conversationId: "other" }, NOW)).toBeNull();
  const grokSignal: GoalSignal = { ...signal, app: "grok" };
  const grokMemory = { ...memory, signals: [grokSignal] };
  expect(selectSignal(grokMemory, { app: "grok", conversationId: ID }, NOW)).toEqual(grokSignal);
  expect(selectSignal(grokMemory, { app: "codex", conversationId: ID }, NOW)).toBeNull();
  for (const bad of [
    { ...memory, lastLookMs: NOW + 1 },
    { ...memory, validUntilMs: NOW - 1 },
    { ...memory, signals: [signal, signal] },
    { ...memory, marks: {} },
    { ...memory, signals: undefined },
    {},
  ])
    expect(selectSignal(bad, caller, NOW)).toBeNull();
});

test("a receipt requires the exact addressed wake in a real tool result, not a quoted body", () => {
  const agent = `com.openai.codex:conv:${ID}`;
  const wake = {
    agentId: agent,
    kind: "goal.standstill",
    askId: signal.key,
    parentTaskId: signal.goalId,
    reviewBody: "Delivery",
    reviewAuthor: "minsky:main-goal-check",
  };
  const block = (row: unknown) => ({
    content: [
      {
        type: "text",
        text: `<wake-events tool="tasks.get" session="${agent}" count="1">\n${JSON.stringify(row)}\n</wake-events>`,
      },
    ],
  });
  expect(hasWakeResult(block(wake), signal, agent, wake.reviewBody)).toBe(true);
  expect(hasWakeResult(block(wake).content, signal, agent, wake.reviewBody)).toBe(true);
  for (const other of [
    block({ ...wake, agentId: "shared" }),
    block({ ...wake, askId: "earlier" }),
    block({ ...wake, agentId: "shared" }).content,
    block({ ...wake, reviewBody: "different" }),
    { content: [{ type: "text", text: JSON.stringify(wake) }] },
    undefined,
  ])
    expect(hasWakeResult(other, signal, agent, wake.reviewBody)).toBe(false);
});

test("only the complete Codex hook context recorded after the offer proves receipt", () => {
  const text = "An exact notice with a unique receipt.";
  const entry = (role: string, body: string, at = NOW) =>
    JSON.stringify({
      type: "response_item",
      timestamp: new Date(at).toISOString(),
      payload: { type: "message", role, content: [{ type: "input_text", text: body }] },
    });
  expect(hasCodexReceipt(entry("developer", text), text, NOW, NOW)).toBe(true);
  for (const other of [
    entry("user", text),
    entry("assistant", text),
    entry("developer", `${text}!`),
    entry("developer", text, NOW - 1),
    entry("developer", text, NOW + 1),
    "",
    "{bad",
  ]) {
    expect(hasCodexReceipt(other, text, NOW, NOW)).toBe(false);
  }
});

const start = {
  session_id: ID,
  turn_id: "turn",
  hook_event_name: "PreToolUse",
  tool_name: "mcp__minsky__session_start",
  tool_input: { task: "mt#18" },
};

test("Codex workspace and dispatch calls require a known target and the main chat", () => {
  const call = { event: "start", taskId: "mt#18" } as const;
  expect(goalInvocation(start, memory, NOW)).toEqual({ signal, call });
  const dispatch = { ...start, tool_name: "mcp__minsky__tasks_dispatch" };
  expect(goalInvocation({ ...dispatch, tool_input: { taskId: "mt#18" } }, memory, NOW)).toEqual({
    signal,
    call,
  });
  for (const bad of [
    { ...start, agent_id: "child" },
    { ...start, turn_id: undefined },
    { ...start, tool_input: { task: "unresolved" } },
    { ...start, tool_name: "mcp__other__session_start" },
    { ...dispatch, tool_input: { title: "mt#18" } },
    { ...start, tool_name: "spawn_agent", tool_input: { message: "encrypted" } },
  ])
    expect(goalInvocation(bad, memory, NOW)).toBeNull();
});

test("Claude worker targets come from the stamped header, never from task mentions", () => {
  const claude = { ...signal, app: "claude" as const };
  const index = { ...memory, signals: [claude] };
  const prompt = markPrompt(
    `You are working in Minsky session \`${ID}\`, checked out at /work.

Use the session-scoped file tools.

Task mt#15: Review work

See mt#18`,
    "session"
  );
  const agent = { session_id: ID, hook_event_name: "PreToolUse", tool_name: "Agent" };
  const invoke = (text: string) =>
    goalInvocation({ ...agent, tool_input: { prompt: text } }, index, NOW);
  expect(invoke(prompt)?.call).toEqual({ event: "start", taskId: "mt#15" });
  expect(invoke("Check mt#18")).toBeNull();
  expect(invoke(prompt.replace("mt#15", "mt#22"))).toBeNull();
});

test("only relevant PostToolUse calls wake the slow reader", () => {
  const post = { ...start, hook_event_name: "PostToolUse", tool_response: "ok" };
  expect(goalInvocation(post, memory, NOW)?.call).toEqual({ event: "result", response: "ok" });
  const claude = { ...post, turn_id: undefined };
  const index = { ...memory, signals: [{ ...signal, app: "claude" as const }] };
  expect(goalInvocation(claude, index, NOW)).toBeNull();
  const response = {
    content: [{ type: "text", text: `<wake-events tool="a">\n${signal.key}\n</wake-events>` }],
  };
  expect(goalInvocation({ ...claude, tool_response: response }, index, NOW)?.call).toEqual({
    event: "result",
    response,
  });
  expect(goalInvocation({ ...post, tool_name: "Read" }, memory, NOW)).toBeNull();
});
