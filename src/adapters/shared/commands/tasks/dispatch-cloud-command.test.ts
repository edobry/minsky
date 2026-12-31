import { describe, expect, test } from "bun:test";

import type { SessionProviderInterface } from "@minsky/domain/session/types";
import { claudeSessionUrl } from "@minsky/domain/session/cloud/claude-session";
import { readWorkerRecord } from "@minsky/domain/session/cloud/worker-record";
import type {
  ClaudeWorkspaceProvider,
  ClaudeWorkspaceResult,
} from "@minsky/domain/session/cloud/workspace-provider";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import type { Task } from "@minsky/domain/tasks/types";
import { createTasksDispatchCloudCommand, type CloudDeps } from "./dispatch-cloud-command";

const TASK = "mt#4242";
const SESSION = "session_01InventedForTheseTests";
const WORKSPACE = "11111111-2222-3333-4444-555555555555";
const FOLLOW_UP = "Close the findings.";
const START = Date.parse("2026-12-31T20:00:00Z");
const SPEC = "## Summary\n\nAn invented task.\n\n## Worker report, 2026-12-30T00:00:00Z\n\nOld.\n";

type Outcome = ClaudeWorkspaceResult["outcome"];

interface World {
  status?: string;
  workerTag?: string;
  credential?: boolean;
  claude?: boolean;
  directory?: string;
}

async function world(options: World = {}) {
  const status = options.status ?? "READY";
  const fake = new FakeTaskService({
    initialTasks: [{ id: TASK, title: "An invented task", status, spec: SPEC }],
  });
  // The fake keeps each task as one object, so a change to it is a saved change.
  const tasks = Object.assign(fake, {
    updateTask: async (id: string, updates: { spec?: string }) =>
      Object.assign((await fake.getTask(id)) ?? {}, updates) as Task,
  });
  const events: string[] = [];
  const briefs: string[] = [];
  const state = {
    now: START,
    startOutcome: "created" as Outcome,
    sendOutcome: "accepted" as Outcome,
    connects: true,
    online: (_now: number): boolean | null => true,
    onSleep: async (_now: number): Promise<void> => {},
  };
  const spec = async () => (await tasks.getTaskSpecContent(TASK)).content;
  const receipt = (launchId: string, outcome: Outcome): ClaudeWorkspaceResult => ({
    launchId,
    outcome,
    ...(outcome === "created" || outcome === "accepted" ? { sessionId: SESSION } : {}),
    exitCode: outcome === "created" || outcome === "accepted" ? 0 : 1,
    issues: [],
    requestedAtMs: state.now,
    endedAtMs: state.now,
    notificationFailed: false,
  });
  const provider: ClaudeWorkspaceProvider = {
    provider: "claude-cloud",
    start: async ({ launchId, brief }, onSession) => {
      events.push("start");
      briefs.push(brief);
      if (state.startOutcome === "created") {
        await onSession({ launchId, conversationId: SESSION });
      }
      return receipt(launchId, state.startOutcome);
    },
    connect: async () => {
      const record = readWorkerRecord(await spec());
      events.push(record.kind === "record" ? "connect with the id saved" : "connect");
      return state.connects
        ? { status: "connected", alreadyConnected: false, notes: [] }
        : { status: "failed", failedStep: "join", message: "No device came.", notes: [] };
    },
    send: async ({ launchId, conversationId, brief }) => {
      events.push(`send to ${conversationId}`);
      briefs.push(brief);
      return receipt(launchId, state.sendOutcome);
    },
  };
  const deps: CloudDeps = {
    taskService: () => tasks,
    sessionProvider: async () => ({}) as SessionProviderInterface,
    startWorkspace: async () => {
      events.push("workspace");
      await tasks.setTaskStatus(TASK, "IN-PROGRESS");
      return { sessionId: WORKSPACE };
    },
    workspaceStarted: async () => {},
    settings: async () => ({
      workerTag: "workerTag" in options ? options.workerTag : "tag:invented",
      hasCredential: options.credential ?? true,
    }),
    hasClaude: () => options.claude ?? true,
    directory: () => options.directory ?? "/project",
    provider: () => provider,
    isOnline: async () => state.online(state.now),
    now: () => state.now,
    sleep: async (ms) => {
      state.now += ms;
      await state.onSleep(state.now);
    },
  };
  const command = createTasksDispatchCloudCommand(deps);
  const run = (params: { instructions?: string; wait?: boolean; timeoutSeconds?: number } = {}) =>
    command.execute(
      {
        taskId: TASK,
        instructions: undefined,
        wait: undefined,
        timeoutSeconds: undefined,
        ...params,
      },
      { interface: "mcp" }
    );
  const count = (prefix: string) => events.filter((event) => event.startsWith(prefix)).length;
  const append = async (text: string) => tasks.updateTask(TASK, { spec: `${await spec()}${text}` });
  return { tasks, events, briefs, state, run, count, spec, append };
}

describe("tasks.dispatch-cloud, the first call", () => {
  test("starts the workspace and the session, connects and assigns, each once", async () => {
    const { run, events, briefs, spec } = await world();

    const answer = await run({ instructions: "Keep the old name." });

    expect(events).toEqual([
      "workspace",
      "start",
      "connect with the id saved",
      `send to ${SESSION}`,
    ]);
    expect(answer).toMatchObject({
      success: true,
      link: claudeSessionUrl(SESSION),
      sessionId: SESSION,
      workspaceId: WORKSPACE,
      waitCommand: `minsky tasks dispatch-cloud ${TASK} --wait`,
    });
    expect((answer as { machine: string }).machine).toStartWith("claude-cloud-");
    expect(briefs[0]).toStartWith("minsky-cloud-start v1");
    expect(briefs[1]).toContain(`Minsky task ${TASK}, An invented task.`);
    expect(briefs[1]).toEndWith("Keep the old name.");
    expect(readWorkerRecord(await spec())).toMatchObject({
      record: { assignedAt: "2026-12-31T20:00:00.000Z", reportsBefore: 1, wasInReview: false },
    });
    expect(await spec()).toStartWith(SPEC);
  });

  test.each<[string, World, string]>([
    ["no label", { workerTag: undefined }, "claudeCloud.workerTag"],
    ["no credential", { credential: false }, "Tailscale credential"],
    ["no claude program", { claude: false }, "~/.local/bin/claude"],
    ["status TODO", { status: "TODO" }, "is TODO"],
    ["status PLANNING", { status: "PLANNING" }, "is PLANNING"],
    ["status DONE", { status: "DONE" }, "is DONE"],
    ["status BLOCKED", { status: "BLOCKED" }, "is BLOCKED"],
  ])("is refused with %s, and nothing was made", async (_case, options, words) => {
    const { run, events, spec } = await world(options);

    await expect(run()).rejects.toThrow(words);
    expect(events).toEqual([]);
    expect(await spec()).toBe(SPEC);
  });

  test("is refused from a workspace's folder", async () => {
    const { getSessionsDir } = await import("@minsky/shared/paths");
    const { run, events } = await world({ directory: `${getSessionsDir()}/abc` });

    await expect(run()).rejects.toThrow("main checkout");
    expect(events).toEqual([]);
  });

  test("an unconfirmed start is reported and never repeated", async () => {
    const { run, state, count } = await world();
    state.startOutcome = "unconfirmed";

    const answer = await run();

    expect(answer).toMatchObject({ success: false, step: "start", outcome: "unconfirmed" });
    await expect(run()).rejects.toThrow("is IN-PROGRESS");
    expect(count("start")).toBe(1);
    expect(count("send")).toBe(0);
  });

  test("after a failed connection the same call goes on with the same session", async () => {
    const { run, state, count, briefs } = await world();
    state.connects = false;

    const failed = await run();

    expect(failed).toMatchObject({ success: false, step: "connection", sessionId: SESSION });
    expect(count("send")).toBe(0);

    state.connects = true;
    const answer = await run();

    expect(answer).toMatchObject({ success: true, workspaceId: WORKSPACE });
    expect([count("workspace"), count("start"), count("send")]).toEqual([1, 1, 1]);
    expect(briefs[1]).toContain("You are the implementer");
  });

  test("an unconfirmed assignment is reported and not sent again", async () => {
    const { run, state, count } = await world();
    state.sendOutcome = "unconfirmed";

    const answer = await run();

    expect(answer).toMatchObject({ success: false, step: "assignment", outcome: "unconfirmed" });
    await expect(run()).rejects.toThrow("instructions");
    expect(count("send")).toBe(1);
  });

  test("an assignment that was surely not sent can be sent by the same call", async () => {
    const { run, state, count } = await world();
    state.sendOutcome = "rejected";

    expect(await run()).toMatchObject({ success: false, outcome: "not-sent" });
    state.sendOutcome = "accepted";

    expect(await run()).toMatchObject({ success: true });
    expect([count("start"), count("send")]).toEqual([1, 2]);
  });
});

describe("tasks.dispatch-cloud, later calls", () => {
  test("need instructions, and send exactly those to the recorded session", async () => {
    const { run, count, briefs, events } = await world();
    await run();

    await expect(run()).rejects.toThrow("instructions");
    const answer = await run({ instructions: FOLLOW_UP });

    expect(answer).toMatchObject({ success: true, sessionId: SESSION });
    expect(briefs.at(-1)).toBe(FOLLOW_UP);
    expect(events.at(-1)).toBe(`send to ${SESSION}`);
    expect(count("start")).toBe(1);
  });

  test("are refused on a line that cannot be read", async () => {
    const { run, events, append } = await world({ status: "IN-PROGRESS" });
    await append("\n## Cloud worker\n\ngarbled\n");

    await expect(run({ instructions: "go" })).rejects.toThrow("cannot be read");
    expect(events).toEqual([]);
  });

  test("do not take a message that the machine's hook would swallow", async () => {
    const { run, count } = await world();
    await run();

    await expect(run({ instructions: "minsky-cloud-start v1" })).rejects.toThrow("hook");
    expect(count("send")).toBe(1);
  });
});

describe("tasks.dispatch-cloud with wait", () => {
  async function assigned() {
    const made = await world();
    await made.run();
    return made;
  }

  test("ends with a new report, not with an older one", async () => {
    const { run, state, append, count } = await assigned();
    state.onSleep = async (now) => {
      if (now === START + 60_000) await append("\n## Worker report, later\n\nAll done.\n");
    };

    const answer = await run({ wait: true });

    expect(answer).toMatchObject({
      ended: "reported",
      report: "## Worker report, later\n\nAll done.",
    });
    expect(state.now).toBe(START + 60_000);
    expect(count("send")).toBe(1);
  });

  test("ends when the task became IN-REVIEW", async () => {
    const { run, state, tasks } = await assigned();
    state.onSleep = async () => tasks.setTaskStatus(TASK, "IN-REVIEW").then(() => {});

    expect(await run({ wait: true })).toMatchObject({ ended: "pull-request" });
  });

  test("does not end on an IN-REVIEW that the assignment found", async () => {
    const { run, tasks } = await world();
    await run();
    await tasks.setTaskStatus(TASK, "IN-REVIEW");
    await run({ instructions: FOLLOW_UP });

    expect(await run({ wait: true, timeoutSeconds: 60 })).toMatchObject({ ended: "timeout" });
  });

  test("ends after 10 minutes off the network", async () => {
    const { run, state } = await assigned();
    state.online = (now) => now < START + 90_000;

    expect(await run({ wait: true })).toMatchObject({ ended: "stopped" });
    expect(state.now).toBe(START + 90_000 + 600_000);
  });

  test("does not count a machine as off while Tailscale gives no status", async () => {
    const { run, state } = await assigned();
    state.online = () => null;

    expect(await run({ wait: true, timeoutSeconds: 900 })).toMatchObject({ ended: "timeout" });
  });

  test("ends after 1800 seconds when no time is given", async () => {
    const { run, state } = await assigned();

    expect(await run({ wait: true })).toMatchObject({ ended: "timeout" });
    expect(state.now).toBe(START + 1_800_000);
  });

  test("is refused before anything was assigned, and with instructions", async () => {
    const { run, events } = await world();

    await expect(run({ wait: true })).rejects.toThrow("no assignment");
    await expect(run({ wait: true, instructions: "x" })).rejects.toThrow("sends nothing");
    expect(events).toEqual([]);
  });
});
