/** Tests for the after-launch hook (mt#5792). Payload shapes: a real 2.1.353 capture. */
import { describe, expect, mock, test } from "bun:test";
import type { DispatchStamp } from "@minsky/shared/dispatch-stamp";
import { LAUNCH_WARNINGS, recordAgentLaunch } from "./record-agent-launch";
import type { StopRecordingResult } from "./record-subagent-invocation";
import type { StopHookInput, ToolHookInput } from "./types";

const LAUNCH: DispatchStamp = {
  parentAgentSessionId: "b3473bd6-c93a-4e28-836f-038734ed1697",
  parentToolUseId: "toolu_01Launch",
};

const payload = (response: unknown): ToolHookInput => ({
  hook_event_name: "PostToolUse",
  session_id: LAUNCH.parentAgentSessionId,
  cwd: "/repo",
  transcript_path: "/projects/repo/b3473bd6.jsonl",
  tool_name: "Agent",
  tool_use_id: LAUNCH.parentToolUseId,
  tool_input: { prompt: "Written by hand." },
  tool_response: response,
});

function fakeDeps(
  storeSucceeds = true,
  options: { closes?: boolean; stoppedUnjoined?: boolean } = {}
) {
  const { closes = true, stoppedUnjoined = false } = options;
  return {
    storeLaunch: mock((_agentId: string, _launch: DispatchStamp) => storeSucceeds),
    closeFinishedWorker: mock(
      (_stop: StopHookInput, launch: DispatchStamp): Promise<StopRecordingResult> =>
        Promise.resolve(
          closes
            ? { outcome: "recorded", join: { launch, source: "launch-event" }, rowId: "row-1" }
            : { outcome: "not-recorded", join: null, reason: "deadline" }
        )
    ),
    stoppedUnjoined: mock((_agentId: string) => stoppedUnjoined),
    clearUnjoinedStop: mock((_agentId: string) => {}),
  };
}

describe("recordAgentLaunch", () => {
  test("stores a background launch and leaves its row for the worker's stop event", async () => {
    const deps = fakeDeps();

    const outcome = await recordAgentLaunch(
      payload({ status: "async_launched", isAsync: true, agentId: "a47368" }),
      deps
    );

    expect(outcome).toBe("stored");
    expect(deps.storeLaunch).toHaveBeenCalledWith("a47368", LAUNCH);
    expect(deps.closeFinishedWorker).not.toHaveBeenCalled();
  });

  test("closes the row of a foreground launch, whose stop event came too early to join", async () => {
    const deps = fakeDeps();

    const outcome = await recordAgentLaunch(
      payload({ status: "completed", agentId: "af18a6" }),
      deps
    );

    expect(outcome).toBe("stored-and-closed");
    expect(deps.storeLaunch).toHaveBeenCalledWith("af18a6", LAUNCH);
    expect(deps.closeFinishedWorker).toHaveBeenCalledWith(
      {
        hook_event_name: "SubagentStop",
        session_id: LAUNCH.parentAgentSessionId,
        cwd: "/repo",
        transcript_path: "/projects/repo/b3473bd6.jsonl",
        agent_id: "af18a6",
      },
      LAUNCH
    );
  });

  test("still closes a foreground launch when the local store cannot be written", async () => {
    const deps = fakeDeps(false);

    expect(await recordAgentLaunch(payload({ status: "completed", agentId: "af18a6" }), deps)).toBe(
      "closed-not-stored"
    );
    expect(deps.closeFinishedWorker).toHaveBeenCalledTimes(1);
  });

  test("a failed store warns about a pending row only while the worker still runs", async () => {
    const background = await recordAgentLaunch(
      payload({ status: "async_launched", isAsync: true, agentId: "a47368" }),
      fakeDeps(false)
    );
    const foreground = await recordAgentLaunch(
      payload({ status: "completed", agentId: "af18a6" }),
      fakeDeps(false)
    );

    expect(LAUNCH_WARNINGS[background]).toContain("will stay pending");
    expect(LAUNCH_WARNINGS[foreground]).toContain("not stored");
    expect(LAUNCH_WARNINGS[foreground]).not.toContain("pending");
    expect(LAUNCH_WARNINGS["stored"]).toBeUndefined();
  });

  test("forgets the unjoined stop of a foreground worker once its row is closed", async () => {
    const deps = fakeDeps();

    await recordAgentLaunch(payload({ status: "completed", agentId: "af18a6" }), deps);

    expect(deps.clearUnjoinedStop).toHaveBeenCalledWith("af18a6");
  });

  test("says so when the row of a finished worker could not be closed", async () => {
    // Until mt#6074 this reported `stored-and-closed` whatever the recording did.
    const deps = fakeDeps(true, { closes: false });

    const outcome = await recordAgentLaunch(
      payload({ status: "completed", agentId: "af18a6" }),
      deps
    );

    expect(outcome).toBe("stored-not-closed");
    expect(LAUNCH_WARNINGS[outcome]).toContain("not closed");
    // The stop stays on record as unjoined: nothing has closed the row.
    expect(deps.clearUnjoinedStop).not.toHaveBeenCalled();
  });

  test("closes the row of a background worker that stopped before its launch was stored", async () => {
    const deps = fakeDeps(true, { stoppedUnjoined: true });

    const outcome = await recordAgentLaunch(
      payload({ status: "async_launched", isAsync: true, agentId: "a47368" }),
      deps
    );

    expect(outcome).toBe("stored-and-closed");
    expect(deps.closeFinishedWorker).toHaveBeenCalledTimes(1);
    expect(deps.clearUnjoinedStop).toHaveBeenCalledWith("a47368");
  });

  test("does nothing for a launch that produced no worker", async () => {
    const deps = fakeDeps();

    expect(await recordAgentLaunch(payload("refused"), deps)).toBe("no-worker");
    expect(deps.storeLaunch).not.toHaveBeenCalled();
    expect(deps.closeFinishedWorker).not.toHaveBeenCalled();
  });
});
