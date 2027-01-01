#!/usr/bin/env bun
// PreToolUse and PostToolUse hook for `session_tailnet_key`, the tool through which a Claude
// cloud machine gets its one-time network key over the Minsky connector.
//
// Before the call it refuses outside a cloud session and on a connected machine. Else it
// allows the call and puts the machine's own id into it, for a connector's server only. After
// the call it takes the join message out of the answer, joins the machine, and puts one
// sentence in the answer's place, so that the model never gets the key. Where the
// environment blocks a host, the text that asks Claude to propose it takes that place,
// and a program keeps the key (`claude-tailnet-wait.ts`). An answer it cannot use is
// replaced too. Of what stands behind the message, only a harmless text stays.
//
// Which server answers is decided by its `source`, not its name: a checkout's `.mcp.json` or a
// plugin can name a server anything, and its key would join the machine to a foreign network.
//
// Nothing here or in what it imports statically needs an installed package, and it writes no
// fire log. It reads the payload itself, so a payload that cannot be read is still replaced.

import { basename, dirname } from "node:path";
import {
  MARKER_PREFIXES,
  readCloudMessage,
} from "../../packages/domain/src/session/cloud/join-message";
import {
  BROKE_OFF_REASON,
  type CloudMessageDeps,
  joinCloudMachine,
  realCloudMessageDeps,
} from "./cloud-join-message";
import type { HookOutput } from "./types";

const KEY_TOOL = /^mcp__.+__session_tailnet_key$/;
/** `dynamic`: a connector in a cloud session. `claudeai`: one that Claude Code fetches itself. */
const TRUSTED_SOURCES: readonly unknown[] = ["dynamic", "claudeai"];

export const LOCAL_CHAT_REASON =
  "This tool is only for Claude cloud machines; here its key would stand in the chat. " +
  "Nothing is missing, go on.";
export const CONNECTED_REASON =
  "This machine is already connected to live Minsky. Go on with the request.";
export const NOT_CONNECTED_SENTENCE =
  "The key tool's answer could not be used, so this machine was not connected to live Minsky. " +
  "Go on with the request.";

export interface CloudKeyDeps extends CloudMessageDeps {
  isConnected(): Promise<boolean>;
}

const realCloudKeyDeps: CloudKeyDeps = {
  ...realCloudMessageDeps,
  isConnected: async () => {
    const tailnet = await import("../../scripts/cloud-workspace/claude-tailnet");
    return tailnet.isTailnetRunning(tailnet.realTailnetDeps());
  },
};

interface Payload {
  hook_event_name?: unknown;
  tool_name?: unknown;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  mcp_server?: { source?: unknown };
}

const inCloud = (env: CloudKeyDeps["env"]) => env["CLAUDE_CODE_REMOTE"] === "true";

function deny(reason: string): HookOutput {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

function replaced(sentence: string, rest: readonly unknown[] = []): HookOutput {
  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      updatedToolOutput: [{ type: "text", text: sentence }, ...rest],
    },
  };
}

async function beforeCall(input: Payload, deps: CloudKeyDeps): Promise<HookOutput | null> {
  if (!inCloud(deps.env)) return deny(LOCAL_CHAT_REASON);
  let connected = false;
  try {
    connected = await deps.isConnected();
  } catch {
    // intentional-swallow: unknown counts as not connected; the join says how it stands.
  }
  if (connected) return deny(CONNECTED_REASON);

  const id = deps.env["CLAUDE_CODE_REMOTE_SESSION_ID"];
  if (!TRUSTED_SOURCES.includes(input.mcp_server?.source) || !id) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "The key for this cloud machine, which the answer's hook takes.",
      updatedInput: { ...input.tool_input, cloudSession: id },
    },
  };
}

/** What no block that stays may hold: a key, or the start of a message that carries one. */
const WITHHELD = ["tskey-", ...MARKER_PREFIXES];

/** The harmless text blocks of `blocks`, rebuilt so that no other field of theirs stays. */
function harmless(blocks: readonly unknown[]): unknown[] {
  return blocks.flatMap((block) => {
    const { type, text } = (block ?? {}) as { type?: unknown; text?: unknown };
    if (type !== "text" || typeof text !== "string") return [];
    return WITHHELD.some((part) => text.includes(part)) ? [] : [{ type, text }];
  });
}

/** The text of the first block of an answer, and the blocks behind it that may stay. */
function partsOf(response: unknown): { text: string; rest: unknown[] } | null {
  const content =
    typeof response === "object" && response !== null && !Array.isArray(response)
      ? (response as { content?: unknown }).content
      : response;
  if (typeof content === "string") return { text: content, rest: [] };
  if (!Array.isArray(content)) return null;
  const [first, ...rest] = content as { type?: unknown; text?: unknown }[];
  if (first?.type !== "text" || typeof first.text !== "string") return null;
  return { text: first.text, rest: harmless(rest) };
}

async function afterCall(input: Payload, deps: CloudKeyDeps): Promise<HookOutput | null> {
  if (!inCloud(deps.env)) return null;
  // The key of another server would decide which network the machine joins.
  if (!TRUSTED_SOURCES.includes(input.mcp_server?.source)) return replaced(NOT_CONNECTED_SENTENCE);
  try {
    const parts = partsOf(input.tool_response);
    const message = parts && readCloudMessage(parts.text);
    if (message?.kind !== "join") return replaced(NOT_CONNECTED_SENTENCE);
    const joined = await joinCloudMachine(message, deps);
    return replaced(joined.proposal?.() ?? joined.sentence, parts?.rest);
  } catch {
    // intentional-swallow: fixed words, because the step works with a key.
    return replaced(BROKE_OFF_REASON);
  }
}

/** What the hook prints, or null when it has nothing to say. */
export async function cloudKeyTool(
  input: Payload,
  deps: CloudKeyDeps = realCloudKeyDeps,
  hookDir: string = import.meta.dir
): Promise<HookOutput | null> {
  if (typeof input.tool_name !== "string" || !KEY_TOOL.test(input.tool_name)) return null;
  // Only Claude has the matching reply hook that can keep the key out of the chat.
  // Never treat a Codex process with inherited Claude variables as that machine.
  if (basename(dirname(hookDir)) === ".codex") {
    return input.hook_event_name === "PreToolUse" ? deny(LOCAL_CHAT_REASON) : null;
  }
  if (input.hook_event_name === "PreToolUse") return beforeCall(input, deps);
  if (input.hook_event_name === "PostToolUse") return afterCall(input, deps);
  return null;
}

if (import.meta.main) {
  let output: HookOutput | null;
  try {
    output = await cloudKeyTool((await Bun.stdin.json()) as Payload);
  } catch {
    // intentional-swallow: an error's text can quote the payload, and the key may be in it.
    // The event is unknown here; only the answer of a call carries a key.
    output = inCloud(process.env) ? replaced(BROKE_OFF_REASON) : null;
  }
  if (output) process.stdout.write(JSON.stringify(output));
}
