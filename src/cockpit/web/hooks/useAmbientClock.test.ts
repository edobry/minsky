/**
 * Tests for useAmbientClock.ts (mt#3226 SC 4).
 */
import { afterEach, beforeEach, describe, test, expect } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import { passTime, startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
import { useAmbientClock } from "./useAmbientClock";

// The test moves the clock, so no time passes between the mount and the first look.
beforeEach(startFakeClock);
afterEach(() => {
  cleanup();
  stopFakeClock();
});

describe("useAmbientClock — disabled", () => {
  test("returns baseIso unchanged, with no ticking, when disabled", async () => {
    const { result } = renderHook(() => useAmbientClock(false, 50, "2026-07-24T00:00:00.000Z"));
    expect(result.current).toBe("2026-07-24T00:00:00.000Z");
    await passTime(200);
    expect(result.current).toBe("2026-07-24T00:00:00.000Z");
  });
});

describe("useAmbientClock — enabled, anchored to baseIso (not the real wall-clock date)", () => {
  // baseIso is deliberately a HISTORICAL date, far from whenever this test
  // actually runs — a naive `new Date()`-anchored clock would report an
  // enormous elapsed time here; the anchored clock must not.
  const baseIso = "2020-01-01T00:00:00.000Z";

  test("is baseIso immediately after mount, regardless of the real current date", () => {
    const { result } = renderHook(() => useAmbientClock(true, 50, baseIso));
    expect(result.current).toBe(baseIso);
  });

  test("advances at real-time rate while enabled", async () => {
    const { result } = renderHook(() => useAmbientClock(true, 20, baseIso));
    await passTime(20);
    expect(result.current).toBe("2020-01-01T00:00:00.020Z");
    await passTime(980);
    expect(result.current).toBe("2020-01-01T00:00:01.000Z");
  });

  test("resyncs to a new baseIso when the caller's playhead moment changes", async () => {
    const { result, rerender } = renderHook(
      ({ base }: { base: string }) => useAmbientClock(true, 50, base),
      {
        initialProps: { base: baseIso },
      }
    );
    await passTime(500);
    rerender({ base: "2025-06-15T12:00:00.000Z" });
    expect(result.current).toBe("2025-06-15T12:00:00.000Z");
  });
});
