import { describe, expect, test } from "bun:test";
import { DEFAULT_LIST_CAP } from "../utils/list-pagination";
import { type SizingInput } from "./task-sizing-features";
import {
  assessTask,
  estimateTasks,
  sizingAtReady,
  sizingReference,
  type SizingReader,
} from "./task-sizing";
import { TaskStatus } from "./taskConstants";
import type { SystemEventInput } from "../storage/schemas/system-events-schema";

const taskId = "mt#42";
const sample: SizingInput = {
  kind: "implementation",
  status: TaskStatus.READY,
  started: false,
  title: "Display a filtered list",
  spec: [
    "## Summary",
    "Separate visible tasks from archived work.",
    "## Scope",
    "Show a filter on src/list.tsx",
    "## Success Criteria",
    "- [ ] Filter the list",
    "## Acceptance Tests",
    "- Check the empty case",
    "- Check keyboard access",
  ].join("\n"),
  dependencies: 0,
  parent: false,
};
const ready: SystemEventInput = {
  eventType: "task.status_changed",
  relatedTaskId: taskId,
  payload: { taskId, previousStatus: TaskStatus.PLANNING, newStatus: TaskStatus.READY },
};
const read: SizingReader = async () => new Map([[taskId, sample]]);

describe("task sizing", () => {
  test("publishes distinct evidence for breadth, demand and worker history", () => {
    const result = assessTask(sample);
    expect(assessTask(sample)).toEqual(result);
    if (result.state !== "estimated") throw new Error(result.reason);
    expect(result.confidence).toBe("low");
    expect(result.complexity).toMatchObject({ checks: 2, criteria: 1, files: 1 });
    expect(result.breadth).toMatchObject({ unit: "opening-pr-files", support: 423 });
    expect(result.workload).toMatchObject({ unit: "sonnet-input-equivalent", support: 144 });
    expect(result.breadth.low).toBeGreaterThanOrEqual(1);
    expect(result.breadth.high).toBeGreaterThanOrEqual(result.breadth.estimate);
    expect(result.workload.low).toBeLessThan(result.workload.estimate);
    expect(result.workload.high).toBeGreaterThan(result.workload.estimate);
    expect(Object.values(sizingReference.byWorker).reduce((n, w) => n + w.count, 0)).toBe(144);
    expect(JSON.stringify(result)).not.toContain("src/list");
    expect(result.fingerprint).toHaveLength(64);
  });

  test("keeps the forecast distinct from evidence changes and subsequent outcomes", () => {
    const result = assessTask(sample);
    expect(
      assessTask({ ...sample, spec: `${sample.spec}\n## Outcome\nReworked twelve files` })
    ).toEqual(result);
    expect(assessTask({ ...sample, dependencies: 4 })).not.toEqual(result);
    expect(assessTask({ ...sample, kind: "state-ops" })).toMatchObject({
      state: "abstained",
      reason: "unsupported-kind",
    });
  });

  test("requests one distinct bounded batch and associates by ID, never row order", async () => {
    const calls: string[][] = [];
    const result = await estimateTasks([taskId, "mt#24", "mt#5", "gh#31", taskId], async (ids) => {
      calls.push([...ids]);
      return new Map([
        ["mt#24", { ...sample, spec: null }],
        [taskId, sample],
      ]);
    });
    expect(calls).toEqual([[taskId, "mt#24", "mt#5"]]);
    expect(result.get(taskId)).toEqual(assessTask(sample));
    expect(result.get("mt#24")?.state).toBe("abstained");
    expect(result.get("mt#5")).toMatchObject({ reason: "missing-task" });
    expect(result.get("gh#31")).toMatchObject({ reason: "unsupported-source" });
  });

  test("reports a cap without dropping any task, and avoids empty reads", async () => {
    const ids = Array.from({ length: DEFAULT_LIST_CAP + 1 }, (_, i) => `mt#${i + 1}`);
    const calls: number[] = [];
    const empty: SizingReader = async (batch) => {
      calls.push(batch.length);
      return new Map();
    };
    await estimateTasks([], empty);
    const result = await estimateTasks(ids, empty);
    expect(calls).toEqual([DEFAULT_LIST_CAP]);
    expect(result.size).toBe(ids.length);
    expect(result.get(`mt#${DEFAULT_LIST_CAP + 1}`)).toMatchObject({ reason: "batch-limit" });
  });

  test("keeps the READY snapshot on its original event and leaves inputs untouched", async () => {
    const event = await sizingAtReady(ready, read);
    // Also freeze the baseline at the decision point so a later release cannot rewrite it.
    expect(event.payload).toEqual({
      ...ready.payload,
      sizing: assessTask(sample),
      sizingComparison: {
        ...sizingReference,
        method: "model-median-v1",
        medians: { breadth: 9, workload: 1_819_312 },
        // READY now freezes all three candidates before the assignment is known.
        capacity: {
          version: "pooled-input-rate-2026-12-24-v1",
          before: "2026-12-24",
          support: 207,
          byModel: {
            "claude-sonnet-5-6": { low: 797_024, estimate: 1_681_968, high: 4_146_030 },
            "claude-opus-5-6": { low: 1_594_049, estimate: 3_363_937, high: 8_292_060 },
            "claude-fable-5-2": { low: 3_188_097, estimate: 6_727_873, high: 16_584_121 },
          },
        },
      },
    });
    expect(event.payload.sizingComparison).toMatchObject({
      byWorker: { "claude-sonnet-5-6": { count: 98, p50: 1_383_677 } },
    });
    expect(ready.payload).not.toHaveProperty("sizing");
    expect(event.relatedTaskId).toEqual(taskId);
    expect(JSON.stringify(event)).not.toContain("Display a filtered list");
  });

  test("makes no advisory read on unrelated, mismatched and unchanged transitions", async () => {
    let reads = 0;
    const recordRead = async () => {
      reads++;
      return new Map();
    };
    for (const event of [
      { ...ready, eventType: "ask.created" as const },
      { ...ready, relatedTaskId: "mt#12" },
      { ...ready, payload: { ...ready.payload, newStatus: TaskStatus.DONE } },
      { ...ready, payload: { ...ready.payload, previousStatus: TaskStatus.READY } },
      { ...ready, payload: { taskId, newStatus: TaskStatus.READY } },
    ]) {
      expect(await sizingAtReady(event, recordRead)).toEqual(event);
    }
    expect(reads).toBe(0);
  });

  test("a stale transition and a read failure produce explicit abstentions", async () => {
    const stale = await sizingAtReady(
      ready,
      async () => new Map([[taskId, { ...sample, status: TaskStatus.PLANNING }]])
    );
    expect(stale.payload.sizing).toMatchObject({ reason: "stale-transition" });
    const failed = await sizingAtReady(ready, async () => {
      throw new Error("private detail");
    });
    expect(failed.payload).toMatchObject({
      ...ready.payload,
      sizing: { state: "abstained", reason: "unavailable" },
    });
    expect(JSON.stringify(failed)).not.toContain("private detail");
  });
});
