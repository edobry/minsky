/**
 * The host that schedules the minsky-ops loops on a developer machine.
 *
 * Tests drive the host through its injected clock, scheduler and state store;
 * none touches the filesystem. One test, named for it, runs the real interval
 * sweeper on real timers, because the behavior under test is that sweeper's
 * abort reaching the host.
 */
import { describe, expect, test } from "bun:test";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import {
  createFileOpsLoopStateStore,
  createOpsLoopHost,
  STATE_LOCK_STALE_MS,
  type StateFileIo,
  DUE_CHECK_INTERVAL_MS,
  isLoopDue,
  LOCAL_DEFAULT_ENABLED_PREFIXES,
  OPS_TICK_TIMEOUT_MS,
  parsePersistedState,
  resolveLoopSettings,
  withoutInterruptedStart,
  classifyRecordedStart,
  type HostedLoopDefinition,
  type OpsLoopHostOptions,
  type PersistedState,
} from "./loop-host";
import {
  ABANDONED_TICK_HARD_RELEASE_MULTIPLIER,
  createIntervalSweeper,
  type IntervalSweeperOptions,
} from "../../cockpit/sweepers";
import { createVirtualTime } from "../../utils/test-utils/virtual-time";

const FIFTEEN_MINUTES_MS = 900_000;
const ONE_DAY_MS = 86_400_000;
const START_MS = Date.parse("2026-12-19T12:00:00.000Z");
const LIFECYCLE = "package-lifecycle";
const ADOPTION = "adoption-sweeper";
const REMAINDER = "remainder-expiry";
const BY_DEFAULT = "built-in default";
const LIFECYCLE_PREFIX = "PACKAGE_LIFECYCLE";
const OWN_PID = 4242;
const DEAD_PID = 1717;
const RELEASE_AFTER_MS = OPS_TICK_TIMEOUT_MS * ABANDONED_TICK_HARD_RELEASE_MULTIPLIER;

/** A stand-in container: the host hands it to the tick and never reads it. */
const container = {} as AppContainerInterface;

interface Harness {
  options: OpsLoopHostOptions & Required<Pick<OpsLoopHostOptions, "stateStore">>;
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
    pid?: number;
    alivePids?: number[];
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
    executeFlag: `${envPrefix}_EXECUTE`,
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
      pid: overrides.pid ?? OWN_PID,
      isProcessAlive: (pid) => (overrides.alivePids ?? [OWN_PID]).includes(pid),
    },
  };
}

describe("resolveLoopSettings", () => {
  const lifecycle = {
    name: LIFECYCLE,
    envPrefix: LIFECYCLE_PREFIX,
    executeFlag: "PACKAGE_LIFECYCLE_EXECUTE",
    defaultIntervalMs: FIFTEEN_MINUTES_MS,
  };
  const remainder = {
    name: REMAINDER,
    envPrefix: "REMAINDER_EXPIRY",
    executeFlag: "REMAINDER_EXPIRY_EXECUTE",
    defaultIntervalMs: ONE_DAY_MS,
  };

  test("with no variable set, only the locally declared loops are on, in dry-run", () => {
    expect(LOCAL_DEFAULT_ENABLED_PREFIXES).toEqual([
      "ADOPTION_SWEEPER",
      LIFECYCLE_PREFIX,
      "TABLE_WRITES",
      "TRANSCRIPT_CHECK",
    ]);
    expect(resolveLoopSettings(lifecycle, {})).toEqual({
      enabled: true,
      intervalMs: FIFTEEN_MINUTES_MS,
      mode: "dry-run",
      source: "default",
      sourceDetail: BY_DEFAULT,
    });
    expect(resolveLoopSettings(remainder, {}).enabled).toBe(false);
  });

  test("an explicit variable wins in both directions", () => {
    expect(resolveLoopSettings(lifecycle, { PACKAGE_LIFECYCLE_ENABLED: "false" }).enabled).toBe(
      false
    );
    expect(resolveLoopSettings(remainder, { REMAINDER_EXPIRY_ENABLED: "true" }).enabled).toBe(true);
  });

  test("a loop is live only when its own execute flag is exactly true or 1", () => {
    const mode = (env: Record<string, string>) => resolveLoopSettings(lifecycle, env).mode;
    expect(mode({ PACKAGE_LIFECYCLE_EXECUTE: "true" })).toBe("live");
    expect(mode({ PACKAGE_LIFECYCLE_EXECUTE: "1" })).toBe("live");
    for (const ignored of ["TRUE", "yes", "0", "false", ""]) {
      expect(mode({ PACKAGE_LIFECYCLE_EXECUTE: ignored })).toBe("dry-run");
    }
    expect(mode({ REMAINDER_EXPIRY_EXECUTE: "true" })).toBe("dry-run");
  });

  test("a loop with no execute flag writes whenever it runs", () => {
    const writer = { name: "writer", envPrefix: "WRITER", defaultIntervalMs: ONE_DAY_MS };
    expect(resolveLoopSettings(writer, { WRITER_ENABLED: "true" }).mode).toBe("live");
    expect(resolveLoopSettings(writer, {}).mode).toBe("off");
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

describe("classifyRecordedStart", () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const probe = (nowMs: number, alive: number[] = []) => ({
    nowMs,
    releaseAfterMs: RELEASE_AFTER_MS,
    isProcessAlive: (pid: number) => alive.includes(pid),
  });
  const started = {
    lastStartedAt: at(START_MS),
    startedByPid: OWN_PID,
    lastRunAt: null,
    lastErrorAt: null,
  };

  test("names each case", () => {
    const empty = { lastStartedAt: null, lastRunAt: null, lastErrorAt: null };
    expect(classifyRecordedStart(empty, probe(START_MS))).toBe("none");
    expect(classifyRecordedStart({ ...started, lastRunAt: at(START_MS) }, probe(START_MS))).toBe(
      "finished"
    );
    expect(classifyRecordedStart(started, probe(START_MS + ONE_DAY_MS / 100, [OWN_PID]))).toBe(
      "running"
    );
    expect(classifyRecordedStart(started, probe(START_MS + 7_000))).toBe("interrupted");
    expect(classifyRecordedStart(started, probe(START_MS + RELEASE_AFTER_MS + 1, [OWN_PID]))).toBe(
      "interrupted"
    );
  });
});

describe("withoutInterruptedStart", () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const probe = (nowMs: number, alive: number[] = []) => ({
    nowMs,
    releaseAfterMs: RELEASE_AFTER_MS,
    isProcessAlive: (pid: number) => alive.includes(pid),
  });
  const unfinished = {
    lastStartedAt: at(START_MS),
    startedByPid: DEAD_PID,
    lastRunAt: null,
    lastErrorAt: null,
  };

  test("drops an unfinished start whose process is gone", () => {
    expect(withoutInterruptedStart(unfinished, probe(START_MS + 7_000))).toEqual({
      ...unfinished,
      lastStartedAt: null,
      startedByPid: null,
    });
  });

  test("keeps an unfinished start while its process is alive, up to the release ceiling", () => {
    expect(
      withoutInterruptedStart(unfinished, probe(START_MS + RELEASE_AFTER_MS, [DEAD_PID]))
    ).toBe(unfinished);
    expect(
      withoutInterruptedStart(unfinished, probe(START_MS + RELEASE_AFTER_MS + 1, [DEAD_PID]))
        .lastStartedAt
    ).toBeNull();
  });

  test("drops an unfinished start that names no process", () => {
    const legacy = { lastStartedAt: at(START_MS), lastRunAt: null, lastErrorAt: null };
    expect(
      withoutInterruptedStart(legacy, probe(START_MS + 1, [DEAD_PID])).lastStartedAt
    ).toBeNull();
  });

  test("keeps a start that has a finish at or after it, whoever recorded it", () => {
    const ran = { ...unfinished, lastRunAt: at(START_MS) };
    const failed = { ...unfinished, lastErrorAt: at(START_MS + 5_000) };
    expect(withoutInterruptedStart(ran, probe(START_MS + 1))).toBe(ran);
    expect(withoutInterruptedStart(failed, probe(START_MS + 6_000))).toBe(failed);
  });

  test("an earlier finish does not make a later start finished", () => {
    const state = { ...unfinished, lastRunAt: at(START_MS - ONE_DAY_MS) };
    expect(withoutInterruptedStart(state, probe(START_MS + 1)).lastStartedAt).toBeNull();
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
        startedByPid: null,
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
  test("each loop's mode follows its own execute flag in the host's environment", () => {
    const h = harness({ env: { PACKAGE_LIFECYCLE_EXECUTE: "true" } });
    const host = createOpsLoopHost(h.options);

    expect(host.health().map((loop) => [loop.name, loop.mode])).toEqual([
      [ADOPTION, "dry-run"],
      [REMAINDER, "off"],
      [LIFECYCLE, "live"],
    ]);
  });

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
        mode: "dry-run",
        source: "default",
        sourceDetail: BY_DEFAULT,
        scheduled: true,
        isRunning: false,
        intervalMs: ONE_DAY_MS,
        lastStartedAt: null,
        lastRunAt: null,
        lastErrorAt: null,
        errorCount: 0,
        dueAt: new Date(START_MS).toISOString(),
      },
      {
        name: REMAINDER,
        enabled: false,
        mode: "off",
        source: "default",
        sourceDetail: BY_DEFAULT,
        scheduled: false,
        isRunning: false,
        intervalMs: ONE_DAY_MS,
        lastStartedAt: null,
        lastRunAt: null,
        lastErrorAt: null,
        errorCount: 0,
        dueAt: null,
      },
      {
        name: LIFECYCLE,
        enabled: true,
        mode: "dry-run",
        source: "default",
        sourceDetail: BY_DEFAULT,
        scheduled: true,
        isRunning: false,
        intervalMs: FIFTEEN_MINUTES_MS,
        lastStartedAt: null,
        lastRunAt: null,
        lastErrorAt: null,
        errorCount: 0,
        dueAt: new Date(START_MS).toISOString(),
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
      startedByPid: OWN_PID,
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

  test("an aborted tick is counted at once and holds the loop until its work settles", async () => {
    let release: () => void = () => {};
    const h = harness();
    const lifecycle = h.options.definitions[2];
    if (!lifecycle) throw new Error("package-lifecycle is not defined");
    const starts: number[] = [];
    const definitions = [
      {
        ...lifecycle,
        tick: async () => {
          starts.push(h.clock.nowMs);
          if (starts.length === 1) await new Promise<void>((resolve) => (release = resolve));
        },
      },
    ];
    const host = createOpsLoopHost({ ...h.options, definitions });
    const abort = new AbortController();
    let settled = false;
    const pending = host.attempt(LIFECYCLE, abort.signal).then((result) => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(starts).toEqual([START_MS]);

    h.clock.nowMs = START_MS + FIFTEEN_MINUTES_MS;
    abort.abort();
    await Promise.resolve();
    const abandoned = host.health()[0];
    expect(abandoned?.errorCount).toBe(1);
    expect(abandoned?.lastErrorAt).toBe(new Date(START_MS + FIFTEEN_MINUTES_MS).toISOString());
    // The work is still live: the loop stays held and the framework's promise stays pending.
    expect(abandoned?.isRunning).toBe(true);
    expect(settled).toBe(false);

    // The loop is due again by its start time, yet nothing runs beside the abandoned work.
    h.clock.nowMs = START_MS + 2 * FIFTEEN_MINUTES_MS;
    expect(await host.attempt(LIFECYCLE)).toEqual({ ok: true });
    expect(starts).toHaveLength(1);

    release();
    expect(await pending).toEqual({ ok: false });
    const after = host.health()[0];
    expect(after?.isRunning).toBe(false);
    expect(after?.errorCount).toBe(1);
    expect(after?.lastRunAt).toBeNull();

    await host.attempt(LIFECYCLE);
    expect(starts).toHaveLength(2);
  });

  test("an abandoned tick that never settles is released at the framework's ceiling", async () => {
    const h = harness({ hanging: [LIFECYCLE] });
    const host = createOpsLoopHost(h.options);
    const abort = new AbortController();
    void host.attempt(LIFECYCLE, abort.signal);
    await Promise.resolve();
    await Promise.resolve();
    h.clock.nowMs = START_MS + OPS_TICK_TIMEOUT_MS;
    abort.abort();

    const ceilingMs = OPS_TICK_TIMEOUT_MS * ABANDONED_TICK_HARD_RELEASE_MULTIPLIER;
    h.clock.nowMs = START_MS + ceilingMs;
    expect(await host.attempt(LIFECYCLE)).toEqual({ ok: true });
    expect(h.ticks).toEqual([LIFECYCLE]);

    h.clock.nowMs = START_MS + ceilingMs + 1;
    void host.attempt(LIFECYCLE, new AbortController().signal);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.ticks).toEqual([LIFECYCLE, LIFECYCLE]);
    expect(host.health()[2]?.errorCount).toBe(1);
  });

  test("a tick still in flight and not abandoned is never released, however long it runs", async () => {
    const h = harness({ hanging: [LIFECYCLE] });
    const host = createOpsLoopHost(h.options);
    void host.attempt(LIFECYCLE, new AbortController().signal);
    await Promise.resolve();
    await Promise.resolve();
    h.clock.nowMs = START_MS + 10 * OPS_TICK_TIMEOUT_MS;
    expect(await host.attempt(LIFECYCLE)).toEqual({ ok: true });
    expect(h.ticks).toEqual([LIFECYCLE]);
  });

  test("real interval sweeper: a never-settling tick holds the loop to the ceiling, then it ticks again", async () => {
    const tickTimeoutMs = 30;
    const ceilingMs = tickTimeoutMs * ABANDONED_TICK_HARD_RELEASE_MULTIPLIER;
    // The sweeper and the host are real and read the same clock, which the test moves.
    const time = createVirtualTime();
    const now = () => START_MS + time.nowMs();
    const sweeperTime = { timers: time.timers, guardNowMs: now, watchdogNowMs: now };
    const callTimesMs: number[] = [];
    const saved: { state: PersistedState } = { state: {} };
    const host = createOpsLoopHost({
      definitions: [
        {
          name: LIFECYCLE,
          envPrefix: LIFECYCLE_PREFIX,
          defaultIntervalMs: 40,
          tick: async () => {
            // The host starts the ceiling when it claims the tick. Container
            // setup can take different amounts of time before each callback.
            const startedAt = saved.state[LIFECYCLE]?.lastStartedAt;
            if (!startedAt) throw new Error("Expected a recorded tick start");
            callTimesMs.push(Date.parse(startedAt));
            if (callTimesMs.length === 1) await new Promise<void>(() => {});
          },
        },
      ],
      buildContainer: async () => container,
      schedule: (options) => createIntervalSweeper({ ...options, ...sweeperTime }),
      now,
      env: {},
      stateStore: {
        load: () => structuredClone(saved.state),
        save: (state) => {
          saved.state = structuredClone(state);
        },
      },
      dueCheckIntervalMs: 10,
      tickTimeoutMs,
    });
    try {
      // The loop is due again 40ms after the first start; it is held for the
      // whole ceiling instead, because the first tick's work never settles.
      await time.advanceBy(ceilingMs);
      expect(callTimesMs).toEqual([START_MS]);
      // The next 10ms check is the first one past the ceiling.
      await time.advanceBy(10);
      expect(callTimesMs).toEqual([START_MS, START_MS + ceilingMs + 10]);
      const health = host.health()[0];
      expect(health?.errorCount).toBe(1);
      expect(health?.lastRunAt).not.toBeNull();
      expect(health?.lastErrorAt).not.toBeNull();
    } finally {
      host.stop();
    }
  });

  test("a loop interrupted by a restart runs on the new process's first check", async () => {
    // The first daemon starts the tick and is killed before it finishes.
    const first = harness({ hanging: [ADOPTION], pid: DEAD_PID, alivePids: [DEAD_PID] });
    void createOpsLoopHost(first.options).attempt(ADOPTION, new AbortController().signal);
    await Promise.resolve();
    await Promise.resolve();
    expect(first.saved.state[ADOPTION]).toEqual({
      lastStartedAt: new Date(START_MS).toISOString(),
      startedByPid: DEAD_PID,
      lastRunAt: null,
      lastErrorAt: null,
    });

    // Seven seconds later a new daemon boots; the old process is gone.
    const second = harness({ saved: first.saved });
    second.clock.nowMs = START_MS + 7_000;
    const restarted = createOpsLoopHost(second.options);
    expect(await restarted.attempt(ADOPTION)).toEqual({ ok: true });
    expect(second.ticks).toEqual([ADOPTION]);
    expect(restarted.health()[0]?.lastRunAt).toBe(new Date(START_MS + 7_000).toISOString());
  });

  test("an interrupted start after an earlier run falls back to that run for the due time", async () => {
    const saved = {
      state: {
        [ADOPTION]: {
          lastStartedAt: new Date(START_MS).toISOString(),
          startedByPid: DEAD_PID,
          lastRunAt: new Date(START_MS - 3_600_000).toISOString(),
          lastErrorAt: null,
        },
      },
    };
    const h = harness({ saved });
    h.clock.nowMs = START_MS + 7_000;
    const host = createOpsLoopHost(h.options);
    await host.attempt(ADOPTION);
    // The last finished run was an hour ago, so the daily loop is not due yet.
    expect(h.ticks).toEqual([]);
    h.clock.nowMs = START_MS - 3_600_000 + ONE_DAY_MS;
    await host.attempt(ADOPTION);
    expect(h.ticks).toEqual([ADOPTION]);
  });

  describe("the due time in the health", () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const dueAtOf = (host: ReturnType<typeof createOpsLoopHost>, name: string) =>
      host.health().find((entry) => entry.name === name)?.dueAt;

    test("a loop never attempted is due from when the host started, and a disabled loop has none", () => {
      const h = harness();
      const host = createOpsLoopHost(h.options);
      h.clock.nowMs = START_MS + 3_600_000;
      expect(dueAtOf(host, LIFECYCLE)).toBe(iso(START_MS));
      expect(dueAtOf(host, REMAINDER)).toBeNull();
    });

    test("after a run, it is one interval after that run's start", async () => {
      const h = harness({ tickDurationMs: 4_000 });
      const host = createOpsLoopHost(h.options);
      await host.attempt(LIFECYCLE);
      expect(dueAtOf(host, LIFECYCLE)).toBe(iso(START_MS + FIFTEEN_MINUTES_MS));
    });

    test("there is none while a tick is unsettled", async () => {
      const h = harness({ hanging: [LIFECYCLE] });
      const host = createOpsLoopHost(h.options);
      void host.attempt(LIFECYCLE, new AbortController().signal);
      await Promise.resolve();
      await Promise.resolve();
      expect(host.health().find((entry) => entry.name === LIFECYCLE)?.isRunning).toBe(true);
      expect(dueAtOf(host, LIFECYCLE)).toBeNull();
    });

    test("there is none while another live process is mid-tick", () => {
      const saved = {
        state: {
          [ADOPTION]: {
            lastStartedAt: iso(START_MS - 60_000),
            startedByPid: DEAD_PID,
            lastRunAt: null,
            lastErrorAt: null,
          },
        },
      };
      const h = harness({ saved, alivePids: [OWN_PID, DEAD_PID] });
      expect(dueAtOf(createOpsLoopHost(h.options), ADOPTION)).toBeNull();
    });

    test("a start left by a process that died mid-tick is not counted: the loop is due at once", () => {
      // The earlier daemon started the daily tick a minute ago and was killed.
      const saved = {
        state: {
          [ADOPTION]: {
            lastStartedAt: iso(START_MS - 60_000),
            startedByPid: DEAD_PID,
            lastRunAt: null,
            lastErrorAt: null,
          },
        },
      };
      const h = harness({ saved });
      const host = createOpsLoopHost(h.options);
      // Not "one day after the interrupted start", which would hide a loop
      // that never starts again for a whole interval.
      expect(host.health().find((entry) => entry.name === ADOPTION)?.lastStartedAt).toBe(
        iso(START_MS - 60_000)
      );
      expect(dueAtOf(host, ADOPTION)).toBe(iso(START_MS));
    });

    test("an interrupted start after an earlier run is due one interval after that run", () => {
      const saved = {
        state: {
          [ADOPTION]: {
            lastStartedAt: iso(START_MS - 60_000),
            startedByPid: DEAD_PID,
            lastRunAt: iso(START_MS - 3_600_000),
            lastErrorAt: null,
          },
        },
      };
      const h = harness({ saved });
      expect(dueAtOf(createOpsLoopHost(h.options), ADOPTION)).toBe(
        iso(START_MS - 3_600_000 + ONE_DAY_MS)
      );
    });

    test("it is the time the scheduler starts the loop by", async () => {
      const h = harness();
      const host = createOpsLoopHost(h.options);
      await host.attempt(LIFECYCLE);
      const dueMs = Date.parse(dueAtOf(host, LIFECYCLE) ?? "");
      h.clock.nowMs = dueMs - DUE_CHECK_INTERVAL_MS - 1;
      await host.attempt(LIFECYCLE);
      expect(h.ticks).toEqual([LIFECYCLE]);
      h.clock.nowMs = dueMs;
      await host.attempt(LIFECYCLE);
      expect(h.ticks).toEqual([LIFECYCLE, LIFECYCLE]);
    });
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

  test("a second host leaves a live tick alone past the interval, up to the release ceiling", async () => {
    const first = harness({ hanging: [LIFECYCLE], pid: OWN_PID });
    const second = harness({ saved: first.saved, pid: DEAD_PID, alivePids: [OWN_PID] });
    const hostA = createOpsLoopHost(first.options);
    const hostB = createOpsLoopHost(second.options);
    void hostA.attempt(LIFECYCLE, new AbortController().signal);
    await Promise.resolve();
    await Promise.resolve();

    // Two intervals on, the tick is still running in a live process.
    second.clock.nowMs = START_MS + 2 * FIFTEEN_MINUTES_MS;
    expect(await hostB.attempt(LIFECYCLE)).toEqual({ ok: true });
    second.clock.nowMs = START_MS + RELEASE_AFTER_MS;
    expect(await hostB.attempt(LIFECYCLE)).toEqual({ ok: true });
    expect(second.ticks).toEqual([]);

    // Past the ceiling the first host has given up on it too.
    second.clock.nowMs = START_MS + RELEASE_AFTER_MS + 1;
    await hostB.attempt(LIFECYCLE);
    expect(second.ticks).toEqual([LIFECYCLE]);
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

  test("stop blocks captured callbacks and direct attempts", async () => {
    const h = harness();
    const host = createOpsLoopHost(h.options);
    const sweep = h.scheduled[1];
    if (!sweep) throw new Error("missing scheduled loop");
    host.stop();
    await sweep.tick(new AbortController().signal);
    await host.attempt(ADOPTION);
    expect(h.ticks).toEqual([]);
  });

  test("stop tries all cancellations and refuses new ticks after a cancellation failure", async () => {
    const h = harness();
    const host = createOpsLoopHost({
      ...h.options,
      schedule: (sweep) => () => {
        h.stopped.push(sweep.name);
        if (h.stopped.length === 1) throw new Error("cancel failed");
      },
    });
    expect(() => host.stop()).toThrow();
    expect(h.stopped).toEqual([`ops ${ADOPTION}`, `ops ${LIFECYCLE}`]);
    await host.attempt(ADOPTION);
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

/** A disk that lives in memory, with the create-only-if-absent rule the lock rests on. */
function memoryDisk(clock: { nowMs: number }): StateFileIo & {
  files: Map<string, { text: string; modifiedAtMs: number }>;
} {
  const files = new Map<string, { text: string; modifiedAtMs: number }>();
  const missing = (path: string): Error =>
    Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  return {
    files,
    makeDirectory: () => {},
    read: (path) => {
      const file = files.get(path);
      if (!file) throw missing(path);
      return file.text;
    },
    write: (path, text) => void files.set(path, { text, modifiedAtMs: clock.nowMs }),
    createExclusive: (path, text) => {
      if (files.has(path)) throw Object.assign(new Error(`EEXIST: ${path}`), { code: "EEXIST" });
      files.set(path, { text, modifiedAtMs: clock.nowMs });
    },
    rename: (from, to) => {
      const file = files.get(from);
      if (!file) throw missing(from);
      files.delete(from);
      files.set(to, file);
    },
    modifiedAtMs: (path) => {
      const file = files.get(path);
      if (!file) throw missing(path);
      return file.modifiedAtMs;
    },
    remove: (path) => {
      if (!files.delete(path)) throw missing(path);
    },
    nowMs: () => clock.nowMs,
  };
}

describe("the state lock", () => {
  const STATE_PATH = "/state/ops-loops.json";
  const LOCK_PATH = `${STATE_PATH}.lock`;

  test("only one holder at a time, and a release frees it", () => {
    const clock = { nowMs: START_MS };
    const disk = memoryDisk(clock);
    const first = createFileOpsLoopStateStore(STATE_PATH, disk);
    const second = createFileOpsLoopStateStore(STATE_PATH, disk);

    expect(first.tryLockState?.()).toBe(true);
    expect(second.tryLockState?.()).toBe(false);
    // Releasing a lock one does not hold leaves the holder's in place.
    second.unlockState?.();
    expect(disk.files.has(LOCK_PATH)).toBe(true);

    first.unlockState?.();
    expect(disk.files.has(LOCK_PATH)).toBe(false);
    expect(second.tryLockState?.()).toBe(true);
  });

  test("a lock left by a dead process is removed, and taken on the next try", () => {
    const clock = { nowMs: START_MS };
    const disk = memoryDisk(clock);
    disk.createExclusive(LOCK_PATH, "999\n");
    const store = createFileOpsLoopStateStore(STATE_PATH, disk);

    clock.nowMs += STATE_LOCK_STALE_MS;
    expect(store.tryLockState?.()).toBe(false);
    expect(disk.files.has(LOCK_PATH)).toBe(true);

    clock.nowMs += 1;
    expect(store.tryLockState?.()).toBe(false);
    expect(disk.files.has(LOCK_PATH)).toBe(false);
    expect(store.tryLockState?.()).toBe(true);
  });

  test("a host starts no tick while another process holds the lock", async () => {
    const h = harness();
    const disk = memoryDisk(h.clock);
    const other = createFileOpsLoopStateStore(STATE_PATH, disk);
    const host = createOpsLoopHost({
      ...h.options,
      stateStore: createFileOpsLoopStateStore(STATE_PATH, disk),
    });

    expect(other.tryLockState?.()).toBe(true);
    expect(await host.attempt(LIFECYCLE)).toEqual({ ok: true });
    expect(h.ticks).toEqual([]);

    other.unlockState?.();
    expect(await host.attempt(LIFECYCLE)).toEqual({ ok: true });
    expect(h.ticks).toEqual([LIFECYCLE]);
  });

  test("the lock is released after the decision, whether or not a tick started", async () => {
    const h = harness();
    const disk = memoryDisk(h.clock);
    const host = createOpsLoopHost({
      ...h.options,
      stateStore: createFileOpsLoopStateStore(STATE_PATH, disk),
    });

    await host.attempt(LIFECYCLE);
    expect(h.ticks).toEqual([LIFECYCLE]);
    expect(disk.files.has(LOCK_PATH)).toBe(false);

    // Not due again yet: the decision is "nothing to start".
    await host.attempt(LIFECYCLE);
    expect(h.ticks).toEqual([LIFECYCLE]);
    expect(disk.files.has(LOCK_PATH)).toBe(false);
  });

  test("a finish waits for another process's claim and keeps that process's start", async () => {
    const h = harness();
    const disk = memoryDisk(h.clock);
    const other = createFileOpsLoopStateStore(STATE_PATH, disk);
    const theirStart = "2026-12-19T12:00:30.000Z";
    const waits: number[] = [];
    const host = createOpsLoopHost({
      ...h.options,
      stateStore: createFileOpsLoopStateStore(STATE_PATH, disk),
      // While this host waits, the other process records another loop's
      // start and lets the lock go.
      sleep: async (ms) => {
        waits.push(ms);
        const theirs = other.load();
        theirs[ADOPTION] = {
          lastStartedAt: theirStart,
          startedByPid: 222,
          lastRunAt: null,
          lastErrorAt: null,
        };
        other.save(theirs);
        other.unlockState?.();
      },
    });

    const running = host.attempt(LIFECYCLE);
    expect(other.tryLockState?.()).toBe(true);
    await running;

    expect(waits).toHaveLength(1);
    const recorded = other.load();
    expect(recorded[ADOPTION]?.lastStartedAt).toBe(theirStart);
    expect(recorded[LIFECYCLE]?.lastRunAt).not.toBeNull();
    expect(disk.files.has(LOCK_PATH)).toBe(false);
  });

  test("a lock left by a dead process delays the finish until it goes stale", async () => {
    const h = harness();
    const disk = memoryDisk(h.clock);
    const dead = createFileOpsLoopStateStore(STATE_PATH, disk);
    let waitedMs = 0;
    const host = createOpsLoopHost({
      ...h.options,
      stateStore: createFileOpsLoopStateStore(STATE_PATH, disk),
      sleep: async (ms) => {
        waitedMs += ms;
        h.clock.nowMs += ms;
      },
    });

    const running = host.attempt(LIFECYCLE);
    expect(dead.tryLockState?.()).toBe(true);
    await running;

    expect(waitedMs).toBeGreaterThan(STATE_LOCK_STALE_MS);
    expect(waitedMs).toBeLessThan(STATE_LOCK_STALE_MS + 1_000);
    expect(dead.load()[LIFECYCLE]?.lastRunAt).not.toBeNull();
    expect(disk.files.has(LOCK_PATH)).toBe(false);
  });

  test("with the lock never free, the finish is not written and the loop is let go", async () => {
    const h = harness();
    const disk = memoryDisk(h.clock);
    const other = createFileOpsLoopStateStore(STATE_PATH, disk);
    let waits = 0;
    const runningWhileWaiting: (boolean | undefined)[] = [];
    const host = createOpsLoopHost({
      ...h.options,
      stateStore: createFileOpsLoopStateStore(STATE_PATH, disk),
      // The clock stands still, so the other process's lock never goes stale.
      sleep: async () => {
        waits++;
        runningWhileWaiting.push(host.health().find((loop) => loop.name === LIFECYCLE)?.isRunning);
      },
    });

    const running = host.attempt(LIFECYCLE);
    expect(other.tryLockState?.()).toBe(true);
    await running;

    expect(waits).toBe(600);
    // Held for as long as the outcome is unwritten.
    expect(runningWhileWaiting.every((isRunning) => isRunning === true)).toBe(true);
    const onDisk = other.load()[LIFECYCLE];
    expect(onDisk?.lastStartedAt).not.toBeNull();
    expect(onDisk?.lastRunAt).toBeNull();
    // The lock is the other process's, and it is left alone.
    expect(disk.files.has(LOCK_PATH)).toBe(true);
    const inMemory = host.health().find((loop) => loop.name === LIFECYCLE);
    expect(inMemory?.isRunning).toBe(false);
    expect(inMemory?.lastRunAt).not.toBeNull();

    // The outcome reaches the disk with the loop's next start.
    other.unlockState?.();
    h.clock.nowMs += FIFTEEN_MINUTES_MS;
    await host.attempt(LIFECYCLE);
    expect(other.load()[LIFECYCLE]?.lastRunAt).not.toBeNull();
  });

  test("two hosts on one state file start a due loop once", async () => {
    const disk = memoryDisk({ nowMs: START_MS });
    const first = harness({ pid: 111, alivePids: [111, 222], hanging: [LIFECYCLE] });
    const daemon = harness({ pid: 222, alivePids: [111, 222] });
    const firstHost = createOpsLoopHost({
      ...first.options,
      stateStore: createFileOpsLoopStateStore(STATE_PATH, disk),
    });
    const daemonHost = createOpsLoopHost({
      ...daemon.options,
      stateStore: createFileOpsLoopStateStore(STATE_PATH, disk),
    });

    void firstHost.attempt(LIFECYCLE);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await daemonHost.attempt(LIFECYCLE)).toEqual({ ok: true });
    expect(first.ticks).toEqual([LIFECYCLE]);
    expect(daemon.ticks).toEqual([]);
  });
});

test("a fixed schedule does not fire early on a rapid daemon restart", async () => {
  const h = harness();
  const first = h.options.definitions[0];
  if (!first) throw new Error("Expected a loop in the harness");
  const definition = {
    ...first,
    fixedSchedule: true,
    defaultIntervalMs: DUE_CHECK_INTERVAL_MS,
  };
  const options = { ...h.options, definitions: [definition] };
  const host = createOpsLoopHost(options);
  await host.attempt(definition.name);
  host.stop();
  h.clock.nowMs += 5_000;
  const next = createOpsLoopHost(options);
  await next.attempt(definition.name);
  expect(h.ticks).toEqual([definition.name]);
  h.clock.nowMs += DUE_CHECK_INTERVAL_MS - 5_000;
  await next.attempt(definition.name);
  expect(h.ticks).toEqual([definition.name, definition.name]);
});

test("fixed minute checks recover from a late callback before losing the sampler cursor", async () => {
  const h = harness();
  const first = h.options.definitions[0];
  if (!first) throw new Error("Expected a loop in the harness");
  const minute = DUE_CHECK_INTERVAL_MS;
  const definition = { ...first, fixedSchedule: true, defaultIntervalMs: minute };
  const host = createOpsLoopHost({ ...h.options, definitions: [definition] });
  const schedule = h.scheduled[0];
  if (!schedule) throw new Error("Expected a scheduled loop");
  const signal = new AbortController().signal;
  const lateMs = 1500;
  h.clock.nowMs += lateMs;
  await schedule.tick(signal);
  for (
    let elapsed = schedule.intervalMs;
    elapsed <= minute + 5_000;
    elapsed += schedule.intervalMs
  ) {
    h.clock.nowMs = START_MS + elapsed;
    await schedule.tick(signal);
  }
  expect(h.ticks).toEqual([definition.name, definition.name]);
  host.stop();
});

describe("exclusive state ownership", () => {
  test("SQLite excludes another process until SIGKILL releases the owner", () => {
    const result = Bun.spawnSync(
      ["bun", `${import.meta.dir}/../../../scripts/verify-ops-loop-owner.ts`],
      { timeout: 20_000, killSignal: "SIGKILL", stderr: "pipe" }
    );

    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      acquired: true,
      duplicate: false,
      contender: "SQLITE_BUSY",
      signal: "SIGKILL",
      reacquired: true,
    });
  }, 25_000);

  const env = { OPS_EXCLUSIVE_STATE: "true" };
  const pid = 1;
  const start = new Date(START_MS).toISOString();

  test("recovers interrupted PID 1 immediately and respects the next full interval", async () => {
    const saved = {
      state: {
        [LIFECYCLE]: {
          lastStartedAt: start,
          startedByPid: pid,
          lastRunAt: null,
          lastErrorAt: null,
        },
      },
    };
    const restart = (offset: number) => {
      const h = harness({ env, pid, alivePids: [pid], saved });
      h.clock.nowMs += offset;
      const store = h.options.stateStore;
      let owned = false;
      const host = createOpsLoopHost({
        ...h.options,
        stateStore: {
          ...store,
          acquireExclusiveOwner: () => (owned = true),
          load: () => {
            expect(owned).toBe(true);
            return store.load();
          },
        },
      });
      return { ...h, host };
    };
    const first = restart(1);
    expect(first.host.health().find((loop) => loop.name === LIFECYCLE)?.dueAt).toBe(
      new Date(START_MS + 1).toISOString()
    );
    await first.host.attempt(LIFECYCLE);
    expect(first.ticks).toEqual([LIFECYCLE]);
    const next = restart(FIFTEEN_MINUTES_MS);
    await next.host.attempt(LIFECYCLE);
    expect(next.ticks).toEqual([]);
    next.clock.nowMs++;
    await next.host.attempt(LIFECYCLE);
    expect(next.ticks).toEqual([LIFECYCLE]);
  });

  for (const cause of ["invalid", "missing", "busy", "unsafe"]) {
    test(`rejects ${cause} ownership before reading or scheduling`, () => {
      const h = harness({ env: cause === "invalid" ? { OPS_EXCLUSIVE_STATE: "yes" } : env });
      let reads = 0;
      expect(() =>
        createOpsLoopHost({
          ...h.options,
          stateStore: {
            ...h.options.stateStore,
            load: () => {
              reads++;
              return {};
            },
            acquireExclusiveOwner:
              cause === "missing"
                ? undefined
                : () => {
                    if (cause === "unsafe") throw new Error("unsafe");
                    return cause !== "busy";
                  },
          },
        })
      ).toThrow();
      expect(reads).toBe(0);
      expect(h.scheduled).toEqual([]);
    });
  }

  test("an abort waiting across hard release cannot write for the replacement flight", async () => {
    const h = harness({ env, pid, hanging: [LIFECYCLE] });
    const controller = new AbortController();
    let busy = false;
    let writes = 0;
    let resume = () => {};
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const host = createOpsLoopHost({
      ...h.options,
      stateStore: {
        ...h.options.stateStore,
        acquireExclusiveOwner: () => true,
        tryLockState: () => !busy,
        save: (state) => {
          writes++;
          h.options.stateStore.save(state);
        },
      },
      sleep: () => waiting,
    });
    void host.attempt(LIFECYCLE, controller.signal);
    await Promise.resolve();
    busy = true;
    controller.abort();
    busy = false;
    h.clock.nowMs += RELEASE_AFTER_MS;
    await host.attempt(LIFECYCLE);
    expect(h.ticks).toEqual([LIFECYCLE]);
    h.clock.nowMs++;
    void host.attempt(LIFECYCLE);
    await Promise.resolve();
    expect(h.ticks).toEqual([LIFECYCLE, LIFECYCLE]);
    resume();
    await waiting;
    expect(writes).toBe(2);
  });

  for (const abort of [false, true]) {
    test(`a delayed ${abort ? "abort" : "finish"} leaves a newer claim intact`, async () => {
      const h = harness({ pid });
      const controller = new AbortController();
      const replacement = {
        startedByPid: pid,
        lastStartedAt: new Date(START_MS + 1).toISOString(),
        lastRunAt: null,
        lastErrorAt: null,
      };
      let busy = false;
      const host = createOpsLoopHost({
        ...h.options,
        stateStore: { ...h.options.stateStore, tryLockState: () => !busy },
        sleep: async () => {
          h.saved.state[LIFECYCLE] = replacement;
          busy = false;
        },
      });
      const pending = host.attempt(LIFECYCLE, controller.signal);
      busy = true;
      if (abort) controller.abort();
      await pending;
      expect(h.saved.state[LIFECYCLE]).toEqual(replacement);
    });
  }
});

describe("exclusive file store", () => {
  const path = "/state/ops-loops.json";
  const env = { OPS_EXCLUSIVE_STATE: "true" };

  for (const raw of ["{", "null", "[]", '{"package-lifecycle":{"lastStartedAt":"invalid"}}']) {
    test(`fails closed on invalid state ${raw}`, () => {
      const h = harness({ env });
      const disk = memoryDisk(h.clock);
      disk.write(path, raw);
      const store = createFileOpsLoopStateStore(path, {
        ...disk,
        acquireOwner: (file) => file === path,
      });
      expect(() => createOpsLoopHost({ ...h.options, stateStore: store })).toThrow();
      expect(h.scheduled).toEqual([]);
    });
  }

  test("only a missing state file allows a fresh start", () => {
    const h = harness({ env });
    const disk = memoryDisk(h.clock);
    const store = createFileOpsLoopStateStore(path, {
      ...disk,
      acquireOwner: () => true,
      read: () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      },
    });
    expect(() => createOpsLoopHost({ ...h.options, stateStore: store })).toThrow("denied");
    expect(h.scheduled).toEqual([]);
  });
});

describe("required package lifecycle state", () => {
  // The transfer runs one job only. The cluster since runs more, and says for each job what it
  // does, so that a new default job does not start there unnoticed.
  test("a transfer switches every other default job off, and the chart sets each", async () => {
    const chartFile = `${import.meta.dir}/../../../deploy/minikube/chart.ts`;
    const chart = await Bun.file(chartFile).text();
    const instructions = await Bun.file(`${import.meta.dir}/README.md`).text();
    for (const prefix of LOCAL_DEFAULT_ENABLED_PREFIXES) {
      if (prefix === LIFECYCLE_PREFIX) continue;
      expect(chart).toMatch(new RegExp(`${prefix}_ENABLED: "(true|false)"`));
      expect(instructions).toContain(`${prefix}_ENABLED=false`);
    }
  });

  const path = "/state/ops/loops.json";
  const start = new Date(START_MS).toISOString();
  const record = { lastStartedAt: start, startedByPid: 1, lastRunAt: start, lastErrorAt: null };
  const raw = JSON.stringify({ [LIFECYCLE]: record });
  const hash = (text: string | Uint8Array) =>
    new Bun.CryptoHasher("sha256").update(text).digest("hex");
  const env = {
    OPS_EXCLUSIVE_STATE: "true",
    OPS_REQUIRED_STATE_SHA256: hash(raw),
    ADOPTION_SWEEPER_ENABLED: "false",
  };

  function fixture() {
    const h = harness({ env: { ...env }, pid: 1 });
    const disk = memoryDisk(h.clock);
    disk.write(path, raw);
    const io = { ...disk, acquireOwner: () => true };
    const boot = (inputs: StateFileIo = io, overrides = h) =>
      createOpsLoopHost({
        ...overrides.options,
        stateStore: createFileOpsLoopStateStore(path, inputs),
      });
    return { h, disk, io, boot };
  }

  test.each(["missing", "replacement", "newline"])(
    "rejects %s after preflight inside the lock",
    (change) => {
      const { h, disk, io, boot } = fixture();
      expect(() =>
        boot({
          ...io,
          acquireOwner() {
            if (change === "missing") disk.remove(path);
            else
              disk.write(
                path,
                change === "newline"
                  ? `${raw}\n`
                  : raw.replace('"startedByPid":1', '"startedByPid":2')
              );
            return true;
          },
        })
      ).toThrow();
      expect(h.scheduled).toEqual([]);
      expect(h.ticks).toEqual([]);
      expect(disk.files.size).toBe(change === "missing" ? 0 : 1);
    }
  );

  for (const [name, data] of Object.entries({
    empty: {},
    mixed: { [LIFECYCLE]: record, [ADOPTION]: record },
    wrong: { [ADOPTION]: record },
    unfinished: { [LIFECYCLE]: { ...record, lastRunAt: null } },
    previous: { [LIFECYCLE]: { ...record, lastRunAt: new Date(START_MS - 1).toISOString() } },
    failed: { [LIFECYCLE]: { ...record, lastErrorAt: start } },
    invalid: { [LIFECYCLE]: { ...record, lastStartedAt: "invalid" } },
    ambiguous: { [LIFECYCLE]: { ...record, lastStartedAt: "1" } },
    pid: { [LIFECYCLE]: { ...record, startedByPid: "1" } },
    missing: { [LIFECYCLE]: { lastStartedAt: start, lastRunAt: start } },
  })) {
    test(`rejects a digest-matched ${name} cold import`, () => {
      const { disk, boot, io } = fixture();
      const text = JSON.stringify(data);
      disk.write(path, text);
      const h = harness({ env: { ...env, OPS_REQUIRED_STATE_SHA256: hash(text) } });
      expect(() => boot(io, h)).toThrow();
      expect(h.scheduled).toEqual([]);
      expect(disk.read(path)).toBe(text);
    });
  }

  test.each(["", "0".repeat(63), "G".repeat(64), "A".repeat(64), `${hash(raw)}\n`])(
    "rejects a malformed digest %j",
    (digest) => {
      const { io, boot } = fixture();
      expect(() =>
        boot(io, harness({ env: { ...env, OPS_REQUIRED_STATE_SHA256: digest } }))
      ).toThrow("OPS_REQUIRED_STATE_SHA256");
    }
  );

  test.each(["true", "1"])("rejects execute mode %s during inactive handoff", (execute) => {
    const { io, boot } = fixture();
    const h = harness({ env: { ...env, PACKAGE_LIFECYCLE_EXECUTE: execute } });
    expect(() => boot(io, h)).toThrow("dry-run");
    expect(h.scheduled).toEqual([]);
  });

  test("requires exclusive ownership, a capable store and exactly one enabled loop", () => {
    const { h, io, boot } = fixture();
    expect(() => boot(io, harness({ env: { ...env, OPS_EXCLUSIVE_STATE: "false" } }))).toThrow();
    expect(() =>
      boot(io, harness({ env: { ...env, ADOPTION_SWEEPER_ENABLED: "true" } }))
    ).toThrow();
    expect(() =>
      boot(io, harness({ env: { ...env, PACKAGE_LIFECYCLE_ENABLED: "false" } }))
    ).toThrow();
    expect(() =>
      createOpsLoopHost({
        ...h.options,
        stateStore: { ...h.options.stateStore, acquireExclusiveOwner: () => true },
      })
    ).toThrow();
    expect(h.scheduled).toEqual([]);
  });

  test.each([null, "ALTERNATE_EXECUTE"])(
    "rejects effective execution through %s",
    (executeFlag) => {
      const { io, boot } = fixture();
      const h = harness({ env: { ...env, ALTERNATE_EXECUTE: "true" } });
      h.options.definitions = h.options.definitions.map((definition) => ({
        ...definition,
        executeFlag,
      }));
      expect(() => boot(io, h)).toThrow("dry-run");
      expect(h.scheduled).toEqual([]);
    }
  );

  for (const change of ["delete", "replace"] as const) {
    test(`rejects ${change} after staging state but before publication`, async () => {
      const { h, io, disk } = fixture();
      const replacement = JSON.stringify({ [LIFECYCLE]: { ...record, startedByPid: 2 } });
      let published = false;
      const store = createFileOpsLoopStateStore(path, {
        ...io,
        write(file, text) {
          io.write(file, text);
          // The next state is staged after the two-digest receipt.
          if (text.startsWith("{")) {
            if (change === "delete") disk.remove(path);
            else disk.write(path, replacement);
          }
        },
        rename(from, to) {
          if (to === path) published = true;
          io.rename(from, to);
        },
      });
      const host = createOpsLoopHost({ ...h.options, stateStore: store });
      h.clock.nowMs += FIFTEEN_MINUTES_MS;
      await expect(host.attempt(LIFECYCLE)).rejects.toThrow();
      expect(published).toBe(false);
      expect(h.ticks).toEqual([]);
      if (change === "delete") expect(disk.files.has(path)).toBe(false);
      else expect(disk.read(path)).toBe(replacement);
      expect(() => store.load()).toThrow();
    });
  }

  test.each(["delete", "replace", "restore"])(
    "rechecks the claim after awaiting the container on %s",
    async (change) => {
      const { h, io, disk } = fixture();
      const containerReady = Promise.withResolvers<AppContainerInterface>();
      const building = Promise.withResolvers<void>();
      const store = createFileOpsLoopStateStore(path, io);
      const host = createOpsLoopHost({
        ...h.options,
        stateStore: store,
        buildContainer: () => {
          building.resolve();
          return containerReady.promise;
        },
      });
      h.clock.nowMs += FIFTEEN_MINUTES_MS;
      const pending = host.attempt(LIFECYCLE);
      await building.promise;
      const claim = String(disk.read(path));
      if (change === "replace") disk.write(path, raw);
      else disk.remove(path);
      if (change === "restore") {
        // A readiness check already observed the loss. Restoring the bytes
        // cannot revive this owner or the work it had queued.
        expect(() => store.load()).toThrow();
        disk.write(path, claim);
      }
      containerReady.resolve(container);
      await expect(pending).rejects.toThrow();
      expect(h.ticks).toEqual([]);
      expect(host.health().some((loop) => loop.isRunning)).toBe(false);
      expect(() => store.load()).toThrow();
    }
  );

  test("never dispatches an abandoned claim after the builder returns", async () => {
    const { h, io, boot } = fixture();
    const ready = Promise.withResolvers<AppContainerInterface>();
    h.options.buildContainer = () => ready.promise;
    const host = boot(io);
    const controller = new AbortController();
    h.clock.nowMs += FIFTEEN_MINUTES_MS;
    const pending = host.attempt(LIFECYCLE, controller.signal);
    controller.abort();
    ready.resolve(container);
    expect(await pending).toEqual({ ok: false });
    expect(h.ticks).toEqual([]);
    expect(host.health().some((loop) => loop.isRunning)).toBe(false);
  });

  test("one locked read supplies the due time and subsequent writes advance it", async () => {
    const { h, io, boot } = fixture();
    const order: string[] = [];
    const host = boot({
      ...io,
      acquireOwner() {
        order.push("lock");
        return true;
      },
      read(file) {
        if (file === path) order.push("read");
        return io.read(file);
      },
    });
    expect(order).toEqual(["lock", "read"]);
    const due = () => host.health().find((loop) => loop.name === LIFECYCLE)?.dueAt;
    expect(due()).toBe(new Date(START_MS + FIFTEEN_MINUTES_MS).toISOString());
    h.clock.nowMs += FIFTEEN_MINUTES_MS - 1;
    await host.attempt(LIFECYCLE);
    expect(h.ticks).toEqual([]);
    h.clock.nowMs++;
    await host.attempt(LIFECYCLE);
    expect(h.ticks).toEqual([LIFECYCLE]);
    expect(due()).toBe(new Date(START_MS + 2 * FIFTEEN_MINUTES_MS).toISOString());
    h.clock.nowMs += FIFTEEN_MINUTES_MS;
    await host.attempt(LIFECYCLE);
    expect(h.ticks).toEqual([LIFECYCLE, LIFECYCLE]);
  });

  test.each(["delete", "replace"])(
    "refuses to recreate or overwrite state after %s",
    async (change) => {
      const { h, disk, boot } = fixture();
      const host = boot();
      if (change === "delete") disk.remove(path);
      else disk.write(path, `${raw} `);
      h.clock.nowMs += FIFTEEN_MINUTES_MS;
      await expect(host.attempt(LIFECYCLE)).rejects.toThrow();
      expect(h.ticks).toEqual([]);
      if (change === "delete") expect(disk.files.has(path)).toBe(false);
      else expect(disk.files.get(path)?.text).toBe(`${raw} `);
    }
  );

  test("a committed failure can restart only with its current digest and owner receipt", async () => {
    const { io, boot, disk } = fixture();
    const writer = harness({ env, failing: [LIFECYCLE] });
    const host = boot(io, writer);
    writer.clock.nowMs += FIFTEEN_MINUTES_MS;
    expect(await host.attempt(LIFECYCLE)).toEqual({ ok: false });
    expect(() => boot()).toThrow("changed");
    const fresh = { ...env, OPS_REQUIRED_STATE_SHA256: hash(disk.read(path)) };
    const next = harness({ env: fresh });
    next.clock.nowMs = writer.clock.nowMs + 1;
    await boot(io, next).attempt(LIFECYCLE);
    expect(next.ticks).toEqual([]);
    disk.remove(`${path}.handoff`);
    expect(() => boot(io, harness({ env: fresh }))).toThrow("cold");
  });

  test.each(["", "bad", "2".repeat(64)])(
    "fails closed on an invalid or stale owner receipt %j",
    (receipt) => {
      const { disk, boot, h } = fixture();
      disk.write(`${path}.handoff`, receipt);
      expect(() => boot()).toThrow();
      expect(h.scheduled).toEqual([]);
      expect(disk.read(path)).toBe(raw);
    }
  );

  test("a prepared receipt narrows to the actual file on recovery", () => {
    const { disk, boot } = fixture();
    const receipt = `${path}.handoff`;
    disk.write(receipt, `${hash(raw)}\n${"b".repeat(64)}`);
    boot();
    expect(disk.read(receipt)).toBe(hash(raw));
  });

  for (const boundary of ["before", "after", "tick"] as const) {
    test(`restarts across a crash at ${boundary} state publication`, async () => {
      const { io, disk, boot } = fixture();
      const holder = harness({ env, pid: 1, hanging: [LIFECYCLE] });
      const host = boot(
        {
          ...io,
          rename(from, to) {
            if (to === path && boundary === "before") throw new Error("cut");
            io.rename(from, to);
            if (to === path && boundary === "after") throw new Error("cut");
          },
        },
        holder
      );
      holder.clock.nowMs += FIFTEEN_MINUTES_MS;
      const active = host.attempt(LIFECYCLE);
      if (boundary !== "tick") await expect(active).rejects.toThrow("cut");
      else {
        await Promise.resolve();
        expect(holder.ticks).toEqual([LIFECYCLE]);
      }
      const next = harness({
        env: { ...env, OPS_REQUIRED_STATE_SHA256: hash(disk.read(path)) },
        pid: 1,
        alivePids: [1],
      });
      next.clock.nowMs = holder.clock.nowMs + 1;
      const restarted = boot(io, next);
      await restarted.attempt(LIFECYCLE);
      expect(next.ticks).toEqual([LIFECYCLE]);
      await restarted.attempt(LIFECYCLE);
      expect(next.ticks).toEqual([LIFECYCLE]);
    });
  }
});

test("an exclusive store without a required digest can still start empty", () => {
  const h = harness({ env: { OPS_EXCLUSIVE_STATE: "true" } });
  const disk = memoryDisk(h.clock);
  createOpsLoopHost({
    ...h.options,
    stateStore: createFileOpsLoopStateStore("/state/empty.json", {
      ...disk,
      acquireOwner: () => true,
    }),
  });
  expect(h.scheduled.map((s) => s.name)).toEqual([`ops ${ADOPTION}`, `ops ${LIFECYCLE}`]);
});
