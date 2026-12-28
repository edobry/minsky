/**
 * `ops start --local-daemon` (mt#5508): the daemon's health body, its loops'
 * due times across a restart, and its shutdown.
 *
 * Each test starts the real daemon on a free loopback port with an injected
 * clock, scheduler, state store and exit; the scheduler is captured, so a
 * "check" is the test calling the tick the daemon registered. The health body
 * is read over HTTP because that is what the tray and the deployment check read.
 */
import type { OpsShutdownClock } from "./shutdown";
import { describe, expect, test } from "bun:test";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { UnconfiguredPersistenceProvider } from "@minsky/domain/persistence/unconfigured-provider";
import type { HostedLoopDefinition, PersistedState } from "./loop-host";
import type { IntervalSweeperOptions } from "../../cockpit/sweepers";
import opsDeployment from "../../../services/minsky-ops/deploy.config";
import {
  buildOpsDaemonHealthBody,
  countRunningTicks,
  isOpsDaemonHealthBody,
  OPS_LOCAL_DAEMON_PORT,
  resolveOpsDaemonSettings,
  startOpsLocalDaemon,
  type OpsDaemonHealthBody,
  type OpsLocalDaemon,
} from "./local-daemon";

const START_MS = Date.parse("2026-12-20T03:00:00.000Z");
const MINUTE_MS = 60_000;
const FIFTEEN_MINUTES_MS = 15 * MINUTE_MS;
const LIFECYCLE = "package-lifecycle";
const LIFECYCLE_PREFIX = "PACKAGE_LIFECYCLE";
const HEAD = "1111111111111111111111111111111111111111";

interface World {
  nowMs: number;
  saved: { state: PersistedState };
  ticks: string[];
  /** Resolves the tick in flight, when the loop was defined as held. */
  release: (() => void) | null;
}

function world(): World {
  return { nowMs: START_MS, saved: { state: {} }, ticks: [], release: null };
}

function start(
  w: World,
  options: {
    held?: boolean;
    closeFails?: boolean;
    shutdownClock?: OpsShutdownClock;
    stale?: boolean;
    server?: { port: number; stop(): void };
    /** Run as in a container: no checkout, and an image built from this commit. */
    builtFrom?: string;
    /** What the container holds as `persistence`, and how the test reports its recovery. */
    persistence?: { provider: unknown; recovered: () => void };
  } = {}
): {
  daemon: OpsLocalDaemon;
  check: (loop: string) => Promise<unknown>;
  exits: number[];
  closed: { count: number };
} {
  const scheduled: IntervalSweeperOptions[] = [];
  const exits: number[] = [];
  const closed = { count: 0 };
  const definitions: HostedLoopDefinition[] = [
    {
      name: LIFECYCLE,
      envPrefix: LIFECYCLE_PREFIX,
      defaultIntervalMs: FIFTEEN_MINUTES_MS,
      tick: async () => {
        w.ticks.push(LIFECYCLE);
        if (options.held) await new Promise<void>((resolve) => (w.release = resolve));
      },
    },
  ];
  const { persistence } = options;
  const container = {
    close: async () => {
      closed.count++;
      if (options.closeFails) throw new Error("pool already closed");
    },
    ...(persistence
      ? {
          has: () => true,
          get: () => persistence.provider,
          onRecovered: (_key: string, listener: () => void) => {
            persistence.recovered = listener;
            return () => {};
          },
        }
      : {}),
  } as unknown as AppContainerInterface;
  const { server } = options;
  let initial = true;
  const daemon = startOpsLocalDaemon({
    definitions,
    container,
    port: 0,
    repoRoot: "/repo",
    schedule: (sweep) => {
      scheduled.push(sweep);
      return () => {};
    },
    exit: (code) => exits.push(code),
    now: () => w.nowMs,
    env: {
      OPS_DISABLE_STALENESS_EXIT: options.stale ? "0" : "1",
      OPS_DRAIN_TIMEOUT_MS: options.shutdownClock ? "125" : undefined,
      MINSKY_BUILD_COMMIT: options.builtFrom,
    },
    shutdownClock: options.shutdownClock,
    serve: server ? () => server : undefined,
    isProcessAlive: () => false,
    changedFiles: () => ["src/commands/ops/local-daemon.ts"],
    stateStore: {
      load: () => structuredClone(w.saved.state),
      save: (state) => {
        w.saved.state = structuredClone(state);
      },
    },
    readHead: () => {
      if (options.builtFrom) return null;
      if (!initial) return "new-head";
      initial = false;
      return HEAD;
    },
  });
  const check = (loop: string) => {
    const sweep = scheduled.find((s) => s.name === `ops ${loop}`);
    if (!sweep) throw new Error(`no sweep registered for ${loop}`);
    return sweep.tick(new AbortController().signal);
  };
  return { daemon, check, exits, closed };
}

async function readHealth(port: number): Promise<{ status: number; body: OpsDaemonHealthBody }> {
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  return { status: response.status, body: (await response.json()) as OpsDaemonHealthBody };
}

describe("buildOpsDaemonHealthBody", () => {
  test("carries the ops identity, this process's identity and the loops", () => {
    const body = buildOpsDaemonHealthBody(
      [],
      { commit: HEAD, pid: 4242, processStartedAtMs: START_MS },
      false,
      START_MS + 5
    );
    expect(body).toEqual({
      service: "minsky-ops",
      status: "ok",
      host: "minsky-ops-daemon",
      timestamp: "2026-12-20T03:00:00.005Z",
      commit: HEAD,
      pid: 4242,
      processStartedAtMs: START_MS,
      restartPending: false,
      localSettings: { file: null, problems: [] },
      loops: [],
    });
    // The tray and the deployment check identify the daemon from this body.
    expect(isOpsDaemonHealthBody(body)).toBe(true);
  });

  test("carries what is holding a restart, only while something is", () => {
    const wait = { waitsFor: "running-work", waitedSeconds: 3, maxWaitSeconds: 2705 } as const;
    const identity = { commit: HEAD, pid: 4242, processStartedAtMs: START_MS };

    expect(buildOpsDaemonHealthBody([], identity, true, START_MS, wait).restartWait).toEqual(wait);
    expect(buildOpsDaemonHealthBody([], identity, true, START_MS)).not.toHaveProperty(
      "restartWait"
    );
  });
});

describe("the ops daemon", () => {
  test("reports the commit its image was built from when there is no checkout", async () => {
    const { daemon } = start(world(), { builtFrom: "f".repeat(40) });
    try {
      expect((await readHealth(daemon.port)).body.commit).toBe("f".repeat(40));
    } finally {
      await daemon.shutdown("test over");
    }
  });

  test("serves its identity and loops on the loopback health route, and 404 elsewhere", async () => {
    const w = world();
    const { daemon } = start(w);
    try {
      const { status, body } = await readHealth(daemon.port);
      expect(status).toBe(200);
      expect(body.service).toBe("minsky-ops");
      expect(body.host).toBe("minsky-ops-daemon");
      expect(body.commit).toBe(HEAD);
      expect(body.pid).toBe(process.pid);
      expect(body.processStartedAtMs).toBe(START_MS);
      expect(body.loops.map((loop) => [loop.name, loop.enabled, loop.scheduled])).toEqual([
        [LIFECYCLE, true, true],
      ]);
      const other = await fetch(`http://127.0.0.1:${daemon.port}/api/ops/health`);
      expect(other.status).toBe(404);
    } finally {
      await daemon.shutdown("test");
    }
  });

  test("a restart keeps a loop's due time: not rerun early, not postponed", async () => {
    const w = world();
    const first = start(w);
    await first.check(LIFECYCLE);
    expect(w.ticks).toEqual([LIFECYCLE]);
    await first.daemon.shutdown("test");

    // Ten minutes after that start, a new daemon comes up on the same state.
    w.nowMs = START_MS + 10 * MINUTE_MS;
    const second = start(w);
    try {
      await second.check(LIFECYCLE);
      expect(w.ticks).toEqual([LIFECYCLE]);
      const { body } = await readHealth(second.daemon.port);
      expect(body.loops[0]?.lastStartedAt).toBe("2026-12-20T03:00:00.000Z");

      // The last check that still falls inside the interval runs it.
      w.nowMs = START_MS + 14 * MINUTE_MS + 30_000;
      await second.check(LIFECYCLE);
      expect(w.ticks).toEqual([LIFECYCLE, LIFECYCLE]);
    } finally {
      await second.daemon.shutdown("test");
    }
  });

  test("shutdown stops the loops, closes the container once and exits 0", async () => {
    const w = world();
    const { daemon, exits, closed } = start(w);
    await daemon.shutdown("SIGTERM");
    await daemon.shutdown("SIGTERM");
    expect(exits).toEqual([0]);
    expect(closed.count).toBe(1);
    expect(daemon.host.health().some((loop) => loop.scheduled)).toBe(false);
    await expect(fetch(`http://127.0.0.1:${daemon.port}/health`)).rejects.toThrow();
  });

  test("rejects an invalid budget before touching the checkout or binding", () => {
    expect(() =>
      startOpsLocalDaemon({
        port: 0,
        definitions: [],
        container: { close: async () => {} } as unknown as AppContainerInterface,
        env: { OPS_DRAIN_TIMEOUT_MS: "0" },
        readHead: () => {
          throw new Error("checkout touched");
        },
      })
    ).toThrow("OPS_DRAIN_TIMEOUT_MS");
  });

  test("an idle stale restart closes once and exits successfully", async () => {
    const { daemon, exits, closed } = start(world(), {
      stale: true,
      server: { port: 0, stop() {} },
    });
    try {
      daemon.staleness.tick();
      await daemon.staleness.settled();
      daemon.staleness.tick();
      expect(daemon.host.health()[0]?.scheduled).toBe(false);
    } finally {
      await daemon.shutdown("test");
    }
    expect(closed.count).toBe(1);
    expect(exits).toEqual([0]);
  });

  test("deadline leaves an unfinished start for recovery by the next daemon", async () => {
    const w = world();
    const timers = new Map<number, () => void>();
    let elapsed = 0;
    let stops = 0;
    const server = {
      port: 0,
      stop() {
        stops++;
      },
    };
    const first = start(w, {
      server,
      held: true,
      shutdownClock: {
        now: () => elapsed,
        schedule: (callback, ms) => {
          timers.set(ms, callback);
          return () => timers.delete(ms);
        },
      },
    });
    void first.check(LIFECYCLE);
    await Promise.resolve();
    expect(w.release).not.toBeNull();
    const before = structuredClone(w.saved.state);
    expect(before[LIFECYCLE]?.lastStartedAt).toBe(new Date(START_MS).toISOString());
    expect(before[LIFECYCLE]?.lastRunAt).toBeNull();
    const done = first.daemon.shutdown("SIGTERM");
    expect(first.daemon.shutdown("SIGINT")).toBe(done);
    expect(stops).toBe(0);
    elapsed = 125;
    const expire = timers.get(elapsed);
    if (!expire) throw new Error("configured deadline was not armed");
    expire();
    await done;
    expect(first.exits).toEqual([1]);
    expect(first.closed.count).toBe(0);
    expect(timers.size).toBe(0);
    expect(w.saved.state).toEqual(before);
    expect(stops).toBe(1);

    const second = start(w, { server });
    try {
      await second.check(LIFECYCLE);
      expect(w.ticks).toEqual([LIFECYCLE, LIFECYCLE]);
    } finally {
      await second.daemon.shutdown("test");
    }
  });

  test("/health says a running tick is holding a stale restart (mt#5830)", async () => {
    const w = world();
    const { daemon, check } = start(w, { held: true, stale: true });
    const running = check(LIFECYCLE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    try {
      daemon.staleness.tick();
      await daemon.staleness.settled();
      w.nowMs += MINUTE_MS;
      const { body } = await readHealth(daemon.port);
      // The 45-minute cap plus the default five-second drain.
      expect(body.restartWait).toEqual({
        waitsFor: "running-work",
        waitedSeconds: 60,
        maxWaitSeconds: 2705,
      });
    } finally {
      w.release?.();
      await running;
      await daemon.shutdown("test");
    }
  });

  test("holds the daemon port until the last accepted tick finishes", async () => {
    const w = world();
    const stops: number[] = [];
    const server = {
      port: 0,
      stop() {
        stops.push(countRunningTicks(daemon.host.health()));
      },
    };
    const { daemon, exits } = start(w, { held: true, server });
    const active = daemon.host.attempt(LIFECYCLE);
    await Promise.resolve();
    const done = daemon.shutdown("SIGTERM");
    w.release?.();
    await active;
    await done;
    expect(stops).toEqual([0]);
    expect(exits).toEqual([0]);
  });

  test("shutdown waits for a running tick before it exits", async () => {
    const w = world();
    const { daemon, check, exits } = start(w, { held: true });
    const running = check(LIFECYCLE);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(countRunningTicks(daemon.host.health())).toBe(1);

    const stopping = daemon.shutdown("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(exits).toEqual([]);

    w.release?.();
    await running;
    await stopping;
    expect(exits).toEqual([0]);
    expect(w.saved.state[LIFECYCLE]?.lastRunAt).not.toBeNull();
  });

  test("a container that fails to close exits 1, so the supervisor counts it", async () => {
    const w = world();
    const { daemon, exits } = start(w, { closeFails: true });
    await daemon.shutdown("SIGTERM");
    expect(exits).toEqual([1]);
  });
});

describe("the ops daemon and a database that answers late (mt#6042)", () => {
  test("says so on /health, then starts the waiting job at once and drops the entry", async () => {
    const w = world();
    const persistence = {
      provider: new UnconfiguredPersistenceProvider("connection refused", true) as unknown,
      recovered: () => {},
    };
    const { daemon, check } = start(w, { persistence });
    try {
      await check(LIFECYCLE);
      expect(w.ticks).toEqual([]);
      const away = await readHealth(daemon.port);
      expect(away.status).toBe(200);
      expect(away.body.status).toBe("ok");
      expect(away.body.database).toEqual({
        reachable: false,
        reason: "not-set-up",
        waitingJobs: [LIFECYCLE],
      });
      expect(away.body.loops[0]?.waitsForDatabase).toBe(true);

      // The container has the real provider again and says so. No scheduler check
      // follows: the daemon itself has to start what waited.
      persistence.provider = {
        capabilities: { sql: true },
        getDatabaseConnection: async () => ({}),
        getRawSqlConnection: async () => async () => [],
      };
      persistence.recovered();
      for (let waited = 0; waited < 200 && !w.saved.state[LIFECYCLE]?.lastRunAt; waited++) {
        await Bun.sleep(5);
      }
      expect(w.ticks).toEqual([LIFECYCLE]);

      await check(LIFECYCLE);
      expect(w.ticks).toEqual([LIFECYCLE]);
      const back = await readHealth(daemon.port);
      expect(back.body.database).toBeUndefined();
      expect(back.body.loops[0]?.waitsForDatabase).toBeUndefined();
      expect(back.body.loops[0]?.lastRunAt).toBe(new Date(START_MS).toISOString());
    } finally {
      await daemon.shutdown("test");
    }
  });
});

describe("the daemon's port", () => {
  test("a second daemon on a taken port fails before any loop is scheduled", async () => {
    const first = start(world());
    const scheduled: IntervalSweeperOptions[] = [];
    const ticks: string[] = [];
    const container = { close: async () => {} } as unknown as AppContainerInterface;
    expect(() =>
      startOpsLocalDaemon({
        definitions: [
          {
            name: LIFECYCLE,
            envPrefix: LIFECYCLE_PREFIX,
            defaultIntervalMs: FIFTEEN_MINUTES_MS,
            tick: async () => void ticks.push(LIFECYCLE),
          },
        ],
        container,
        port: first.daemon.port,
        repoRoot: "/repo",
        schedule: (sweep) => {
          scheduled.push(sweep);
          return () => {};
        },
        exit: () => {},
        env: { OPS_DISABLE_STALENESS_EXIT: "1" },
        stateStore: { load: () => ({}), save: () => {} },
        readHead: () => HEAD,
      })
    ).toThrow();
    expect(scheduled).toEqual([]);
    expect(ticks).toEqual([]);
    await first.daemon.shutdown("test");
  });
});

describe("resolveOpsDaemonSettings", () => {
  const MACHINE_STATE = "/home/me/.local/state/minsky/ops-loops.json";
  const OWN_STATE = "/scratch/ops-loops.json";

  test("with no port typed, the daemon's own port and the machine's state file", () => {
    expect(
      resolveOpsDaemonSettings({ portFromCli: null, defaultStatePath: MACHINE_STATE })
    ).toEqual({ port: OPS_LOCAL_DAEMON_PORT, statePath: null });
  });

  test.each([
    "/scratch/a.json.table-writes.json",
    "/scratch/a.json.TABLE-WRITES.JSON",
    "/state/ops/ops-table-writes.json",
    "/home/me/.local/state/minsky/ops-table-writes.json",
  ])("refuses a reading as a scheduler record before either daemon writes (%s)", (stateFile) => {
    expect(() => resolveOpsDaemonSettings({ portFromCli: null, stateFile })).toThrow(
      "--state-file"
    );
  });

  test("another port without a state file of its own is refused", () => {
    expect(() =>
      resolveOpsDaemonSettings({ portFromCli: 48790, defaultStatePath: MACHINE_STATE })
    ).toThrow("--state-file");
  });

  test("another port naming the machine's state file is refused too", () => {
    expect(() =>
      resolveOpsDaemonSettings({
        portFromCli: 48790,
        stateFile: MACHINE_STATE,
        defaultStatePath: MACHINE_STATE,
      })
    ).toThrow("--state-file");
  });

  test("another port with its own state file is allowed", () => {
    expect(
      resolveOpsDaemonSettings({
        portFromCli: 48790,
        stateFile: OWN_STATE,
        defaultStatePath: MACHINE_STATE,
      })
    ).toEqual({ port: 48790, statePath: OWN_STATE });
  });

  test("the daemon's own port may name a state file", () => {
    expect(
      resolveOpsDaemonSettings({
        portFromCli: OPS_LOCAL_DAEMON_PORT,
        stateFile: OWN_STATE,
        defaultStatePath: MACHINE_STATE,
      })
    ).toEqual({ port: OPS_LOCAL_DAEMON_PORT, statePath: OWN_STATE });
  });
});

describe("the daemon's port", () => {
  // The tray probes the same number: `OPS_PORT` in
  // `cockpit-tray/src-tauri/src/supervisor/registry.rs`, pinned by a test
  // there. Change all three together.
  test("is the one the tray probes", () => {
    expect(OPS_LOCAL_DAEMON_PORT).toBe(48767);
  });

  test("is the one the deploy target declares", () => {
    if (opsDeployment.platform !== "local") throw new Error("expected a local target");
    expect(opsDeployment.local.port).toBe(OPS_LOCAL_DAEMON_PORT);
    expect(opsDeployment.healthUrl).toBe(`http://127.0.0.1:${OPS_LOCAL_DAEMON_PORT}/health`);
  });
});

test("a rejected handoff never exposes a listener or schedules work", () => {
  const calls: string[] = [];
  expect(() =>
    startOpsLocalDaemon({
      port: 0,
      definitions: [
        {
          name: LIFECYCLE,
          envPrefix: LIFECYCLE_PREFIX,
          executeFlag: "PACKAGE_LIFECYCLE_EXECUTE",
          defaultIntervalMs: FIFTEEN_MINUTES_MS,
          tick: async () => {},
        },
      ],
      container: {} as AppContainerInterface,
      env: { OPS_EXCLUSIVE_STATE: "true", OPS_REQUIRED_STATE_SHA256: "0".repeat(64) },
      readHead: () => null,
      stateStore: {
        acquireExclusiveOwner: () => true,
        loadRequired() {
          throw new Error("lost");
        },
        load() {
          throw new Error("lost");
        },
        save() {
          calls.push("save");
        },
      },
      serve() {
        calls.push("serve");
        return { port: 0, stop() {} };
      },
      schedule() {
        calls.push("schedule");
        return () => {};
      },
    })
  ).toThrow();
  expect(calls).toEqual([]);
});

test("loss of the required snapshot takes a running daemon out of readiness", async () => {
  let lost = false;
  let status: ((req: Request) => Response) | undefined;
  const probe = (path: string) => {
    if (!status) throw new Error("no pod listener");
    return status(new Request(`http://192.0.2.44/minsky-ops/${path}`)).status;
  };
  const snapshot = {
    [LIFECYCLE]: {
      lastStartedAt: new Date(START_MS).toISOString(),
      lastRunAt: new Date(START_MS).toISOString(),
      lastErrorAt: null,
    },
  };
  const daemon = startOpsLocalDaemon({
    port: 0,
    definitions: [
      {
        name: LIFECYCLE,
        envPrefix: LIFECYCLE_PREFIX,
        executeFlag: "PACKAGE_LIFECYCLE_EXECUTE",
        defaultIntervalMs: FIFTEEN_MINUTES_MS,
        tick: async () => {},
      },
    ],
    container: { close: async () => {} } as unknown as AppContainerInterface,
    env: {
      OPS_PROBE_POD_IP: "192.0.2.44",
      OPS_PROBE_SCHEDULE: JSON.stringify([{ name: LIFECYCLE, mode: "dry-run" }]),
      OPS_EXCLUSIVE_STATE: "true",
      OPS_REQUIRED_STATE_SHA256: "0".repeat(64),
      OPS_DISABLE_STALENESS_EXIT: "1",
    },
    serve: (settings) => {
      if (settings.hostname === "127.0.0.1") return Bun.serve(settings);
      status = settings.fetch;
      return { port: settings.port, stop() {} };
    },
    readHead: () => null,
    stateStore: {
      acquireExclusiveOwner: () => true,
      loadRequired: () => snapshot,
      load() {
        if (lost) throw new Error("gone");
        return snapshot;
      },
      save() {},
    },
    schedule: () => () => {},
    exit: () => {},
  });
  try {
    expect((await readHealth(daemon.port)).status).toBe(200);
    expect(probe("ready")).toBe(200);
    expect(probe("live")).toBe(200);
    lost = true;
    expect(probe("ready")).toBe(503);
    expect(probe("live")).toBe(503);
    expect((await readHealth(daemon.port)).status).toBe(503);
  } finally {
    await daemon.shutdown("test");
  }
});
