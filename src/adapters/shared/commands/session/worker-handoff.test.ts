import { convertParametersToZodSchema } from "../../../mcp/shared-command-integration";
import { createPartialMock } from "../../../../utils/test-utils/mocking";
import { describe, expect, test } from "bun:test";
import { checkWorkerReceipt, textDigest } from "@minsky/domain/session/worker-receipt";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { SessionStatus } from "@minsky/domain/session/types";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TASK_STATUS } from "@minsky/domain/tasks/taskConstants";
import { createTasksDispatchCommand } from "../tasks/dispatch-command";
import { createSessionGeneratePromptCommand } from "./prompt-command";
import { modelCommand, localWorkerModels, reportedWorkerModels } from "./worker-catalog";
import type { SessionCommandDependencies } from "./types";

const taskId = "mt#8897";
const workspaceId = "worker-test-workspace";
const callerActorId = "com.openai.codex:conv:3568db31-b8f0-4615-95b7-3ce92f04bfdb";
const instructions = "Compare 13 and 27.\nReturn only the larger number.\n";
const gemini = "gemini-4-neon-medium";
const premise = {
  premiseClaim: "The worker can determine the larger of two supplied numbers.",
  premiseFalsifier: "Check the packet for a missing or nonnumeric value.",
  premiseEvidence: "Both 13 and 27 are present as decimal integers.",
};
const workerCatalog = JSON.stringify([{ model: gemini, efforts: [] }]);
const review = {
  workerCatalog,
  instructions,
  callerActorId,
  type: "review",
  intent: "read-only",
  targetClient: "antigravity",
  model: gemini,
  workerContext: "synthetic",
};

function fixture() {
  const taskService = new FakeTaskService({
    initialTasks: [{ id: taskId, title: "Private title", status: TASK_STATUS.IN_PROGRESS }],
  });
  const sessionProvider = new FakeSessionProvider({
    initialSessions: [
      {
        sessionId: workspaceId,
        taskId,
        status: SessionStatus.CREATED,
        repoName: "private-repo",
        repoUrl: "https://example.com/private-repo",
        createdAt: "2026-01-01T12:00:00Z",
      },
    ],
  });
  const unexpected = (): never => {
    throw new Error("Unexpected start or invocation");
  };
  const direct = createSessionGeneratePromptCommand(async () =>
    createPartialMock<SessionCommandDependencies>({ sessionProvider, taskService })
  );
  const dispatch = createTasksDispatchCommand(
    () => new FakePersistenceProvider(),
    async () => sessionProvider,
    unexpected,
    () => taskService,
    unexpected,
    unexpected
  );
  return { direct, dispatch, taskService, sessionProvider };
}

describe("worker handoff from Codex (mt#6694)", () => {
  // Previously even a restricted Gemini packet got a Sonnet recommendation and project details.
  test("direct preparation pins the target and sends only the exact approved assignment", async () => {
    const { direct } = fixture();
    const result = await direct.execute({ task: taskId, ...review }, {});
    expect(result).toMatchObject({
      success: true,
      suggestedModel: gemini,
      prompt: instructions,
      taskId,
      sessionId: workspaceId,
      execution: { started: false },
    });
  });

  test("Codex project access is a requirement, never a claim of hook coverage", async () => {
    const { direct } = fixture();
    const model = "gpt-test";
    const result = (await direct.execute(
      {
        ...review,
        task: taskId,
        workerContext: "project",
        targetClient: "codex",
        model,
        workerCatalog: JSON.stringify([{ model, efforts: ["persistent"] }]),
        reasoningEffort: "persistent",
      },
      {}
    )) as { prompt: string; suggestedModel: string; handoff: unknown };
    expect(result.prompt).toContain(workspaceId);
    expect(result.prompt).toContain("memory_search");
    expect(result.prompt).toContain("memory_get");
    expect(result.prompt).toContain("AGENTS.md");
    expect(result.prompt).not.toContain("The following Claude Code skills are available");
    expect(result.prompt).not.toContain("A structural write-gate DENIES");
    expect(result.suggestedModel).toBe(model);
    expect(result.handoff).toMatchObject({
      parentClient: "codex",
      target: { client: "codex", model, reasoningEffort: "persistent" },
      launch: { tool: "spawn_agent", fork_turns: "none", reasoning_effort: "persistent" },
      evidence: "unverified",
    });
  });

  test("dispatch prepares the same input twice without starting another workspace", async () => {
    const { dispatch, taskService, sessionProvider } = fixture();
    const run = () => dispatch.execute({ taskId, ...premise, ...review } as never);
    const result = await run();
    expect(result).toMatchObject({
      success: true,
      suggestedModel: gemini,
      prompt: instructions,
      taskId,
      sessionId: workspaceId,
      execution: { started: false },
    });
    expect(await run()).toEqual(result);
    expect(await taskService.listTasks()).toHaveLength(1);
    expect(await sessionProvider.listSessions()).toHaveLength(1);
  });
});

test("remote callers cannot read a local listing or smuggle client settings", async () => {
  await expect(localWorkerModels("codex", "http")).rejects.toThrow(/workerCatalog/);
  expect(reportedWorkerModels(workerCatalog)).toEqual([{ model: gemini, efforts: [] }]);
  expect(() => reportedWorkerModels('[{"model":"x","efforts":[],"settings":{}}]')).toThrow(
    /workerCatalog/
  );
});

test("the workspace's bundled CLI cannot shadow either installed model catalog", () => {
  const path = "/work/node_modules/.bin:/usr/bin";
  const find = (name: string, search: string) => `${search.split(":")[0]}/${name}`;
  expect(modelCommand("codex", path, find)).toEqual(["/usr/bin/codex", "debug", "models"]);
  expect(modelCommand("antigravity", path, find)).toEqual([
    "/usr/bin/agy",
    "--settings",
    '{"useG1Credits":false}',
    "models",
  ]);
  expect(() => modelCommand("codex", "/work/node_modules/.bin", find)).toThrow(/catalog/i);
});

test("a returned assignment binds the caller's receipt and never embeds its metadata", async () => {
  const { direct, dispatch } = fixture();
  for (const result of [
    await direct.execute({ task: taskId, ...review }, {}),
    await dispatch.execute({ taskId, ...premise, ...review } as never),
  ]) {
    const body = result as {
      prompt: string;
      handoff: { prepared: { promptDigest: string }; launch: { args: string[] } };
    };
    const { prepared, launch } = body.handoff;
    expect(prepared).toMatchObject({
      taskId,
      sessionId: workspaceId,
      promptDigest: textDigest(instructions),
    });
    expect(checkWorkerReceipt({ prepared, attemptId: "fresh", events: [] })).toMatchObject({
      state: "prepared",
    });
    expect(launch.args).toContain("--sandbox");
    const settings = launch.args[launch.args.indexOf("--settings") + 1];
    expect(JSON.parse(settings ?? "{}")).toMatchObject({
      useG1Credits: false,
      permissions: { deny: expect.arrayContaining(["mcp(*)", "command(*)"]) },
    });
    expect(launch.args.join(" ")).not.toContain(workspaceId);
    expect(launch.args.join(" ")).not.toContain(instructions);
  }
});

describe("public preparation boundary", () => {
  test("MCP exposes the same target inputs on both commands and refuses other billing routes", () => {
    const { direct, dispatch } = fixture();
    for (const [command, extra] of [
      [direct, { task: taskId }],
      [dispatch, { taskId, ...premise }],
    ] as const) {
      expect(command.parameters).toMatchObject({
        workerContext: { description: expect.stringContaining("process arguments") },
      });
      const schema = convertParametersToZodSchema(command.parameters);
      const { callerActorId: _actor, ...request } = review;
      const args = { ...request, ...extra, billingRoute: "subscription" };
      expect(schema.parse(args)).toMatchObject(args);
      expect(schema.safeParse({ ...args, billingRoute: "credits" }).success).toBe(false);
      expect(schema.safeParse({ ...args, targetClient: "unsupported" }).success).toBe(false);
    }
  });

  test("a reported catalog cannot create a new task or supply a caller identity", async () => {
    const { dispatch, taskService, sessionProvider } = fixture();
    const request = { ...review, ...premise, callerActorId: "unknown:hash:1234567890abcdef" };
    await expect(dispatch.execute({ ...request, title: "new" } as never)).rejects.toThrow(/taskId/);
    await expect(dispatch.execute({ ...request, taskId: "mt#90001" } as never)).rejects.toThrow(
      /in-progress/
    );
    const prepared = await dispatch.execute({ ...request, taskId } as never);
    expect(prepared).toMatchObject({
      execution: { started: false },
      handoff: {
        parentClient: "unknown",
        catalogSource: "reported",
        evidence: "unverified",
      },
    });
    expect(await taskService.listTasks()).toHaveLength(1);
    expect(await sessionProvider.listSessions()).toHaveLength(1);
  });

  test("never grants Cursor a worker, accepts an invalid pin, or discards a synthetic scope", async () => {
    const { dispatch } = fixture();
    const args = { ...review, ...premise, taskId };
    for (const delta of [
      { callerActorId: "com.cursor.cursor:proc:0123456789abcdef" },
      { model: "unlisted" },
      { scope: "hidden.ts" },
      { intent: "implementation" },
      { workerContext: "synthetic", instructions: "  " },
      { workerContext: "synthetic", instructions: "before\0after" },
      { workerContext: "synthetic", instructions: "before\ud800after" },
      { targetClient: undefined },
    ]) {
      await expect(dispatch.execute({ ...args, ...delta } as never)).rejects.toThrow();
    }
  });
});

test("both CLI commands can return machine-readable handoffs without adding json to MCP", () => {
  const { direct, dispatch } = fixture();
  for (const command of [direct, dispatch]) {
    expect(command.parameters).toHaveProperty("json");
    expect(convertParametersToZodSchema(command.parameters).shape).not.toHaveProperty("json");
  }
});

test("invalid explicit scope fails before workspace lookup or status changes", async () => {
  const { dispatch } = fixture();
  await expect(
    dispatch.execute({
      ...premise,
      callerActorId,
      taskId: "mt#9999",
      instructions,
      type: "implementation",
      targetClient: "claude-code",
      model: "sonnet",
      scope: "also all tests",
    } as never)
  ).rejects.toThrow(/file paths/);
});

test("dispatch cannot resume a workspace which has advanced since the task lookup", async () => {
  const { dispatch, sessionProvider } = fixture();
  const first = await sessionProvider.getSession(workspaceId);
  if (!first) throw new Error("Expected fixture workspace");
  sessionProvider.getSession = async () => ({ ...first, status: SessionStatus.ACTIVE });
  await expect(dispatch.execute({ ...review, ...premise, taskId } as never)).rejects.toThrow(
    /workspace/
  );
  expect(await sessionProvider.listSessions()).toHaveLength(1);
});

test("the top-level role and every batch match the target's launch vocabulary", async () => {
  const { direct } = fixture();
  const scope = Array.from({ length: 41 }, (_, i) => `src/file-${i}.ts`).join(",");
  for (const [targetClient, type, model, role] of [
    ["codex", "review", "gpt-test", "explorer"],
    ["codex", "implementation", "gpt-test", "worker"],
    ["antigravity", "review", gemini, undefined],
    ["grok", "implementation", "grok-4.7", undefined],
    ["claude-code", "review", "sonnet", "reviewer"],
  ] as const) {
    const result = (await direct.execute(
      {
        task: taskId,
        callerActorId,
        type,
        instructions,
        targetClient,
        model,
        scope,
        ...(targetClient !== "claude-code" && {
          workerCatalog: JSON.stringify([{ model, efforts: [] }]),
        }),
      },
      {}
    )) as {
      agentType?: string;
      batches: { agentType?: string }[];
      handoff: { launch: { agent_type?: string; subagent_type?: string } };
    };
    const { launch } = result.handoff;
    expect([
      result.agentType,
      launch.agent_type ?? launch.subagent_type,
      ...result.batches.map((b) => b.agentType),
    ]).toEqual([role, role, role, role]);
  }
});

test("an unpinned legacy caller gets a labeled Claude suggestion and a way to pin", async () => {
  const { direct } = fixture();
  const result = await direct.execute(
    {
      task: taskId,
      callerActorId,
      instructions,
      type: "implementation",
    },
    {}
  );
  expect(result).toMatchObject({
    suggestedModel: expect.any(String),
    modelNotice: expect.stringMatching(/Claude.*targetClient.*model/),
  });
  expect(result).not.toHaveProperty("handoff");
});

test("a client process or unrecognized parent alone cannot advance a task", async () => {
  const { dispatch, taskService, sessionProvider } = fixture();
  await taskService.setTaskStatus(taskId, TASK_STATUS.READY);
  for (const actor of [
    "com.openai.codex:proc:1234567890abcdef",
    "com.anthropic.claude-code:proc:1234567890abcdef",
    "com.google.antigravity:proc:1234567890abcdef",
    "unknown:hash:1234567890abcdef",
  ]) {
    await expect(
      dispatch.execute(
        {
          ...premise,
          taskId,
          callerActorId: actor,
          instructions,
          type: "implementation",
          targetClient: "claude-code",
          model: "sonnet",
        } as never,
        { interface: "mcp" }
      )
    ).rejects.toThrow(/in-progress/);
  }
  expect((await taskService.getTask(taskId))?.status).toBe(TASK_STATUS.READY);
  expect(await sessionProvider.listSessions()).toHaveLength(1);
});

test("a native handoff says when another approved host is needed", async () => {
  const { direct } = fixture();
  const request = {
    task: taskId,
    instructions,
    targetClient: "claude-code",
    model: "sonnet",
    type: "review",
  };
  for (const [actor, parentClient, delivery] of [
    [callerActorId, "codex", "handoff-required"],
    ["com.google.antigravity:proc:1234567890abcdef", "unknown", "handoff-required"],
    [
      "com.anthropic.claude-code:conv:3568db31-b8f0-4615-95b7-3ce92f04bfdb",
      "claude-code",
      "native",
    ],
  ]) {
    const r = await direct.execute({ ...request, callerActorId: actor }, { interface: "mcp" });
    expect(r).toMatchObject({ handoff: { parentClient, delivery } });
  }
  expect(await direct.execute({ task: taskId, ...review }, {})).toMatchObject({
    handoff: { delivery: "local-cli" },
  });
});

test("a surviving workspace cannot stand in for a deleted task", async () => {
  const { direct, taskService } = fixture();
  await taskService.deleteTask(taskId);
  for (const workerContext of ["project", "synthetic"]) {
    await expect(direct.execute({ task: taskId, ...review, workerContext }, {})).rejects.toThrow(
      /task.*exist/i
    );
  }
});
