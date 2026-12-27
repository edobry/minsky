import { expect, test } from "bun:test";
import { isolatedMinsky } from "../../../../utils/test-utils/isolated-environment";
import { createPartialMock } from "../../../../utils/test-utils/mocking";
import { createSessionGeneratePromptCommand } from "../session/prompt-command";
import type { SessionCommandDependencies } from "../session/types";
import { checkWorkerReceipt } from "@minsky/domain/session/worker-receipt";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { SessionStatus } from "@minsky/domain/session/types";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TASK_STATUS } from "@minsky/domain/tasks/taskConstants";
import { createTasksDispatchCommand } from "./dispatch-command";

const isolated = isolatedMinsky();
const taskId = "mt#8897";
const workspaceId = "worker-test-workspace";
const instructions = "Compare 13 and 27.\nReturn only the larger number.\n";
const premise = {
  premiseClaim: "The worker can determine the larger of two supplied numbers.",
  premiseFalsifier: "Check the packet for a missing or nonnumeric value.",
  premiseEvidence: "Both 13 and 27 are present as decimal integers.",
};

test("a busy native launch retries through the original workspace with zero invocation writes", async () => {
  const taskService = new FakeTaskService({
    initialTasks: [{ id: taskId, title: "Existing", status: TASK_STATUS.READY }],
  });
  const sessionProvider = new FakeSessionProvider();
  let starts = 0;
  let invocationRequests = 0;
  const dispatch = createTasksDispatchCommand(
    () => new FakePersistenceProvider(),
    async () => sessionProvider,
    () => {
      throw new Error("No new task expected");
    },
    () => taskService,
    async () => {
      invocationRequests++;
      return null;
    },
    async ({ taskId: requested }) => {
      starts++;
      await taskService.setTaskStatus(requested, TASK_STATUS.IN_PROGRESS);
      await sessionProvider.addSession({
        taskId: requested,
        sessionId: workspaceId,
        createdAt: "2026-01-01T12:00:00Z",
        status: SessionStatus.CREATED,
        repoName: "fixture",
        repoUrl: "https://example.com/fixture",
      });
      return { sessionId: workspaceId };
    }
  );
  const run = async () =>
    (await dispatch.execute(
      {
        taskId,
        callerActorId: "com.anthropic.claude-code:conv:3568db31-b8f0-4615-95b7-3ce92f04bfdb",
        targetClient: "claude-code",
        type: "implementation",
        model: "sonnet",
        instructions,
        ...premise,
      } as never,
      { interface: "mcp" }
    )) as {
      handoff: { prepared: { preparationId: string } };
      resumed: boolean;
    };
  const first = await run();
  const prepared = first.handoff.prepared;
  expect(first.resumed).toBe(false);
  expect(
    checkWorkerReceipt({
      prepared,
      attemptId: "try-1",
      events: [{ state: "busy", attemptId: "try-1", preparationId: prepared.preparationId }],
    })
  ).toMatchObject({ state: "busy", mayRetry: true });
  const second = await run();
  expect(second.resumed).toBe(true);
  expect(second.handoff.prepared).toEqual(prepared);
  expect(starts).toBe(1);
  expect(invocationRequests).toBe(0);
  expect(await sessionProvider.listSessions()).toHaveLength(1);
  expect(await taskService.listTasks()).toHaveLength(1);
});

function projectHandlers() {
  const taskService = new FakeTaskService({
    initialTasks: [{ id: taskId, title: "Existing", status: TASK_STATUS.IN_PROGRESS }],
  });
  const sessionProvider = new FakeSessionProvider({
    initialSessions: [
      {
        sessionId: workspaceId,
        taskId,
        status: SessionStatus.CREATED,
        repoName: "fixture",
        repoUrl: "https://example.com/fixture",
        createdAt: "2026-01-01T12:00:00Z",
      },
    ],
  });
  const unexpected = (): never => {
    throw new Error("Preparation attempted a write");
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
  return [
    (args: Record<string, unknown>) =>
      direct.execute({ task: taskId, ...args }, { interface: "mcp" }),
    (args: Record<string, unknown>) =>
      dispatch.execute({ taskId, ...premise, ...args } as never, { interface: "mcp" }),
  ];
}

const model = "gemini-test-medium";
const project = {
  instructions,
  callerActorId: "unknown:hash:1234567890abcdef",
  type: "review",
  targetClient: "antigravity",
  model,
  workerCatalog: JSON.stringify([{ model, efforts: [] }]),
};

test("preparing with an unknown caller and reported list writes no workspace declarations", async () => {
  const prev = process.env.MINSKY_STATE_DIR;
  const { cwd: folder } = isolated.place();
  process.env.MINSKY_STATE_DIR = folder;
  try {
    for (const prepare of projectHandlers()) {
      const result = (await prepare({ ...project, intent: "read-only" })) as {
        handoff: { nextStep: string; required: string[] };
      };
      expect(result).toMatchObject({ status: "prepared" });
      expect(result.handoff.required).toContain("verify-scoped-rules-at-launch");
      expect(result.handoff.nextStep).toContain("Verify scoped rules at launch");
      expect(result.handoff.nextStep).toContain("read-only enforcement");
      expect(result.handoff.nextStep).toContain("no workspace declaration");
      const entries = new Bun.Glob("**/*").scanSync({ cwd: folder, onlyFiles: false, dot: true });
      expect(Array.from(entries)).toEqual([]);
    }
  } finally {
    if (prev === undefined) delete process.env.MINSKY_STATE_DIR;
    else process.env.MINSKY_STATE_DIR = prev;
  }
});

test("explicit implementation capability preserves the review assignment without forcing plan mode", async () => {
  for (const prepare of projectHandlers()) {
    for (const type of ["review", "audit"]) {
      for (const intent of ["implementation", "read-only", undefined]) {
        const r = (await prepare({ ...project, type, intent })) as {
          prompt: string;
          handoff: { launch: { args: string[] }; prepared: { readOnly: boolean } };
        };
        const readOnly = intent !== "implementation";
        expect(r.handoff.prepared.readOnly).toBe(readOnly);
        expect(r.handoff.launch.args.includes("--sandbox")).toBe(readOnly);
        expect(r.prompt).toContain(
          type === "review" ? "Do NOT make any changes" : "Verify the merged changes"
        );
        expect(r.prompt).not.toContain("## Commit Instructions");
      }
    }
  }
});
