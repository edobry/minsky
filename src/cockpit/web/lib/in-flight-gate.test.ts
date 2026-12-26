/**
 * Tests for the in-flight-fetch gate (mt#3131 D4 — cockpit polling-storm
 * fix). See `in-flight-gate.ts`'s header for the full incident writeup: an
 * unguarded `setInterval` tick firing a new fetch while the previous tick's
 * fetch is still outstanding is the actual firing site for the observed
 * "100+ duplicate uncanceled task-graph requests" symptom — NOT a missing
 * dependency array or missing `clearInterval` (that hypothesis was checked
 * against `App.tsx`'s actual code and refuted: both were already correct).
 */
import { describe, test, expect } from "bun:test";
import { createInFlightGate } from "./in-flight-gate";

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("createInFlightGate (mt#3131 D4)", () => {
  test("a second run() under the same key while the first is outstanding is a no-op", async () => {
    const gate = createInFlightGate();
    let starts = 0;
    const d = deferred<void>();

    const first = gate.run("task-graph", () => {
      starts += 1;
      return d.promise;
    });
    // Simulates a second poll tick firing before the first fetch settled —
    // exactly the App.tsx setInterval scenario this gate exists to guard.
    gate.run("task-graph", () => {
      starts += 1;
      return d.promise;
    });

    expect(starts).toBe(1);
    expect(gate.isInFlight("task-graph")).toBe(true);

    d.resolve();
    await first;
    expect(gate.isInFlight("task-graph")).toBe(false);
  });

  test("a new run() after the previous one settled starts a fresh operation", async () => {
    const gate = createInFlightGate();
    let starts = 0;

    const start = async () => {
      starts += 1;
    };

    await gate.run("task-graph", start);
    await gate.run("task-graph", start);

    expect(starts).toBe(2);
  });

  test("different keys never block each other", () => {
    const gate = createInFlightGate();
    let taskGraphStarts = 0;
    let agentsStarts = 0;
    const neverSettles = new Promise<void>(() => {});

    gate.run("task-graph", () => {
      taskGraphStarts += 1;
      return neverSettles;
    });
    gate.run("agents", () => {
      agentsStarts += 1;
      return neverSettles;
    });

    expect(taskGraphStarts).toBe(1);
    expect(agentsStarts).toBe(1);
    expect(gate.isInFlight("task-graph")).toBe(true);
    expect(gate.isInFlight("agents")).toBe(true);
  });

  // mt#3159: a throw before the fetch returned a promise used to disable all later polls.
  for (const failure of ["synchronous throw", "asynchronous rejection"]) {
    test(`the caller sees the ${failure} and the next poll can start`, async () => {
      const gate = createInFlightGate();
      const key = "summary";
      const error = new Error("fetch failed");

      const result = gate.run(key, () => {
        if (failure === "synchronous throw") throw error;
        return Promise.reject(error);
      });

      await expect(result).rejects.toBe(error);
      expect(gate.isInFlight(key)).toBe(false);

      let starts = 0;
      const start = async () => {
        starts += 1;
      };
      const next = gate.run(key, start);
      expect(gate.isInFlight(key)).toBe(true);
      expect(gate.run(key, start)).toBeUndefined();
      expect(starts).toBe(1);
      await expect(next).resolves.toBeUndefined();
      expect(gate.isInFlight(key)).toBe(false);
    });
  }

  test("a polling tick can ignore a synchronous failure and run again", async () => {
    const gate = createInFlightGate();
    const key = "status";

    gate.run(key, () => {
      throw new Error("invalid widget");
    });

    await expect(gate.run(key, () => Promise.resolve())).resolves.toBeUndefined();
    expect(gate.isInFlight(key)).toBe(false);
  });

  test("a rejected operation still clears the in-flight flag (never leaves a key permanently stuck)", async () => {
    const gate = createInFlightGate();
    const d = deferred<void>();

    gate.run("task-graph", () => d.promise);
    expect(gate.isInFlight("task-graph")).toBe(true);

    d.resolve();
    await d.promise;
    await Promise.resolve();
    expect(gate.isInFlight("task-graph")).toBe(false);

    // A genuinely rejecting operation must also clear the flag, not leave
    // the widget permanently un-pollable.
    let caught = false;
    try {
      // App.tsx deliberately ignores the returned promise.
      gate.run("task-graph", () => Promise.reject(new Error("network error")));
    } catch {
      caught = true;
    }
    expect(caught).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(gate.isInFlight("task-graph")).toBe(false);
  });
});
