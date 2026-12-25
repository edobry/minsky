#!/usr/bin/env bun
// PostToolUse hook on `Agent`: store which call launched which worker (mt#5792).
//
// This is the only event that names both sides, so the join is stored here instead of being
// written into the prompt before the launch. `agent-launch-join.ts` has the reasons.
//
// The two launch modes report at opposite ends of the worker's life (captured on 2.1.353):
//
//   background: PostToolUse, then the worker runs, then SubagentStop
//   foreground: the worker runs, then SubagentStop, then PostToolUse
//
// So a background worker's stop event finds the stored join and closes the dispatch row. A
// foreground worker's stop event comes before there is anything to find. It writes nothing to
// the database and notes itself as unjoined (mt#6074), and this hook closes the row through
// the same function, under the exact key.
//
// ### Covers
//   - background and foreground launches, from generated and hand-written prompts
//   - a background worker that stopped before this hook had stored its launch: its stop is on
//     record as unjoined, so this hook closes the row as for a foreground launch
//
// ### Does NOT cover
//   - a launch that produced no worker (refused, failed): its row stays `pending`, as before
//   - a background worker that stops in the moment between this hook's store and its look for
//     an unjoined stop, and reads the store before it is written: its row stays `pending`
//   - a worker whose launch is never reported to this hook: its stop stays on record as
//     unjoined and its row stays `pending`. No current owner
//
// Never blocks: every path exits 0, with diagnostics on stderr.

import type { DispatchStamp } from "@minsky/shared/dispatch-stamp";
import {
  clearUnjoinedStop,
  launchFromPayload,
  readUnjoinedStop,
  storeLaunch,
} from "./agent-launch-join";
import { recordFireLogEntry } from "./fire-log";
// Type-only: the module itself is loaded on demand, see `closeFinishedWorker` below.
import type { StopRecordingResult } from "./record-subagent-invocation";
import { readInput, type StopHookInput, type ToolHookInput } from "./types";

/** This hook's fire-log identifier. */
export const GUARD_NAME = "record-agent-launch";

export interface RecordAgentLaunchDeps {
  storeLaunch: (agentId: string, launch: DispatchStamp) => boolean;
  closeFinishedWorker: (stop: StopHookInput, launch: DispatchStamp) => Promise<StopRecordingResult>;
  /** True when this worker's stop event already came and found no launch. */
  stoppedUnjoined: (agentId: string) => boolean;
  clearUnjoinedStop: (agentId: string) => void;
}

const REAL_DEPS: RecordAgentLaunchDeps = {
  storeLaunch: (agentId, launch) => storeLaunch(agentId, launch),
  closeFinishedWorker: async (stop, launch) => {
    // Loaded only here: it brings in the domain bootstrap, which a background launch, the
    // common case, has no use for.
    const { recordSubagentStop } = await import("./record-subagent-invocation");
    return recordSubagentStop(stop, launch);
  },
  stoppedUnjoined: (agentId) => readUnjoinedStop(agentId) !== null,
  clearUnjoinedStop: (agentId) => clearUnjoinedStop(agentId),
};

export type RecordAgentLaunchOutcome =
  | "no-worker"
  | "stored"
  | "stored-and-closed"
  | "store-failed"
  | "closed-not-stored"
  | "stored-not-closed"
  | "not-stored-not-closed";

/** What went wrong, which depends on whether anything still needs the join. */
export const LAUNCH_WARNINGS: Partial<Record<RecordAgentLaunchOutcome, string>> = {
  "store-failed": "launch not stored; the worker's row will stay pending when it stops",
  "closed-not-stored":
    "launch not stored; the worker had already stopped, so its row did not need the stored launch",
  "stored-not-closed":
    "the worker had already stopped and its row was not closed; its stop stays on record as unjoined",
  "not-stored-not-closed":
    "launch not stored, and the row of the already stopped worker was not closed; its stop stays on record as unjoined",
};

/** Store the join, and close the dispatch row when the worker has already stopped. */
export async function recordAgentLaunch(
  input: ToolHookInput,
  deps: RecordAgentLaunchDeps = REAL_DEPS
): Promise<RecordAgentLaunchOutcome> {
  const reported = launchFromPayload(input);
  if (!reported) return "no-worker";

  const { agentId, launch, workerFinished } = reported;
  const stored = deps.storeLaunch(agentId, launch);
  // A foreground launch reports only after its worker stopped. A background one normally
  // reports first, but its worker can stop before the store above was written; that stop is
  // then on record as unjoined, and nothing else would close the row.
  if (!workerFinished && !deps.stoppedUnjoined(agentId)) return stored ? "stored" : "store-failed";

  const closed = await deps.closeFinishedWorker(
    {
      hook_event_name: "SubagentStop",
      session_id: input.session_id,
      cwd: input.cwd,
      transcript_path: input.transcript_path,
      agent_id: agentId,
    },
    launch
  );
  if (closed.outcome !== "recorded") return stored ? "stored-not-closed" : "not-stored-not-closed";
  deps.clearUnjoinedStop(agentId);
  return stored ? "stored-and-closed" : "closed-not-stored";
}

if (import.meta.main) {
  const startMs = Date.now();
  let input: ToolHookInput | undefined;
  let crashed = false;
  try {
    input = await readInput<ToolHookInput>();
    const warning = LAUNCH_WARNINGS[await recordAgentLaunch(input)];
    if (warning) process.stderr.write(`[${GUARD_NAME}] warn: ${warning}\n`);
  } catch (err) {
    crashed = true;
    process.stderr.write(
      `[${GUARD_NAME}] warn: ${err instanceof Error ? err.message : String(err)}\n`
    );
  }
  recordFireLogEntry({
    guardName: GUARD_NAME,
    event: "PostToolUse",
    decision: "allow",
    guardOutcome: crashed ? "crashed" : "decided",
    durationMs: Date.now() - startMs,
    toolName: input?.tool_name,
    sessionId: input?.session_id,
  });
  process.exit(0);
}
