import { describe, expect, test } from "bun:test";

import settings from "../../.claude/settings.json";
import { cloudKeyTrial, TRIAL_MESSAGE } from "./cloud-key-tool";

const CLOUD = { CLAUDE_CODE_REMOTE: "true" };
const PRE = "PreToolUse";
const POST = "PostToolUse";
const ECHO = "mcp__claude_ai_Minsky__debug_echo";
const KEY_TOOL = "mcp__claude_ai_Minsky__session_tailnet_key";
const CONTENT = "InventedForThisTestOnly";

const call = (event: string, more: Record<string, unknown> = {}) => ({
  hook_event_name: event,
  tool_name: ECHO,
  tool_input: { message: TRIAL_MESSAGE },
  ...more,
});

/** The line the trial puts in place of the answer. */
function line(response: unknown, more: Record<string, unknown> = {}): string {
  const input = call(POST, { tool_response: response, ...more });
  const output = cloudKeyTrial(input, CLOUD)?.hookSpecificOutput;
  expect(output?.hookEventName).toBe(POST);
  const [block, ...rest] = (output?.updatedToolOutput ?? []) as { type: string; text: string }[];
  expect(rest).toEqual([]);
  expect(block?.type).toBe("text");
  return block?.text ?? "";
}

describe("cloudKeyTrial", () => {
  test.each([PRE, POST])("outside a cloud session %s changes nothing for any tool", (event) => {
    for (const env of [{}, { CLAUDE_CODE_REMOTE: "false" }]) {
      for (const tool_name of [ECHO, KEY_TOOL, "Bash"]) {
        expect(cloudKeyTrial(call(event, { tool_name }), env)).toBeNull();
      }
    }
  });

  test.each([
    ["the echo with another message", { tool_input: { message: "hello" } }],
    ["the echo with no message", { tool_input: {} }],
    ["another tool", { tool_name: "mcp__claude_ai_Minsky__debug_systemInfo" }],
    ["the key tool, which the trial leaves alone", { tool_name: KEY_TOOL }],
  ])("in a cloud session, %s is left alone", (_name, more) => {
    for (const event of [PRE, POST]) {
      expect(cloudKeyTrial(call(event, more), CLOUD)).toBeNull();
    }
  });

  test("the trial call is allowed, with its arguments as they are", () => {
    expect(cloudKeyTrial(call(PRE), CLOUD)?.hookSpecificOutput).toEqual({
      hookEventName: PRE,
      permissionDecision: "allow",
      permissionDecisionReason: "The trial of the Minsky cloud key hook.",
    });
  });

  test.each([
    ["a list of blocks", [{ type: "text", text: CONTENT }], "list of 1 blocks"],
    ["a longer list", [{ text: CONTENT }, { text: CONTENT }], "list of 2 blocks"],
    ["a string", CONTENT, "string"],
    ["an object", { content: CONTENT }, "object"],
    ["nothing", undefined, "undefined"],
  ])("an answer that is %s is told by its form only", (_name, response, form) => {
    expect(line(response)).toBe(
      `minsky-cloud-trial: tool=${ECHO}; mcp_server.name=absent; ` +
        `mcp_server.source=absent; tool_response=${form}`
    );
  });

  test("the server's name and source are told, and nothing else of it", () => {
    const mcp_server = { name: "Minsky", source: "claude.ai", url: CONTENT };
    const text = line(CONTENT, { mcp_server });
    expect(text).toContain("mcp_server.name=Minsky; mcp_server.source=claude.ai;");
    expect(text).not.toContain(CONTENT);
  });
});

describe("the settings entries", () => {
  test.each([
    [PRE, 15],
    [POST, 245],
  ] as const)("%s runs the hook for both tools, with its time limit", (event, seconds) => {
    const entries = settings.hooks[event].filter((entry) =>
      entry.hooks.some((hook) => hook.command.endsWith("/cloud-key-tool.ts"))
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.hooks[0]?.timeout).toBe(seconds);

    const matcher = new RegExp(entries[0]?.matcher ?? "");
    const uuid = "mcp__446a1d19-081a-48fd-8fd8-f4c89a5a1c9d__session_tailnet_key";
    for (const name of [ECHO, KEY_TOOL, uuid]) expect(matcher.test(name)).toBe(true);
    for (const name of ["Bash", "mcp__minsky__debug_systemInfo", "session_tailnet_key"]) {
      expect(matcher.test(name)).toBe(false);
    }
  });
});
