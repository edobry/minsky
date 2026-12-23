/**
 * How a stop event is joined to its launch, and what happens when it cannot be (mt#6074).
 *
 * The replay of whole launches against the real tracker is in
 * `src/mcp/subagent-dispatch-replay.test.ts`; the in-memory table it runs on is
 * `tests/utils/subagent-invocations-fake-db.ts`.
 */
import { describe, expect, mock, test } from "bun:test";
import type { DispatchStamp } from "@minsky/shared/dispatch-stamp";
import type { UnjoinedStop } from "./agent-launch-join";
import {
  NO_WORKSPACE_CLASSIFICATION,
  buildInvocationInput,
  recordSubagentStop,
  resolveStopJoin,
  type RecordingPlan,
  type StopRecordingDeps,
  type StopRecordingResult,
} from "./record-subagent-invocation";
import {
  BACKGROUND_FROM_WORKSPACE,
  FOREGROUND_FROM_WORKSPACE,
} from "../../tests/fixtures/recorded-agent-launches";

const STORED: DispatchStamp = { parentAgentSessionId: "parent", parentToolUseId: "toolu_stored" };
const STAMPED: DispatchStamp = { parentAgentSessionId: "parent", parentToolUseId: "toolu_stamped" };
const REPORTED: DispatchStamp = { parentAgentSessionId: "parent", parentToolUseId: "toolu_event" };
/** The worker of the recorded foreground launch. */
const FOREGROUND_WORKER = String(FOREGROUND_FROM_WORKSPACE.stop.agent_id);
const NOW_MS = Date.parse("2026-12-22T03:30:28.000Z");

describe("resolveStopJoin", () => {
  const stop = { agent_id: "a47368", agent_transcript_path: "/tmp/agent-a47368.jsonl" };
  const both = { stored: () => STORED, stamped: () => STAMPED };

  test("the launch event's own launch wins, and the stores are not asked", () => {
    const sources = { stored: mock(() => STORED), stamped: mock(() => STAMPED) };

    expect(resolveStopJoin(stop, REPORTED, sources)).toEqual({
      launch: REPORTED,
      source: "launch-event",
    });
    expect(sources.stored).not.toHaveBeenCalled();
    expect(sources.stamped).not.toHaveBeenCalled();
  });

  test("says where a join came from", () => {
    expect(resolveStopJoin(stop, null, both)).toEqual({ launch: STORED, source: "stored-launch" });
    expect(resolveStopJoin(stop, null, { ...both, stored: () => null })).toEqual({
      launch: STAMPED,
      source: "prompt-stamp",
    });
  });

  test("answers null when nothing names the launch", () => {
    expect(resolveStopJoin(stop, null, { stored: () => null, stamped: () => null })).toBeNull();
  });
});

describe("buildInvocationInput", () => {
  test("keys the row on the launch and never on the workspace", () => {
    const input = buildInvocationInput({
      launch: REPORTED,
      agentId: FOREGROUND_WORKER,
      effectiveTaskId: "mt#6074",
      agentType: "unknown",
      classification: NO_WORKSPACE_CLASSIFICATION,
      metrics: { toolUseCount: 3 },
      actualModel: null,
      now: new Date(NOW_MS),
    });

    expect(input).toMatchObject({
      parentAgentSessionId: REPORTED.parentAgentSessionId,
      parentToolUseId: REPORTED.parentToolUseId,
      agentSessionId: FOREGROUND_WORKER,
      taskId: "mt#6074",
      toolUseCount: 3,
      totalTokens: null,
    });
    // The workspace is the key that picked another launch's row.
    expect(input).not.toHaveProperty("subagentSessionId");
    expect(input).not.toHaveProperty("id");
  });

  test("passes the marker's row on as `id`, which the tracker ranks after the launch", () => {
    const input = buildInvocationInput({
      launch: REPORTED,
      markerInvocationId: "row-the-marker-names",
      agentId: FOREGROUND_WORKER,
      effectiveTaskId: "mt#6074",
      agentType: "unknown",
      classification: NO_WORKSPACE_CLASSIFICATION,
      metrics: {},
      actualModel: null,
      now: new Date(NOW_MS),
    });

    expect(input.id).toBe("row-the-marker-names");
    expect(input.parentToolUseId).toBe(REPORTED.parentToolUseId);
    expect(input).not.toHaveProperty("subagentSessionId");
  });
});

describe("recordSubagentStop", () => {
  function deps(launches: Record<string, DispatchStamp> = {}, storedMeanwhile?: DispatchStamp) {
    const written: RecordingPlan[] = [];
    const unjoined = new Map<string, UnjoinedStop>();
    const stopDeps: StopRecordingDeps = {
      resolveJoin: (input, known) =>
        resolveStopJoin(input, known, {
          stored: (id) => launches[id] ?? null,
          stamped: () => null,
        }),
      noteUnjoined: (agentId, stop) => {
        unjoined.set(agentId, stop);
        // A launch stored between the stop's first look and its note.
        if (storedMeanwhile) launches[agentId] = storedMeanwhile;
        return true;
      },
      storedLaunch: (id) => launches[id] ?? null,
      clearUnjoined: (agentId) => {
        unjoined.delete(agentId);
      },
      record: (plan): Promise<StopRecordingResult> => {
        written.push(plan);
        return Promise.resolve({ outcome: "recorded", join: plan.join, rowId: "row-1" });
      },
    };
    return { stopDeps, written, unjoined };
  }

  test("a foreground stop from a workspace writes nothing and is noted as unjoined", async () => {
    // The recorded stop of a worker whose launch had not been reported yet. Its folder is a
    // workspace, which is what made the hook write to a row of that workspace until mt#6074.
    const { stop } = FOREGROUND_FROM_WORKSPACE;
    const { stopDeps, written, unjoined } = deps();

    const result = await recordSubagentStop(stop, null, stopDeps, NOW_MS);

    expect(result).toEqual({
      outcome: "unjoined",
      workspace: "63fa09aa-dc7a-446d-91f6-3f927b03798a",
    });
    expect(written).toEqual([]);
    expect(unjoined.get(FOREGROUND_WORKER)).toEqual({
      stoppedAt: "2026-12-22T03:30:28.000Z",
      parentAgentSessionId: stop.session_id,
      workspace: "63fa09aa-dc7a-446d-91f6-3f927b03798a",
    });
  });

  test("the same stop is written once its launch is known, under that launch", async () => {
    const { stop, after } = FOREGROUND_FROM_WORKSPACE;
    const launch = {
      parentAgentSessionId: after.session_id,
      parentToolUseId: String(after.tool_use_id),
    };
    const { stopDeps, written, unjoined } = deps();

    const result = await recordSubagentStop(stop, launch, stopDeps, NOW_MS);

    expect(result.outcome).toBe("recorded");
    expect(written).toHaveLength(1);
    expect(written[0]?.join).toEqual({ launch, source: "launch-event" });
    expect(unjoined.size).toBe(0);
  });

  test("a launch stored while the stop was being noted is found by the second look", async () => {
    // The race of a background worker: its stop reads the store before the launch is stored,
    // and `record-agent-launch` looks for a note before the note is written.
    const { stop, after } = BACKGROUND_FROM_WORKSPACE;
    const launch = {
      parentAgentSessionId: after.session_id,
      parentToolUseId: String(after.tool_use_id),
    };
    const { stopDeps, written, unjoined } = deps({}, launch);

    const result = await recordSubagentStop(stop, null, stopDeps, NOW_MS);

    expect(result.outcome).toBe("recorded");
    expect(written.map((plan) => plan.join)).toEqual([{ launch, source: "stored-launch" }]);
    expect(unjoined.size).toBe(0);
  });

  test("a background stop finds its stored launch", async () => {
    const { stop, after } = BACKGROUND_FROM_WORKSPACE;
    const launch = {
      parentAgentSessionId: after.session_id,
      parentToolUseId: String(after.tool_use_id),
    };
    const { stopDeps, written, unjoined } = deps({ a47d647d709cf1a2c: launch });

    await recordSubagentStop(stop, null, stopDeps, NOW_MS);

    expect(written.map((plan) => plan.join)).toEqual([{ launch, source: "stored-launch" }]);
    expect(unjoined.size).toBe(0);
  });

  test("a stop of the main agent is not a worker's and touches nothing", async () => {
    const { stopDeps, written, unjoined } = deps();
    const { agent_id: _worker, ...mainStop } = FOREGROUND_FROM_WORKSPACE.stop;

    expect(await recordSubagentStop(mainStop, null, stopDeps, NOW_MS)).toEqual({
      outcome: "not-a-worker",
    });
    expect(written).toEqual([]);
    expect(unjoined.size).toBe(0);
  });

  test("never throws: a failing write is answered as not recorded", async () => {
    const { stopDeps } = deps({ a47d647d709cf1a2c: STORED });
    const failing: StopRecordingDeps = {
      ...stopDeps,
      record: () => Promise.reject(new Error("connection lost")),
    };

    expect(await recordSubagentStop(BACKGROUND_FROM_WORKSPACE.stop, null, failing, NOW_MS)).toEqual(
      { outcome: "not-recorded", join: null, reason: "connection lost" }
    );
  });
});
