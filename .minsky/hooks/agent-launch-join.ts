// The stored join between a launching chat and the worker it launched (mt#5792).
//
// No single event before the launch or at the worker's stop names both sides: PreToolUse on
// `Agent` has `tool_use_id` but no `agent_id`, SubagentStop the reverse. mt#2292 therefore
// wrote the parent's key into the prompt. That changed the call after Claude Code's auto mode
// had reviewed it, which voided the review: the launch was refused, and other calls in the
// same response could lose theirs. A relaunch then often carried the REFUSED call's stamp,
// copied from the refusal text, so the stamp named the wrong call.
//
// PostToolUse on `Agent` names both sides, for background and foreground launches alike
// (captured on 2.1.353). `record-agent-launch.ts` stores the join from there; the stop hook
// reads it here and falls back to the stamp only for prompts that still carry one.
//
// ## Why local files, one per worker
//
// The stop hook needs the join BEFORE it opens a database connection: two cold connects do
// not fit its deadline (mt#3893). One file per worker means launches made in parallel by one
// response cannot overwrite each other, which a shared read-modify-write map would allow.
// The durable copies are `subagent_invocations` (written by the stop hook) and `agent_spawns`
// (written at ingest from the same launch result).

import * as fs from "node:fs";
import * as path from "node:path";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import type { DispatchStamp } from "@minsky/shared/dispatch-stamp";
import type { ToolHookInput } from "./types";

/** Directory under the Minsky state dir. */
export const LAUNCH_STORE_DIRNAME = "agent-launch-joins";

/**
 * How long an entry is kept. The longest worker measured over 45 days ran 23 hours (444
 * workers); a week also covers one that is resumed days later.
 */
export const LAUNCH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** `Task` is the older name of `Agent`; the settings matcher and `verify-subagent-model` take both. */
const LAUNCH_TOOL_NAMES: ReadonlySet<string> = new Set(["Agent", "Task"]);

/** Worker ids become file names, so anything that could leave the directory is refused. */
const SAFE_AGENT_ID = /^[A-Za-z0-9_-]+$/;

/** One launch, as the after-launch event reports it. */
export interface ReportedLaunch {
  agentId: string;
  launch: DispatchStamp;
  /** A foreground launch reports only once its worker has stopped. */
  workerFinished: boolean;
}

/** Read the join out of a PostToolUse payload. Null when it cannot name both sides. */
export function launchFromPayload(input: ToolHookInput): ReportedLaunch | null {
  if (!LAUNCH_TOOL_NAMES.has(input.tool_name)) return null;
  if (!input.session_id || !input.tool_use_id) return null;

  // `tool_response` is the key production sends; `tool_result` is what `readInput` derives.
  const response = input.tool_response ?? input.tool_result;
  if (!response || typeof response !== "object" || Array.isArray(response)) return null;
  const { agentId, status } = response as { agentId?: unknown; status?: unknown };
  if (typeof agentId !== "string" || agentId.length === 0) return null;

  return {
    agentId,
    launch: { parentAgentSessionId: input.session_id, parentToolUseId: input.tool_use_id },
    workerFinished: status === "completed",
  };
}

/** Absolute path of the store. */
export function getLaunchStoreDir(): string {
  return path.join(getMinskyStateDirWithOverride(), LAUNCH_STORE_DIRNAME);
}

function entryPath(agentId: string, dir: string): string | null {
  return SAFE_AGENT_ID.test(agentId) ? path.join(dir, `${agentId}.json`) : null;
}

/** Remove entries past {@link LAUNCH_MAX_AGE_MS}. Best effort, per file. */
function pruneExpired(dir: string, nowMs: number): void {
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    try {
      if (nowMs - fs.statSync(file).mtimeMs > LAUNCH_MAX_AGE_MS) fs.rmSync(file);
    } catch {
      // intentional-swallow: another launch pruned the same file first.
    }
  }
}

/** Store one launch. Returns false when the write did not land. */
export function storeLaunch(
  agentId: string,
  launch: DispatchStamp,
  nowMs: number = Date.now(),
  dir: string = getLaunchStoreDir()
): boolean {
  const file = entryPath(agentId, dir);
  if (!file) return false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    // Rename into place, so a worker that stops at this moment never reads half an entry.
    const temp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(temp, `${JSON.stringify(launch)}\n`, "utf-8");
    fs.renameSync(temp, file);
  } catch {
    // intentional-swallow: reported through the return value; the caller logs it.
    return false;
  }
  try {
    pruneExpired(dir, nowMs);
  } catch {
    // intentional-swallow: the entry is stored; pruning runs again at the next launch.
  }
  return true;
}

/** The launch stored for a worker, or null when none is known. */
export function readStoredLaunch(
  agentId: string,
  dir: string = getLaunchStoreDir()
): DispatchStamp | null {
  const file = entryPath(agentId, dir);
  if (!file) return null;
  try {
    const parsed = JSON.parse(String(fs.readFileSync(file, "utf-8"))) as Partial<DispatchStamp>;
    const { parentAgentSessionId, parentToolUseId } = parsed;
    if (typeof parentAgentSessionId !== "string" || typeof parentToolUseId !== "string")
      return null;
    return { parentAgentSessionId, parentToolUseId };
  } catch {
    // intentional-swallow: absent (a worker launched before this shipped, or a foreground
    // worker whose launch has not reported yet) or damaged. Both mean "not known here".
    return null;
  }
}
