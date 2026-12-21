import { resolve } from "node:path";
import { homedir } from "node:os";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { describe, expect, test } from "bun:test";
import { opsDatabaseEnvironment } from "../../../packages/domain/src/capacity/local-history-store";
import { OPS_LOCAL_DAEMON_PORT } from "./local-daemon";
import { resolveLoopSettings } from "./loop-host";
import {
  createCalibrationTick,
  conductorLoops,
  createConductorTick,
  type Child,
} from "./conductor";

const refreshName = "capacity-claude-refresh";
const samplerName = "capacity-sampler";
const calibrationName = "capacity-calibration";
const nativeRole = "minsky_native_ops";
const loopback = "127.0.0.1";
const tray = { port: OPS_LOCAL_DAEMON_PORT, statePath: null };
const pin = ["/opt/claude", "1-2-3-4", "2.1.353"];
const enabled = JSON.stringify({ enabled: true, pin });
const sensitive = "sensitive-local-path";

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
    for (const marker of [enabled, JSON.stringify({ enabled: true, disabled: "client-missing" })]) {
      const loops = conductorLoops(tray, () => marker);
      expect(
        loops.map((loop) => [
          loop.name,
          resolveLoopSettings(loop, { [`${loop.envPrefix}_INTERVAL_MS`]: "1" }),
        ])
      ).toEqual([
        [samplerName, { enabled: true, intervalMs: 60_000 }],
        [calibrationName, { enabled: true, intervalMs: 3_600_000 }],
      ]);
    }
  });
});

describe("Conductor child lifecycle", () => {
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

  test("passes the pair to both scheduled readers and keeps refresh isolated", async () => {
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
      }
    );
    expect(loops.map((loop) => loop.name)).toEqual([samplerName, calibrationName, refreshName]);
    for (const loop of loops) await loop.tick({} as AppContainerInterface);
    const common = {
      HOME: homedir(),
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",
      CAPACITY_OPS: "1",
    };
    expect(calls.map((call) => call.env)).toEqual([
      { ...common, ...pair, CAPACITY_CLAUDE_DISABLED: "" },
      { ...common, ...pair },
      common,
    ]);
    const command = (script: string) => [
      process.argv[0],
      "--no-env-file",
      resolve(import.meta.dir, "../../../scripts", script),
    ];
    expect(calls.map((call) => call.argv)).toEqual([
      [...command("sample-capacity.ts"), ...pin],
      [...command("calibrate-capacity.ts"), "--evaluate", expect.stringMatching(/^\d+$/)],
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
    expect(loops.map((loop) => loop.name)).toEqual([samplerName, calibrationName, refreshName]);
    for (const { tick } of loops.slice(0, 2)) {
      await expect(tick({} as AppContainerInterface)).rejects.toThrow("Conductor child failed");
    }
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
    const passive = [samplerName, calibrationName];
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
