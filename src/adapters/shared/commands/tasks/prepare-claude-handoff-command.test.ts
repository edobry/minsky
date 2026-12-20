/**
 * Adapter tests for tasks.prepare-claude-handoff (mt#5591).
 *
 * The domain logic is covered in packages/domain/src/capacity/claude-handoff.test.ts;
 * these assert the thin adapter's boundary behavior using the in-memory fakes, so no
 * session is started and nothing touches disk or a model.
 */
import { describe, expect, test } from "bun:test";
import { ValidationError } from "@minsky/domain/errors";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { classifyTool } from "@minsky/shared/tool-effect";
import {
  CLAUDE_HANDOFF_COMMAND_ID,
  createPrepareClaudeHandoffCommand,
} from "./prepare-claude-handoff-command";

const validPremise = {
  premiseClaim: "the task spec is current and fully specifies the work",
  premiseFalsifier: "the spec cites a task whose status changed after it was written",
  premiseEvidence: "tasks_spec_get shows no changed refs and all criteria are checkable",
};

function makeCommand() {
  return createPrepareClaudeHandoffCommand(
    async () => new FakeSessionProvider(),
    () => new FakeTaskService()
  );
}

describe("tasks.prepare-claude-handoff adapter", () => {
  test("is registered under a stable id and classified as mutating", () => {
    expect(makeCommand().id).toBe(CLAUDE_HANDOFF_COMMAND_ID);
    expect(classifyTool(CLAUDE_HANDOFF_COMMAND_ID)).toBe("mutates");
  });

  test("the premise gate rejects a thin premise before any lookup", async () => {
    const cmd = makeCommand();
    await expect(
      cmd.execute(
        {
          taskId: "mt#9001",
          instructions: "do the work",
          type: "implementation",
          premiseClaim: "ok",
          premiseFalsifier: "ok",
          premiseEvidence: "ok",
          callerActorId: "com.openai.codex:conv:abc",
        } as never,
        { interface: "mcp" } as never
      )
    ).rejects.toThrow(ValidationError);
  });

  test("an unrecognized MCP caller is blocked with a next step and creates nothing", async () => {
    const sessions = new FakeSessionProvider();
    const cmd = createPrepareClaudeHandoffCommand(
      async () => sessions,
      () => new FakeTaskService()
    );
    const result = (await cmd.execute(
      {
        taskId: "mt#9001",
        instructions: "do the work",
        type: "implementation",
        ...validPremise,
        callerActorId: "unknown:conv:abc",
      } as never,
      { interface: "mcp" } as never
    )) as { status: string; reason?: string; nextStep?: string };
    expect(result.status).toBe("blocked");
    expect(result.reason).toBe("unknown-caller");
    expect(result.nextStep).toContain("session_start");
    expect(await sessions.listSessions()).toEqual([]);
  });
});
