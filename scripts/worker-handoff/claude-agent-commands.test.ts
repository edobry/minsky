import { inspectClaudeAssignment } from "./claude-agent";
import { createPartialMock } from "../../src/utils/test-utils/mocking";
import { expect, test } from "bun:test";

import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { SessionStatus } from "@minsky/domain/session/types";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TASK_STATUS } from "@minsky/domain/tasks/taskConstants";
import { createTasksDispatchCommand } from "../../src/adapters/shared/commands/tasks/dispatch-command";
import { createSessionGeneratePromptCommand } from "../../src/adapters/shared/commands/session/prompt-command";

import type { SessionCommandDependencies } from "../../src/adapters/shared/commands/session/types";

const taskId = "mt#8897";
const workspaceId = "f1fb34fa-c8f1-4cdc-be85-373710c17b45";
const callerActorId = "com.openai.codex:conv:3568db31-b8f0-4615-95b7-3ce92f04bfdb";
const instructions = "Compare 13 and 27.\nReturn only the larger number.\n";

const premise = {
  premiseClaim: "The worker can determine the larger of two supplied numbers.",
  premiseFalsifier: "Check the packet for a missing or nonnumeric value.",
  premiseEvidence: "Both 13 and 27 are present as decimal integers.",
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

const request = {
  instructions,
  callerActorId,
  targetClient: "claude-code",
  model: "sonnet",
  type: "review",
  workerContext: "project",
  billingRoute: "subscription",
} as const;

test("both explicit Claude producers point the original ordinary reviewer at the shared receiver", async () => {
  const { direct, dispatch } = fixture();
  const ordinary = { ...request, intent: "implementation" } as const;
  const interfaceContext = { interface: "mcp" };
  const outputs = [
    await direct.execute({ ...ordinary, task: taskId }, interfaceContext),
    await dispatch.execute({ ...ordinary, taskId, ...premise } as never, interfaceContext),
  ];
  for (const result of outputs) {
    expect(inspectClaudeAssignment(result)).toMatchObject({
      state: "prepared",
      model: "claude-sonnet-5-6",
      role: "reviewer",
      taskId,
      sessionId: workspaceId,
    });
    expect(result).toMatchObject({
      handoff: {
        nextStep: expect.stringContaining("docs/claude-agent-handoff.md"),
        launch: { tool: "Agent", subagent_type: "reviewer" },
        prepared: { readOnly: false },
      },
    });
  }
});

test("an explicit read-only assignment stays outside ordinary Claude admission", async () => {
  const { direct } = fixture();
  const result = await direct.execute(
    { ...request, task: taskId, intent: "read-only" },
    { interface: "mcp" }
  );
  expect(result).toMatchObject({
    handoff: {
      nextStep: expect.not.stringContaining("docs/claude-agent-handoff.md"),
      prepared: { readOnly: true },
      required: expect.arrayContaining(["read-only-enforcement"]),
    },
  });
  expect(inspectClaudeAssignment(result).state).toBe("unavailable");
});

test("omitted intent keeps Claude review and audit findings on the ordinary project route", async () => {
  const { direct, dispatch } = fixture();
  for (const [type, role] of [
    ["review", "reviewer"],
    ["audit", "auditor"],
  ] as const) {
    for (const result of [
      await direct.execute({ ...request, task: taskId, type }, { interface: "mcp" }),
      await dispatch.execute({ ...request, type, taskId, ...premise } as never, {
        interface: "mcp",
      }),
    ]) {
      expect(result).toMatchObject({ agentType: role, handoff: { prepared: { readOnly: false } } });
      const { prompt, handoff } = result as { prompt: string; handoff: { required: string[] } };
      expect(handoff.required).not.toContain("read-only-enforcement");
      expect(prompt).not.toContain("trusted installed write gate");
      expect(prompt).not.toContain("session_commit");
      expect(prompt).not.toContain("session_pr_create");
      expect(inspectClaudeAssignment(result)).toMatchObject({ state: "prepared", role });
    }
  }
});

test("new ordinary Claude implementations start with the Minsky status and history tools", async () => {
  const { direct, dispatch } = fixture();
  const input = { ...request, type: "implementation", intent: "implementation" } as const;
  for (const response of [
    await direct.execute({ ...input, task: taskId }, { interface: "mcp" }),
    await dispatch.execute({ ...input, taskId, ...premise } as never, { interface: "mcp" }),
  ]) {
    const result = response as { prompt: string };
    expect(result.prompt).toContain("session_list_directory");
    expect(result.prompt).toContain("before session_read_file");
    expect(result.prompt).toContain("git_status and git_log");
    expect(result.prompt).toContain("Do not run git or gh through session_exec");
    expect(inspectClaudeAssignment(result)).toMatchObject({
      state: "prepared",
      role: "implementer",
    });
  }
});
