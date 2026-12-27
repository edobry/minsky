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
function linked(tasks: FeedbackTask[], workers: ReturnType<typeof parseCodexWorker>[]) {
  // The adapter now receives a group per child to reconcile competing dispatches.
  return [...linkCodexWorkers(tasks, workers).values()].flat();
}

function codex(lines: string[], tasks = [task]) {
  return linked(tasks, [parseCodexWorker(lines)]);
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

  test("a new Codex turn cannot finish or extend the original measurement", () => {
    for (const previous of [ok, ok.slice(0, -1)]) {
      const result = codex([...previous, start, charge("second", 200), done]);
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        state: "resumed",
        ended: time,
        tokens: null,
        cached: null,
      });
    }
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
    expect(linked([task], [parsed, parsed])).toEqual([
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

describe("Claude spawn evidence", () => {
  const callId = "toolu_abc";
  const spawn = { ...launch, ended: null, spawnTool: callId };
  const metadata = JSON.stringify({ toolUseId: callId, agentType: "implementer", finished: true });
  function sidechain(type: string, content: unknown, id = "msg-1", at = now) {
    const entry = JSON.parse(assistant());
    return JSON.stringify({
      ...entry,
      type,
      timestamp: at,
      isSidechain: true,
      message: type === "user" ? { content } : { ...entry.message, content, id },
    });
  }
  const prompt = sidechain("user", `Implement ${taskId} in ${workspace}.`);
  const tool = (id: string) =>
    sidechain("assistant", [
      { type: "tool_use", name: "mcp__minsky__session_write_file", input: { sessionId: id } },
    ]);
  const handback = sidechain(
    "assistant",
    [{ type: "tool_use", name: "SubagentHandback", input: {} }],
    "reply"
  );
  const data = [prompt, tool(workspace), handback];

  test("a completed child requires native execution in the assigned workspace and matching tool identity", () => {
    const reading = readClaudeWorker(taskId, spawn, data, metadata);
    expect(reading).toMatchObject({
      attribution: "spawn",
      started: spawn.started,
      ended: time,
      state: "complete",
      tokens: 80,
      weighted: 92,
      model: claudeModel,
    });
    expect(
      readClaudeWorker(taskId, spawn, data, metadata.replace(callId, "other")).tokens
    ).toBeNull();
    expect(
      readClaudeWorker(taskId, spawn, data, metadata.replace("true", "false")).tokens
    ).toBeNull();
    expect(readClaudeWorker(taskId, spawn, data, null).tokens).toBeNull();
  });

  test("prompt alone, a resume or other assignment cannot supply complete measurements", () => {
    for (const entries of [
      [prompt, handback],
      [prompt, tool(next), handback],
      [prompt, tool(workspace), tool(next), handback],
      [prompt, tool(workspace), prompt, handback],
      [prompt.replace(taskId, `${taskId}0`), tool(workspace), handback],
      [prompt, tool(workspace)],
      [...data, "{"],
    ])
      expect(readClaudeWorker(taskId, spawn, entries, metadata).tokens).toBeNull();
  });

  test("a workspace read or arbitrary command cannot establish Claude implementation", () => {
    for (const name of ["session_read_file", "session_get", "session_exec"]) {
      for (const target of [{ sessionId: workspace }, { task: taskId }]) {
        const read = sidechain("assistant", [
          { type: "tool_use", name: `mcp__minsky__${name}`, input: { ...target, command: "pwd" } },
        ]);
        expect(readClaudeWorker(taskId, spawn, [prompt, read, handback], metadata)).toMatchObject({
          state: "incomplete",
          tokens: null,
        });
      }
    }
  });

  test("an independent stop receipt can confirm the last of several handbacks", () => {
    const another = handback.replace("reply", "reply-2");
    const entries = [...data, another];
    expect(readClaudeWorker(taskId, spawn, entries, metadata).tokens).toBeNull();
    const confirmed = { ...spawn, ended: time + 1 };
    expect(readClaudeWorker(taskId, confirmed, entries, metadata)).toMatchObject({
      tokens: 120,
      ended: time + 1,
      state: "complete",
    });
    expect(
      readClaudeWorker(taskId, { ...confirmed, ended: time - 1 }, entries, metadata).tokens
    ).toBeNull();
  });
  test("a session operation addressed by task also proves work on the matching assignment", () => {
    const op = sidechain("assistant", [
      { type: "tool_use", name: "mcp__minsky__session_commit", input: { task: taskId } },
    ]);
    const result = readClaudeWorker(taskId, spawn, [prompt, op, handback], metadata);
    expect(result.tokens).toBe(80);
    const wrong = op.replace(taskId, "mt#203");
    expect(
      readClaudeWorker(taskId, spawn, [prompt, op, wrong, handback], metadata).tokens
    ).toBeNull();
  });

  test("only an explicit zero-usage synthetic API error is not a missing charge", () => {
    const marker = JSON.parse(assistant("<synthetic>"));
    marker.message.id = "marker";
    marker.isApiErrorMessage = true;
    marker.message.usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    };
    const measure = () => readClaudeWorker(taskId, launch, [JSON.stringify(marker), assistant()]);
    expect(measure().tokens).toBe(40);
    marker.isApiErrorMessage = false;
    expect(measure().tokens).toBeNull();
    marker.isApiErrorMessage = true;
    marker.message.usage.output_tokens = 1;
    expect(measure().tokens).toBeNull();
  });
});

describe("Codex workers with a recorded implementation dispatch", () => {
  const dispatched = {
    ...task,
    launches: [{ parent: null, agent: null, workspace, started: time - 1, ended: null }],
  };
  const native = header.replaceAll("implementer", "worker");
  const action = tool(
    `await tools.mcp__minsky__session_commit({task:"${taskId}", sessionId:"${workspace}"})`
  );
  const read = (calls: string[], targets = [dispatched]) =>
    codex([native, start, ...calls, charge("one"), done], targets);
  test("a single dispatch cannot supply two worker totals in either order", () => {
    const first = parseCodexWorker([native, start, action, charge("first"), done]);
    const second = parseCodexWorker([
      native.replaceAll(thread, next),
      start,
      action,
      charge("second", 100, next),
      done,
    ]);
    for (const children of [
      [first, second],
      [second, first],
    ]) {
      const found = linked([dispatched], children);
      expect(found.map((w) => [w.state, w.tokens])).toEqual([
        ["ambiguous", null],
        ["ambiguous", null],
      ]);
    }
    expect(linked([dispatched], [first, first]).map((w) => w.tokens)).toEqual([100]);
  });

  test("a generic worker needs a single matching dispatch and evidence of implementation", () => {
    expect(read([action])[0]).toMatchObject({
      taskId,
      state: "complete",
      tokens: 100,
      attribution: "dispatch-workspace",
    });
    expect(read([scope])[0]?.tokens ?? null).toBeNull();
    expect(read([action], [{ ...dispatched, launches: [] }])[0]?.tokens ?? null).toBeNull();
    expect(
      read(
        [action],
        [
          {
            ...dispatched,
            launches: [
              { agent: null, parent: null, ended: null, started: time - 1, workspace: next },
            ],
          },
        ]
      )[0]?.tokens ?? null
    ).toBeNull();
    expect(read([action, tool("mt#203")])[0]?.tokens ?? null).toBeNull();
    const unknown = header.replaceAll("implementer", "explorer");
    expect(codex([unknown, start, action, charge("one"), done], [dispatched])).toEqual([]);
  });
});

describe("resolved Codex execution", () => {
  const turn = "active";
  const begin = line("event_msg", { type: "task_started", turn_id: turn });
  const resolved = (sessionId: string, executor = thread, turnId = turn) =>
    line("event_msg", {
      type: "item_completed",
      thread_id: executor,
      turn_id: turnId,
      item: {
        type: "McpToolCall",
        server: "minsky",
        tool: "session_commit",
        status: "completed",
        arguments: { sessionId },
      },
    });
  const receipt = JSON.stringify({
    ...JSON.parse(charge("worked")),
    payload: { ...JSON.parse(charge("worked")).payload, turn_id: turn },
  });
  const mention = tool("compare mt#203");
  const read = (...calls: string[]) =>
    codex([header, begin, scope, mention, receipt, ...calls, done])[0];
  test("a receipt or completion from a different turn cannot close this worker", () => {
    const wrongTurn = { turn_id: "another-turn" };
    const displaced = JSON.stringify({
      ...JSON.parse(receipt),
      payload: { ...JSON.parse(receipt).payload, ...wrongTurn },
    });
    const otherEnd = line("event_msg", { type: "task_complete", ...wrongTurn });
    for (const tail of [
      [displaced, done],
      [receipt, otherEnd],
    ]) {
      expect(codex([header, begin, scope, ...tail])[0]).toMatchObject({
        state: "incomplete",
        tokens: null,
      });
    }
  });

  test("a receipt has to fall inside the worker's measured lifetime", () => {
    for (const timestamp of [
      undefined,
      "invalid",
      "2026-12-24T09:00:00Z",
      "2026-12-26T01:00:00Z",
    ]) {
      const displaced = JSON.stringify({ ...JSON.parse(receipt), timestamp });
      expect(codex([header, begin, scope, displaced, done])[0]).toMatchObject({
        state: "incomplete",
        tokens: null,
      });
    }
  });

  test("a completed write to the sole workspace resolves incidental task mentions", () => {
    expect(read(resolved(workspace))).toMatchObject({
      taskId,
      state: "complete",
      tokens: 100,
      attribution: "execution",
    });
    for (const rows of [
      [resolved(next)],
      [resolved(workspace), resolved(next)],
      [resolved(workspace, owner)],
      [resolved(workspace, thread, "other")],
      [resolved(workspace).replace("session_commit", "session_list")],
    ]) {
      expect(read(...rows)?.tokens).toBeNull();
    }
  });
  test("a second workspace outside the query invalidates even a single task number", () => {
    expect(
      codex([header, begin, scope, receipt, resolved(workspace), resolved(next), done])[0]
    ).toMatchObject({ state: "ambiguous", tokens: null });
  });
  test("a resolved write cannot cancel an outside write missing its completion", () => {
    const write = (address: string) =>
      tool(`await tools.mcp__minsky__session_commit({${address}})`);
    expect(read(resolved(workspace), write(`sessionId:"${workspace}"`))?.tokens).toBe(100);
    for (const address of [
      `sessionId:"${next}"`,
      `task:"mt#203"`,
      `task:"${taskId}",sessionId:"${next}"`,
    ]) {
      expect(read(resolved(workspace), write(address))).toMatchObject({
        state: "ambiguous",
        tokens: null,
        cached: null,
      });
    }
  });

  test("a later or reordered literal write can veto a resolved workspace", () => {
    const outside = `tools.mcp__minsky__session_commit({message:"other",sessionId:"${next}"})`;
    for (const call of [
      `await ${outside}`,
      `const info = await tools.mcp__minsky__tasks_get({taskId:"${taskId}"}); await ${outside}`,
    ]) {
      expect(read(resolved(workspace), tool(call))).toMatchObject({
        state: "ambiguous",
        tokens: null,
      });
    }
  });

  test("a generic worker cannot prove work with an example in prose", () => {
    const worker = header.replaceAll("implementer", "worker");
    const launch = { parent: null, agent: null, workspace, started: time - 1, ended: null };
    const prose = tool(`example: session_commit for ${taskId}`);
    const readWorker = (op: string) =>
      codex([worker, begin, scope, op, receipt, done], [{ ...task, launches: [launch] }])[0];
    expect(readWorker(prose)?.tokens ?? null).toBeNull();
    expect(readWorker(resolved(workspace))).toMatchObject({ state: "complete", tokens: 100 });
  });
});
test("a valid Claude response cannot hide an unidentifiable assistant message", () => {
  const missing = JSON.parse(assistant());
  delete missing.message.id;
  expect(
    readClaudeWorker(taskId, launch, [assistant(), JSON.stringify(missing)]).tokens
  ).toBeNull();
});

test("a named Claude worker cannot bill writes for several tasks to the first one", () => {
  function write(target: object, id: string) {
    const row = JSON.parse(assistant());
    row.message.id = id;
    row.message.content = [
      { type: "tool_use", name: "mcp__minsky__session_pr_create", input: target },
    ];
    return JSON.stringify(row);
  }
  const first = write({ sessionId: workspace }, "first");
  const check = (
    second: object,
    job: typeof launch | ({ workspace: null } & Omit<typeof launch, "workspace">) = launch
  ) => readClaudeWorker(taskId, job, [first, write(second, "second")]);
  for (const target of [{ task: "mt#203" }, { sessionId: next }]) {
    expect(check(target)).toMatchObject({ state: "ambiguous", tokens: null, weighted: null });
  }
  const unknown = { ...launch, workspace: null };
  expect(check({ sessionId: next }, unknown).tokens).toBeNull();
  expect(check({ task: taskId }, unknown).tokens).toBe(80);
});
