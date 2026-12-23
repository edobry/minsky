/**
 * Replay of recorded `Agent` launches through the three hooks that write one row between them
 * (mt#6074), against the real `SubagentDispatchTracker` over an in-memory table.
 *
 * Recorded input: `tests/fixtures/recorded-agent-launches.ts`.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  SubagentDispatchTracker,
  UNKNOWN_AGENT_TYPE,
  UNKNOWN_TASK_ID,
  type SubagentInvocationInput,
} from "./subagent-dispatch-tracker";
import { makeFakeDb, type FakeRow } from "../../tests/utils/subagent-invocations-fake-db";
import type { DispatchStamp } from "@minsky/shared/dispatch-stamp";
import { decideDispatchRecording } from "../../.minsky/hooks/agent-dispatch-stamp";
import {
  recordAgentLaunch,
  type RecordAgentLaunchDeps,
} from "../../.minsky/hooks/record-agent-launch";
import {
  NO_WORKSPACE_CLASSIFICATION,
  buildInvocationInput,
  recordSubagentStop,
  resolveStopJoin,
  type StopRecordingDeps,
} from "../../.minsky/hooks/record-subagent-invocation";
import {
  FOREGROUND_FROM_WORKSPACE,
  RECORDED_LAUNCHES,
  type RecordedLaunch,
} from "../../tests/fixtures/recorded-agent-launches";

/** The call id of a second launch from the same chat. Not a recorded one. */
const SECOND_CALL = "toolu_01SecondLaunchFromTheSameChat";
const BASE_DATE = new Date("2026-12-22T03:30:28.000Z");
const hoursAgo = (n: number): Date => new Date(BASE_DATE.getTime() - n * 60 * 60 * 1000);

function makeInput(overrides: Partial<SubagentInvocationInput> = {}): SubagentInvocationInput {
  return {
    taskId: "mt#6074",
    agentType: "general-purpose",
    outcome: "completed-with-pr",
    startedAt: BASE_DATE,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// The three hooks of one launch, run in the order the harness sent their events, against
// this tracker. Only the effects are replaced: the launch store and the note of an unjoined
// stop are kept in memory, and the stop hook's database step writes through the tracker
// above the fake database. What decides which row is written is the hooks' own code.
// ---------------------------------------------------------------------------

describe("replay of recorded launches through the hooks (mt#6074)", () => {
  const WORKSPACE = "63fa09aa-dc7a-446d-91f6-3f927b03798a";
  let store: Map<string, FakeRow>;
  let tracker: SubagentDispatchTracker;
  let unjoined: Set<string>;
  /** The row the folder's current-invocation marker names, when a test sets one. */
  let markerRow: string | undefined;
  let stopDeps: StopRecordingDeps;
  let launchDeps: RecordAgentLaunchDeps;

  beforeEach(() => {
    store = new Map<string, FakeRow>();
    tracker = new SubagentDispatchTracker(makeFakeDb(store));
    unjoined = new Set<string>();
    markerRow = undefined;
    const launches = new Map<string, DispatchStamp>();
    stopDeps = {
      resolveJoin: (input, known) =>
        resolveStopJoin(input, known, {
          stored: (agentId) => launches.get(agentId) ?? null,
          stamped: () => null,
        }),
      noteUnjoined: (agentId) => {
        unjoined.add(agentId);
        return true;
      },
      record: async (plan) => {
        const rowId = await tracker.recordSubagentInvocation(
          buildInvocationInput({
            launch: plan.join.launch,
            markerInvocationId: markerRow,
            agentId: plan.agentId,
            effectiveTaskId: UNKNOWN_TASK_ID,
            agentType: UNKNOWN_AGENT_TYPE,
            classification: NO_WORKSPACE_CLASSIFICATION,
            metrics: {},
            actualModel: null,
            now: BASE_DATE,
          })
        );
        return rowId === null
          ? { outcome: "not-recorded", join: plan.join, reason: "not persisted" }
          : { outcome: "recorded", join: plan.join, rowId };
      },
    };
    launchDeps = {
      storeLaunch: (agentId, launch) => {
        launches.set(agentId, launch);
        return true;
      },
      closeFinishedWorker: (stop, launch) => recordSubagentStop(stop, launch, stopDeps),
      stoppedUnjoined: (agentId) => unjoined.has(agentId),
      clearUnjoinedStop: (agentId) => {
        unjoined.delete(agentId);
      },
    };
  });

  /** PreToolUse: the dispatch row, with the input `record-agent-dispatch` builds for it. */
  async function writeDispatchRow(launch: RecordedLaunch): Promise<void> {
    const decision = decideDispatchRecording({
      sessionId: launch.before.session_id,
      toolUseId: launch.before.tool_use_id,
      prompt: String(launch.before.tool_input["prompt"]),
      subagentType: String(launch.before.tool_input["subagent_type"]),
    });
    if (decision.action !== "record") throw new Error(decision.reason);
    await tracker.recordSubagentInvocation({
      parentAgentSessionId: decision.stamp.parentAgentSessionId,
      parentToolUseId: decision.stamp.parentToolUseId,
      subagentSessionId: decision.subagentSessionId,
      agentType: decision.agentType,
      taskId: UNKNOWN_TASK_ID,
      startedAt: BASE_DATE,
      outcome: "pending",
    });
  }

  /** SubagentStop and PostToolUse, in the order this launch reported them. */
  async function stopAndReport(launch: RecordedLaunch): Promise<void> {
    if (launch.order === "stop-then-launch") {
      await recordSubagentStop(launch.stop, null, stopDeps);
      await recordAgentLaunch(launch.after, launchDeps);
    } else {
      await recordAgentLaunch(launch.after, launchDeps);
      await recordSubagentStop(launch.stop, null, stopDeps);
    }
  }

  async function replay(launch: RecordedLaunch): Promise<void> {
    await writeDispatchRow(launch);
    await stopAndReport(launch);
  }

  const rowsOfWorker = (launch: RecordedLaunch): FakeRow[] =>
    [...store.values()].filter((row) => row.agentSessionId === launch.stop.agent_id);

  /** Another dispatch into the same workspace, still running: what the fault overwrote. */
  async function seedOtherDispatchInto(workspace: string): Promise<string> {
    const id = await tracker.recordSubagentInvocation(
      makeInput({
        taskId: "mt#1",
        agentType: "implementer",
        subagentSessionId: workspace,
        outcome: "pending",
        startedAt: hoursAgo(1),
      })
    );
    if (id === null) throw new Error("seed row was not written");
    return id;
  }

  for (const launch of RECORDED_LAUNCHES) {
    test(`${launch.name}: one row, closed, with the launch that started it`, async () => {
      await replay(launch);

      expect(store.size).toBe(1);
      expect(rowsOfWorker(launch)).toHaveLength(1);
      expect(rowsOfWorker(launch)[0]).toMatchObject({
        parentAgentSessionId: launch.after.session_id,
        parentToolUseId: launch.after.tool_use_id,
        agentSessionId: launch.stop.agent_id,
        endedAt: BASE_DATE,
      });
      expect(unjoined.size).toBe(0);
    });
  }

  test("a foreground worker from a workspace leaves that workspace's other dispatch alone", async () => {
    // The fault: the stop event came before the launch was reported, named only the folder,
    // and was written to the newest open row of that workspace.
    const otherId = await seedOtherDispatchInto(WORKSPACE);

    await replay(FOREGROUND_FROM_WORKSPACE);

    expect(store.size).toBe(2);
    expect(store.get(otherId)).toMatchObject({
      agentSessionId: null,
      endedAt: null,
      outcome: "pending",
      parentToolUseId: null,
    });
    expect(rowsOfWorker(FOREGROUND_FROM_WORKSPACE)).toHaveLength(1);
  });

  test("the folder's marker, naming the dispatch into the workspace, does not take the worker", async () => {
    // The marker of a workspace names the dispatch INTO it. The hook passes it on, and the
    // tracker asks the launch first, so the worker launched FROM that chat keeps its own row.
    const otherId = await seedOtherDispatchInto(WORKSPACE);
    markerRow = otherId;

    await replay(FOREGROUND_FROM_WORKSPACE);

    expect(store.size).toBe(2);
    expect(store.get(otherId)).toMatchObject({ agentSessionId: null, endedAt: null });
    expect(rowsOfWorker(FOREGROUND_FROM_WORKSPACE)[0]).toMatchObject({
      parentToolUseId: FOREGROUND_FROM_WORKSPACE.after.tool_use_id,
      endedAt: BASE_DATE,
    });
  });

  test("two foreground workers one after the other from the same workspace: two rows", async () => {
    // The second launch is the recorded one with a call id and a worker id of its own: the
    // transcripts hold no second foreground launch from the same workspace chat.
    const first = FOREGROUND_FROM_WORKSPACE;
    const second: RecordedLaunch = {
      ...first,
      before: { ...first.before, tool_use_id: SECOND_CALL },
      after: {
        ...first.after,
        tool_use_id: SECOND_CALL,
        tool_response: { status: "completed", agentId: "a0second0worker00" },
      },
      stop: { ...first.stop, agent_id: "a0second0worker00" },
    };

    await replay(first);
    await replay(second);

    expect(store.size).toBe(2);
    expect(rowsOfWorker(first).map((row) => row.parentToolUseId)).toEqual([
      first.after.tool_use_id ?? null,
    ]);
    expect(rowsOfWorker(second).map((row) => row.parentToolUseId)).toEqual([SECOND_CALL]);
    expect([...store.values()].every((row) => row.endedAt !== null)).toBe(true);
  });

  test("a stop whose launch is never reported writes no row and stays on record", async () => {
    const launch = FOREGROUND_FROM_WORKSPACE;
    const otherId = await seedOtherDispatchInto(WORKSPACE);
    await writeDispatchRow(launch);

    const result = await recordSubagentStop(launch.stop, null, stopDeps);

    expect(result).toEqual({ outcome: "unjoined", workspace: WORKSPACE });
    expect(rowsOfWorker(launch)).toEqual([]);
    expect(store.get(otherId)).toMatchObject({ agentSessionId: null, endedAt: null });
    expect([...unjoined]).toEqual([launch.stop.agent_id ?? ""]);
  });

  test("a launch whose dispatch row was never written gets a row of its own", async () => {
    // Without a row under the launch, the tracker used to fall back to the workspace.
    const launch = FOREGROUND_FROM_WORKSPACE;
    const otherId = await seedOtherDispatchInto(WORKSPACE);

    await stopAndReport(launch);

    expect(store.size).toBe(2);
    expect(store.get(otherId)).toMatchObject({ agentSessionId: null, endedAt: null });
    expect(rowsOfWorker(launch)).toHaveLength(1);
    expect(rowsOfWorker(launch)[0]).toMatchObject({
      parentToolUseId: launch.after.tool_use_id,
      subagentSessionId: null,
    });
  });
});
