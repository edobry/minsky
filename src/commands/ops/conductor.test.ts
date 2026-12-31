import { Database } from "bun:sqlite";
import { getLoggableErrorSummary } from "../../../packages/domain/src/schemas/error";
import { coordinationJournal } from "../../../packages/domain/src/capacity/coordination-journal";
import {
  emptyCoordination,
  type CoordinationState,
} from "../../../packages/domain/src/capacity/coordination-cycle";
import { resolve } from "node:path";
import { homedir } from "node:os";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { describe, expect, test } from "bun:test";
import { opsDatabaseEnvironment } from "../../../packages/domain/src/capacity/local-history-store";
import { NOTICES_INCOMPLETE_EXIT } from "../../../packages/domain/src/capacity/notice-outbox";
import { OPS_LOCAL_DAEMON_PORT } from "./local-daemon";
import { createOpsLoopHost, resolveLoopSettings, type PersistedState } from "./loop-host";
import {
  REFRESH_DEADLINES,
  REFRESH_HOST_RESERVE_MS,
  REFRESH_MIN_USAGE_MS,
  REFRESH_TICK_BUDGET_MS,
  REFRESH_TICK_WATCHDOG_MS,
  REFRESH_USAGE_ENV,
  refreshWatchdogMs,
} from "../../../packages/domain/src/capacity/claude-refresh";
import {
  createCalibrationTick,
  conductorLoops,
  createConductorTick,
  createNoticesTick,
  createRefreshTick,
  type Child,
  capacityHelper,
} from "./conductor";

describe("Mac Ops helper programs", () => {
  test("a packaged daemon runs only its own release's compiled helper", () => {
    expect(capacityHelper("/release/dist", "sample-capacity.ts", true)).toBe(
      "/release/dist/ops/sample-capacity.js"
    );
  });

  test("a source daemon keeps its development scripts", () => {
    expect(capacityHelper("/source/src/commands/ops", "notice-capacity.ts", false)).toBe(
      "/source/scripts/notice-capacity.ts"
    );
  });
});

const refreshName = "capacity-claude-refresh";
const samplerName = "capacity-sampler";
const calibrationName = "capacity-calibration";
const noticesName = "capacity-notices";
const paceName = "capacity-codex-pace";
const paceScript = "assess-codex-reset.ts";
const resetsName = "capacity-codex-resets";
const resetsScript = "check-codex-reset.ts";
const nativeRole = "minsky_native_ops";
const loopback = "127.0.0.1";
const tray = { port: OPS_LOCAL_DAEMON_PORT, statePath: null };
const pin = ["/opt/claude", "1-2-3-4", "2.1.353"];
const enabled = JSON.stringify({ enabled: true, pin });

test("only a verified Mac build spawns the packaged calibration program", async () => {
  const spawn = async (revision: string | null) => {
    const seen: string[][] = [];
    const jobs = conductorLoops(
      tray,
      () => enabled,
      () => false,
      () => ({}),
      (argv) => {
        seen.push(argv);
        return { exited: Promise.resolve(0), send: () => {}, kill: () => {} };
      },
      () => 123,
      async () => {},
      revision
    );
    const job = jobs.find((loop) => loop.name === calibrationName);
    if (!job) throw new Error("missing calibration");
    await job.tick({} as AppContainerInterface);
    return seen;
  };
  const args = ["--evaluate", expect.stringMatching(/^\d+$/)];
  expect(await spawn(null)).toEqual([
    [
      process.argv[0],
      "--no-env-file",
      resolve(import.meta.dir, "../../../scripts/calibrate-capacity.ts"),
      ...args,
    ],
  ]);
  expect(await spawn("c".repeat(40))).toEqual([
    [
      process.argv[0],
      "--no-env-file",
      "--no-install",
      resolve(import.meta.dir, "ops/calibrate-capacity.js"),
      ...args,
    ],
  ]);
});
const sensitive = "sensitive-local-path";
const childFailed = "Conductor child failed";

describe("local Conductor enrollment", () => {
  test("only the tray daemon reads its private opt-in", () => {
    for (const settings of [
      { ...tray, port: 1 },
      { ...tray, statePath: "/test" },
    ]) {
      expect(
        conductorLoops(settings, () => {
          throw new Error("unexpected read");
        })
      ).toEqual([]);
    }
    for (const marker of [
      null,
      "",
      "{}",
      JSON.stringify({ enabled: false, pin }),
      JSON.stringify({ enabled: true, pin: ["relative", ...pin.slice(1)] }),
      JSON.stringify({ enabled: true, pin: [pin[0], "bad", pin[2]] }),
    ]) {
      expect(conductorLoops(tray, () => marker)).toEqual([]);
    }
  });

  test("enrolls independent fixed schedules, even when Claude is unavailable", () => {
    const enrolledOn = {
      enabled: true,
      mode: "live" as const,
      source: "enrollment" as const,
      sourceDetail: "local enrollment",
    };
    for (const marker of [enabled, JSON.stringify({ enabled: true, disabled: "client-missing" })]) {
      const loops = conductorLoops(tray, () => marker);
      expect(
        loops.map((loop) => [
          loop.name,
          resolveLoopSettings(loop, { [`${loop.envPrefix}_INTERVAL_MS`]: "1" }),
        ])
      ).toEqual([
        [samplerName, { ...enrolledOn, intervalMs: 60_000 }],
        [calibrationName, { ...enrolledOn, intervalMs: 3_600_000 }],
        [noticesName, { ...enrolledOn, intervalMs: 60_000 }],
        // Public reset notices have their own clock and never consume a sampler tick.
        [resetsName, { ...enrolledOn, intervalMs: 60_000 }],
        [paceName, { ...enrolledOn, intervalMs: 60_000 }],
      ]);
    }
  });
});

describe("Conductor child lifecycle", () => {
  test("the public reader reports failures and runs again without a database", async () => {
    let publicChecks = 0;
    const loops = conductorLoops(
      tray,
      () => enabled,
      () => false,
      () => null,
      (argv) => {
        if (argv[2]?.endsWith(`/${resetsScript}`)) publicChecks++;
        return { exited: Promise.resolve(publicChecks === 1 ? 1 : 0), send() {}, kill() {} };
      }
    );
    const resets = loops.find((loop) => loop.name === resetsName);
    if (!resets) throw new Error("missing reset reader");
    await expect(resets.tick({} as AppContainerInterface)).rejects.toThrow(
      /^Conductor child failed$/
    );
    await resets.tick({} as AppContainerInterface);
    expect(publicChecks).toBe(2);
  });

  test("does not echo spawn errors or treat abnormal exit as success", async () => {
    const failed = createConductorTick(() => {
      throw new Error(sensitive);
    }, 1000);
    await expect(failed()).rejects.toThrow(/^Conductor child failed$/);
    const exited = createConductorTick(
      () => ({ exited: Promise.resolve(1), send() {}, kill() {} }),
      1000
    );
    await expect(exited()).rejects.toThrow(/^Conductor child failed$/);
  });
  test("kills stalled work and prevents overlapping starts", async () => {
    let killed = 0;
    const tick = createConductorTick(
      () => ({
        exited: new Promise<number>(() => {}),
        send() {},
        kill() {
          killed++;
        },
      }),
      10
    );
    const pending = tick();
    await expect(tick()).rejects.toThrow("already running");
    await expect(pending).rejects.toThrow("deadline");
    expect(killed).toBe(1);
  });
  test("a later tick resumes overflow and exhaustion retires the child", async () => {
    let starts = 0;
    const tick = createConductorTick((onPage) => {
      starts++;
      const { promise, resolve } = Promise.withResolvers<number>();
      const child: Child = {
        exited: promise,
        send() {
          resolve(0);
        },
        kill() {
          resolve(1);
        },
      };
      queueMicrotask(() => onPage(true));
      return child;
    }, 1000);
    await tick();
    await tick();
    expect(starts).toBe(1);
    await tick();
    expect(starts).toBe(2);
  });
});

describe("the notices tick", () => {
  const exiting = (code: number): Child => ({
    exited: Promise.resolve(code),
    send() {},
    kill() {},
  });
  const run = async (child: () => Child, deliver: () => Promise<void> = async () => {}) => {
    let deliveries = 0;
    const tick = createNoticesTick(child, () => {
      deliveries++;
      return deliver();
    });
    const failure = await tick().then(
      () => null,
      (error: Error) => error.message
    );
    return { deliveries, failure };
  };

  test("sends after a complete check", async () => {
    expect(await run(() => exiting(0))).toEqual({ deliveries: 1, failure: null });
  });

  test("sends what an incomplete check filed, and still fails", async () => {
    expect(await run(() => exiting(NOTICES_INCOMPLETE_EXIT))).toEqual({
      deliveries: 1,
      failure: childFailed,
    });
  });

  test("sends nothing when the check itself failed or never started", async () => {
    expect(await run(() => exiting(1))).toEqual({ deliveries: 0, failure: childFailed });
    const unspawned = () => {
      throw new Error(sensitive);
    };
    expect(await run(unspawned)).toEqual({ deliveries: 0, failure: childFailed });
  });

  test("a failed job still captures local evidence without delivery or a scheduling comparison", async () => {
    const failedSpawn = () => {
      throw new Error(sensitive);
    };
    for (const spawn of [() => exiting(1), failedSpawn]) {
      const work: string[] = [];
      const tick = createNoticesTick(
        spawn,
        async () => {
          work.push("send");
        },
        async () => {
          work.push("compare");
        },
        async () => {
          work.push("record");
        }
      );
      await expect(tick()).rejects.toThrow(/^Conductor child failed$/);
      expect(work).toEqual(["record"]);
    }
  });

  test.each([1, NOTICES_INCOMPLETE_EXIT])(
    "a secondary failure preserves the original child error for exit %i",
    async (code) => {
      const secondary = async () => {
        throw new Error(sensitive);
      };
      const events: string[] = [];
      const tick = createNoticesTick(
        () => exiting(code),
        async () => {
          events.push("deliver");
          await secondary();
        },
        async () => {
          events.push("compare");
        },
        async () => {
          events.push("record");
          await secondary();
        }
      );
      const failure: unknown = await tick().catch((error: unknown) => error);
      const stage = code === 1 ? "record" : "deliver";
      expect(failure).toMatchObject({
        message: childFailed,
        secondaryFailure: { stage, reason: "failed" },
      });
      const summary = getLoggableErrorSummary(failure);
      expect(summary).toContain(childFailed);
      expect(summary).toContain(`Conductor notice ${stage} failed`);
      expect(summary).not.toContain(sensitive);
      expect(JSON.stringify(failure)).not.toContain(sensitive);
      expect(events).toEqual([stage]);
    }
  );

  test("an undelivered message fails the tick", async () => {
    const failure = "Conductor notice retry: not-configured";
    const deliver = () => Promise.reject(new Error(failure));
    expect(await run(() => exiting(0), deliver)).toEqual({ deliveries: 1, failure });
  });

  test("runs the injected comparison inside the existing loop with no new child or operational send", async () => {
    using db = new Database(":memory:");
    const holder = {
      holder: "office",
      identity: { issuer: "guide", tenure: "one", generation: "1" },
    };
    const journal = coordinationJournal(db, {
      expected: holder,
      initial: emptyCoordination,
      current: () => holder,
      decode: (row) => row as CoordinationState,
    });
    const at = Date.UTC(2026, 11, 30, 1);
    const observations: string[] = [];
    const loops = conductorLoops(
      tray,
      () => enabled,
      () => false,
      () => ({}),
      () => {
        observations.push("child");
        return exiting(0);
      },
      () => at,
      () => {
        observations.push("deliver");
        return Promise.resolve();
      },
      null,
      {
        journal,
        interchat: null,
        read: () => {
          observations.push("compare");
          return Promise.resolve({
            operationId: "night",
            programs: [],
            events: [],
            audiences: [],
            current: [],
            duties: [],
            holds: [],
            evidence: [],
            pace: { now: at, directions: [], checks: [], duties: [], notice: null },
            queue: {
              identity: holder.identity,
              evidenceId: "bound",
              pace: "paused",
              requirements: [],
              offerExpiresAt: at + 1_000,
              input: { assessedAt: at, jobs: [], resources: [], holds: [] },
            },
          });
        },
      }
    );
    const loop = loops.find((item) => item.name === noticesName);
    await loop?.tick({} as AppContainerInterface);
    expect(observations).toEqual(["child", "deliver", "compare"]);
    expect(journal.current()).toMatchObject({
      revision: 1,
      state: {
        schedule: { uses: [] },
        report: { admission: "held", proposals: 0 },
      },
    });
  });

  test("compares once after notice delivery without starting another job", async () => {
    const events: string[] = [];
    const loops = conductorLoops(
      tray,
      () => enabled,
      () => false,
      () => ({}),
      () => {
        events.push("evaluate");
        return exiting(0);
      },
      () => 1_000,
      async () => {
        events.push("deliver");
      },
      null,
      async () => {
        events.push("compare");
      }
    );
    const notices = loops.find((loop) => loop.name === noticesName);
    await notices?.tick({} as AppContainerInterface);
    expect(events).toEqual(["evaluate", "deliver", "compare"]);
  });

  test("keeps the comparison pending until notice delivery settles", async () => {
    const entered = Promise.withResolvers<void>();
    const delivery = Promise.withResolvers<void>();
    let comparisons = 0;
    const tick = createNoticesTick(
      () => exiting(0),
      () => {
        entered.resolve();
        return delivery.promise;
      },
      () => {
        comparisons++;
        return Promise.resolve();
      }
    );
    const running = tick();
    await entered.promise;
    expect(comparisons).toBe(0);
    delivery.resolve();
    await running;
    expect(comparisons).toBe(1);
  });

  test("an incomplete or failed check cannot authorize a new comparison", async () => {
    for (const code of [NOTICES_INCOMPLETE_EXIT, 1]) {
      const events: string[] = [];
      const tick = createNoticesTick(
        () => exiting(code),
        () => {
          events.push("deliver");
          return Promise.resolve();
        },
        () => {
          events.push("compare");
          return Promise.resolve();
        }
      );
      await expect(tick()).rejects.toThrow(childFailed);
      expect(events).toEqual(code === NOTICES_INCOMPLETE_EXIT ? ["deliver"] : []);
    }
  });

  test("a delivery failure leaves the comparison untouched", async () => {
    let compared = false;
    const tick = createNoticesTick(
      () => exiting(0),
      () => Promise.reject(new Error("missing receiver")),
      () => {
        compared = true;
        return Promise.resolve();
      }
    );
    await expect(tick()).rejects.toThrow("missing receiver");
    expect(compared).toBe(false);
  });

  test("reports a comparison failure without repeating the delivery", async () => {
    let delivered = 0;
    const tick = createNoticesTick(
      () => exiting(0),
      () => {
        delivered++;
        return Promise.resolve();
      },
      () => Promise.reject(new Error("comparison unavailable"))
    );
    await expect(tick()).rejects.toThrow("comparison unavailable");
    expect(delivered).toBe(1);
  });

  test("an injected enrollment never reaches the real channel", async () => {
    const loops = conductorLoops(
      tray,
      () => enabled,
      () => false,
      () => ({}),
      () => exiting(0)
    );
    const notices = loops.find((loop) => loop.name === noticesName);
    await expect(notices?.tick({} as AppContainerInterface)).rejects.toThrow(
      "no notice delivery injected"
    );
  });
});

test("the deadline targets the evaluator directly with a fresh cutoff per tick", async () => {
  let now = 1000;
  const launches: string[][] = [];
  const tick = createCalibrationTick(
    (args) => {
      launches.push(args);
      return { exited: Promise.resolve(0), send() {}, kill() {} };
    },
    () => now
  );
  await tick();
  now += 3_600_000;
  await tick();
  expect(launches).toEqual([
    ["--evaluate", "1000"],
    ["--evaluate", "3601000"],
  ]);
});

describe("restricted database identity for scheduled children", () => {
  const dir = "/private/fixture";
  const deps = {
    isDirectory: () => true,
    readFile: (path: string) => {
      const kind = path.endsWith(".key") ? "PRIVATE KEY" : "CERTIFICATE";
      return `-----BEGIN ${kind}-----\nQ0E=\n-----END ${kind}-----`;
    },
  };
  const dsn = (role: string, host = loopback, query = "sslmode=verify-full") =>
    `postgres://${role}:fixture-pw@${host}:30123/minsky?${query}`;
  const env = (url: string | undefined, tls: string | undefined = dir) => ({
    MINSKY_PERSISTENCE_POSTGRES_URL: url,
    MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: tls,
    // A conflicting legacy route that must never be forwarded.
    MINSKY_POSTGRES_URL: "postgres://legacy:legacy-pw@db.example:5432/legacy",
    DATABASE_URL: "postgres://legacy:legacy-pw@db.example:5432/legacy",
    UNRELATED_SECRET: "unrelated",
  });

  test("accepts exactly the restricted role pair and forwards nothing else", () => {
    const url = dsn(nativeRole);
    expect(opsDatabaseEnvironment(env(url), deps)).toEqual({
      MINSKY_PERSISTENCE_POSTGRES_URL: url,
      MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: dir,
    });
  });

  test("keeps the managed commit policy on scheduled writers and refuses incomplete opt-in", () => {
    const flag = "MINSKY_PERSISTENCE_POSTGRES_REQUIRE_SYNC_COMMIT";
    const url = dsn(nativeRole);
    expect(opsDatabaseEnvironment({ ...env(url), [flag]: "true" }, deps)).toEqual({
      MINSKY_PERSISTENCE_POSTGRES_URL: url,
      MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: dir,
      [flag]: "true",
    });
    expect(opsDatabaseEnvironment({ [flag]: "true" }, deps)).toBeNull();
    expect(opsDatabaseEnvironment({ [flag]: "" }, deps)).toBeNull();
  });

  test("legacy deployments without the TLS opt-in carry no database variables", () => {
    const { MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: _tls, ...legacy } = env(dsn("legacy_role"));
    expect(opsDatabaseEnvironment(legacy, deps)).toEqual({});
    expect(opsDatabaseEnvironment({}, deps)).toEqual({});
  });

  test("ignores stale legacy overrides before TLS selection", () => {
    for (const url of ["not a url", "postgres://%zz@localhost/legacy"]) {
      expect(opsDatabaseEnvironment({ MINSKY_PERSISTENCE_POSTGRES_URL: url }, deps)).toEqual({});
    }
  });

  test("passes the pair to the scheduled readers and keeps refresh isolated", async () => {
    const pair = opsDatabaseEnvironment(env(dsn(nativeRole)), deps);
    const calls: { argv: string[]; env: Record<string, string> }[] = [];
    const loops = conductorLoops(
      tray,
      () => enabled,
      () => true,
      () => pair,
      (argv, options) => {
        calls.push({ argv, env: options.env });
        return { exited: Promise.resolve(0), send: () => {}, kill: () => {} };
      },
      Date.now,
      async () => {}
    );
    expect(loops.map((loop) => loop.name)).toEqual([
      samplerName,
      calibrationName,
      noticesName,
      resetsName,
      paceName,
      refreshName,
    ]);
    for (const loop of loops) await loop.tick({} as AppContainerInterface);
    const common = {
      HOME: homedir(),
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",
      CAPACITY_OPS: "1",
    };
    expect(calls.map((call) => call.env)).toEqual([
      { ...common, ...pair, CAPACITY_CLAUDE_DISABLED: "" },
      { ...common, ...pair },
      { ...common, ...pair },
      // The public reader gets neither the database pair nor the private client pin.
      common,
      { ...common, ...pair },
      // Refresh gets no database pair; only its per-tick usage wait is added.
      { ...common, [REFRESH_USAGE_ENV]: String(REFRESH_DEADLINES.usageMs) },
    ]);
    const command = (script: string) => [
      process.argv[0],
      "--no-env-file",
      resolve(import.meta.dir, "../../../scripts", script),
    ];
    expect(calls.map((call) => call.argv)).toEqual([
      [...command("sample-capacity.ts"), ...pin],
      [...command("calibrate-capacity.ts"), "--evaluate", expect.stringMatching(/^\d+$/)],
      command("notice-capacity.ts"),
      command(resetsScript),
      command(paceScript),
      [...command("refresh-claude-usage.ts"), "--tick", ...pin],
    ]);
  });

  test("fails closed on every malformed or foreign identity", () => {
    const bad = [
      env(undefined),
      env(""),
      env(dsn(nativeRole).replace("/minsky?", "/other?")),
      env(dsn(nativeRole).replace(":30123", ":6543")),
      env(dsn(nativeRole, "localhost")),
      env(dsn("minsky_mcp")),
      env(dsn("postgres")),
      env(dsn(nativeRole, "db.example")),
      env(dsn(nativeRole, loopback, "sslmode=require")),
      env(dsn(nativeRole).split("?")[0]),
      env("not a url"),
      env(dsn(nativeRole), "relative/dir"),
    ];
    for (const source of bad) expect(opsDatabaseEnvironment(source, deps)).toBeNull();
    expect(
      opsDatabaseEnvironment(env(dsn(nativeRole)), { ...deps, isDirectory: () => false })
    ).toBeNull();
    expect(
      opsDatabaseEnvironment(env(dsn(nativeRole)), {
        ...deps,
        readFile: () => {
          throw new Error("fixture-pw");
        },
      })
    ).toBeNull();
  });

  test("a restricted login without TLS must never use legacy configuration", () => {
    expect(
      opsDatabaseEnvironment({ MINSKY_PERSISTENCE_POSTGRES_URL: dsn(nativeRole) }, deps)
    ).toBeNull();
  });

  test("malformed settings cannot silently remove jobs or disable provider refresh", async () => {
    const loops = conductorLoops(
      tray,
      () => enabled,
      () => true,
      () => null
    );
    expect(loops.map((loop) => loop.name)).toEqual([
      samplerName,
      calibrationName,
      noticesName,
      resetsName,
      paceName,
      refreshName,
    ]);
    for (const { tick } of loops.filter(
      (loop) => loop.name !== refreshName && loop.name !== resetsName
    )) {
      await expect(tick({} as AppContainerInterface)).rejects.toThrow(childFailed);
    }
  });
});

/** Run `body` while recording every timer delay armed, then restore the real timer. */
async function recordingTimers<T>(
  body: () => Promise<T>
): Promise<{ result: T; delays: number[] }> {
  const delays: number[] = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    return real(fn, ms);
  }) as typeof setTimeout;
  try {
    return { result: await body(), delays };
  } finally {
    globalThis.setTimeout = real;
  }
}

describe("the Claude refresh budget runs from the host's claim", () => {
  const START = Date.parse("2026-12-21T21:56:00.000Z");

  /** The real refresh loop on the real loop host, with Ops setup taking `setupMs`. */
  async function scheduledTick(setupMs: number) {
    const clock = { nowMs: START };
    const spawned: Record<string, string>[] = [];
    const loops = conductorLoops(
      tray,
      () => enabled,
      () => true,
      () => ({}),
      (_argv, options) => {
        spawned.push(options.env);
        return { exited: Promise.resolve(0), send() {}, kill() {} };
      },
      () => clock.nowMs
    );
    const refresh = loops.find((loop) => loop.name === refreshName);
    if (!refresh) throw new Error("refresh loop not enrolled");
    let saved: PersistedState = {};
    const host = createOpsLoopHost({
      definitions: [refresh],
      buildContainer: async () => {
        clock.nowMs += setupMs;
        return {} as AppContainerInterface;
      },
      schedule: () => () => {},
      env: {},
      stateStore: {
        load: () => structuredClone(saved),
        save: (state) => {
          saved = structuredClone(state);
        },
      },
      now: () => clock.nowMs,
      pid: 4242,
      isProcessAlive: () => true,
    });
    const { result, delays } = await recordingTimers(() => host.attempt(refreshName));
    return { result, delays, spawned, saved };
  }

  test("a 2 s container build comes out of the usage wait and the watchdog", async () => {
    const { result, delays, spawned } = await scheduledTick(2_000);
    expect(result).toEqual({ ok: true });
    const usageMs = REFRESH_DEADLINES.usageMs - 2_000;
    expect(spawned.map((env) => env[REFRESH_USAGE_ENV])).toEqual([String(usageMs)]);
    const watchdogMs = refreshWatchdogMs(usageMs);
    expect(delays).toContain(watchdogMs);
    expect(delays).not.toContain(REFRESH_TICK_WATCHDOG_MS);
    // Setup, the watchdog and the outcome record all end before the next due check.
    expect(2_000 + watchdogMs + REFRESH_HOST_RESERVE_MS).toBeLessThanOrEqual(
      REFRESH_TICK_BUDGET_MS
    );
  });

  test("with no setup the tick gets the full wait", async () => {
    const { delays, spawned } = await scheduledTick(0);
    expect(spawned.map((env) => env[REFRESH_USAGE_ENV])).toEqual([
      String(REFRESH_DEADLINES.usageMs),
    ]);
    expect(delays).toContain(REFRESH_TICK_WATCHDOG_MS);
  });

  test("setup that leaves less than the minimum wait starts no helper", async () => {
    const setupMs = REFRESH_DEADLINES.usageMs - REFRESH_MIN_USAGE_MS + 1;
    const { result, spawned, saved } = await scheduledTick(setupMs);
    expect(result).toEqual({ ok: false });
    expect(spawned).toEqual([]);
    // Recorded as a failed attempt, so the next minute tries again.
    expect(saved[refreshName]?.lastErrorAt).toBeTruthy();
    // The boundary itself still launches, with exactly the minimum wait.
    const edge = await scheduledTick(setupMs - 1);
    expect(edge.spawned.map((env) => env[REFRESH_USAGE_ENV])).toEqual([
      String(REFRESH_MIN_USAGE_MS),
    ]);
  });

  test("an exhausted budget never disturbs a refresh already in flight", async () => {
    let clock = START;
    const usages: number[] = [];
    const exit = Promise.withResolvers<number>();
    const tick = createRefreshTick(
      (_onPage, usageMs) => {
        usages.push(usageMs);
        return { exited: exit.promise, send() {}, kill() {} };
      },
      () => clock
    );
    const first = tick(undefined, { claimedAtMs: START });
    clock += 1_000;
    await expect(tick(undefined, { claimedAtMs: START + 1_000 })).rejects.toThrow(
      "already running"
    );
    clock += 60_000;
    await expect(tick(undefined, { claimedAtMs: START })).rejects.toThrow(
      "Conductor tick budget exhausted"
    );
    exit.resolve(0);
    await first;
    expect(usages).toEqual([REFRESH_DEADLINES.usageMs]);
  });
});

describe("Claude usage enrollment", () => {
  test("only adds the adaptive job with an explicit separate opt-in and pinned Claude", () => {
    const names = (marker: string) =>
      conductorLoops(
        tray,
        () => marker,
        () => true
      ).map((loop) => loop.name);
    const passive = [samplerName, calibrationName, noticesName, resetsName, paceName];
    expect(names(enabled)).toEqual([...passive, refreshName]);
    expect(names(JSON.stringify({ enabled: true, disabled: "client-missing" }))).toEqual(passive);
    expect(
      conductorLoops(
        { ...tray, port: 2 },
        () => enabled,
        () => true
      )
    ).toEqual([]);
  });
});
