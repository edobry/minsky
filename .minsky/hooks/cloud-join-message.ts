// The messages that Minsky sends a Claude cloud session for this machine.
// `dispatch-userpromptsubmit.ts` asks here before any guard: no guard runs on a message
// with one of the markers. A start and a key message are blocked, so no model gets their
// text; a key message first joins the machine to the private Tailnet. The third message
// passes, with the text for Claude, only when hosts that the environment blocks are on
// record and were not proposed yet.
//
// The key is in the message and, for the join, in an environment object of this
// process. Where a host is blocked it goes to `claude-tailnet-wait.ts` over stdin, and
// is also kept in `wait-request.json` while it lives. It goes into no argument, no
// child's environment and no reason text.
//
// Nothing here or in what it imports statically needs an installed package: a new
// machine must be able to block the message even where `bun install` failed.

import {
  neededHosts,
  stillBlockedSentence,
} from "../../packages/domain/src/session/cloud/environment-hosts";
import {
  type CloudMessage,
  readCloudMessage,
} from "../../packages/domain/src/session/cloud/join-message";
import type {
  joinTailnet,
  nameTailnetMachine,
  TailnetDeps,
} from "../../scripts/cloud-workspace/claude-tailnet";
import type {
  clearWaiting,
  startWaiting,
  takeProposal,
} from "../../scripts/cloud-workspace/claude-tailnet-wait";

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

/** A prompt that passes, with what the hook adds for the model. */
export interface PromptContext {
  hookSpecificOutput: { hookEventName: "UserPromptSubmit"; additionalContext: string };
}

export interface CloudTailnet {
  deps: TailnetDeps;
  join: typeof joinTailnet;
  name: typeof nameTailnetMachine;
  waiting: {
    start: typeof startWaiting;
    clear: typeof clearWaiting;
    propose: typeof takeProposal;
  };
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
    const waiting = await import("../../scripts/cloud-workspace/claude-tailnet-wait");
    return {
      deps: tailnet.realTailnetDeps(),
      join: tailnet.joinTailnet,
      name: tailnet.nameTailnetMachine,
      waiting: {
        start: waiting.startWaiting,
        clear: waiting.clearWaiting,
        propose: waiting.takeProposal,
      },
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

export interface CloudJoin {
  /** How it went, in one sentence or two. */
  sentence: string;
  /**
   * With blocked hosts only: what to tell Claude. The text for the card the first time,
   * and one sentence for the same hosts after that.
   */
  proposal?: () => string;
}

/**
 * Join the machine with a message's key and say how it went. `cloud-key-tool.ts` uses it for
 * the same message when a tool's answer carries it.
 */
export async function joinCloudMachine(
  message: Extract<CloudMessage, { kind: "join" }>,
  deps: CloudMessageDeps
): Promise<CloudJoin> {
  const tailnet = await deps.tailnet();
  const env = { ...deps.env, TS_AUTHKEY: message.key };
  const machine = { ...tailnet.deps, env, hostSuffix: message.suffix };
  const hosts = neededHosts(message.relays).map((needed) => needed.host);
  const { key, suffix, cockpitUrl, expires } = message;
  const result = await tailnet.join(machine, {
    waitForLock: true,
    lockWaitMs: LOCK_WAIT_MS,
    installAfterWaitMs: DOWNLOAD_WAIT_LIMIT_MS,
    // No room for it in the time limit, and the Mac sees the device by itself.
    checkMinsky: false,
    hosts,
    cockpitUrl,
  });
  if (result.status === "blocked") {
    const blocked = result.blockedHosts ?? [];
    await tailnet.waiting.start(machine, { key, suffix, hosts, cockpitUrl, expires }, blocked);
    return {
      sentence: result.message,
      proposal: () => tailnet.waiting.propose(machine) ?? stillBlockedSentence(blocked),
    };
  }
  // Only then is an earlier record of blocked hosts known to be old.
  if (result.hostsAllowed) tailnet.waiting.clear(machine);
  if (!result.steps.includes("running")) return { sentence: result.message };

  // It may have joined by itself, under another name, before this message came.
  const named = tailnet.name(machine, message.suffix);
  return {
    sentence:
      `This machine was already connected to the private Tailnet. ${result.message}` +
      `${named ? "" : " It could not be given the name of this session, so Minsky will not find it."}`,
  };
}

/** The third message: it passes with the text for Claude, or it is blocked. */
async function handleSettingsMessage(deps: CloudMessageDeps): Promise<PromptBlock | PromptContext> {
  const tailnet = await deps.tailnet();
  const additionalContext = tailnet.waiting.propose({ ...tailnet.deps, env: deps.env });
  return additionalContext === null
    ? promptBlock(NOTHING_TO_PROPOSE_REASON)
    : { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } };
}

/** Null when the prompt is not for this machine, else what to print. */
export async function handleCloudMessage(
  input: { prompt?: unknown },
  deps: CloudMessageDeps = realCloudMessageDeps
): Promise<PromptBlock | PromptContext | null> {
  const message = cloudMessage(input, deps.env);
  if (message.kind === "none") return null;
  if (message.kind === "start") return promptBlock(START_REASON);
  if (message.kind === "unreadable") return promptBlock(message.reason);
  try {
    if (message.kind === "settings") return await handleSettingsMessage(deps);
    return promptBlock((await joinCloudMachine(message, deps)).sentence);
  } catch {
    // The error is not passed on: this step works with a key.
    return promptBlock(BROKE_OFF_REASON);
  }
}
