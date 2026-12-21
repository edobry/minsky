/**
 * Tests for off-path decision capture (mt#5644): the state returned before any write, replay
 * mapping, and the queue's two drain paths. Storage, the opt-in check and the event loop are
 * injected, so nothing here touches a file or waits on a timer.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createCaptureQueue, startCapture, type CaptureDeps } from "./decision-capture";
import { buildObservation, type Observation } from "./decision-telemetry";
import { SqliteTelemetryStore } from "./decision-telemetry-store";

const T0 = Date.UTC(2026, 11, 21, 12, 0, 0);
const ATTEMPT = "att_00000000000000000000aa01";
const advice = { kind: "recommendation", decision: { kind: "none" }, reasons: [] } as const;

function harness(enabled = () => true) {
  const store = new SqliteTelemetryStore(new Database(":memory:"));
  const jobs: Array<() => void> = [];
  const outcomes: string[] = [];
  const deps: CaptureDeps = {
    enabled,
    persist: (o, continues) => store.append(o, { continues }),
    schedule: (job) => {
      jobs.push(job);
    },
    onOutcome: (o) => {
      outcomes.push(o.status);
    },
  };
  const build = (ids: { decisionId: string; attemptId: string }): Observation =>
    buildObservation({ ...ids, attempt: 1, at: T0, horizonMs: 90_000, advice, request: {} });
  return { store, jobs, outcomes, deps, build };
}

describe("startCapture", () => {
  test("returns pending ids without calling persist; the write happens when the job runs", () => {
    const h = harness();
    const state = startCapture({ intent: "decide", build: h.build }, h.deps);
    expect(state.capture).toBe("pending");
    expect(h.store.all()).toHaveLength(0);
    h.jobs.forEach((job) => job());
    expect(h.store.all()).toHaveLength(1);
    expect(h.outcomes).toEqual(["recorded"]);
  });

  test("diagnostic, disabled, failed and malformed-id states schedule nothing", () => {
    const h = harness();
    expect(startCapture({ intent: "diagnostic", build: h.build }, h.deps).capture).toBe(
      "diagnostic"
    );
    expect(
      startCapture({ intent: "decide", decisionId: "nope", build: h.build }, h.deps).capture
    ).toBe("invalid-decision-id");
    expect(
      startCapture({ intent: "decide", attemptId: "nope", build: h.build }, h.deps).capture
    ).toBe("invalid-attempt-id");
    const off = harness(() => false);
    expect(startCapture({ intent: "decide", build: off.build }, off.deps)).toEqual({
      capture: "disabled",
    });
    const broken = harness(() => {
      throw new Error("boom");
    });
    expect(startCapture({ intent: "decide", build: broken.build }, broken.deps)).toEqual({
      capture: "failed",
    });
    expect(h.jobs.length + off.jobs.length + broken.jobs.length).toBe(0);
  });

  test("a first request replayed with the same attempt id yields one decision", () => {
    const h = harness();
    const a = startCapture({ intent: "decide", attemptId: ATTEMPT, build: h.build }, h.deps);
    const b = startCapture({ intent: "decide", attemptId: ATTEMPT, build: h.build }, h.deps);
    expect(a).toEqual(b);
    h.jobs.forEach((job) => job());
    expect(h.outcomes).toEqual(["recorded", "duplicate"]);
    expect(h.store.all()).toHaveLength(1);
  });

  test("a throwing build or persist becomes a failed outcome, never an exception", () => {
    const h = harness();
    startCapture(
      {
        intent: "decide",
        build: () => {
          throw new Error("bad");
        },
      },
      h.deps
    );
    const failing: CaptureDeps = {
      ...h.deps,
      persist: () => {
        throw new Error("disk");
      },
    };
    startCapture({ intent: "decide", build: h.build }, failing);
    expect(() => h.jobs.forEach((job) => job())).not.toThrow();
    expect(h.outcomes).toEqual(["failed", "failed"]);
  });
});

describe("createCaptureQueue", () => {
  test("runs jobs on the next turn, never synchronously", () => {
    const later: Array<() => void> = [];
    const queue = createCaptureQueue(
      () => {},
      (drain) => later.push(drain)
    );
    let ran = 0;
    queue.schedule(() => {
      ran += 1;
    });
    expect(ran).toBe(0);
    expect(queue.size()).toBe(1);
    later.forEach((drain) => drain());
    expect(ran).toBe(1);
  });

  test("a process that exits first still persists: the exit hook drains once, without re-running", () => {
    let exitHook: (() => void) | undefined;
    let hooks = 0;
    const queue = createCaptureQueue(
      (drain) => {
        hooks += 1;
        exitHook = drain;
      },
      () => {}
    );
    let ran = 0;
    queue.schedule(() => {
      ran += 1;
    });
    queue.schedule(() => {
      ran += 1;
    });
    expect(hooks).toBe(1);
    exitHook?.();
    exitHook?.();
    expect(ran).toBe(2);
    expect(queue.size()).toBe(0);
  });

  test("one failing job does not stop the rest of the drain", () => {
    const queue = createCaptureQueue(
      () => {},
      () => {}
    );
    let ran = 0;
    queue.schedule(() => {
      throw new Error("x");
    });
    queue.schedule(() => {
      ran += 1;
    });
    queue.drain();
    expect(ran).toBe(1);
  });
});
