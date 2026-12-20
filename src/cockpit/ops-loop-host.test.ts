/**
 * The cockpit daemon's host for the minsky-ops loops (mt#5490).
 *
 * Tests drive the host through its injected clock, scheduler and state store;
 * none touches the filesystem. One test, named for it, runs the real interval
 * sweeper on real timers, because the behavior under test is that sweeper's
 * abort reaching the host.
 */
import { describe, expect, test } from "bun:test";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import {
  createOpsLoopHost,
  DUE_CHECK_INTERVAL_MS,
  getHostedOpsLoopHealth,
  isLoopDue,
  isSupervisedCockpitInstance,
  LOCAL_DEFAULT_ENABLED_PREFIXES,
  parsePersistedState,
  resolveLoopSettings,
  startOpsLoopHost,
  type HostedLoopDefinition,
  type OpsLoopHostOptions,
  type PersistedState,
} from "./ops-loop-host";
import { createIntervalSweeper, type IntervalSweeperOptions } from "./sweepers";

const FIFTEEN_MINUTES_MS = 900_000;
const ONE_DAY_MS = 86_400_000;
const START_MS = Date.parse("2026-12-19T12:00:00.000Z");
const LIFECYCLE = "package-lifecycle";
const ADOPTION = "adoption-sweeper";
const REMAINDER = "remainder-expiry";
const LIFECYCLE_PREFIX = "PACKAGE_LIFECYCLE";

/** A stand-in container: the host hands it to the tick and never reads it. */
const container = {} as AppContainerInterface;

interface Harness {
  options: OpsLoopHostOptions;
  scheduled: IntervalSweeperOptions[];
  stopped: string[];
  ticks: string[];
  clock: { nowMs: number };
  /** What the host last saved; pass it to a second harness to model a restart. */
  saved: { state: PersistedState };
}

function harness(
  overrides: {
    env?: Record<string, string | undefined>;
    failing?: string[];
    saved?: { state: PersistedState };
    /** How far the clock moves while a tick runs. */
    tickDurationMs?: number;
    /** Loops whose tick never settles. */
    hanging?: string[];
  } = {}
): Harness {
  const ticks: string[] = [];
  const scheduled: IntervalSweeperOptions[] = [];
  const stopped: string[] = [];
  const clock = { nowMs: START_MS };
  const failing = overrides.failing ?? [];
  const define = (
    name: string,
    envPrefix: string,
    defaultIntervalMs: number
  ): HostedLoopDefinition => ({
    name,
    envPrefix,
    defaultIntervalMs,
    tick: async () => {
      ticks.push(name);
      clock.nowMs += overrides.tickDurationMs ?? 0;
      if (overrides.hanging?.includes(name)) await new Promise<void>(() => {});
      if (failing.includes(name)) throw new Error(`${name} failed`);
    },
  });
  const saved = overrides.saved ?? { state: {} };
  return {
    ticks,
    scheduled,
    stopped,
    clock,
    saved,
    options: {
      definitions: [
        define(ADOPTION, "ADOPTION_SWEEPER", ONE_DAY_MS),
        define(REMAINDER, "REMAINDER_EXPIRY", ONE_DAY_MS),
        define(LIFECYCLE, LIFECYCLE_PREFIX, FIFTEEN_MINUTES_MS),
      ],
      buildContainer: async () => container,
      schedule: (sweep) => {
        scheduled.push(sweep);
        return () => stopped.push(sweep.name);
      },
      env: overrides.env ?? {},
      stateStore: {
        load: () => structuredClone(saved.state),
        save: (state) => {
          saved.state = structuredClone(state);
        },
      },
      now: () => clock.nowMs,
    },
  };
}

describe("resolveLoopSettings", () => {
  const lifecycle = { envPrefix: LIFECYCLE_PREFIX, defaultIntervalMs: FIFTEEN_MINUTES_MS };
  const remainder = { envPrefix: "REMAINDER_EXPIRY", defaultIntervalMs: ONE_DAY_MS };

  test("with no variable set, only the locally declared loops are on", () => {
    expect(LOCAL_DEFAULT_ENABLED_PREFIXES).toEqual(["ADOPTION_SWEEPER", LIFECYCLE_PREFIX]);
    expect(resolveLoopSettings(lifecycle, {})).toEqual({
      enabled: true,
      intervalMs: FIFTEEN_MINUTES_MS,
    });
    expect(resolveLoopSettings(remainder, {}).enabled).toBe(false);
  });

  test("an explicit variable wins in both directions", () => {
    expect(resolveLoopSettings(lifecycle, { PACKAGE_LIFECYCLE_ENABLED: "false" }).enabled).toBe(
      false
    );
    expect(resolveLoopSettings(remainder, { REMAINDER_EXPIRY_ENABLED: "true" }).enabled).toBe(true);
  });

  test("the interval variable overrides the default, and a malformed one throws", () => {
    expect(
      resolveLoopSettings(lifecycle, { PACKAGE_LIFECYCLE_INTERVAL_MS: "60000" }).intervalMs
    ).toBe(60_000);
    expect(() => resolveLoopSettings(lifecycle, { PACKAGE_LIFECYCLE_INTERVAL_MS: "soon" })).toThrow(
      "PACKAGE_LIFECYCLE_INTERVAL_MS must be a positive integer"
    );
  });
});

describe("isLoopDue", () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const never = { lastStartedAt: null, lastRunAt: null, lastErrorAt: null };

  test("a loop that has never been attempted is due", () => {
    expect(isLoopDue(never, ONE_DAY_MS, START_MS)).toBe(true);
  });

  test("due exactly when the interval has passed since the last start", () => {
    const state = { ...never, lastStartedAt: at(START_MS), lastRunAt: at(START_MS + 5_000) };
    expect(isLoopDue(state, ONE_DAY_MS, START_MS + ONE_DAY_MS - 1)).toBe(false);
    expect(isLoopDue(state, ONE_DAY_MS, START_MS + ONE_DAY_MS)).toBe(true);
  });

  test("with a lead, due on the last check that still falls inside the interval", () => {
    const state = { ...never, lastStartedAt: at(START_MS) };
    const due = (offsetMs: number) =>
      isLoopDue(state, FIFTEEN_MINUTES_MS, START_MS + offsetMs, DUE_CHECK_INTERVAL_MS);
    // The check after this one lands exactly on the due time, so this one waits.
    expect(due(FIFTEEN_MINUTES_MS - DUE_CHECK_INTERVAL_MS)).toBe(false);
    // The check after this one would land past the due time, so this one runs.
    expect(due(FIFTEEN_MINUTES_MS - DUE_CHECK_INTERVAL_MS + 1)).toBe(true);
  });

  test("a record without a start time falls back to when the last attempt ended", () => {
    const state = { ...never, lastRunAt: at(START_MS), lastErrorAt: at(START_MS + ONE_DAY_MS) };
    expect(isLoopDue(state, ONE_DAY_MS, START_MS + ONE_DAY_MS + 1)).toBe(false);
    expect(isLoopDue(state, ONE_DAY_MS, START_MS + 2 * ONE_DAY_MS)).toBe(true);
  });

  test("an unreadable timestamp counts as never", () => {
    expect(isLoopDue({ ...never, lastStartedAt: "not a date" }, ONE_DAY_MS, START_MS)).toBe(true);
  });
});

describe("isSupervisedCockpitInstance", () => {
  test("only the instance on the configured port hosts the loops", () => {
    expect(isSupervisedCockpitInstance(3737, 3737)).toBe(true);
    expect(isSupervisedCockpitInstance(4317, 3737)).toBe(false);
  });
});

describe("parsePersistedState", () => {
  test("keeps well-formed entries and drops the rest", () => {
    const raw = JSON.stringify({
      [ADOPTION]: { lastRunAt: "2026-12-19T12:00:00.000Z", lastErrorAt: 7 },
      broken: "yesterday",
    });
    expect(parsePersistedState(raw)).toEqual({
      [ADOPTION]: {
        lastStartedAt: null,
        lastRunAt: "2026-12-19T12:00:00.000Z",
        lastErrorAt: null,
      },
    });
    expect(parsePersistedState("[]")).toEqual({});
  });

  test("throws on text that is not JSON, which the file store reports as no history", () => {
    expect(() => parsePersistedState("{ not json")).toThrow();
  });
});

describe("createOpsLoopHost", () => {
  test("schedules the enabled loops at the due-check cadence and lists every loop", () => {
    const h = harness();
    const host = createOpsLoopHost(h.options);

    expect(h.scheduled.map((sweep) => sweep.name)).toEqual([`ops ${ADOPTION}`, `ops ${LIFECYCLE}`]);
    expect(h.scheduled.map((sweep) => sweep.intervalMs)).toEqual([
      DUE_CHECK_INTERVAL_MS,
      DUE_CHECK_INTERVAL_MS,
    ]);
    expect(host.health()).toEqual([
      {
        name: ADOPTION,
        enabled: true,
        scheduled: true,
        isRunning: false,
        intervalMs: ONE_DAY_MS,
        lastStartedAt: null,
        lastRunAt: null,
        lastErrorAt: null,
        errorCount: 0,
      },
      {
        name: REMAINDER,
        enabled: false,
        scheduled: false,
        isRunning: false,
        intervalMs: ONE_DAY_MS,
        lastStartedAt: null,
        lastRunAt: null,
        lastErrorAt: null,
        errorCount: 0,
      },
      {
        name: LIFECYCLE,
        enabled: true,
        scheduled: true,
        isRunning: false,
        intervalMs: FIFTEEN_MINUTES_MS,
        lastStartedAt: null,
        lastRunAt: null,
        lastErrorAt: null,
        errorCount: 0,
      },
    ]);
  });

  test("the scheduled callback ticks a never-run loop, then waits out the interval", async () => {
    const h = harness();
    const host = createOpsLoopHost(h.options);
    const lifecycleSweep = h.scheduled[1];
    if (!lifecycleSweep) throw new Error("package-lifecycle was not scheduled");
    const signal = new AbortController().signal;

    expect(await lifecycleSweep.tick(signal)).toEqual({ ok: true });
    expect(h.ticks).toEqual([LIFECYCLE]);
    expect(host.health()[2]?.lastRunAt).toBe(new Date(START_MS).toISOString());

    h.clock.nowMs = START_MS + FIFTEEN_MINUTES_MS - DUE_CHECK_INTERVAL_MS;
    expect(await lifecycleSweep.tick(signal)).toEqual({ ok: true });
    expect(h.ticks).toEqual([LIFECYCLE]);

    h.clock.nowMs = START_MS + FIFTEEN_MINUTES_MS;
    await lifecycleSweep.tick(signal);
    expect(h.ticks).toEqual([LIFECYCLE, LIFECYCLE]);
  });

  test("a loop that ran before a restart does not run again until it is due", async () => {
    const first = harness();
    await createOpsLoopHost(first.options).attempt(ADOPTION);
    expect(first.ticks).toEqual([ADOPTION]);

    // A new process an hour later: same saved state, fresh host.
    const second = harness({ saved: first.saved });
    second.clock.nowMs = START_MS + 3_600_000;
    const restarted = createOpsLoopHost(second.options);
    expect(restarted.health()[0]?.lastRunAt).toBe(new Date(START_MS).toISOString());
    await restarted.attempt(ADOPTION);
    expect(second.ticks).toEqual([]);

    second.clock.nowMs = START_MS + ONE_DAY_MS;
    await restarted.attempt(ADOPTION);
    expect(second.ticks).toEqual([ADOPTION]);
  });

  test("a failing tick is reported, counted, recorded, and not retried before the interval", async () => {
    const h = harness({ failing: [LIFECYCLE] });
    const host = createOpsLoopHost(h.options);

    expect(await host.attempt(LIFECYCLE)).toEqual({ ok: false });
    const health = host.health()[2];
    expect(health?.errorCount).toBe(1);
    expect(health?.lastErrorAt).toBe(new Date(START_MS).toISOString());
    expect(health?.lastRunAt).toBeNull();
    expect(health?.isRunning).toBe(false);

    h.clock.nowMs = START_MS + DUE_CHECK_INTERVAL_MS;
    await host.attempt(LIFECYCLE);
    expect(h.ticks).toEqual([LIFECYCLE]);

    expect(h.saved.state[LIFECYCLE]).toEqual({
      lastStartedAt: new Date(START_MS).toISOString(),
      lastRunAt: null,
      lastErrorAt: new Date(START_MS).toISOString(),
    });
  });

  test("ticks that take time still start once per interval on a one-minute check grid", async () => {
    const tickDurationMs = 40_000;
    const h = harness({ tickDurationMs });
    const host = createOpsLoopHost(h.options);
    const starts: number[] = [];
    // Two hours of scheduler checks, one a minute, each from when the last returned.
    for (let check = 0; check < 120; check++) {
      const before = h.ticks.length;
      const checkedAtMs = h.clock.nowMs;
      await host.attempt(LIFECYCLE);
      if (h.ticks.length > before) starts.push(checkedAtMs);
      h.clock.nowMs = checkedAtMs + DUE_CHECK_INTERVAL_MS;
    }
    const gaps = starts.slice(1).map((startMs, index) => startMs - (starts[index] ?? 0));
    expect(gaps.length).toBeGreaterThanOrEqual(7);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(FIFTEEN_MINUTES_MS);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(FIFTEEN_MINUTES_MS - DUE_CHECK_INTERVAL_MS);
  });

  test("an aborted tick is a failed attempt and the loop runs again when next due", async () => {
    const h = harness({ hanging: [LIFECYCLE] });
    const host = createOpsLoopHost(h.options);
    const abort = new AbortController();

    const pending = host.attempt(LIFECYCLE, abort.signal);
    await Promise.resolve();
    expect(host.health()[2]?.isRunning).toBe(true);
    // A check while the tick is in flight does not start a second one.
    expect(await host.attempt(LIFECYCLE)).toEqual({ ok: true });
    expect(h.ticks).toEqual([LIFECYCLE]);

    h.clock.nowMs = START_MS + FIFTEEN_MINUTES_MS;
    abort.abort();
    expect(await pending).toEqual({ ok: false });
    const health = host.health()[2];
    expect(health?.isRunning).toBe(false);
    expect(health?.errorCount).toBe(1);
    expect(health?.lastErrorAt).toBe(new Date(START_MS + FIFTEEN_MINUTES_MS).toISOString());

    // One interval after the abandoned attempt STARTED, the loop is attempted again.
    void host.attempt(LIFECYCLE, new AbortController().signal);
    await Promise.resolve();
    expect(h.ticks).toEqual([LIFECYCLE, LIFECYCLE]);
  });

  test("real interval sweeper: a tick that never settles is released and the loop ticks again", async () => {
    let calls = 0;
    const saved: { state: PersistedState } = { state: {} };
    const host = createOpsLoopHost({
      definitions: [
        {
          name: LIFECYCLE,
          envPrefix: LIFECYCLE_PREFIX,
          defaultIntervalMs: 40,
          tick: async () => {
            calls++;
            if (calls === 1) await new Promise<void>(() => {});
          },
        },
      ],
      buildContainer: async () => container,
      schedule: createIntervalSweeper,
      env: {},
      stateStore: {
        load: () => structuredClone(saved.state),
        save: (state) => {
          saved.state = structuredClone(state);
        },
      },
      dueCheckIntervalMs: 10,
      tickTimeoutMs: 30,
    });
    try {
      // Up to five seconds of 10ms waits.
      for (let waits = 0; calls < 2 && waits < 500; waits++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // Let the second tick's bookkeeping finish.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls).toBeGreaterThanOrEqual(2);
      const health = host.health()[0];
      expect(health?.errorCount).toBe(1);
      expect(health?.lastRunAt).not.toBeNull();
      expect(health?.lastErrorAt).not.toBeNull();
    } finally {
      host.stop();
    }
  });

  test("two hosts sharing one state record do not both run a due loop", async () => {
    const first = harness();
    const second = harness({ saved: first.saved });
    const hostA = createOpsLoopHost(first.options);
    const hostB = createOpsLoopHost(second.options);

    await hostA.attempt(LIFECYCLE);
    await hostB.attempt(LIFECYCLE);
    expect([first.ticks, second.ticks]).toEqual([[LIFECYCLE], []]);
    expect(hostB.health()[2]?.lastRunAt).toBe(new Date(START_MS).toISOString());

    // Next interval: whichever host checks first runs it, the other sees that.
    first.clock.nowMs = second.clock.nowMs = START_MS + FIFTEEN_MINUTES_MS;
    await hostB.attempt(LIFECYCLE);
    await hostA.attempt(LIFECYCLE);
    expect([first.ticks, second.ticks]).toEqual([[LIFECYCLE], [LIFECYCLE]]);
  });

  test("a host sees another host's attempt while that attempt is still running", async () => {
    const first = harness({ hanging: [LIFECYCLE] });
    const second = harness({ saved: first.saved });
    const hostA = createOpsLoopHost(first.options);
    const hostB = createOpsLoopHost(second.options);

    void hostA.attempt(LIFECYCLE, new AbortController().signal);
    await Promise.resolve();
    await hostB.attempt(LIFECYCLE);
    expect(second.ticks).toEqual([]);
  });

  test("saving one loop's record keeps what another process wrote for a different loop", async () => {
    const h = harness();
    const host = createOpsLoopHost(h.options);
    const other = { lastStartedAt: "2026-12-19T11:00:00.000Z", lastRunAt: null, lastErrorAt: null };
    h.saved.state[REMAINDER] = other;
    await host.attempt(LIFECYCLE);
    expect(h.saved.state[REMAINDER]).toEqual(other);
  });

  test("a disabled loop never ticks, even when asked directly", async () => {
    const h = harness();
    const host = createOpsLoopHost(h.options);
    expect(await host.attempt(REMAINDER)).toEqual({ ok: true });
    expect(h.ticks).toEqual([]);
  });

  test("stop clears every timer and the health says so", () => {
    const h = harness();
    const host = createOpsLoopHost(h.options);
    host.stop();
    expect(h.stopped).toEqual([`ops ${ADOPTION}`, `ops ${LIFECYCLE}`]);
    expect(host.health().some((loop) => loop.scheduled)).toBe(false);
  });
});

describe("startOpsLoopHost", () => {
  test("publishes the running host's loops, refuses a second host, and clears on stop", () => {
    expect(getHostedOpsLoopHealth()).toBeNull();
    const stop = startOpsLoopHost(harness().options);
    try {
      expect(getHostedOpsLoopHealth()?.map((loop) => loop.name)).toEqual([
        ADOPTION,
        REMAINDER,
        LIFECYCLE,
      ]);
      expect(() => startOpsLoopHost(harness().options)).toThrow("already started");
    } finally {
      stop();
    }
    expect(getHostedOpsLoopHealth()).toBeNull();
  });
});
