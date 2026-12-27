import { expect, test } from "bun:test";
import { buildSizingFeedback, type FeedbackTask } from "@minsky/domain/tasks/task-sizing-feedback";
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
      if (!body) throw new Error("private path");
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
  const record = (type: string, payload: object) => JSON.stringify({ type, payload });
  files.set(
    codexFile,
    [
      meta(owner),
      record("event_msg", { type: "task_started" }),
      record("response_item", { type: "custom_tool_call", input: `${taskId} ${id}` }),
      record("token_usage_record", {
        thread_id: child,
        response_id: "r1",
        model: "gpt-6.3-astra",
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
