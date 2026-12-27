/**
 * Hook input of real `Agent` launches, for replaying the join between a launch and its worker.
 *
 * Two kinds of source, named per case in `source`:
 *
 * - **capture**: the events as the hooks received them, dumped from one headless run on Claude
 *   Code 2.1.353 on 2026-12-22 (one foreground and one background launch, from a folder that is
 *   not a workspace).
 * - **transcript**: a launch as the launching chat's transcript recorded it. The ids, the
 *   folder, the launch mode and the reported status are the recorded ones; the event envelope
 *   around them follows the capture. Workers launched from a workspace and workers launched by
 *   a worker come from here, because no capture of them exists. For these four, the stop
 *   event and the order of the events were never observed: both are BUILT here, from the
 *   launch's ids and its reported status (`completed` is taken to mean the stop came first).
 *   So for them the replay assumes that the stop carries the launching call's `session_id`
 *   and `cwd`, and for a worker of a worker the top-level chat's `session_id`.
 *
 * The capture ran in a scratch folder, not in the main checkout. Both are folders that are no
 * workspace, which is all the hooks read from the path.
 *
 * Prompts, descriptions and replies are left out: only identifiers and fields the hooks read.
 * Home folders are shortened to `/Users/x`, and the capture's scratch folder to
 * `/private/tmp/capture/work`.
 */
import type { StopHookInput, ToolHookInput } from "../../.minsky/hooks/types";

export interface RecordedLaunch {
  name: string;
  source: "capture" | "transcript";
  /** Claude Code version that produced the record. */
  version: string;
  /**
   * Which event came first. A foreground launch reports only after its worker stopped.
   * Recorded for `capture`; for `transcript` inferred from the reported status.
   */
  order: "stop-then-launch" | "launch-then-stop";
  before: ToolHookInput;
  after: ToolHookInput;
  /** Recorded for `capture`; for `transcript` built from the launch's fields. */
  stop: StopHookInput;
}

const OMITTED = "<omitted>";

function recorded(params: {
  name: string;
  source: RecordedLaunch["source"];
  version: string;
  sessionId: string;
  cwd: string;
  transcriptPath: string;
  toolUseId: string;
  subagentType: string;
  runInBackground: boolean;
  status: "completed" | "async_launched";
  workerId: string;
  /** The worker that made the call, for a launch by a worker. */
  callerAgentId?: string;
  callerAgentType?: string;
}): RecordedLaunch {
  const caller = params.callerAgentId
    ? { agent_id: params.callerAgentId, agent_type: params.callerAgentType }
    : {};
  const call = {
    session_id: params.sessionId,
    transcript_path: params.transcriptPath,
    cwd: params.cwd,
    permission_mode: "default",
    ...caller,
    tool_name: "Agent",
    tool_input: {
      description: OMITTED,
      prompt: OMITTED,
      subagent_type: params.subagentType,
      run_in_background: params.runInBackground,
    },
    tool_use_id: params.toolUseId,
  };
  const response =
    params.status === "completed"
      ? { status: "completed", agentId: params.workerId, agentType: params.subagentType }
      : { isAsync: true, status: "async_launched", agentId: params.workerId };
  return {
    name: params.name,
    source: params.source,
    version: params.version,
    order: params.status === "completed" ? "stop-then-launch" : "launch-then-stop",
    before: { ...call, hook_event_name: "PreToolUse" },
    after: { ...call, hook_event_name: "PostToolUse", tool_response: response },
    stop: {
      session_id: params.sessionId,
      transcript_path: params.transcriptPath,
      cwd: params.cwd,
      permission_mode: "default",
      agent_id: params.workerId,
      agent_type: params.subagentType,
      hook_event_name: "SubagentStop",
      stop_hook_active: false,
      agent_transcript_path: params.transcriptPath.replace(
        /\.jsonl$/,
        `/subagents/agent-${params.workerId}.jsonl`
      ),
    },
  };
}

const PROJECTS = "/Users/x/.claude/projects";
const SESSIONS = "/Users/x/.local/state/minsky/sessions";

/** Foreground, launched from a chat whose folder is a workspace. 2026-12-22T03:29Z. */
export const FOREGROUND_FROM_WORKSPACE = recorded({
  name: "foreground from a workspace",
  source: "transcript",
  version: "2.1.353",
  sessionId: "a65bb7ed-2363-460c-bf5c-1f6006e15f91",
  cwd: `${SESSIONS}/63fa09aa-dc7a-446d-91f6-3f927b03798a`,
  transcriptPath: `${PROJECTS}/-Users-x--local-state-minsky-sessions-63fa09aa-dc7a-446d-91f6-3f927b03798a/a65bb7ed-2363-460c-bf5c-1f6006e15f91.jsonl`,
  toolUseId: "toolu_015A5e7MsoCyWVfVACJ21Cqt",
  subagentType: "web-fetch",
  runInBackground: false,
  status: "completed",
  workerId: "a5bd1af3710c235ce",
});

/** Background, launched from a chat whose folder is a workspace. 2026-12-22T00:23Z. */
export const BACKGROUND_FROM_WORKSPACE = recorded({
  name: "background from a workspace",
  source: "transcript",
  version: "2.1.353",
  sessionId: "0fa5acd2-a567-47e8-92ce-7b7a625a5efc",
  cwd: `${SESSIONS}/18e7f4bf-ce25-4ae0-ba57-f73fa41f9c21`,
  transcriptPath: `${PROJECTS}/-Users-x--local-state-minsky-sessions-18e7f4bf-ce25-4ae0-ba57-f73fa41f9c21/0fa5acd2-a567-47e8-92ce-7b7a625a5efc.jsonl`,
  toolUseId: "toolu_01MPWbUu1DcwA9M37nyx9dHs",
  subagentType: "auditor",
  runInBackground: true,
  status: "async_launched",
  workerId: "a47d647d709cf1a2c",
});

const CAPTURE_SESSION = "b3473bd6-c93a-4e28-836f-038734ed1697";
const CAPTURE_TRANSCRIPT = `${PROJECTS}/-private-tmp-capture-work/${CAPTURE_SESSION}.jsonl`;

/** Foreground, from a folder that is no workspace: the capture. */
export const FOREGROUND_FROM_MAIN_FOLDER = recorded({
  name: "foreground from a folder that is no workspace",
  source: "capture",
  version: "2.1.353",
  sessionId: CAPTURE_SESSION,
  cwd: "/private/tmp/capture/work",
  transcriptPath: CAPTURE_TRANSCRIPT,
  toolUseId: "toolu_01Y442oGBavgpfYNYtzzwKhn",
  subagentType: "general-purpose",
  runInBackground: false,
  status: "completed",
  workerId: "af18a672a898565d4",
});

/** Background, from a folder that is no workspace: the capture. */
export const BACKGROUND_FROM_MAIN_FOLDER = recorded({
  name: "background from a folder that is no workspace",
  source: "capture",
  version: "2.1.353",
  sessionId: CAPTURE_SESSION,
  cwd: "/private/tmp/capture/work",
  transcriptPath: CAPTURE_TRANSCRIPT,
  toolUseId: "toolu_01FkArE6kkAxctUj1bSJGZDo",
  subagentType: "general-purpose",
  runInBackground: true,
  status: "async_launched",
  workerId: "a4736896d381290a6",
});

/**
 * A worker launched by a worker, reported as finished. 2026-08-25T18:27Z.
 *
 * `session_id` is the top-level chat's, as on every event inside a worker; the worker that
 * made the call is `agent_id`.
 */
export const WORKER_OF_A_WORKER_FINISHED = recorded({
  name: "worker of a worker, reported when finished",
  source: "transcript",
  version: "2.1.226",
  sessionId: "724c25a9-e6ff-4c5c-8945-6ff058eef23a",
  cwd: "/Users/x/Projects/minsky",
  transcriptPath: `${PROJECTS}/-Users-x-Projects-minsky/724c25a9-e6ff-4c5c-8945-6ff058eef23a.jsonl`,
  toolUseId: "toolu_016m9beNokJrKFDfZS7rDXrt",
  subagentType: "general-purpose",
  runInBackground: false,
  status: "completed",
  workerId: "abc89545072b111d7",
  callerAgentId: "a9f79df1c18136736",
  callerAgentType: "general-purpose",
});

/**
 * A worker launched by a worker, reported at once. 2026-09-14T12:46Z.
 *
 * 101 of the 109 launches by a worker that the local transcripts hold were reported this way,
 * 99 of them without `run_in_background`.
 */
export const WORKER_OF_A_WORKER_RUNNING = recorded({
  name: "worker of a worker, reported at once",
  source: "transcript",
  version: "2.1.258",
  sessionId: "8caf0ac6-9c13-4449-933b-1cd25bc53120",
  cwd: "/Users/x/Projects/minsky",
  transcriptPath: `${PROJECTS}/-Users-x-Projects-minsky/8caf0ac6-9c13-4449-933b-1cd25bc53120.jsonl`,
  toolUseId: "toolu_011yj9RC3fBFPwkoJJ5bfmbg",
  subagentType: "general-purpose",
  runInBackground: false,
  status: "async_launched",
  workerId: "a2c9efcf8d597a9d4",
  callerAgentId: "af1eb23ee4d474ad5",
  callerAgentType: "general-purpose",
});

/** The four cases of mt#6074, the last one in both ways a launch by a worker is reported. */
export const RECORDED_LAUNCHES: readonly RecordedLaunch[] = [
  FOREGROUND_FROM_WORKSPACE,
  BACKGROUND_FROM_WORKSPACE,
  FOREGROUND_FROM_MAIN_FOLDER,
  BACKGROUND_FROM_MAIN_FOLDER,
  WORKER_OF_A_WORKER_FINISHED,
  WORKER_OF_A_WORKER_RUNNING,
];
