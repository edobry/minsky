import { convertParametersToZodSchema } from "../../../mcp/shared-command-integration";
import { createPartialMock } from "../../../../utils/test-utils/mocking";
import { expect, test } from "bun:test";
import { buildAgyInput, preparedWorker } from "./worker-handoff";
import { checkWorkerReceipt, textDigest } from "@minsky/domain/session/worker-receipt";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { SessionStatus } from "@minsky/domain/session/types";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TASK_STATUS } from "@minsky/domain/tasks/taskConstants";
import { createTasksDispatchCommand } from "../tasks/dispatch-command";
import { createSessionGeneratePromptCommand } from "./prompt-command";
import type { SessionCommandDependencies } from "./types";

const taskId = "mt#8897";
const workspaceId = "worker-test-workspace";
const callerActorId = "com.openai.codex:conv:3568db31-b8f0-4615-95b7-3ce92f04bfdb";
const instructions = "Update the listed files. Return changed paths and evidence.\r\n保留 e\u0301.";
const premise = {
  premiseClaim: "The assigned edit can stay inside its file list.",
  premiseFalsifier: "Check whether any listed file escapes the workspace.",
  premiseEvidence: "The fixture contains two distinct workspace-relative files.",
};
const scope = "src/one.ts,src/two.ts";
const focused = "src/one.test.ts";
const intent = "parent-publishes";
const model = "gemini-test-medium";
const request = {
  instructions,
  type: "implementation",
  scope,
  intent,
  workerContext: "project",
  billingRoute: "subscription",
  targetClient: "antigravity",
  model,
  workerCatalog: JSON.stringify([{ model, efforts: [] }]),
} as const;
type Prepared = ReturnType<typeof preparedWorker>;

function fixture(authorPathKind: () => "file" | "absent" | "invalid" = () => "file") {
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
  const direct = createSessionGeneratePromptCommand(
    async () => createPartialMock<SessionCommandDependencies>({ sessionProvider, taskService }),
    undefined,
    authorPathKind
  );
  const dispatch = createTasksDispatchCommand(
    () => new FakePersistenceProvider(),
    async () => sessionProvider,
    unexpected,
    () => taskService,
    unexpected,
    unexpected,
    authorPathKind
  );
  return { direct, dispatch, taskService, sessionProvider };
}

function methods() {
  const { direct, dispatch } = fixture();
  return [
    [direct, { task: taskId }],
    [dispatch, { taskId, ...premise }],
  ] as const;
}

test("both MCP schemas carry the scoped author and exact test list", () => {
  for (const [command, extra] of methods()) {
    const args = { ...extra, ...request, workerTestFiles: focused };
    const schema = convertParametersToZodSchema(command.parameters);
    expect(schema.parse(args)).toMatchObject(args);
    expect(schema.safeParse({ ...args, intent: "unsupported" }).success).toBe(false);
  }
});

for (const [targetClient, selected, role] of [
  ["antigravity", model, undefined],
  ["grok", "grok-4.7", undefined],
  ["codex", "gpt-test", "worker"],
  ["claude-code", "sonnet", "general-purpose"],
] as const) {
  test(`${targetClient} preserves the assignment in both commands and every batch`, async () => {
    for (const [command, extra] of methods()) {
      const files = Array.from({ length: 41 }, (_, index) => `src/file-${index}.ts`);
      const input = {
        ...extra,
        ...request,
        targetClient,
        model: selected,
        callerActorId,
        scope: files.join(","),
        workerTestFiles: focused,
        workerCatalog:
          targetClient === "claude-code"
            ? undefined
            : JSON.stringify([
                {
                  model: selected,
                  efforts: targetClient === "grok" ? ["high"] : [],
                },
              ]),
      };
      const saved = JSON.parse(
        JSON.stringify(await command.execute(input as never, { interface: "mcp" }))
      ) as Prepared;
      expect(saved.execution.started).toBe(false);
      if (role === undefined) expect(saved.agentType).toBeUndefined();
      else expect(saved.agentType).toBe(role);
      expect(saved.handoff.prepared.readOnly).toBe(false);
      expect(saved.handoff.required).toContain(intent);
      expect(saved.handoff.required).toContain("verify-effective-scope");
      expect(saved.handoff.launch).toMatchObject(
        targetClient === "antigravity"
          ? { tool: "agy", input: "stream-json" }
          : targetClient === "grok"
            ? { tool: "grok", input: "prompt-file" }
            : targetClient === "codex"
              ? { agent_type: role, fork_turns: "none" }
              : { subagent_type: role }
      );
      const first = saved.handoff.batchIdentities?.[0];
      if (!first) throw new Error("Missing first batch identity");
      expect(saved.handoff.prepared).toEqual(first);
      expect(saved.batches).toHaveLength(2);
      for (const [index, batch] of (saved.batches ?? []).entries()) {
        const binding = saved.handoff.batchIdentities?.[index];
        if (!binding) throw new Error("Missing batch identity");
        expect(binding).toMatchObject({
          publication: {
            intent,
            files: files.slice(index * 30, (index + 1) * 30),
            workerTestFiles: [focused],
          },
          promptDigest: textDigest(batch.prompt),
        });
        if (role === undefined) expect(batch.agentType).toBeUndefined();
        else expect(batch.agentType).toBe(role);
        expect(batch.prompt).toContain(instructions);
        expect(batch.prompt).toContain(focused);
        expect(batch.prompt).not.toMatch(/session_commit|session_pr_|all:\s*true|handoff\.md/);
        if (targetClient !== "antigravity") continue;
        const launch = buildAgyInput(
          {
            ...saved,
            ...batch,
            handoff: { ...saved.handoff, prepared: binding },
          },
          "project"
        );
        expect(JSON.parse(launch.stdin ?? "").message.content).toBe(batch.prompt);
        expect(launch.args.join(" ")).not.toContain("src/");
      }
    }
  });
}

test("an invalid author never reaches a task, a catalog or a workspace", async () => {
  let calls = 0;
  const unexpected = (): never => {
    calls++;
    throw new Error("Unexpected dependency access");
  };
  const direct = createSessionGeneratePromptCommand(unexpected);
  const dispatch = createTasksDispatchCommand(
    unexpected,
    unexpected,
    unexpected,
    unexpected,
    unexpected,
    unexpected
  );
  for (const bad of [
    { targetClient: undefined },
    { workerContext: "synthetic" },
    { workerContext: undefined },
    { type: "review" },
    { scope: undefined },
    { scope: "/outside/file.ts" },
    { scope: "src/one.ts,,src/two.ts" },
    { scope: "src/one.ts,src/one.ts" },
    { scope: "src/../src/two.ts" },
    { scope: "src/*.ts" },
    { workerTestFiles: "src/one.test.ts --watch" },
    { workerTestFiles: focused, intent: "implementation" },
    { workerTestFiles: focused, intent: "read-only" },
  ]) {
    for (const [command, extra] of [
      [direct, { task: taskId }],
      [dispatch, { taskId, ...premise }],
    ] as const) {
      const args = { ...request, ...extra, ...bad, callerActorId };
      await expect(command.execute(args as never, { interface: "mcp" })).rejects.toThrow();
      expect(calls).toBe(0);
    }
  }
  const newTask = { ...request, title: "new", ...premise, callerActorId };
  await expect(dispatch.execute(newTask as never, { interface: "mcp" })).rejects.toThrow(/taskId/);
  expect(calls).toBe(0);
});

test("a changed or missing boundary invalidates the input and the receipt", async () => {
  const { direct } = fixture();
  const value = await direct.execute(
    { ...request, task: taskId, callerActorId },
    { interface: "mcp" }
  );
  const saved = JSON.parse(JSON.stringify(value)) as Prepared;
  const { prepared } = saved.handoff;
  expect(prepared.publication).toEqual({
    intent,
    files: scope.split(","),
    workerTestFiles: [],
  });
  expect(saved.prompt).not.toContain("session_exec");
  const attemptId = "fixture-attempt";
  const actor = { preparationId: prepared.preparationId, attemptId, launchId: "fixture-launch" };
  const start = {
    ...actor,
    state: "started",
    client: "antigravity",
    provider: "google",
    model,
    creditsDisabled: true,
    billingRoute: "subscription",
    promptDigest: textDigest(saved.prompt),
  };
  const finish = {
    ...actor,
    state: "completed",
    answerDigest: textDigest("Partial edit, returned to parent."),
    normalExit: true,
    tools: ["memory_search", "memory_get", "session_read_file", "session_search_replace"],
    files: 1,
    isolated: false,
    inheritedContext: false,
    hook: "observed",
    streamVerified: true,
    instructionsRead: true,
    memorySearch: true,
    memoryGet: true,
    authorEvidence: { files: ["src/one.ts"], tests: [] },
  };
  const completed = (overrides: Record<string, unknown>) =>
    checkWorkerReceipt({ prepared, attemptId, events: [start, { ...finish, ...overrides }] });
  expect(completed({})).toMatchObject({ state: "completed", mayRetry: false });
  for (const change of [
    { authorEvidence: undefined },
    { authorEvidence: { files: ["src/unrelated.ts"], tests: [] } },
    { authorEvidence: { files: ["src/one.ts"], tests: [focused] } },
    { tools: [...finish.tools, "session_exec"] },
    { tools: [...finish.tools, "session_commit"] },
    { tools: [...finish.tools, "session_pr_create"] },
    { tools: [...finish.tools, "spawn_agent"] },
    { files: 0 },
  ]) {
    expect(completed(change)).toMatchObject({ state: "rejected", mayRetry: false });
  }
  for (const publication of [
    undefined,
    { ...prepared.publication, files: ["src/three.ts"] },
    { ...prepared.publication, workerTestFiles: [focused] },
  ]) {
    const changed = { ...prepared, publication } as typeof prepared;
    expect(() =>
      buildAgyInput(
        {
          ...saved,
          handoff: { ...saved.handoff, prepared: changed },
        },
        "project"
      )
    ).toThrow();
    expect(checkWorkerReceipt({ prepared: changed, attemptId, events: [] }).state).toBe("rejected");
  }
});

test("changing the visible scope or omitting the scoped role never builds launch input", async () => {
  const { direct } = fixture();
  const packet = (await direct.execute(
    { task: taskId, callerActorId, ...request, workerTestFiles: focused },
    { interface: "mcp" }
  )) as Prepared;
  if (!packet.handoff.prepared.publication) throw new Error("Missing bound publication");
  expect(packet.publication).toEqual(packet.handoff.prepared.publication);
  if (!packet.publication) throw new Error("No scoped preparation");
  const missing = { ...packet, publication: undefined };
  const replaced = {
    ...packet,
    publication: { ...packet.publication, files: ["src/from-another-task.ts"] },
  };
  expect(() => buildAgyInput(missing, "project")).toThrow();
  expect(() => buildAgyInput(replaced, "project")).toThrow();
  const changedRole = { ...packet, agentType: "implementer" };
  expect(() => buildAgyInput(changedRole, "project")).toThrow();
  expect(packet.handoff.nextStep).toMatch(/recovery/i);
});

test("a missing role or a changed assignment is rejected before binding", async () => {
  const { direct } = fixture();
  const source = {
    ...request,
    task: taskId,
    callerActorId,
    targetClient: "codex",
    model: "gpt-test",
    workerCatalog: JSON.stringify([{ model: "gpt-test", efforts: [] }]),
  } as const;
  const result = (await direct.execute(source, { interface: "mcp" })) as Prepared;
  const plan = result.handoff;
  const original = {
    ...source,
    type: "implementation",
    workerContext: "project",
    billingRoute: "subscription",
  } as const;
  const generated = {
    prompt: result.prompt,
    publication: result.publication,
    skillsEmbedded: [],
    agentType: result.agentType,
    harness: "standalone",
  } as const;
  for (const replacement of [
    { agentType: undefined },
    { agentType: "implementer" },
    { publication: undefined },
    { skillsEmbedded: ["prepare-pr"] },
    { prompt: "lost instructions" },
  ]) {
    expect(() =>
      preparedWorker(plan, original, taskId, workspaceId, {
        ...generated,
        skillsEmbedded: [],
        ...replacement,
      })
    ).toThrow();
  }
  for (const replacement of [
    { scope: "src/another.ts" },
    { workerTestFiles: focused },
    { intent: "implementation" as const },
    { instructions: "a different assignment" },
  ]) {
    expect(() =>
      preparedWorker(plan, { ...original, ...replacement }, taskId, workspaceId, {
        ...generated,
        skillsEmbedded: [],
      })
    ).toThrow();
  }
});

test("direct and dispatch bind authorized creations and refuse existing directories", async () => {
  for (const kind of ["invalid", "absent"] as const) {
    const { direct, dispatch } = fixture(() => kind);
    for (const [command, extra] of [
      [direct, { task: taskId }],
      [dispatch, { taskId, ...premise }],
    ] as const) {
      const args = { ...request, ...extra, scope: "src/component.ts", callerActorId };
      await expect(command.execute(args as never, { interface: "mcp" })).rejects.toThrow(/file/i);
      const create = { ...args, workerNewFiles: args.scope };
      const schema = convertParametersToZodSchema(command.parameters);
      expect(schema.parse(create)).toMatchObject(create);
      if (kind === "invalid") {
        await expect(command.execute(create as never, { interface: "mcp" })).rejects.toThrow(
          /file/i
        );
      } else {
        const result = (await command.execute(create as never, { interface: "mcp" })) as Prepared;
        expect(result.handoff.prepared.publication?.workerNewFiles).toEqual([args.scope]);
      }
    }
  }
});
