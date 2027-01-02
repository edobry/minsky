import { ChildWork } from "./claude-agent-outcome";
import { expect, test } from "bun:test";
import { deliverClaudeAgent, type WorkerInference } from "./claude-agent";
import { fixture, model, packet, prompt, trace } from "./claude-agent-fixture";

const base = Date.parse("2026-12-29T20:14:50.000Z");

function row(index: number, response: number) {
  const original = trace(prompt).inference;
  const block =
    index < 4
      ? { type: "thinking", thinking: "private" }
      : index < 30
        ? { type: "tool_use", id: `read-${index}`, name: "Read", input: { path: "work" } }
        : { type: "text", text: "Ready" };
  return {
    ...original,
    timestamp: new Date(base + 31 - index).toISOString(),
    uuid: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    request_id: `request-${response}`,
    message: { ...original.message, role: "assistant", id: `msg-${response}`, content: [block] },
  };
}

async function observe(rows: unknown[]) {
  const input = packet();
  const { host, events, lease } = fixture(input, prompt);
  const notices: WorkerInference[] = [];
  lease.onWorkerInference = (value) => {
    notices.push(value);
  };
  const run = lease.run;
  lease.run = async (command, observer) => {
    const result = await run(command, {
      ...observer,
      stream(event) {
        if (event !== events.inference) return observer.stream(event);
        for (const next of rows) observer.stream(next);
      },
    });
    observer.verified?.();
    return result;
  };
  const result = await deliverClaudeAgent(input, host);
  return { state: result.state, notices };
}

test("31 individually linked assistant blocks settle as six responses at their earliest observed times", async () => {
  const rows: ReturnType<typeof row>[] = [];
  const expected: WorkerInference[] = [];
  for (const [response, count] of [12, 8, 5, 3, 2, 1].entries()) {
    for (let i = 0; i < count; i++) rows.push(row(rows.length, response));
    expected.push({
      atMs: base + 32 - rows.length,
      attemptId: "attempt-a",
      responseId: `msg-${response}`,
      model,
    });
  }
  expect(await observe(rows)).toEqual({ state: "completed", notices: expected });
});

test("identical redelivery counts once but a conflicting event cannot create any trusted inference", async () => {
  const first = row(0, 0);
  const next = row(1, 0);
  expect((await observe([first, structuredClone(first)])).notices).toHaveLength(1);
  for (const changed of [
    { ...first, timestamp: next.timestamp },
    {
      ...first,
      message: { ...first.message, content: [{ type: "thinking", thinking: "different" }] },
    },
    { ...first, message: { ...first.message, id: "msg-other" } },
    { ...next, request_id: "unrelated" },
    { ...next, uuid: null },
    { ...next, agent_id: "other" },
    { ...next, parent_tool_use_id: "other" },
    { ...next, subagent_type: "other" },
    { ...next, message: { ...next.message, model: "other" } },
    { ...next, message: { ...next.message, role: "user" } },
  ])
    expect(await observe([first, changed])).toEqual({ state: "reconcile", notices: [] });
});

test("the first rejected event stays specific and never includes arbitrary event text", async () => {
  const input = packet();
  const { host, events, lease } = fixture(input, prompt);
  const rejected: string[] = [];
  Object.assign(lease, {
    diagnose: (stage: string, reason?: string) => {
      if (reason) rejected.push([stage, reason].join("/"));
    },
  });
  events.inference.message.model = "sensitive arbitrary value";
  expect((await deliverClaudeAgent(input, host)).state).toBe("reconcile");
  expect(rejected[0]).toBe("child/model-mismatch");
  expect(JSON.stringify(rejected)).not.toContain("sensitive");
});

test("the first rejected child tool leaves a redacted reason through later successful tools", () => {
  const record = {
    session_id: "parent",
    cwd: "/assigned",
    agent_id: "child",
    agent_type: "auditor",
    hook_event_name: "PostToolUse",
    tool_use_id: "first",
    tool_name: "mcp__minsky__session_read_file",
    tool_response: { success: true },
  };
  for (const [change, reason] of [
    [{ hook_event_name: "PermissionDenied" }, "denied"],
    [{ hook_event_name: "PostToolUseFailure" }, "failed"],
    [{ agent_id: undefined }, "missing-child-fields"],
    [{ agent_type: "sensitive value" }, "wrong-role-or-context"],
    [{ tool_response: null }, "missing-response"],
    [
      { tool_response: { content: [{ type: "text", text: '{"error":"sensitive value"}' }] } },
      "failed-response",
    ],
  ] as const) {
    const reasons: unknown[] = [];
    const work = new ChildWork("parent", "/assigned", "auditor", (stage, why) => {
      reasons.push([stage, why]);
    });
    work.record({ ...record, ...change });
    work.record({ ...record, tool_use_id: "second" });
    expect(work.check("child")).toBeUndefined();
    expect(reasons).toEqual([["tool", reason]]);
  }
});

test("a repeated event after a provisional stop cannot replace the answer", async () => {
  for (const change of [false, true]) {
    const input = packet();
    const { host, events, lease, evidence } = fixture(input, prompt);
    const message = row(30, 5);
    lease.run = async (_command, observer) => {
      observer.stream(events.init);
      observer.stream(events.request);
      expect(observer.beforeAgent(events.before)).toBeTrue();
      observer.stream(events.started);
      observer.hook(events.start);
      observer.stream(message);
      observer.hook({
        ...events.stop,
        last_assistant_message: change ? "Earlier" : events.stop.last_assistant_message,
      });
      observer.stream(structuredClone(message));
      if (change) observer.hook(events.stop);
      observer.stream(events.notification);
      observer.stream(events.reply);
      observer.stream(events.end);
      return evidence;
    };
    expect((await deliverClaudeAgent(input, host)).state).toBe(change ? "reconcile" : "completed");
  }
});
