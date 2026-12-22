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
// foreground worker's stop event comes before there is anything to find, and this hook closes
// the row through the same function.
//
// ### Covers
//   - background and foreground launches, from generated and hand-written prompts
//
// ### Does NOT cover
//   - a launch that produced no worker (refused, failed): its row stays `pending`, as before
//   - a background worker that stops before this hook has written its file: its row stays
//     `pending`. The shortest worker takes about a second, this hook a fraction of one
//
// Never blocks: every path exits 0, with diagnostics on stderr.

import type { DispatchStamp } from "@minsky/shared/dispatch-stamp";
import { launchFromPayload, storeLaunch } from "./agent-launch-join";
import { recordFireLogEntry } from "./fire-log";
import { readInput, type StopHookInput, type ToolHookInput } from "./types";

/** This hook's fire-log identifier. */
export const GUARD_NAME = "record-agent-launch";

export interface RecordAgentLaunchDeps {
  storeLaunch: (agentId: string, launch: DispatchStamp) => boolean;
  closeFinishedWorker: (stop: StopHookInput, launch: DispatchStamp) => Promise<void>;
}

const REAL_DEPS: RecordAgentLaunchDeps = {
  storeLaunch: (agentId, launch) => storeLaunch(agentId, launch),
  closeFinishedWorker: async (stop, launch) => {
    // Loaded only here: it brings in the domain bootstrap, which a background launch, the
    // common case, has no use for.
    const { recordSubagentStop } = await import("./record-subagent-invocation");
    await recordSubagentStop(stop, launch);
  },
};

export type RecordAgentLaunchOutcome =
  | "no-worker"
  | "stored"
  | "stored-and-closed"
  | "store-failed"
  | "closed-not-stored";

/** What a failed store means, which depends on whether anything still needs the join. */
export const LAUNCH_WARNINGS: Partial<Record<RecordAgentLaunchOutcome, string>> = {
  "store-failed": "launch not stored; the worker's row will stay pending when it stops",
  "closed-not-stored":
    "launch not stored; the worker had already stopped, so its row did not need the stored launch",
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
  if (workerFinished) {
    await deps.closeFinishedWorker(
      {
        hook_event_name: "SubagentStop",
        session_id: input.session_id,
        cwd: input.cwd,
        transcript_path: input.transcript_path,
        agent_id: agentId,
      },
      launch
    );
  }
  if (workerFinished) return stored ? "stored-and-closed" : "closed-not-stored";
  return stored ? "stored" : "store-failed";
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
