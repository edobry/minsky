/**
 * A merge is never blocked by open boxes. It shows them, writes one line into
 * the task, and still succeeds when that line cannot be written.
 */
import { describe, expect, it } from "bun:test";
import { applyPostMergeStateSync, type PostMergeStateSyncDeps } from "./session-merge-operations";
import { buildMergeSyncReport } from "./session-merge-sync-report";
import { FakeSessionProvider } from "./fake-session-provider";
import { FakeTaskService } from "../tasks/fake-task-service";
import { SessionStatus, type SessionRecord } from "./types";
import { TASK_STATUS } from "../tasks/taskConstants";
import type { Task } from "../tasks/types";

const SESSION_ID = "open-boxes-session";
const TASK_ID = "mt#9998";
const TITLE = "Bakery log";
const OVEN_BOX = "The oven log shows every batch of the day.";
const LABEL_BOX = "Each loaf carries a label with its baking time.";
const SPEC = [
  "## Success Criteria",
  "",
  `- [ ] ${OVEN_BOX}`,
  `- [ ] ${LABEL_BOX}`,
  "- [x] The door sign shows the opening hours.",
  "",
].join("\n");

const session: SessionRecord = {
  sessionId: SESSION_ID,
  repoName: "owner/repo",
  repoUrl: "https://github.com/owner/repo",
  createdAt: "2026-03-10T09:00:00.000Z",
  taskId: TASK_ID,
  status: SessionStatus.PR_OPEN,
  lastActivityAt: "2026-03-10T09:00:00.000Z",
};

function makeDeps(updateTask: (id: string, updates: Partial<Task>) => Promise<Task>) {
  const task = { id: TASK_ID, title: TITLE, status: TASK_STATUS.IN_REVIEW, spec: SPEC };
  const taskService = new FakeTaskService({ initialTasks: [task as Task] });
  Object.assign(taskService, { updateTask });
  const deps: PostMergeStateSyncDeps = {
    sessionDB: new FakeSessionProvider({ initialSessions: [{ ...session }] }),
    taskService,
  };
  return { deps, taskService };
}

const done = (): Task => ({ id: TASK_ID, title: TITLE, status: TASK_STATUS.DONE }) as Task;
const params = {
  sessionId: SESSION_ID,
  mergeSha: "abc123",
  mergedAt: "2026-03-10T10:00:00.000Z",
  cleanupSession: false,
  trigger: "test",
};

describe("applyPostMergeStateSync with open boxes", () => {
  it("sets DONE, lists the open boxes, and writes one line with their number", async () => {
    const written: string[] = [];
    const { deps, taskService } = makeDeps(async (_id, updates) => {
      written.push(String(updates.spec));
      return done();
    });

    const result = await applyPostMergeStateSync(params, deps);

    expect(await taskService.getTaskStatus(TASK_ID)).toBe(TASK_STATUS.DONE);
    expect(result.openBoxes?.map((b) => b.text)).toEqual([OVEN_BOX, LABEL_BOX]);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("DONE at a merge: 2 boxes were open and are not accounted for.");
    expect(result.partialFailure).toBe(false);
    expect(buildMergeSyncReport(result).fields.openBoxes).toHaveLength(2);
    expect(buildMergeSyncReport(result).lines.join("\n")).toContain("2 boxes of the task are open");
  });

  it("still succeeds when the line cannot be written", async () => {
    const { deps, taskService } = makeDeps(async () => {
      throw new Error("database is away");
    });

    const result = await applyPostMergeStateSync(params, deps);

    expect(await taskService.getTaskStatus(TASK_ID)).toBe(TASK_STATUS.DONE);
    expect(result.taskStatusUpdated).toBe(true);
    expect(result.taskUpdateError).toBeUndefined();
    expect(result.sessionStatusUpdated).toBe(true);
    expect(result.partialFailure).toBe(false);
    expect(result.openBoxes).toHaveLength(2);
    expect(result.openBoxesNoteError).toContain("database is away");
  });

  it("a second sync of the same merge writes nothing more, and still lists the boxes", async () => {
    let writes = 0;
    const { deps } = makeDeps(async () => {
      writes++;
      return done();
    });

    await applyPostMergeStateSync(params, deps);
    const again = await applyPostMergeStateSync(params, deps);

    expect(writes).toBe(1);
    expect(again.taskStatusUpdated).toBe(false);
    expect(again.openBoxes).toHaveLength(2);
    expect(buildMergeSyncReport(again).lines.join("\n")).toContain("2 boxes of the task are open");
  });

  it("lists the boxes when another sync set the task to DONE first", async () => {
    let writes = 0;
    const { deps, taskService } = makeDeps(async () => {
      writes++;
      return done();
    });
    await taskService.setTaskStatus(TASK_ID, TASK_STATUS.DONE);

    const result = await applyPostMergeStateSync(params, deps);

    expect(result.taskStatusUpdated).toBe(false);
    expect(result.openBoxes?.map((b) => b.text)).toEqual([OVEN_BOX, LABEL_BOX]);
    expect(writes).toBe(0);
  });

  it("lists the boxes when the other sync also removed the session record", async () => {
    let writes = 0;
    const { deps, taskService } = makeDeps(async () => {
      writes++;
      return done();
    });
    await taskService.setTaskStatus(TASK_ID, TASK_STATUS.DONE);
    deps.sessionDB = new FakeSessionProvider();

    const result = await applyPostMergeStateSync({ ...params, taskId: TASK_ID }, deps);

    expect(result.openBoxes?.map((b) => b.text)).toEqual([OVEN_BOX, LABEL_BOX]);
    expect(result.partialFailure).toBe(false);
    expect(writes).toBe(0);
  });

  it("a failing read never fails a sync that found the record gone", async () => {
    const { deps, taskService } = makeDeps(async () => done());
    Object.assign(taskService, {
      getTaskSpecContent: async () => {
        throw new Error("no such row");
      },
    });
    deps.sessionDB = new FakeSessionProvider();

    const result = await applyPostMergeStateSync({ ...params, taskId: TASK_ID }, deps);

    expect(result.partialFailure).toBe(false);
    expect(result.openBoxes).toBeUndefined();
    expect(result.openBoxesNoteError).toContain("no such row");
  });
});
