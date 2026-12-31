// The messages that Minsky sends a Claude cloud session for this machine, not for the
// model. `dispatch-userpromptsubmit.ts` asks here before any guard: a message with one
// of the two markers is taken and blocked, so no guard and no model gets its text. A
// key message first joins the machine to the private Tailnet.
//
// The key is in the message and, for the join, in an environment object of this
// process. It goes into no argument, no child's environment and no reason text.
//
// Nothing here or in what it imports statically needs an installed package: a new
// machine must be able to block the message even where `bun install` failed.

import {
  type CloudMessage,
  readCloudMessage,
} from "../../packages/domain/src/session/cloud/join-message";
import type {
  joinTailnet,
  nameTailnetMachine,
  TailnetDeps,
} from "../../scripts/cloud-workspace/claude-tailnet";

/**
 * How long a join waits for another one that holds the lock. That one can be the start
 * hook's, and the message with the key comes only once, so the wait is long. A join
 * after the longest wait has no time left for a download, so one is begun only after a
 * short wait. Both courses stay inside the time limit of the dispatcher's settings
 * entry; the test of this module adds them up.
 */
export const LOCK_WAIT_MS = 110_000;
export const DOWNLOAD_WAIT_LIMIT_MS = 10_000;

export interface PromptBlock {
  decision: "block";
  reason: string;
  hookSpecificOutput: { hookEventName: "UserPromptSubmit"; suppressOriginalPrompt: true };
}

export interface CloudTailnet {
  deps: TailnetDeps;
  join: typeof joinTailnet;
  name: typeof nameTailnetMachine;
}

export interface CloudMessageDeps {
  env: Record<string, string | undefined>;
  tailnet(): Promise<CloudTailnet>;
}

export const realCloudMessageDeps: CloudMessageDeps = {
  env: process.env,
  // Loaded only here: the dispatcher runs on every prompt, and only a key message has
  // a use for the Tailnet code.
  tailnet: async () => {
    const tailnet = await import("../../scripts/cloud-workspace/claude-tailnet");
    return {
      deps: tailnet.realTailnetDeps(),
      join: tailnet.joinTailnet,
      name: tailnet.nameTailnetMachine,
    };
  },
};

const START_REASON = "Minsky is preparing this machine.";
export const NOTHING_TO_PROPOSE_REASON = "Minsky has nothing to ask of this session.";
export const BROKE_OFF_REASON =
  "The Tailnet step broke off with an error, so live Minsky is not available.";

/** What a prompt is for this machine: nothing outside a cloud session. */
export function cloudMessage(
  input: { prompt?: unknown },
  env: CloudMessageDeps["env"]
): CloudMessage {
  if (env["CLAUDE_CODE_REMOTE"] !== "true" || typeof input.prompt !== "string") {
    return { kind: "none" };
  }
  return readCloudMessage(input.prompt);
}

/** `suppressOriginalPrompt` keeps the message, key and all, out of the block notice. */
export function promptBlock(reason: string): PromptBlock {
  return {
    decision: "block",
    reason,
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true },
  };
}

/**
 * Join the machine with a message's key and say how it went. `cloud-key-tool.ts` uses it for
 * the same message when a tool's answer carries it.
 */
export async function joinCloudMachine(
  message: Extract<CloudMessage, { kind: "join" }>,
  deps: CloudMessageDeps
): Promise<string> {
  const tailnet = await deps.tailnet();
  const env = { ...deps.env, TS_AUTHKEY: message.key };
  const machine = { ...tailnet.deps, env, hostSuffix: message.suffix };
  const result = await tailnet.join(machine, {
    waitForLock: true,
    lockWaitMs: LOCK_WAIT_MS,
    installAfterWaitMs: DOWNLOAD_WAIT_LIMIT_MS,
    // No room for it in the time limit, and the Mac sees the device by itself.
    checkMinsky: false,
  });
  if (!result.steps.includes("running")) return result.message;

  // It may have joined by itself, under another name, before this message came.
  const named = tailnet.name(machine, message.suffix);
  return (
    `This machine was already connected to the private Tailnet. ${result.message}` +
    `${named ? "" : " It could not be given the name of this session, so Minsky will not find it."}`
  );
}

/** Null when the prompt is not for this machine, else the block to print. */
export async function handleCloudMessage(
  input: { prompt?: unknown },
  deps: CloudMessageDeps = realCloudMessageDeps
): Promise<PromptBlock | null> {
  const message = cloudMessage(input, deps.env);
  if (message.kind === "none") return null;
  if (message.kind === "start") return promptBlock(START_REASON);
  if (message.kind === "settings") return promptBlock(NOTHING_TO_PROPOSE_REASON);
  if (message.kind === "unreadable") return promptBlock(message.reason);
  try {
    return promptBlock(await joinCloudMachine(message, deps));
  } catch {
    // The error is not passed on: this step works with a key.
    return promptBlock(BROKE_OFF_REASON);
  }
}
