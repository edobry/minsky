/** Tests for the after-launch hook (mt#5792). Payload shapes: a real 2.1.353 capture. */
import { describe, expect, mock, test } from "bun:test";
import type { DispatchStamp } from "@minsky/shared/dispatch-stamp";
import { LAUNCH_WARNINGS, recordAgentLaunch } from "./record-agent-launch";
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

function fakeDeps(storeSucceeds = true) {
  return {
    storeLaunch: mock((_agentId: string, _launch: DispatchStamp) => storeSucceeds),
    closeFinishedWorker: mock((_stop: StopHookInput, _launch: DispatchStamp) => Promise.resolve()),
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

  test("does nothing for a launch that produced no worker", async () => {
    const deps = fakeDeps();

    expect(await recordAgentLaunch(payload("refused"), deps)).toBe("no-worker");
    expect(deps.storeLaunch).not.toHaveBeenCalled();
    expect(deps.closeFinishedWorker).not.toHaveBeenCalled();
  });
});
