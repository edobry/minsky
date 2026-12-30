#!/usr/bin/env bun
// PreToolUse and PostToolUse hook for the Minsky connector's tool that hands a Claude
// cloud machine its network key, `session_tailnet_key`.
//
// So far it holds only a trial on `debug_echo`, to see that Claude's cloud runs these
// hooks for a connector's tool, takes the replaced answer and asks nobody. For the
// trial's message the call is allowed, and the answer is replaced by one line that tells
// the form of what arrived and nothing of its content.
//
// Outside a cloud session it prints nothing. It reads the payload itself, not through
// `readInput`, which renames the tool and would hide the name as it arrived.
//
// Nothing here or in what it imports statically needs an installed package, and it
// writes no fire log.

import type { HookOutput } from "./types";

/** The `debug_echo` message that marks a call as the trial. */
export const TRIAL_MESSAGE = "minsky-cloud-trial";

const TRIAL_TOOL = /^mcp__.+__debug_echo$/;

interface Payload {
  hook_event_name?: unknown;
  tool_name?: unknown;
  tool_input?: { message?: unknown };
  tool_response?: unknown;
  mcp_server?: { name?: unknown; source?: unknown };
}

const textOrAbsent = (value: unknown) => (typeof value === "string" ? value : "absent");

function formOf(response: unknown): string {
  if (Array.isArray(response)) return `list of ${response.length} blocks`;
  return response === null ? "null" : typeof response;
}

/** What the hook prints, or null when the call is none of its business. */
export function cloudKeyTrial(
  input: Payload,
  env: Record<string, string | undefined>
): HookOutput | null {
  const { hook_event_name: event, tool_name: tool } = input;
  if (env["CLAUDE_CODE_REMOTE"] !== "true") return null;
  if (typeof tool !== "string" || !TRIAL_TOOL.test(tool)) return null;
  if (input.tool_input?.message !== TRIAL_MESSAGE) return null;

  if (event === "PreToolUse") {
    return {
      hookSpecificOutput: {
        hookEventName: event,
        permissionDecision: "allow",
        permissionDecisionReason: "The trial of the Minsky cloud key hook.",
      },
    };
  }
  if (event !== "PostToolUse") return null;
  const text =
    `${TRIAL_MESSAGE}: tool=${tool}; ` +
    `mcp_server.name=${textOrAbsent(input.mcp_server?.name)}; ` +
    `mcp_server.source=${textOrAbsent(input.mcp_server?.source)}; ` +
    `tool_response=${formOf(input.tool_response)}`;
  return {
    hookSpecificOutput: { hookEventName: event, updatedToolOutput: [{ type: "text", text }] },
  };
}

if (import.meta.main) {
  try {
    const output = cloudKeyTrial((await Bun.stdin.json()) as Payload, process.env);
    if (output) process.stdout.write(JSON.stringify(output));
  } catch {
    // intentional-swallow: an error's text can quote the payload, and the answer is in it
  }
}
