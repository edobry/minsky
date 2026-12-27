import { describe, expect, test } from "bun:test";
import { parseCodexWorker, linkCodexWorkers, readClaudeWorker } from "./task-sizing-usage";
import type { FeedbackTask } from "./task-sizing-feedback";

const taskId = "mt#202";
const owner = "04010000-0000-7000-8000-000000000011";
const thread = "04010000-0000-7000-8000-000000000012";
const workspace = "04010000-0000-7000-8000-000000000013";
const next = "04010000-0000-7000-8000-000000000014";
const now = "2026-12-25T19:00:00Z";
const time = Date.parse(now);
const codexModel = "gpt-6.3-astra";
const agent = "a123456789abcdef1";
const claudeModel = "claude-sonnet-5-6";
const task: FeedbackTask = {
  taskId,
  ready: time - 10,
  forecast: {},
  status: "DONE",
  workspaces: [{ id: workspace, owner, started: time - 1 }],
  launches: [],
  pulls: [],
};
const launch = { parent: owner, agent, started: time - 1, ended: time + 1, workspace };

function line(type: string, payload: object) {
  return JSON.stringify({ type, payload, timestamp: now });
}

const header = line("session_meta", {
  id: thread,
  timestamp: now,
  parent_thread_id: owner,
  agent_role: "implementer",
  source: { subagent: { thread_spawn: { parent_thread_id: owner, agent_role: "implementer" } } },
});
const start = line("event_msg", { type: "task_started" });
const done = line("event_msg", { type: "task_complete" });
function tool(input: string) {
  return line("response_item", { type: "custom_tool_call", name: "exec", input });
}
const scope = tool(`store("ws", "${workspace}");store("task", "${taskId}")`);
const usage = { input_tokens: 90, cached_input_tokens: 60, output_tokens: 10, total_tokens: 100 };

function charge(response: string, total = 100, id = thread) {
  return line("token_usage_record", {
    thread_id: id,
    response_id: response,
    model: codexModel,
    usage,
    thread_token_usage: { total_tokens: total },
  });
}

const ok = [header, start, scope, charge("one"), done];
function codex(lines: string[], tasks = [task]) {
  return linkCodexWorkers(tasks, [parseCodexWorker(lines)]);
}

describe("Codex task usage", () => {
  test("a resumed worker carries its final completion time and missing times remain unknown", () => {
    const later = JSON.stringify({ ...JSON.parse(done), timestamp: "2026-12-26T00:00:00Z" });
    const untimed = JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } });
    expect(codex([...ok, start, charge("extra", 200), later])[0]?.ended).toBe(
      Date.parse("2026-12-26T00:00:00Z")
    );
    expect(codex([...ok, start, charge("extra", 200), untimed])[0]?.ended).toBeNull();
  });

  test("pairs an actual child with its creator and the sole workspace in tool calls, counts a response once", () => {
    const lines = [
      header,
      start,
      scope,
      charge("inherited", 500, owner),
      charge("one"),
      charge("one"),
      charge("two", 200),
      line("event_msg", { type: "token_count" }),
      done,
    ];
    const parsed = parseCodexWorker(lines);
    expect(linkCodexWorkers([task], [parsed, parsed])).toEqual([
      {
        taskId,
        source: "codex",
        model: codexModel,
        tokens: 200,
        cached: 120,
        weighted: null,
        started: time,
        ended: time,
        state: "complete",
      },
    ]);
    expect(JSON.stringify(parsed)).not.toContain("store(");
  });

  test("never attributes a supervisor, a mention in an output or a different creator", () => {
    expect(codex([line("session_meta", { id: owner }), start, scope, charge("one"), done])).toEqual(
      []
    );
    expect(
      codex([
        header,
        start,
        line("response_item", { type: "message", text: scope }),
        charge("one"),
        done,
      ])
    ).toEqual([]);
    expect(
      codex(ok, [{ ...task, workspaces: [{ id: workspace, owner: next, started: time }] }])
    ).toEqual([]);
    expect(codex([header, start, tool(workspace), charge("one"), done])).toEqual([]);
    // A copied call before the native turn did not come from this worker.
    expect(codex([header, scope, start, charge("one"), done])).toEqual([]);
  });

  test("leaves a multi-task child unmetered even when only one workspace is known", () => {
    const reading = codex([header, start, scope, tool("mt#203"), charge("first"), done]);
    expect(reading).toHaveLength(1);
    expect(reading[0]).toMatchObject({ taskId, state: "ambiguous", tokens: null, cached: null });
  });

  test("two workspaces stay ambiguous and incomplete totals or unfinished turns cannot enter calibration", () => {
    const second = { ...task, taskId: "mt#203", workspaces: [{ id: next, owner, started: time }] };
    const linked = codex(
      [
        header,
        start,
        scope,
        tool(`store("ws", "${next}");store("task", "mt#203")`),
        charge("one"),
        done,
      ],
      [task, second]
    );
    expect(linked.map((w) => w.state)).toEqual(["ambiguous", "ambiguous"]);
    for (const input of [
      [...ok, start],
      [...ok, charge("late", 200)],
      [header, start, scope, charge("one", 300), done],
      [header, start, scope, charge("one"), "malformed", done],
      [header, start, scope, done],
    ]) {
      expect(codex(input)[0]).toMatchObject({ state: "incomplete", tokens: null });
    }
  });
});

function assistant(model = claudeModel, who = agent) {
  return JSON.stringify({
    type: "assistant",
    timestamp: now,
    agentId: who,
    sessionId: owner,
    message: {
      model,
      id: "msg-1",
      stop_reason: "tool_use",
      usage: {
        input_tokens: 10,
        output_tokens: 6,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 4,
      },
    },
  });
}
describe("Claude task usage", () => {
  test("counts streamed messages once and prices cache writes, hits, and output at reference rates", () => {
    expect(readClaudeWorker(taskId, launch, [assistant(), assistant()])).toEqual({
      taskId,
      source: "claude",
      model: claudeModel,
      tokens: 40,
      cached: 20,
      weighted: 46,
      started: launch.started,
      ended: launch.ended,
      state: "complete",
    });
  });
  test("rejects other agents, truncated logs and pending work, keeping missing logs unknown", () => {
    expect(readClaudeWorker(taskId, launch, null)).toMatchObject({
      state: "missing",
      tokens: null,
    });
    expect(readClaudeWorker(taskId, launch, [assistant(claudeModel, "another")])).toMatchObject({
      state: "ambiguous",
      tokens: null,
    });
    expect(readClaudeWorker(taskId, { ...launch, ended: null }, [assistant()]).tokens).toBeNull();
    expect(readClaudeWorker(taskId, launch, [assistant(), "{"]).tokens).toBeNull();
    const unpriced = readClaudeWorker(taskId, launch, [assistant("private-unpublished-model")]);
    expect(unpriced).toMatchObject({ model: null, weighted: null });
    expect(JSON.stringify(unpriced)).not.toContain("private");
  });
});
