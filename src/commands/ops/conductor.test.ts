import { describe, expect, test } from "bun:test";
import { OPS_LOCAL_DAEMON_PORT } from "./local-daemon";
import { resolveLoopSettings } from "./loop-host";
import {
  createCalibrationTick,
  conductorLoops,
  createConductorTick,
  type Child,
} from "./conductor";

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
        ["capacity-sampler", { enabled: true, intervalMs: 60_000 }],
        ["capacity-calibration", { enabled: true, intervalMs: 3_600_000 }],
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

describe("Claude usage enrollment", () => {
  test("only adds the adaptive job with an explicit separate opt-in and pinned Claude", () => {
    const names = (marker: string) =>
      conductorLoops(
        tray,
        () => marker,
        () => true
      ).map((loop) => loop.name);
    const passive = ["capacity-sampler", "capacity-calibration"];
    expect(names(enabled)).toEqual([...passive, "capacity-claude-refresh"]);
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
