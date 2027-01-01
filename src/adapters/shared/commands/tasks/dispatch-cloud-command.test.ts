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
    replaceTaskSpec: async (id: string, expected: string, next: string) => {
      await state.beforeReplaceSpec?.(id, expected, next);
      const task = await fake.getTask(id);
      const current = task?.spec || (task ? `# ${task.title}\n` : "");
      if (!task || current !== expected) return { replaced: false };
      task.spec = next;
      return { replaced: true };
    },
  });
  const events: string[] = [];
  const briefs: string[] = [];
  const timers: Array<{ ms: number; tick: () => void; stopped: boolean }> = [];
  const state = {
    now: START,
    startOutcome: "created" as Outcome,
    startIssues: [] as ClaudeWorkspaceResult["issues"],
    startSessionBeforeEnd: false,
    sendOutcome: "accepted" as Outcome,
    sendIssues: [] as ClaudeWorkspaceResult["issues"],
    sendThrows: false,
    connects: true,
    connectFailure: {
      status: "failed" as const,
      failedStep: "join" as "join" | "send",
      message: "No device came.",
      notes: [] as string[],
    },
    connectHook: undefined as undefined | (() => Promise<void>),
    startHook: undefined as undefined | (() => Promise<void>),
    beforeReplaceSpec: undefined as
      | undefined
      | ((id: string, expected: string, next: string) => Promise<void>),
    online: (_now: number): boolean | null => true,
    onSleep: async (_now: number): Promise<void> => {},
  };
  const spec = async () => (await tasks.getTaskSpecContent(TASK)).content;
  const receipt = (
    launchId: string,
    outcome: Outcome,
    issues: ClaudeWorkspaceResult["issues"] = [],
    includeSession = outcome === "created" || outcome === "accepted"
  ): ClaudeWorkspaceResult => ({
    launchId,
    outcome,
    ...(includeSession ? { sessionId: SESSION } : {}),
    exitCode:
      outcome === "created" || outcome === "accepted" ? 0 : outcome === "not_submitted" ? null : 1,
    issues,
    requestedAtMs: state.now,
    endedAtMs: state.now,
    notificationFailed: false,
  });
  const provider: ClaudeWorkspaceProvider = {
    provider: "claude-cloud",
    start: async ({ launchId, brief }, onSession) => {
      events.push("start");
      briefs.push(brief);
      await state.startHook?.();
      const sendSession = state.startOutcome === "created" || state.startSessionBeforeEnd;
      if (sendSession) {
        await onSession({ launchId, conversationId: SESSION });
      }
      return receipt(launchId, state.startOutcome, state.startIssues, sendSession);
    },
    connect: async () => {
      const record = readWorkerRecord(await spec());
      events.push(record.kind === "record" ? "connect with the id saved" : "connect");
      await state.connectHook?.();
      return state.connects
        ? { status: "connected", alreadyConnected: false, notes: [] }
        : state.connectFailure;
    },
    send: async ({ launchId, conversationId, brief }) => {
      events.push(`send to ${conversationId}`);
      briefs.push(brief);
      if (state.sendThrows) throw new Error("socket closed");
      return receipt(launchId, state.sendOutcome, state.sendIssues);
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
    every: (ms, tick) => {
      const entry = { ms, tick, stopped: false };
      timers.push(entry);
      return () => {
        entry.stopped = true;
      };
    },
  };
  const command = createTasksDispatchCloudCommand(deps);
  const run = (
    params: { instructions?: string; wait?: boolean; timeoutSeconds?: number } = {},
    context: { interface?: string; onProgress?: (message: string) => void } = {}
  ) =>
    command.execute(
      {
        taskId: TASK,
        instructions: undefined,
        wait: undefined,
        timeoutSeconds: undefined,
        ...params,
      },
      { interface: "mcp", ...context }
    );
  const count = (prefix: string) => events.filter((event) => event.startsWith(prefix)).length;
  const append = async (text: string) => tasks.updateTask(TASK, { spec: `${await spec()}${text}` });
  return { tasks, events, briefs, timers, state, run, count, spec, append };
}

describe("tasks.dispatch-cloud, the first call", () => {
  test("starts the workspace and the session, connects and assigns, each once", async () => {
    const { run, events, briefs, spec, state } = await world();
    let seenBeforeStart: unknown;
    state.startHook = async () => {
      seenBeforeStart = readWorkerRecord(await spec());
    };

    const answer = await run({ instructions: "Keep the old name." });

    expect(seenBeforeStart).toEqual({
      kind: "starting",
      workspaceId: WORKSPACE,
      startedAt: "2026-12-31T20:00:00.000Z",
    });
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

  test("an unconfirmed start without a session id leaves starting and refuses a second call", async () => {
    const { run, state, count, spec } = await world();
    state.startOutcome = "unconfirmed";

    const answer = await run();

    expect(answer).toMatchObject({ success: false, step: "start", outcome: "unconfirmed" });
    expect(readWorkerRecord(await spec())).toEqual({
      kind: "starting",
      workspaceId: WORKSPACE,
      startedAt: "2026-12-31T20:00:00.000Z",
    });
    // Updating test expectation: previously expected "is IN-PROGRESS" because no record was
    // written before provider.start; now `starting` is written first and a later call refuses
    // with since when, that a session may exist, claude.ai/code, and how to remove the line.
    let secondError = "";
    try {
      await run();
    } catch (error) {
      secondError = error instanceof Error ? error.message : String(error);
    }
    expect(secondError).toContain("2026-12-31T20:00:00.000Z");
    expect(secondError).toContain("claude.ai/code");
    expect(secondError).toContain("remove");
    expect(count("start")).toBe(1);
    expect(count("send")).toBe(0);
  });

  test("a start with not_submitted writes not started and lets the next call reuse the workspace", async () => {
    const { run, state, count, spec } = await world();
    state.startOutcome = "not_submitted";
    state.startIssues = ["launch_failed"];

    const failed = await run();

    expect(failed).toMatchObject({
      success: false,
      step: "start",
      outcome: "not-sent",
      workspaceId: WORKSPACE,
    });
    expect(readWorkerRecord(await spec())).toEqual({
      kind: "not-started",
      workspaceId: WORKSPACE,
    });

    state.startOutcome = "created";
    state.startIssues = [];
    const succeeded = await run();

    expect(succeeded).toMatchObject({ success: true, sessionId: SESSION, workspaceId: WORKSPACE });
    expect([count("workspace"), count("start"), count("send")]).toEqual([1, 2, 1]);
  });

  test("a start whose session id came before an unconfirmed end keeps the session for the next call", async () => {
    const { run, state, count, spec } = await world();
    state.startOutcome = "unconfirmed";
    state.startSessionBeforeEnd = true;
    state.startIssues = ["stream_interrupted"];

    const failed = await run();

    expect(failed).toMatchObject({
      success: false,
      step: "start",
      outcome: "unconfirmed",
      sessionId: SESSION,
      link: claudeSessionUrl(SESSION),
      workspaceId: WORKSPACE,
    });
    expect(readWorkerRecord(await spec())).toMatchObject({
      kind: "record",
      record: { sessionId: SESSION, workspaceId: WORKSPACE, assignedAt: undefined },
    });

    const succeeded = await run();

    expect(succeeded).toMatchObject({ success: true, sessionId: SESSION, workspaceId: WORKSPACE });
    expect([count("workspace"), count("start"), count("send")]).toEqual([1, 1, 1]);
  });

  test("fails before provider.start when the Cloud worker line changes during a spec write", async () => {
    const { run, state, count, tasks, spec } = await world();
    let raced = false;
    state.beforeReplaceSpec = async () => {
      if (raced) return;
      raced = true;
      await tasks.updateTask(TASK, {
        spec:
          `${await spec()}\n## Cloud worker\n\n` +
          `- Claude session starting · workspace other-ws · since 2026-12-31T19:59:59.000Z\n`,
      });
    };

    await expect(run()).rejects.toThrow("changed");
    expect(count("start")).toBe(0);
    expect(count("send")).toBe(0);
  });

  test("refuses a second non-wait call in the same process while the first runs, but allows wait", async () => {
    const { run, state, tasks } = await world();
    await run();
    await tasks.setTaskStatus(TASK, "IN-PROGRESS");

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    state.connectHook = () => gate;

    const first = run({ instructions: FOLLOW_UP });
    await expect(run({ instructions: "second" })).rejects.toThrow("already running");
    await expect(run({ wait: true, timeoutSeconds: 30 })).resolves.toMatchObject({
      ended: "timeout",
    });

    release();
    await expect(first).resolves.toMatchObject({ success: true });
  });

  test("retries once when writing the session line fails, and returns link and id if both fail", async () => {
    const { run, tasks, count } = await world();
    const realReplace = tasks.replaceTaskSpec;
    let writes = 0;
    tasks.replaceTaskSpec = async (id, expected, next) => {
      writes++;
      // Write 1 is `starting`; write 2 is the first attempt to save the session line.
      if (writes === 2) throw new Error("transient failure");
      return realReplace(id, expected, next);
    };

    const recovered = await run();
    expect(recovered).toMatchObject({ success: true, sessionId: SESSION });

    const second = await world();
    const realReplace2 = second.tasks.replaceTaskSpec;
    let writes2 = 0;
    second.tasks.replaceTaskSpec = async (id, expected, next) => {
      writes2++;
      if (writes2 >= 2) throw new Error("database down");
      return realReplace2(id, expected, next);
    };

    const lost = await second.run();
    expect(lost).toMatchObject({
      success: false,
      step: "start",
      sessionId: SESSION,
      link: claudeSessionUrl(SESSION),
    });
    expect((lost as { error: string }).error).toContain(SESSION);
    expect((lost as { error: string }).error).toContain(claudeSessionUrl(SESSION));
    expect(writes2).toBe(3);
    expect(second.count("send")).toBe(0);
    expect(count("send")).toBe(1);
  });

  test("reports progress every 30s while connecting and stops the timer in every case", async () => {
    const { run, state, timers } = await world();
    const progress: string[] = [];
    state.connectHook = async () => {
      expect(timers).toHaveLength(1);
      expect(timers[0]?.ms).toBe(30_000);
      timers[0]?.tick();
    };

    await run({}, { onProgress: (message) => progress.push(message) });

    expect(progress).toHaveLength(1);
    expect(progress[0]).toContain(TASK);
    expect(timers[0]?.stopped).toBe(true);

    const failing = await world();
    failing.state.connects = false;
    await failing.run({}, { onProgress: () => {} });
    expect(failing.timers[0]?.stopped).toBe(true);

    const throwing = await world();
    throwing.state.connectHook = async () => {
      throw new Error("boom");
    };
    await expect(throwing.run({}, { onProgress: () => {} })).rejects.toThrow("boom");
    expect(throwing.timers[0]?.stopped).toBe(true);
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

  test("a throw from provider.send counts as unconfirmed and is not sent again", async () => {
    const { run, state, count } = await world();
    state.sendThrows = true;

    const answer = await run();

    expect(answer).toMatchObject({ success: false, step: "assignment", outcome: "unconfirmed" });
    await expect(run()).rejects.toThrow("instructions");
    expect(count("send")).toBe(1);
  });

  test("says repeating will not help and to remove the line when a session is archived or not found", async () => {
    for (const issue of ["session_archived", "session_not_found"] as const) {
      const { run, state } = await world();
      state.sendOutcome = "rejected";
      state.sendIssues = [issue];

      const answer = await run();

      expect(answer).toMatchObject({ success: false, step: "assignment", outcome: "not-sent" });
      expect((answer as { error: string }).error).toContain("Repeating");
      expect((answer as { error: string }).error).toContain("will not help");
      expect((answer as { error: string }).error).toContain("Remove the line");
    }

    const viaConnect = await world();
    viaConnect.state.connects = false;
    viaConnect.state.connectFailure = {
      status: "failed",
      failedStep: "send",
      message: "Claude did not take the message (rejected, session_archived).",
      notes: [],
    };
    const connectAnswer = await viaConnect.run();
    expect(connectAnswer).toMatchObject({ success: false, step: "connection" });
    expect((connectAnswer as { error: string }).error).toContain("repeating will not help");
    expect((connectAnswer as { error: string }).error).toContain("Remove the line");
  });

  test("an assignment that was surely not sent can be sent by the same call", async () => {
    const { run, state, count } = await world();
    state.sendOutcome = "rejected";

    expect(await run()).toMatchObject({ success: false, outcome: "not-sent" });
    state.sendOutcome = "accepted";

    expect(await run()).toMatchObject({ success: true });
    expect([count("start"), count("send")]).toEqual([1, 2]);
  });

  test("counts reports inside the rebuild step when a report lands concurrently", async () => {
    const { run, state, tasks, spec } = await world();
    let injected = false;
    state.beforeReplaceSpec = async (_id, _expected, next) => {
      if (injected || !next.includes("assigned 2026-12-31T20:00:00.000Z")) return;
      injected = true;
      await tasks.updateTask(TASK, {
        spec: `${await spec()}\n## Worker report, 2026-12-31T19:59:59Z\n\nConcurrent.\n`,
      });
    };

    await run();

    expect(readWorkerRecord(await spec())).toMatchObject({
      kind: "record",
      record: { reportsBefore: 2 },
    });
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

  test("follow up while IN-REVIEW starts nothing and sends exactly the instructions", async () => {
    const { run, tasks, count, briefs, events } = await world();
    await run();
    await tasks.setTaskStatus(TASK, "IN-REVIEW");

    const answer = await run({ instructions: FOLLOW_UP });

    expect(answer).toMatchObject({ success: true, sessionId: SESSION });
    expect([count("workspace"), count("start"), count("send")]).toEqual([1, 1, 2]);
    expect(briefs.at(-1)).toBe(FOLLOW_UP);
    expect(events.at(-1)).toBe(`send to ${SESSION}`);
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

  test("returns the report with the latest heading time even when placed before an older one", async () => {
    const { run, state, tasks, spec } = await assigned();
    state.onSleep = async (now) => {
      if (now === START + 30_000) {
        const current = await spec();
        await tasks.updateTask(TASK, {
          spec: current.replace(
            "## Worker report, 2026-12-30T00:00:00Z",
            "## Worker report, 2026-12-31T21:00:00Z\n\nNewest.\n\n## Worker report, 2026-12-30T00:00:00Z"
          ),
        });
      }
    };

    const answer = await run({ wait: true });

    expect(answer).toMatchObject({
      ended: "reported",
      report: "## Worker report, 2026-12-31T21:00:00Z\n\nNewest.",
    });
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
