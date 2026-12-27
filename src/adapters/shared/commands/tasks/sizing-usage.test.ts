import { expect, test } from "bun:test";
import {
  buildSizingFeedback,
  observedUsage,
  type FeedbackTask,
} from "@minsky/domain/tasks/task-sizing-feedback";
import { SIZING_VERSION } from "@minsky/domain/tasks/task-sizing-calibration";
import { collectWorkerReadings, type WorkerFiles } from "./sizing-usage";

const now = "2026-12-26T01:00:00.000Z";
const start = Date.parse(now);
const owner = "01000000-0000-7001-8800-000000000082";
const child = "01000000-0000-7001-8800-000000000083";
const id = "01000000-0000-7001-8800-000000000084";
const taskId = "mt#1";
const role = "implementer";
const claudeModel = "claude-sonnet-5-6";
const codexModel = "gpt-6.3-astra";
const customCall = "custom_tool_call";
const commitTool = "mcp__minsky__session_commit";
const agent = "a123456789affef95";
const task: FeedbackTask = {
  taskId,
  ready: start - 100,
  status: "DONE",
  forecast: {},
  pulls: [],
  workspaces: [{ id, owner, started: start - 20 }],
  launches: [],
};

const roots = { codex: "/codex", claude: "/claude" };
const file = `rollout-2026-12-26T01-00-00-${child}.jsonl`;
const day = "/codex/2026/12/26";
const worker = `/claude/project/${owner}/subagents/agent-${agent}.jsonl`;
const codexFile = `${day}/${file}`;
function io() {
  const dirs = new Map<string, string[]>([
    [roots.codex, ["2026"]],
    ["/codex/2026", ["12"]],
    ["/codex/2026/12", ["26"]],
    [day, [file]],
    [roots.claude, ["project"]],
    ["/claude/project", [owner]],
    [`/claude/project/${owner}`, ["subagents"]],
    [`/claude/project/${owner}/subagents`, [`agent-${agent}.jsonl`]],
  ]);
  const files = new Map<string, string>();
  const calls: string[] = [];
  const fs: WorkerFiles = {
    async list(path) {
      return (dirs.get(path) ?? []).map((name) => ({
        name,
        isDirectory: !name.endsWith(".jsonl"),
      }));
    },
    async read(path, header) {
      calls.push(header ? "header" : "body");
      const body = files.get(path);
      if (body === undefined) throw new Error("private path");
      return body;
    },
  };
  return { fs, files, calls };
}
function meta(parent: string) {
  return JSON.stringify({
    type: "session_meta",
    payload: {
      id: child,
      timestamp: now,
      agent_role: role,
      parent_thread_id: parent,
      source: { subagent: { thread_spawn: { parent_thread_id: parent, agent_role: role } } },
    },
  });
}

test("filters on creator before opening worker bodies and handles a partial local archive explicitly", async () => {
  const { fs, files, calls } = io();
  files.set(codexFile, meta(id));
  const other = await collectWorkerReadings([task], roots, fs);
  expect(other.workers).toEqual([]);
  expect(calls).toEqual(["header"]);
  files.delete(codexFile);
  const missing = await collectWorkerReadings([task], roots, fs);
  expect(missing.issues).toContain("codex-read-incomplete");
  expect(JSON.stringify(missing)).not.toContain("private");
});

function addWorker(files: Map<string, string>) {
  // Worker receipts need a timestamp inside their native start and finish window.
  const record = (type: string, payload: object) =>
    JSON.stringify({ type, payload, timestamp: now });
  files.set(
    codexFile,
    [
      meta(owner),
      record("event_msg", { type: "task_started" }),
      record("response_item", { type: customCall, input: `${taskId} ${id}` }),
      record("token_usage_record", {
        thread_id: child,
        response_id: "r1",
        model: codexModel,
        usage: { input_tokens: 200, cached_input_tokens: 70, output_tokens: 2, total_tokens: 202 },
        thread_token_usage: { total_tokens: 202 },
      }),
      record("event_msg", { type: "task_complete" }),
    ].join("\n")
  );
}

test("excludes a READY forecast after its Codex worker started even with a later opening", async () => {
  const { fs, files } = io();
  addWorker(files);
  const estimate = { low: 1, estimate: 2, high: 4 };
  const tasks = [
    {
      ...task,
      ready: start + 5,
      forecast: {
        version: SIZING_VERSION,
        state: "estimated",
        workload: { ...estimate, unit: "sonnet-input-equivalent" },
        breadth: { ...estimate, unit: "opening-pr-files" },
      },
      pulls: [
        {
          number: 2,
          at: start + 50,
          files: 2,
          head: "main",
          closed: false,
          merged: false,
          revisions: [],
          reviews: [],
        },
      ],
    },
  ];
  const usage = await collectWorkerReadings(tasks, roots, fs);
  const report = buildSizingFeedback({ ...usage, tasks, truncated: false });
  expect(report.cases[0]?.excluded).toBe("afterStart");
  expect(report.summary.breadth.n).toBe(0);
});

test("matches a worker by workspace and creator, without turning a pending dispatch into a second Claude worker", async () => {
  const { fs, files } = io();
  addWorker(files);
  const result = await collectWorkerReadings(
    [
      {
        ...task,
        launches: [
          {
            parent: null,
            agent: null,
            started: start - 10,
            ended: null,
            workspace: id,
          },
        ],
      },
    ],
    roots,
    fs
  );
  expect(result.workers).toHaveLength(1);
  expect(result.workers[0]).toMatchObject({ taskId, source: "codex", tokens: 202 });
});

test("uses a named Claude invocation once and leaves a missing file unknown", async () => {
  const { fs, files } = io();
  const launch = { parent: owner, agent, started: start - 20, ended: start + 100, workspace: id };
  const input = [{ ...task, workspaces: [], launches: [launch, launch] }];
  files.set(
    worker,
    JSON.stringify({
      type: "assistant",
      agentId: agent,
      sessionId: owner,
      timestamp: now,
      message: { id: "msg", model: claudeModel, usage: { input_tokens: 100, output_tokens: 10 } },
    })
  );
  const result = await collectWorkerReadings(input, roots, fs);
  expect(result.workers).toHaveLength(1);
  expect(result.workers[0]).toMatchObject({
    state: "complete",
    model: claudeModel,
    tokens: 110,
    weighted: 150,
  });
  files.delete(worker);
  const noFile = await collectWorkerReadings(input, roots, fs);
  expect(noFile.workers[0]?.tokens).toBeNull();
  expect(noFile.issues).toContain("claude-read-incomplete");
});

test("a verified workspace spawn supplies a missing Claude invocation once", async () => {
  const { fs, files } = io();
  const spawnTool = "toolu_XYZ";
  const spawn = {
    agent,
    parent: owner,
    workspace: id,
    started: start - 10,
    ended: null,
    spawnTool,
  };
  const tasks = [{ ...task, launches: [spawn, spawn] }];
  const stamp = { agentId: agent, sessionId: owner, timestamp: now, isSidechain: true };
  files.set(
    worker.replace(".jsonl", ".meta.json"),
    JSON.stringify({
      agentType: "implementer",
      toolUseId: spawnTool,
      finished: true,
    })
  );
  files.set(
    worker,
    [
      { ...stamp, type: "user", message: { content: `Implement ${taskId} in ${id}` } },
      {
        ...stamp,
        type: "assistant",
        message: {
          id: "reply",
          model: claudeModel,
          usage: { input_tokens: 40, output_tokens: 2 },
          content: [
            { type: "tool_use", name: "mcp__minsky__session_write_file", input: { sessionId: id } },
            { type: "tool_use", name: "SubagentHandback", input: {} },
          ],
        },
      },
    ]
      .map((t) => JSON.stringify(t))
      .join("\n")
  );
  const result = await collectWorkerReadings(tasks, roots, fs);
  expect(result.workers).toHaveLength(1);
  expect(result.workers[0]).toMatchObject({ state: "complete", attribution: "spawn", tokens: 42 });
  files.delete(worker.replace(".jsonl", ".meta.json"));
  const partial = await collectWorkerReadings(tasks, roots, fs);
  expect(partial.issues).toContain("claude-read-incomplete");
  expect(partial.workers[0]?.tokens).toBeNull();
});

test("only an explicit direct scan opens the creator archive and counts addressed calls", async () => {
  const { fs, files } = io();
  const parentPath = `/claude/project/${owner}.jsonl`;
  const entry = JSON.stringify({
    type: "assistant",
    timestamp: now,
    sessionId: owner,
    isSidechain: false,
    message: {
      model: claudeModel,
      id: "native-parent",
      usage: { input_tokens: 60, output_tokens: 5 },
      content: [{ type: "tool_use", name: commitTool, input: { task: taskId } }],
    },
  });
  const listing: WorkerFiles = {
    ...fs,
    list: async (path) =>
      path === "/claude/project" ? [{ name: `${owner}.jsonl`, isDirectory: false }] : fs.list(path),
    chunks: async function* (path) {
      if (path !== parentPath) throw new Error("wrong archive");
      const bytes = new TextEncoder().encode(entry);
      yield bytes.slice(0, 10);
      yield bytes.slice(10);
    },
  };
  files.set(codexFile, meta(id));
  expect(await collectWorkerReadings([task], roots, listing)).not.toHaveProperty("direct");
  const report = await collectWorkerReadings([task], roots, listing, true);
  expect(report.workers).toEqual([]);
  expect(report.direct).toEqual([
    { taskId, origin: "creator", source: "claude", model: claudeModel, tokens: 65, at: start },
  ]);
  expect(JSON.stringify(report)).not.toContain(owner);
});
test("a damaged creator scan never counts partial files as previously verified work", async () => {
  const { fs } = io();
  const listing: WorkerFiles = {
    ...fs,
    list: async (path) =>
      path === "/claude/project" ? [{ name: `${owner}.jsonl`, isDirectory: false }] : fs.list(path),
    chunks: async function* () {
      yield new Uint8Array([10]);
      throw new Error("private name");
    },
  };
  const report = await collectWorkerReadings([task], roots, listing, true);
  expect(report.issues).toContain("direct-read-incomplete");
  expect(report.direct).toEqual([]);
  expect(JSON.stringify(report)).not.toContain("private name");
});

test("opt-in scans can follow a long-lived Codex creator to an older day or an archived rollout", async () => {
  const { fs, files } = io();
  // The shared fixture lists a separate Claude child. It must be readable too.
  files.set(worker, "");
  const oldDay = "/codex/2026/12/20";
  const archived = "/archived_sessions";
  const parentFile = `rollout-2026-12-20T01-00-00-${owner}.jsonl`;
  const turn = "creator-turn";
  const row = (type: string, payload: object) => JSON.stringify({ type, payload, timestamp: now });
  const contents = [
    row("session_meta", { id: owner, source: "cli" }),
    row("event_msg", { type: "task_started", turn_id: turn }),
    row("response_item", {
      type: customCall,
      name: "exec",
      input: `await tools.${commitTool}({task:"${taskId}"})`,
    }),
    row("token_usage_record", {
      thread_id: owner,
      turn_id: turn,
      response_id: "creator-response",
      model: codexModel,
      usage: { input_tokens: 42, output_tokens: 2, total_tokens: 44, cached_input_tokens: 10 },
      thread_token_usage: { total_tokens: 44 },
    }),
  ].join("\n");
  files.set(codexFile, meta(id));
  for (const location of [oldDay, archived]) {
    const key = `${location}/${parentFile}`;
    files.set(key, contents);
    const listing: WorkerFiles = {
      ...fs,
      async list(path) {
        if (path === location) return [{ name: parentFile, isDirectory: false }];
        const entries = await fs.list(path);
        if (path === "/codex/2026/12") entries.push({ name: "20", isDirectory: true });
        return entries;
      },
      async *chunks(path) {
        if (path !== key) throw new Error("wrong creator");
        yield new TextEncoder().encode(contents);
      },
    };
    const r = await collectWorkerReadings([task], { ...roots, archived }, listing, true);
    expect(r.issues).toEqual([]);
    expect(r.direct).toEqual([
      { taskId, at: start, source: "codex", origin: "creator", tokens: 44, model: codexModel },
    ]);
    const byAuthor = await collectWorkerReadings(
      [{ ...task, created: start - 1, workspaces: [], directAuthors: [{ owner, id }] }],
      { ...roots, archived },
      listing,
      true
    );
    expect(byAuthor.direct).toEqual([
      {
        taskId,
        at: start,
        source: "codex",
        origin: "pr-author",
        tokens: 44,
        model: codexModel,
      },
    ]);
    expect(byAuthor.workers).toEqual([]);
    files.delete(key);
  }
});

test("rejects duplicate Claude ownership and overlapping metering windows", async () => {
  const { fs, files } = io();
  const launch = { parent: owner, agent, workspace: id, started: start - 20, ended: start + 1 };
  files.set(
    worker,
    JSON.stringify({
      type: "assistant",
      agentId: agent,
      sessionId: owner,
      timestamp: now,
      message: { id: "reply", model: claudeModel, usage: { input_tokens: 20, output_tokens: 3 } },
    })
  );
  const first = { ...task, workspaces: [], launches: [launch] };
  for (const extra of [
    { ...first, taskId: "mt#2" },
    { ...first, launches: [{ ...launch, started: start - 10 }] },
  ]) {
    const r = await collectWorkerReadings([first, extra], roots, fs, true);
    expect(r.workers.map((w) => w.state)).toEqual(["ambiguous", "ambiguous"]);
    expect(r.workers.every((w) => w.tokens === null)).toBe(true);
    expect(r.direct).toEqual([]);
  }
});

test("direct mode finds individual Claude child actions even when a multi-task dispatch has no single launch", async () => {
  const { fs, files } = io();
  const second = "mt#2";
  const tasks = [
    task,
    { ...task, taskId: second, workspaces: [{ owner, id: child, started: start - 1 }] },
  ];
  files.set(codexFile, meta(id));
  function action(sessionId: string, agentId: string, message: string) {
    return JSON.stringify({
      type: "assistant",
      agentId,
      sessionId: owner,
      timestamp: now,
      isSidechain: true,
      message: {
        id: message,
        model: claudeModel,
        usage: { input_tokens: 21, output_tokens: 1 },
        content: [{ type: "tool_use", name: commitTool, input: { sessionId } }],
      },
    });
  }
  files.set(
    worker,
    [
      action(id, agent, "first"),
      action(child, agent, "second"),
      action(child, "unowned", "foreign"),
    ].join("\n")
  );
  const plain = await collectWorkerReadings(tasks, roots, fs);
  expect(plain.workers).toEqual([]);
  expect(plain.direct).toBeUndefined();
  const observed = await collectWorkerReadings(tasks, roots, fs, true);
  expect(observed.workers).toEqual([]);
  expect(observed.direct?.map((r) => [r.taskId, r.origin, r.tokens])).toEqual([
    [taskId, "worker", 22],
    [second, "worker", 22],
  ]);
  expect(observed.issues).toEqual([]);
});

test("a PR author only locates addressed responses and never establishes a workspace creator", async () => {
  const { fs, files } = io();
  addWorker(files);
  files.set(
    worker,
    JSON.stringify({
      type: "assistant",
      timestamp: now,
      sessionId: owner,
      agentId: agent,
      isSidechain: true,
      message: {
        id: "verified",
        model: claudeModel,
        usage: { input_tokens: 10, output_tokens: 2 },
        content: [{ type: "tool_use", name: commitTool, input: { sessionId: id } }],
      },
    })
  );
  const aggregate = {
    ...task,
    created: start - 50,
    workspaces: [],
    directAuthors: [{ id, owner }],
  };
  const plain = await collectWorkerReadings([aggregate], roots, fs);
  expect(plain.workers).toEqual([]);
  expect(plain.direct).toBeUndefined();
  const report = await collectWorkerReadings([aggregate], roots, fs, true);
  expect(report.workers).toEqual([]);
  expect(report.direct).toEqual([
    { taskId, at: start, source: "claude", origin: "worker", tokens: 12, model: claudeModel },
  ]);
  const invalid = [
    { ...aggregate, created: start + 1 },
    { ...aggregate, directAuthors: [{ id: child, owner }] },
    {
      ...aggregate,
      directAuthors: [
        { id, owner },
        { id, owner: child },
      ],
    },
    { ...aggregate, workspaces: [{ id, owner: child, started: start - 1 }] },
  ];
  for (const t of invalid) {
    expect((await collectWorkerReadings([t], roots, fs, true)).direct).toEqual([]);
  }
});

const archiveRoot = "/archive";
function workerCopies(withRetry = false) {
  const { fs, files } = io();
  addWorker(files);
  const original = files.get(codexFile);
  if (!original) throw new Error("Missing worker");
  const retry = "01000000-0000-7001-8800-000000000086";
  const retryFile = file.replace(child, retry);
  if (withRetry)
    files.set(
      `${day}/${retryFile}`,
      original
        .replaceAll(child, retry)
        .replace("r1", "retry")
        .replaceAll(now, new Date(start + 1).toISOString())
    );
  const listing: WorkerFiles = {
    ...fs,
    async list(path) {
      if (path === archiveRoot) return [{ name: file, isDirectory: false }];
      const entries = await fs.list(path);
      if (withRetry && path === day) entries.push({ name: retryFile, isDirectory: false });
      return entries;
    },
  };
  files.set(worker, "");
  return {
    original,
    collect(active: string, archived?: string) {
      files.set(codexFile, active);
      if (archived !== undefined) files.set(`${archiveRoot}/${file}`, archived);
      return collectWorkerReadings([task], { ...roots, archived: archiveRoot }, listing, true);
    },
  };
}

test("matching active and archived copies of a child give one worker total", async () => {
  const { original, collect } = workerCopies();
  const both = await collect(original, original);
  expect(both.workers.map((r) => r.tokens)).toEqual([202]);
  expect(both.direct).toEqual([]);
  expect(both.issues).toEqual([]);
});

test("a conflicting or resumed copy of a child invalidates the total in either order", async () => {
  const { original, collect } = workerCopies();
  const resumed = `${original}\n${JSON.stringify({ type: "event_msg", timestamp: now, payload: { type: "task_started" } })}`;
  const changed = original
    .replace('"input_tokens":200', '"input_tokens":201')
    .replaceAll(":202", ":203");
  for (const other of [resumed, changed]) {
    for (const pair of [
      [original, other],
      [other, original],
    ] as const) {
      const both = await collect(pair[0], pair[1]);
      expect(both.workers.map((r) => [r.state, r.tokens])).toEqual([["ambiguous", null]]);
      expect(both.direct).toEqual([]);
    }
  }
});

test("disputed child metadata cannot move the earliest observed attempt", async () => {
  const { original, collect } = workerCopies();
  const later = original.replaceAll(now, new Date(start + 1).toISOString());
  for (const pair of [
    [later, original],
    [original, later],
  ] as const) {
    const result = await collect(pair[0], pair[1]);
    expect(result.workers).toHaveLength(1);
    expect(result.workers[0]).toMatchObject({
      taskId,
      state: "ambiguous",
      started: start,
      ended: null,
      model: null,
      tokens: null,
    });
  }
});

test("a header-only earlier copy keeps the intervening retry out of first attempts", async () => {
  const { original, collect } = workerCopies(true);
  const later = original.replaceAll(now, new Date(start + 2).toISOString());
  const headerOnly = meta(owner);
  for (const [active, archived] of [
    [headerOnly, later],
    [later, headerOnly],
  ] as const) {
    const { workers } = await collect(active, archived);
    expect(workers.find((w) => w.state === "complete")).toMatchObject({
      started: start + 1,
      tokens: 202,
    });
    expect(observedUsage(workers, undefined, task).first).toBeNull();
    expect(workers.find((w) => w.state === "ambiguous")).toMatchObject({
      started: start,
      tokens: null,
    });
  }
});

test("an unreadable second copy cannot certify the only visible one", async () => {
  const { original, collect } = workerCopies();
  const both = await collect(original);
  expect(both.issues).toContain("codex-read-incomplete");
  expect(both.workers.map((r) => r.tokens)).toEqual([null]);
});

test("disagreeing copies cannot leak individual charges from an incomplete child", async () => {
  const { original, collect } = workerCopies();
  const literal = `await tools.${commitTool}({task:"${taskId}",sessionId:"${id}"})`;
  const unfinished = original
    .split("\n")
    .slice(0, -1)
    .map((line) => {
      const row = JSON.parse(line);
      row.payload.turn_id = "worker-turn";
      if (row.type === "response_item")
        Object.assign(row.payload, { name: "exec", input: literal });
      return JSON.stringify(row);
    })
    .join("\n");
  const mixed = unfinished.replace(id, "01000000-0000-7001-8800-000000000099");
  const same = await collect(unfinished, unfinished);
  expect(same.direct?.map((r) => r.tokens)).toEqual([202]);
  for (const pair of [
    [unfinished, mixed],
    [mixed, unfinished],
  ] as const) {
    const both = await collect(pair[0], pair[1]);
    expect(both.direct).toEqual([]);
  }
});

test("two active and archived workers claiming one dispatch stay unmeasured", async () => {
  const { fs, files } = io();
  addWorker(files);
  const original = files.get(codexFile);
  if (!original) throw new Error("Missing test rollout");
  const one = original.replaceAll("implementer", "worker").replace(
    JSON.stringify({ type: customCall, input: `${taskId} ${id}` }),
    JSON.stringify({
      type: customCall,
      name: "exec",
      input: `await tools.${commitTool}({sessionId:"${id}",task:"${taskId}"})`,
    })
  );
  const secondId = "01000000-0000-7001-8800-000000000085";
  const archived = archiveRoot;
  const secondFile = file.replace(child, secondId);
  files.set(codexFile, one);
  files.set(`${archived}/${secondFile}`, one.replaceAll(child, secondId).replace("r1", "r2"));
  const listing: WorkerFiles = {
    ...fs,
    list: async (path) =>
      path === archived ? [{ name: secondFile, isDirectory: false }] : fs.list(path),
  };
  const dispatched = {
    ...task,
    launches: [{ workspace: id, started: start - 1, parent: null, agent: null, ended: null }],
  };
  const activeOnly = await collectWorkerReadings([dispatched], roots, listing);
  expect(activeOnly.workers.map((r) => r.tokens)).toEqual([202]);
  const both = await collectWorkerReadings([dispatched], { ...roots, archived }, listing);
  expect(both.workers.map((r) => [r.state, r.tokens])).toEqual([
    ["ambiguous", null],
    ["ambiguous", null],
  ]);
});
