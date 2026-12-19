import { describe, it, expect } from "bun:test";
import { createSessionPrGetCommand } from "./pr-get-command";
import { NO_SESSION_LABEL, createRecordedPrNumberReader } from "./pr-shared-helpers";

const TASK_ID = "mt#5427";
const PR_NUMBER = 3984;

/**
 * mt#5438. `session pr get` by task now also answers when the task's session
 * was cleaned up. At the command boundary that means two things: the command
 * hands the domain call a reader for the event record, and it renders a result
 * that has no `sessionId` without printing "undefined".
 */
describe("session pr get — result with no session (mt#5438)", () => {
  const sessionFreeResult = {
    pullRequest: {
      number: PR_NUMBER,
      title: "feat(mt#5427): example",
      taskId: TASK_ID,
      branch: "task/mt-5427",
      status: "merged",
      url: `https://github.com/example/repo/pull/${PR_NUMBER}`,
      createdAt: "2026-12-17T10:00:00Z",
      updatedAt: "2026-12-17T12:00:00Z",
    },
  };

  function mkCommand() {
    const calls: Array<{ params: { task?: string }; deps: Record<string, unknown> }> = [];
    const fakeGetFn = ((params: { task?: string }, deps: Record<string, unknown>) => {
      calls.push({ params, deps });
      return Promise.resolve(sessionFreeResult);
    }) as any;
    const command = createSessionPrGetCommand(
      async () => ({ sessionProvider: {} as any }) as any,
      fakeGetFn
    );
    return { command, calls };
  }

  it("passes the task through and gives the domain call an event-record reader", async () => {
    const { command, calls } = mkCommand();

    await command.execute({ task: TASK_ID, json: true }, { interface: "mcp" } as any);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.params.task).toBe(TASK_ID);
    expect(typeof calls[0]?.deps.findRecordedPrNumber).toBe("function");
  });

  it("json output carries the pull request and no sessionId", async () => {
    const { command } = mkCommand();

    const result = (await command.execute({ task: TASK_ID, json: true }, {
      interface: "mcp",
    } as any)) as { success?: boolean; pullRequest?: Record<string, unknown> };

    expect(result.success).toBe(true);
    expect(result.pullRequest?.number).toBe(PR_NUMBER);
    expect("sessionId" in (result.pullRequest ?? {})).toBe(false);
  });

  it("text output says there is no session instead of printing `undefined`", async () => {
    const { command } = mkCommand();

    const result = (await command.execute({ task: TASK_ID }, { interface: "cli" } as any)) as {
      message?: string;
    };

    expect(result.message).toContain(`Session:     ${NO_SESSION_LABEL}`);
    expect(result.message).not.toContain("undefined");
    expect(result.message).toContain("Status:      merged");
  });
});

describe("createRecordedPrNumberReader (mt#5438)", () => {
  it("throws when there is no container, so 'not read' is never reported as 'no PR recorded'", async () => {
    const read = createRecordedPrNumberReader({});

    await expect(read(TASK_ID)).rejects.toThrow("no SQL database connection");
  });

  it("throws when the container has no persistence provider", async () => {
    const read = createRecordedPrNumberReader({
      container: { has: () => false, get: () => undefined } as any,
    });

    await expect(read(TASK_ID)).rejects.toThrow("no SQL database connection");
  });
});
