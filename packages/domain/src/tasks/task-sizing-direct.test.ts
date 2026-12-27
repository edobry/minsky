import { describe, expect, test } from "bun:test";
import { directCollector } from "./task-sizing-direct";
import type { FeedbackTask } from "./task-sizing-feedback";

const owner = "01000000-0000-7001-8800-000000000001";
const workspace = "01000000-0000-7001-8800-000000000002";
const thread = "01000000-0000-7001-8800-000000000003";
const when = "2026-12-26T01:00:00.000Z";
const now = Date.parse(when);
const taskId = "mt#445";
const other = "mt#446";
const task: FeedbackTask = {
  taskId,
  ready: now - 1,
  forecast: {},
  status: "DONE",
  pulls: [],
  launches: [],
  workspaces: [{ id: workspace, owner, started: now - 5 }],
};
const model = "claude-sonnet-5-6";
const codexModel = "gpt-6.3-astra";
const callName = "mcp__minsky__session_exec";
const conversation = "turn0";
const call = (input: object) => ({ type: "tool_use", name: callName, input });
function claude(id: string, content: object[], agentId?: string, output = 10) {
  return JSON.stringify({
    type: "assistant",
    timestamp: when,
    sessionId: owner,
    agentId,
    isSidechain: !!agentId,
    message: {
      id,
      model,
      content,
      usage: { input_tokens: 30, output_tokens: output, cache_read_input_tokens: 20 },
    },
  });
}
function event(type: string, payload: object) {
  return JSON.stringify({ type, payload, timestamp: when });
}
const start = event("event_msg", { type: "task_started", turn_id: conversation });
const finish = event("event_msg", { type: "task_complete", turn_id: conversation });
const charge = (id: string, threadId = owner, turn = conversation, amount = 40) =>
  event("token_usage_record", {
    thread_id: threadId,
    turn_id: turn,
    response_id: id,
    model: codexModel,
    usage: { input_tokens: 30, output_tokens: 10, cached_input_tokens: 5, total_tokens: amount },
    thread_token_usage: { total_tokens: 500000 },
  });
const tool = (input: string) =>
  event("response_item", { type: "custom_tool_call", name: "exec", input });
const operation = tool(`await tools.${callName}({task:"${taskId}",command:"pwd"})`);

describe("response-level task measurements", () => {
  test("counts only identifiable parent Claude tool messages and takes the final streaming usage once", () => {
    const d = directCollector([task]);
    const log = d.claude(owner);
    const entry = claude("one", [call({ sessionId: workspace })]);
    log.push(entry);
    log.push(claude("one", [call({ task: taskId })], undefined, 30));
    log.push(claude("fork", [call({ task: taskId })], "another"));
    log.push(claude("mixed", [call({ task: taskId }), call({ task: other })]));
    log.push(claude("comment", [{ type: "text", text: taskId }]));
    log.push(claude("private", [call({ task: taskId })]).replace(model, "private-account"));
    log.finish();
    expect(d.results()).toEqual([
      { source: "claude", origin: "creator", at: now, model, taskId, tokens: 80 },
    ]);
  });
  test("a second streamed action can disqualify a previously matched message", () => {
    const d = directCollector([task]);
    const log = d.claude(owner);
    log.push(claude("one", [call({ task: taskId })]));
    log.push(claude("one", [call({ task: other })]));
    log.finish();
    expect(d.results()).toEqual([]);
  });
  test("counts one same-turn Codex receipt for an explicit operation, excluding cache overlap and cumulative usage", () => {
    const d = directCollector([task]);
    const log = d.codex(owner, owner);
    for (const line of [start, operation, charge("one"), charge("one"), charge("no-call"), finish])
      log.push(line);
    log.finish();
    expect(d.results()).toEqual([
      { source: "codex", origin: "creator", model: codexModel, taskId, at: now, tokens: 40 },
    ]);
  });
  test("does not charge parent copies, extra task references, torn records or a subsequent turn", () => {
    const d = directCollector([task]);
    const log = d.codex(owner, owner);
    for (const line of [
      operation,
      start,
      charge("before"),
      operation,
      charge("child", thread),
      operation,
      charge("other-turn", owner, "elsewhere"),
      tool(taskId),
      charge("prose"),
      operation,
      tool(other),
      charge("shared"),
      operation,
      charge("bad", owner, conversation, 99),
      operation,
      "{",
      charge("torn"),
      operation,
      finish,
      start,
      charge("after"),
    ])
      log.push(line);
    log.finish();
    expect(d.results()).toEqual([]);
  });
  test("a mixed duplicate vetoes the attributed copy in both orders and across files", () => {
    const shared = tool(`await tools.${callName}({task:"${taskId}",command:"check ${other}"})`);
    const key = "shared-copy";
    for (const order of [
      [operation, shared],
      [shared, operation],
    ]) {
      const codex = directCollector([task]);
      const claudeFiles = directCollector([task]);
      for (const action of order) {
        const reader = codex.codex(owner, owner);
        for (const row of [start, action, charge(key), finish]) reader.push(row);
        reader.finish();
        const child = claudeFiles.claude(owner);
        const calls = [call({ task: taskId })];
        if (action === shared) calls.push(call({ task: other }));
        child.push(claude(key, calls));
        child.finish();
      }
      expect(codex.results()).toEqual([]);
      expect(codex.shared()).toEqual([{ taskId, at: now, source: "codex" }]);
      expect(claudeFiles.results()).toEqual([]);
      expect(claudeFiles.shared()).toEqual([{ taskId, at: now, source: "claude" }]);
    }
  });

  test("a partial child only supplies individually matched charges on the owning thread", () => {
    const d = directCollector([task]);
    const log = d.codex(owner, thread);
    for (const line of [start, operation, charge("work", thread), charge("context", thread)])
      log.push(line);
    log.finish();
    expect(d.results()).toEqual([
      { source: "codex", origin: "worker", model: codexModel, taskId, at: now, tokens: 40 },
    ]);
  });
  test("rejects an unrelated creator, even on a matching workspace", () => {
    const d = directCollector([task]);
    const log = d.codex(thread, thread);
    for (const line of [start, operation, charge("one", thread)]) log.push(line);
    log.finish();
    expect(d.results()).toEqual([]);
  });
});
test("records that a Claude message was shared without allocating any of its tokens", () => {
  const d = directCollector([task]);
  const log = d.claude(owner);
  log.push(claude("one", [call({ task: taskId }), call({ task: other })]));
  log.finish();
  expect(d.results()).toEqual([]);
  expect(d.shared()).toEqual([{ taskId, at: now, source: "claude" }]);
});
test("recognizes an addressed Codex call inside the output wrapper and rejects a string literal or a second call", () => {
  const d = directCollector([task]);
  const log = d.codex(owner, owner);
  const action = `await tools.${callName}({task:"${taskId}",command:"pwd"})`;
  for (const line of [
    start,
    tool(`text((${action}).content[0].text)`),
    charge("one"),
    tool(`text('${action}')`),
    charge("two"),
    tool(`${action};${action}`),
    charge("three"),
  ])
    log.push(line);
  log.finish();
  expect(d.results()).toEqual([
    { source: "codex", origin: "creator", model: codexModel, taskId, at: now, tokens: 40 },
  ]);
});
test("a Codex reader publishes no charges until the whole stream has been read", () => {
  const d = directCollector([task]);
  const log = d.codex(owner, owner);
  for (const line of [start, operation, charge("one")]) log.push(line);
  expect(d.results()).toEqual([]);
  log.finish();
  expect(d.results()).toHaveLength(1);
});

describe("executed operations in a Codex response", () => {
  const callId = "exec-id";
  const input = event("response_item", {
    type: "custom_tool_call",
    call_id: callId,
    name: "exec",
    input: 'await run(load("key"))',
  });
  const returned = (id: string) =>
    event("response_item", { type: "custom_tool_call_output", call_id: id });
  const operationResult = (
    args: object,
    target = owner,
    turn = conversation,
    toolName = "session_exec"
  ) =>
    event("event_msg", {
      type: "item_completed",
      thread_id: target,
      turn_id: turn,
      item: {
        type: "McpToolCall",
        server: "minsky",
        status: "completed",
        tool: toolName,
        arguments: args,
      },
    });
  const action = operationResult({ sessionId: workspace });
  const rows = [start, input, charge("one")];
  const collect = (lines: string[], tasks: FeedbackTask[] = [task]) => {
    const d = directCollector(tasks);
    const log = d.codex(owner, owner);
    for (const l of lines) log.push(l);
    log.finish();
    return d;
  };
  test("uses resolved parameters of the matching tool call and can see an earlier task lookup", () => {
    expect(collect([...rows, action, returned(callId), finish]).results()).toEqual([
      { source: "codex", origin: "creator", model: codexModel, taskId, at: now, tokens: 40 },
    ]);
    const before = {
      ...task,
      created: now - 10,
      workspaces: [{ id: workspace, owner, started: now + 1 }],
    };
    expect(
      collect(
        [
          ...rows,
          operationResult({ taskId }, owner, conversation, "tasks_spec_get"),
          returned(callId),
        ],
        [before]
      ).results()
    ).toHaveLength(1);
    expect(collect([...rows, action, returned(callId)], [before]).results()).toEqual([]);
  });
  test("rejects response boundaries, ambiguous tools, torn or foreign executions", () => {
    for (const events of [
      [action],
      [action, returned("other")],
      [action, input, returned(callId)],
      [operationResult({ taskId }, thread), returned(callId)],
      [operationResult({ taskId }, owner, "other"), returned(callId)],
      [action, finish, returned(callId)],
      [action, "{", returned(callId)],
      [action, charge("two"), returned(callId)],
      [action, operationResult({ task: other }), returned(callId)],
      [action, operationResult({}, "other"), returned(callId)],
    ]) {
      expect(collect([...rows, ...events]).results()).toEqual([]);
    }
    expect(
      collect([...rows, action, operationResult({ task: other }), returned(callId)]).shared()
    ).toEqual([{ source: "codex", at: now, taskId }]);
  });
  test("a repeated charge with conflicting task attribution is discarded", () => {
    const same = returned(callId);
    expect(
      collect(
        [...rows, action, same, ...rows, operationResult({ task: other }), same],
        [task, { ...task, taskId: other, workspaces: [{ id: thread, owner, started: now - 1 }] }]
      ).results()
    ).toEqual([]);
  });
});
