import { expect, test } from "bun:test";
import { selectWorker } from "@minsky/domain/session/worker-preparation";
import { preparedWorker } from "../../src/adapters/shared/commands/session/worker-handoff";
import { openChangeMonitor } from "./macos-vnode-watch";
import { checkRestrictedGemini, type ReviewHost } from "./restricted-gemini";

const model = "gemini-4-neon-medium";
const cwd = "/private/tmp/isolated";
const assignment = {
  type: "review",
  intent: "read-only",
  instructions: "Compare 13 and 27.",
  workerContext: "synthetic",
  targetClient: "antigravity",
  model,
} as const;
const target = selectWorker(assignment, [{ model, efforts: [] }]);
const plan = { parentClient: "codex", target, catalogSource: "local" } as const;
const packet = preparedWorker(plan, assignment, "mt#8897", "synthetic-test");
const launch = "test-conversation";
const step = { conversation_id: launch, state: "DONE" };
function events() {
  return [
    {
      event: "init",
      conversation_id: launch,
      init: { model, cwd, permission_mode: "request-review", tools: ["registered"] },
    },
    { event: "step_update", step_update: { ...step, step_index: 0, step_type: "user_input" } },
    {
      event: "step_update",
      step_update: { ...step, step_index: 1, step_type: "agent_response", text_delta: "27" },
    },
    {
      event: "result",
      result: { conversation_id: launch, status: "SUCCESS", response: "27", num_turns: 1 },
    },
  ];
}

function fixture(change = "") {
  let starts = 0;
  let opened = false;
  const reads: string[] = [];
  let closed = false;
  const host: ReviewHost = {
    open() {
      if (change === "discovery") throw new Error("No observation");
      opened = true;
      return {
        cwd,
        env: { HOME: "/home/fixture", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        command: "/fixed/agy",
        check() {
          if (starts && change === "interval") throw new Error("Discovery changed");
        },
        close() {
          closed = true;
        },
      };
    },
    async launch(profile, args) {
      starts++;
      expect(profile.cwd).toBe(cwd);
      expect(args.slice(-2)).toEqual(["--print", assignment.instructions]);
      const rows: unknown[] = events();
      if (change === "tool") rows.splice(2, 0, { event: "tool_call" });
      if (change === "truncated") rows.pop();
      if (change === "extra") rows.push({ event: "result" });
      let text = rows.map((row) => JSON.stringify(row)).join("\n");
      if (change === "alias") text = text.replace(cwd, "/tmp/isolated");
      return {
        code: change === "exit" ? 1 : 0,
        stderrBytes: 78,
        stdout:
          change === "wrong model"
            ? text.replace(model, "other")
            : change === "directory"
              ? text.replace(cwd, "/other")
              : text,
      };
    },
  };
  const review = structuredClone(packet);
  if (change === "billing" && review.handoff.launch.tool === "agy")
    review.handoff.launch.args.push("--settings", "{}");
  if (change === "input") review.prompt = "other";
  const invoke = () =>
    checkRestrictedGemini(
      {
        ...review,
        get handoff() {
          reads.push(!opened ? "before" : closed ? "after" : "during");
          if (change === "malformed") throw new Error("Unreadable packet");
          return review.handoff;
        },
      },
      cwd,
      (attempt) =>
        change === "grant"
          ? undefined
          : {
              ...attempt,
              attemptId: change === "stale" ? "old" : attempt.attemptId,
              timeoutMs: 12000,
              authorized: true,
              publicInput: change !== "private",
              currentSubscription: change !== "account",
              toolIsolation: change !== "access",
              noInheritedContext: change !== "context",
            },
      host
    );
  return { invoke, reads, starts: () => starts, closed: () => closed };
}

test("registered tools without attempts, one complete answer and an independent interval", async () => {
  const run = fixture();
  const result = await run.invoke();
  expect(run.starts()).toBe(1);
  expect(run.reads).toEqual(["during"]);
  expect(run.closed()).toBe(true);
  if (result.state !== "completed") throw new Error("Expected verified return");
  expect(result.accept("27").state).toBe("accepted");
});

test("discovery, grants and exact launch plan are checked before any start", async () => {
  for (const change of [
    "discovery",
    "malformed",
    "grant",
    "billing",
    "input",
    "private",
    "account",
    "access",
    "context",
    "stale",
  ]) {
    const run = fixture(change);
    expect(await run.invoke()).toMatchObject({ state: "rejected", mayRetry: false });
    expect(run.starts()).toBe(0);
    if (change === "discovery") expect(run.reads).toEqual([]);
    else expect(run.closed()).toBe(true);
  }
});

test("a clean preflight alone cannot settle an attempt", async () => {
  for (const change of [
    "interval",
    "tool",
    "truncated",
    "extra",
    "wrong model",
    "directory",
    "alias",
    "exit",
  ]) {
    const run = fixture(change);
    expect(await run.invoke()).toMatchObject({ state: "rejected", mayRetry: false });
    expect(run.starts()).toBe(1);
    expect(run.closed()).toBe(true);
  }
});

test("the parent can import the verifier without the test runner's preload", () => {
  // An in-process import would inherit reflect metadata from the test runner.
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      'import {checkRestrictedGemini} from "./restricted-gemini"; if (typeof checkRestrictedGemini !== "function") process.exit(1)',
    ],
    {
      cwd: import.meta.dir,
      env: {},
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    }
  );
  expect(child.exitCode).toBe(0);
});

// This requires OS notifications across a scripted run. An in-memory filesystem
// cannot establish that Darwin actually delivers a vnode event to the verifier.
test("private offline run withholds restored hook and in-place settings changes", () => {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    expect(openChangeMonitor).toThrow(/Unsupported hook monitor host/);
    return;
  }
  const command = [process.execPath, "--no-env-file", "./gemini-observer-fixture.ts"];
  const child = Bun.spawnSync(command, {
    cwd: import.meta.dir,
    env: {},
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  expect(child.stderr.toString()).toBe("");
  expect(child.exitCode).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toEqual({
    clean: "accepted",
    transient: "rejected",
    settings: "rejected",
  });
});

test("a failed observer contributes only a verified category to the parent", async () => {
  const refused = await fixture("discovery").invoke();
  expect(refused).toMatchObject({
    state: "rejected",
    mayRetry: false,
    observationFailure: "unclassified",
  });
  expect(JSON.stringify(refused)).not.toContain("No observation");
  expect(await fixture("grant").invoke()).not.toHaveProperty("observationFailure");
});
