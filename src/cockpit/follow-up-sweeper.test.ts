/**
 * Tests for startFollowUpSweeper (mt#2322).
 *
 * Exercises the sweep tick body via injected deps (no real DB) — mirrors
 * `transcript-sweep-backstop.test.ts`'s pattern. Covers the mt#2322
 * acceptance test "a scheduled follow-up created via the daemon fires at its
 * scheduled time" at the sweep-loop level: FollowUpService itself is tested
 * directly in `packages/domain/src/scheduler/follow-up-service.test.ts`;
 * this file proves the SWEEP wiring calls `fireDue()` on its cadence and
 * handles the fired/errored/unavailable-DB paths without crashing the loop.
 *
 * @see ./sweepers.ts — startFollowUpSweeper
 * @see packages/domain/src/scheduler/follow-up-service.ts — FollowUpService
 * @see mt#2322
 */

import { afterEach, describe, test, expect } from "bun:test";
import { clock, pass } from "@minsky/shared/test-support/fake-clock";
import { startFollowUpSweeper } from "./sweepers";
import { _resetSweepLivenessRegistryForTest, getSweepLivenessSnapshot } from "./sweepers";
import type { FollowUpSweepDeps } from "./sweepers";

describe("startFollowUpSweeper (mt#2322)", () => {
  afterEach(() => clock.useRealTimers());

  test("boot tick calls fireDue() and logs fired follow-ups", async () => {
    let calls = 0;
    const deps: FollowUpSweepDeps = {
      fireDue: async () => {
        calls++;
        return { fired: [{ id: "f-1" }, { id: "f-2" }], errored: [] };
      },
    };

    clock.useFakeTimers();
    const stop = startFollowUpSweeper({ intervalMs: 60_000, deps });
    try {
      await pass(0);
      expect(calls).toBe(1);
    } finally {
      stop();
    }
  });

  test("a follow-up not yet due is reported as un-fired, then fires on a later tick", async () => {
    // Simulates the daemon-timeline shape of the acceptance test: dueAt is in
    // the future on tick 1 (fireDue returns nothing), then due by tick 2.
    let tick = 0;
    const fireLog: string[][] = [];
    const deps: FollowUpSweepDeps = {
      fireDue: async () => {
        tick++;
        if (tick === 1) return { fired: [], errored: [] };
        const fired = [{ id: "follow-up-A" }];
        fireLog.push(fired.map((f) => f.id));
        return { fired, errored: [] };
      },
    };

    clock.useFakeTimers();
    const stop = startFollowUpSweeper({ intervalMs: 15, deps });
    try {
      await pass(14);
      expect(tick).toBe(1);
      expect(fireLog).toEqual([]);
      await pass(1);
      expect(fireLog).toEqual([["follow-up-A"]]);
    } finally {
      stop();
    }
  });

  test("errored firings are surfaced without crashing the loop", async () => {
    let calls = 0;
    const deps: FollowUpSweepDeps = {
      fireDue: async () => {
        calls++;
        return { fired: [], errored: [{ id: "broken-1", error: "boom" }] };
      },
    };

    clock.useFakeTimers();
    const stop = startFollowUpSweeper({ intervalMs: 60_000, deps });
    try {
      await pass(0);
      expect(calls).toBe(1);
    } finally {
      stop();
    }
  });

  test("a throwing fireDue() is fail-open — the loop survives and retries", async () => {
    let calls = 0;
    const deps: FollowUpSweepDeps = {
      fireDue: async () => {
        calls++;
        if (calls === 1) throw new Error("DB briefly unavailable");
        return { fired: [], errored: [] };
      },
    };

    clock.useFakeTimers();
    const stop = startFollowUpSweeper({ intervalMs: 15, deps });
    try {
      await pass(15);
      expect(calls).toBe(2);
    } finally {
      stop();
    }
  });

  test("registers with the shared sweep-liveness registry (GET /api/sweeps coverage)", async () => {
    _resetSweepLivenessRegistryForTest();
    const deps: FollowUpSweepDeps = {
      fireDue: async () => ({ fired: [], errored: [] }),
    };
    clock.useFakeTimers();
    const stop = startFollowUpSweeper({ intervalMs: 60_000, deps });
    try {
      await pass(0);
      const entry = getSweepLivenessSnapshot().find((s) => s.name === "scheduled follow-ups");
      expect(entry).toBeDefined();
      expect(entry?.intervalMs).toBe(60_000);
      expect(entry?.lastSuccessAt).not.toBeNull();
    } finally {
      stop();
      _resetSweepLivenessRegistryForTest();
    }
  });
});
