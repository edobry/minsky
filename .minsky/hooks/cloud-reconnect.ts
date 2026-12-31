// Part of the message hook, for Claude cloud sessions (mt#7045): at the person's
// message on a machine that is not connected to live Minsky, ask Claude to fetch a
// key with `session_tailnet_key`. The start hook does not ask: at a wake it runs, but
// its text often does not reach Claude, and every sleep ends the connection.
//
// Claude is told once for each start of the machine, and once more after a
// connection that was there has gone: the note at `toldNotePath` holds the time, and
// every join removes it, as does a message that finds the machine connected.
//
// Nothing here or in what it imports statically needs an installed package. The
// network code is loaded only in a cloud session.

import type {
  isJoinLockFresh,
  isTailnetRunning,
  TailnetDeps,
  toldNotePath,
} from "../../scripts/cloud-workspace/claude-tailnet";
import type { readStatus } from "../../scripts/cloud-workspace/claude-tailnet-wait";
import type { DispatchContext, GuardOutcome } from "./registry";
import { CANARY_MODE_ENV, type ClaudeHookInput } from "./types";

/** Of the question to the network program. The person's message waits for it. */
export const STATUS_LIMIT_MS = 2_000;

/** What Claude is asked to do. */
export function callTheKeyTool(cloudSession: string): string {
  return (
    "This machine is not connected to live Minsky. Before you work on the request (in plan " +
    "mode: once the plan is approved), call the Minsky connector's tool `session_tailnet_key` " +
    `once, with \`cloudSession\` set to \`${cloudSession}\` (if it is not loaded, look for it ` +
    "among your tools by that name). Its answer says whether the machine is connected, which " +
    "can take a few minutes. If there is no such tool, or it fails, go on without it and try " +
    "no other way."
  );
}

/** Note at `path` that Claude is told now. Throws where the note cannot be written. */
function writeNote(deps: TailnetDeps, path: string): void {
  deps.files.makePrivateDir(deps.stateDir);
  deps.files.remove(path);
  deps.files.writePrivate(path, String(deps.now()));
}

/** Whether Claude was told since this machine started, and since its last join. */
function wasTold(deps: TailnetDeps, path: string): boolean {
  const note = deps.files.read(path);
  if (note === null) return false;
  const up = Number.parseFloat(deps.files.read("/proc/uptime") ?? "");
  // Where the start cannot be read, a note that is there counts.
  return Number.isNaN(up) || Number.parseInt(note, 10) >= deps.now() - up * 1000;
}

export interface ReconnectTailnet {
  deps: TailnetDeps;
  isRunning: typeof isTailnetRunning;
  isJoinLockFresh: typeof isJoinLockFresh;
  notePath: typeof toldNotePath;
  readStatus: typeof readStatus;
}

export interface ReconnectDeps {
  env: Record<string, string | undefined>;
  tailnet(): Promise<ReconnectTailnet>;
}

export const realReconnectDeps: ReconnectDeps = {
  env: process.env,
  // Loaded only here: the dispatcher runs on every message, also on the person's computer.
  tailnet: async () => {
    const tailnet = await import("../../scripts/cloud-workspace/claude-tailnet");
    const waiting = await import("../../scripts/cloud-workspace/claude-tailnet-wait");
    return {
      deps: tailnet.realTailnetDeps(),
      isRunning: tailnet.isTailnetRunning,
      isJoinLockFresh: tailnet.isJoinLockFresh,
      notePath: tailnet.toldNotePath,
      readStatus: waiting.readStatus,
    };
  },
};

/**
 * For the canary: a cloud machine that is not connected, in memory. It reads and
 * writes no file of the computer it runs on and starts no program.
 */
export function canaryReconnectDeps(): ReconnectDeps {
  const files = new Map<string, string>();
  const machine: TailnetDeps = {
    env: {},
    arch: "x64",
    stateDir: "/canary",
    hostSuffix: "",
    now: () => Date.now(),
    sleep: async () => {},
    run: () => ({ exitCode: 127, stdout: "", stderr: "", timedOut: false }),
    startDaemon: () => {},
    files: {
      exists: (path) => files.has(path),
      read: (path) => files.get(path) ?? null,
      makePrivateDir: () => {},
      writePrivate: (path, text) => void files.set(path, text),
      rename: () => {},
      remove: (path) => void files.delete(path),
      sha256: () => "",
    },
  };
  return {
    env: { CLAUDE_CODE_REMOTE: "true", CLAUDE_CODE_REMOTE_SESSION_ID: "cse_canary" },
    tailnet: async () => ({ ...(await realReconnectDeps.tailnet()), deps: machine }),
  };
}

/** The text for Claude, or null when there is nothing to say. Never throws. */
export async function reconnectContext(deps: ReconnectDeps): Promise<string | null> {
  const id = deps.env["CLAUDE_CODE_REMOTE_SESSION_ID"];
  if (deps.env["CLAUDE_CODE_REMOTE"] !== "true" || !id) return null;
  try {
    const tailnet = await deps.tailnet();
    const { deps: machine, isRunning, isJoinLockFresh, readStatus } = tailnet;
    const note = tailnet.notePath(machine);
    let overran = false;
    const probe: TailnetDeps = {
      ...machine,
      run: (command, options) => {
        const result = machine.run(command, options);
        overran ||= result.timedOut;
        return result;
      },
    };
    if (isRunning(probe, STATUS_LIMIT_MS)) {
      machine.files.remove(note);
      return null;
    }
    // A daemon that runs and gave no answer in time says nothing about the connection.
    if (overran || isJoinLockFresh(machine)) return null;
    const waiting = readStatus(machine);
    if (waiting?.state === "waiting" && machine.now() < waiting.until) return null;
    if (wasTold(machine, note)) return null;
    // Before the text: without the note it would come at every message.
    writeNote(machine, note);
    return callTheKeyTool(id);
  } catch {
    // intentional-swallow: a check that fails says nothing, and the message passes.
    return null;
  }
}

/** Dispatcher entry point. */
export async function run(
  _input: ClaudeHookInput,
  _ctx: DispatchContext
): Promise<GuardOutcome | null> {
  const canary = process.env[CANARY_MODE_ENV] === "1";
  const text = await reconnectContext(canary ? canaryReconnectDeps() : realReconnectDeps);
  return text === null ? null : { additionalContext: text };
}
