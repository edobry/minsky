/**
 * The cockpit daemon's host for the minsky-ops loops (mt#5490).
 *
 * Every test drives the host through its injected clock, scheduler and state
 * store; none starts a timer or touches the filesystem.
 */
import { describe, expect, test } from "bun:test";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import {
  createOpsLoopHost,
  DUE_CHECK_INTERVAL_MS,
  getHostedOpsLoopHealth,
  isLoopDue,
  LOCAL_DEFAULT_ENABLED_PREFIXES,
  parsePersistedState,
  resolveLoopSettings,
  startOpsLoopHost,
  type HostedLoopDefinition,
  type OpsLoopHostOptions,
  type PersistedState,
} from "./ops-loop-host";
import type { IntervalSweeperOptions } from "./sweepers";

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

  test("a loop that has never finished an attempt is due", () => {
    expect(isLoopDue({ lastRunAt: null, lastErrorAt: null }, ONE_DAY_MS, START_MS)).toBe(true);
  });

  test("due exactly when the interval has passed since the last success", () => {
    const state = { lastRunAt: at(START_MS), lastErrorAt: null };
    expect(isLoopDue(state, ONE_DAY_MS, START_MS + ONE_DAY_MS - 1)).toBe(false);
    expect(isLoopDue(state, ONE_DAY_MS, START_MS + ONE_DAY_MS)).toBe(true);
  });

  test("a failure after the last success restarts the wait", () => {
    const state = { lastRunAt: at(START_MS), lastErrorAt: at(START_MS + ONE_DAY_MS) };
    expect(isLoopDue(state, ONE_DAY_MS, START_MS + ONE_DAY_MS + 1)).toBe(false);
    expect(isLoopDue(state, ONE_DAY_MS, START_MS + 2 * ONE_DAY_MS)).toBe(true);
  });

  test("an unreadable timestamp counts as never", () => {
    expect(isLoopDue({ lastRunAt: "not a date", lastErrorAt: null }, ONE_DAY_MS, START_MS)).toBe(
      true
    );
  });
});

describe("parsePersistedState", () => {
  test("keeps well-formed entries and drops the rest", () => {
    const raw = JSON.stringify({
      [ADOPTION]: { lastRunAt: "2026-12-19T12:00:00.000Z", lastErrorAt: 7 },
      broken: "yesterday",
    });
    expect(parsePersistedState(raw)).toEqual({
      [ADOPTION]: { lastRunAt: "2026-12-19T12:00:00.000Z", lastErrorAt: null },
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

    h.clock.nowMs = START_MS + FIFTEEN_MINUTES_MS - 1;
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
      lastRunAt: null,
      lastErrorAt: new Date(START_MS).toISOString(),
    });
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
