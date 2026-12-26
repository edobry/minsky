import { describe, expect, test } from "bun:test";
import { readResetHost, type ResetHostSource } from "./reset-host";

const START = Date.parse("2026-12-25T23:45:00Z");
const PRESSURE = "/usr/sbin/sysctl";
const MEMORY = "/usr/bin/vm_stat";
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                              94511.
Swapins:                               2345692.
Swapouts:                             16734753.
`;

function cpu(user: number, idle: number) {
  return { user, nice: 0, sys: 0, idle, irq: 0 };
}

function source(overrides: Partial<ResetHostSource> = {}): ResetHostSource {
  let now = START;
  return {
    platform: "darwin",
    now: () => now,
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
    loadOne: () => 2.5,
    cpuTimes: () =>
      now === START
        ? [cpu(8_000, 2_000), cpu(9_000, 1_000)]
        : [cpu(8_900, 2_100), cpu(9_700, 1_300)],
    run: (path) => Promise.resolve(path === MEMORY ? VM_STAT : "2\n"),
    ...overrides,
  };
}

describe("readResetHost", () => {
  test("uses interval idle across cores and reads only bounded local counters", async () => {
    const calls: { path: string; args: string[]; timeout: number }[] = [];
    const host = source({
      run: (path, args, timeout) => {
        calls.push({ path, args, timeout });
        return Promise.resolve(path === MEMORY ? VM_STAT : "2\n");
      },
    });

    const result = await readResetHost(host);

    expect(result).toEqual({
      at: START + 1_000,
      cores: 2,
      idle: 20,
      loadOne: 2.5,
      pressure: 2,
      swapouts: 16_734_753,
    });
    expect(calls).toHaveLength(2);
    expect(calls).toContainEqual({
      path: PRESSURE,
      args: ["-n", "kern.memorystatus_vm_pressure_level"],
      timeout: 1_000,
    });
    expect(calls).toContainEqual({ path: MEMORY, args: [], timeout: 1_000 });
  });

  test("fails closed on a broken one-minute load reading", async () => {
    expect(await readResetHost(source({ loadOne: () => Number.NaN }))).toBeNull();
  });

  test("distinguishes zero swapouts from a missing or malformed counter", async () => {
    function withStats(stats: string) {
      return source({ run: (path) => Promise.resolve(path === MEMORY ? stats : "1") });
    }

    expect(await readResetHost(withStats("Swapouts: 0."))).toMatchObject({ swapouts: 0 });
    for (const stats of ["Swapins: 0.", "Swapouts: -1.", "Swapouts: 1.7", VM_STAT + VM_STAT]) {
      expect(await readResetHost(withStats(stats))).toBeNull();
    }
  });

  test("rejects missing, unrecognized or ambiguous pressure", async () => {
    for (const pressure of ["", "0", "3", "2 malformed", "1\n4"]) {
      const host = source({ run: (path) => Promise.resolve(path === MEMORY ? VM_STAT : pressure) });

      expect(await readResetHost(host)).toBeNull();
    }
  });

  test("rejects missing, unchanged, decreasing and mismatched core counters", async () => {
    for (const after of [[], [cpu(2, 2)], [cpu(1, 6)], [cpu(3, 4), cpu(4, 4)]]) {
      let initial = true;
      const host = source({
        cpuTimes: () => {
          if (!initial) return after;
          initial = false;
          return [cpu(2, 2)];
        },
      });

      expect(await readResetHost(host)).toBeNull();
    }
  });

  test("rejects an invalid starting point even when the deltas appear healthy", async () => {
    const invalidCounters = [cpu(-1, 0), cpu(NaN, 0)];
    for (const invalid of invalidCounters) {
      const readings = [[invalid], [cpu(100, 900)]];
      const host = source({ cpuTimes: () => readings.shift() ?? [] });

      expect(await readResetHost(host)).toBeNull();
    }
  });

  test("holds when a read fails or crosses a clock discontinuity", async () => {
    const failed = source({ run: () => Promise.reject(new Error("deadline exceeded")) });

    expect(await readResetHost(failed)).toBeNull();
    for (const start of [NaN, START, START + 1, START - 60_000]) {
      const times = [start, START];
      const host = source({ now: () => times.shift() ?? NaN });

      expect(await readResetHost(host)).toBeNull();
    }
  });

  test("does not probe a different platform", async () => {
    const calls: string[] = [];
    const host = source({
      platform: "linux",
      run: (path) => {
        calls.push(path);
        return Promise.resolve("");
      },
    });

    expect(await readResetHost(host)).toBeNull();
    expect(calls).toEqual([]);
  });
});
