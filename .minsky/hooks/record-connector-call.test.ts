import { describe, expect, test } from "bun:test";
import { connectorCallFromPayload } from "./record-connector-call";
import type { ToolHookInput } from "./types";

const CONVERSATION = "2f1c3b1a-9d6f-4e1b-8a0c-5b7d9e2f4a61";
const ARGS = { taskId: "mt#1", instructions: "do the thing" };

function payload(toolName: string, sessionId: string = CONVERSATION): ToolHookInput {
  return {
    hook_event_name: "PreToolUse",
    tool_name: toolName,
    tool_input: ARGS,
    session_id: sessionId,
  } as unknown as ToolHookInput;
}

describe("record-connector-call", () => {
  test.each([
    ["mcp__446a1d19-081a-48fd-8fd8-f4c89a5a1c9d__tasks_dispatch", "tasks.dispatch"],
    ["mcp__claude_ai_Minsky_Local__tasks_dispatch", "tasks.dispatch"],
    ["mcp__446a1d19-081a-48fd-8fd8-f4c89a5a1c9d__tasks_dispatch-recover", "tasks.dispatch-recover"],
    ["mcp__claude_ai_Minsky_Local__tasks_dispatch_recover", "tasks.dispatch-recover"],
  ])("records %s", (toolName, tool) => {
    expect(connectorCallFromPayload(payload(toolName))).toEqual({
      tool: tool as "tasks.dispatch",
      args: ARGS,
      conversationId: CONVERSATION,
    });
  });

  test.each([
    "mcp__minsky__tasks_dispatch",
    "mcp__446a1d19-081a-48fd-8fd8-f4c89a5a1c9d__tasks_get",
    "Bash",
  ])("records nothing for %s", (toolName) => {
    expect(connectorCallFromPayload(payload(toolName))).toBeNull();
  });

  test("records nothing without a conversation id", () => {
    const toolName = "mcp__claude_ai_Minsky_Local__tasks_dispatch";

    expect(connectorCallFromPayload(payload(toolName, ""))).toBeNull();
  });
});
