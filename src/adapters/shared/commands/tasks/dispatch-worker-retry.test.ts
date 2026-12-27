import { expect, test } from "bun:test";
import { checkWorkerReceipt } from "@minsky/domain/session/worker-receipt";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { SessionStatus } from "@minsky/domain/session/types";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TASK_STATUS } from "@minsky/domain/tasks/taskConstants";
import { createTasksDispatchCommand } from "./dispatch-command";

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
