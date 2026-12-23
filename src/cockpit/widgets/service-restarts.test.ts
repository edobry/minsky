/**
 * The restart block both service status cards share: the restart-loop rule,
 * the payload projection, and the deploy configs' tray daemon names.
 */
import { describe, expect, test } from "bun:test";
import { join } from "path";
import type { RestartCountResult } from "@minsky/domain/deployment";
import { resolveDeploymentConfig } from "@minsky/domain/deployment/service-resolver";
import {
  combineRestartCounts,
  isRestartLoop,
  toRestartPayload,
  type ServiceRestartData,
} from "./service-restarts";
import { describeDeclaredTarget } from "./declared-target";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const CRASH_AT = "2026-12-19T22:30:54.123Z";

function data(over: Partial<ServiceRestartData> = {}): ServiceRestartData {
  return { restartCount24h: 0, restartCount1h: 0, ...over };
}

function counted(over: Partial<RestartCountResult> = {}): RestartCountResult {
  return { count: 0, windowHours: 1, since: "2026-12-19T21:40:00.000Z", byStatus: {}, ...over };
}

describe("isRestartLoop", () => {
  test("four crashes in the hour raise it", () => {
    expect(isRestartLoop(data({ restartCount1h: 4, crashCount1h: 4 }))).toBe(true);
  });

  test("four operator restarts in the hour do not: the source counted no crash", () => {
    expect(isRestartLoop(data({ restartCount1h: 4, crashCount1h: 0 }))).toBe(false);
  });

  test("three crashes are within bound", () => {
    expect(isRestartLoop(data({ restartCount1h: 9, crashCount1h: 3 }))).toBe(false);
  });

  test("a source that does not tell crashes apart is judged on every restart", () => {
    expect(isRestartLoop(data({ restartCount1h: 4 }))).toBe(true);
    expect(isRestartLoop(data({ restartCount1h: 3 }))).toBe(false);
  });

  test("an unknown count never raises it", () => {
    expect(isRestartLoop(data({ restartCount1h: null, crashCount1h: null }))).toBe(false);
    expect(isRestartLoop(data({ restartCount1h: null }))).toBe(false);
    expect(isRestartLoop(null)).toBe(false);
  });
});

describe("toRestartPayload", () => {
  test("no source is no block", () => {
    expect(toRestartPayload(null)).toBeNull();
  });

  test("a known count carries no unknown reason", () => {
    expect(toRestartPayload(data({ restartCount24h: 2, crashCount1h: 0 }))).toEqual({
      count24h: 2,
      unknownReason: null,
      loopBasis: "crashes",
      lastCrash: null,
    });
  });

  test("an unknown count carries its reason and is not zero", () => {
    const payload = toRestartPayload(
      data({
        restartCount24h: null,
        restartCount1h: null,
        crashCount1h: null,
        unknownReason: "the tray app has written no log on this machine",
      })
    );

    expect(payload?.count24h).toBeNull();
    expect(payload?.unknownReason).toContain("no log");
  });

  test("the last exit shows when its class was crash, whoever caused it", () => {
    const crash = { exitClass: "crash", cause: "unprompted", operator: false, at: CRASH_AT };

    expect(toRestartPayload(data({ lastExit: crash }))?.lastCrash).toEqual({
      exitClass: "crash",
      cause: "unprompted",
      at: CRASH_AT,
    });
    expect(
      toRestartPayload(data({ lastExit: { ...crash, exitClass: "clean-stop" } }))?.lastCrash
    ).toBeNull();
    expect(
      toRestartPayload(data({ lastExit: { ...crash, cause: "stale-adoption", operator: true } }))
        ?.lastCrash
    ).toEqual({ exitClass: "crash", cause: "stale-adoption", at: CRASH_AT });
    expect(toRestartPayload(data({ lastExit: null }))?.lastCrash).toBeNull();
  });

  test("a source with no crash count is labelled as counting restarts", () => {
    expect(toRestartPayload(data({ restartCount24h: 5 }))?.loopBasis).toBe("restarts");
  });
});

describe("combineRestartCounts", () => {
  test("a platform that reports deployment records yields counts and no crash fields", () => {
    const combined = combineRestartCounts(
      counted({ count: 6, windowHours: 24 }),
      counted({ count: 2 })
    );

    expect(combined.restartCount24h).toBe(6);
    expect(combined.restartCount1h).toBe(2);
    expect("crashCount1h" in combined).toBe(false);
    expect("lastExit" in combined).toBe(false);
    expect(combined.unknownReason).toBeNull();
  });

  test("the tray-log source yields the crash count of the loop window and the last exit", () => {
    const lastExit = { exitClass: "crash", cause: "unprompted", operator: false, at: CRASH_AT };
    const combined = combineRestartCounts(
      counted({ count: 7, windowHours: 24, crashCount: 5, lastExit }),
      counted({ count: 4, crashCount: 1, lastExit })
    );

    expect(combined.restartCount24h).toBe(7);
    expect(combined.crashCount1h).toBe(1);
    expect(combined.lastExit).toEqual(lastExit);
  });

  test("an unknown answer keeps its reason and its nulls", () => {
    const unknown = counted({
      count: null,
      crashCount: null,
      lastExit: null,
      unknownReason: "the tray app has written no log on this machine",
    });
    const combined = combineRestartCounts(unknown, unknown);

    expect(combined.restartCount24h).toBeNull();
    expect(combined.crashCount1h).toBeNull();
    expect(combined.unknownReason).toContain("no log");
    expect(isRestartLoop(combined)).toBe(false);
  });
});

describe("the tray daemon each local service declares", () => {
  // The names are the `daemon` values the tray writes (cockpit-tray/README.md, "Tray log").
  const EXPECTED: Record<string, string> = {
    cockpit: "cockpit",
    "minsky-mcp": "mcp",
  };

  for (const [service, daemon] of Object.entries(EXPECTED)) {
    test(`${service} is supervised as "${daemon}"`, async () => {
      const { config } = await resolveDeploymentConfig(service, REPO_ROOT);

      expect(config.local?.trayDaemon).toBe(daemon);
    });
  }

  test("the reviewer names none: it runs in the cluster, which the tray does not supervise", async () => {
    const { config } = await resolveDeploymentConfig("reviewer", REPO_ROOT);

    // Read by the adapter and the cards as "unknown", with no restart bound.
    expect(config.local?.trayDaemon).toBeUndefined();
    expect(describeDeclaredTarget(config).restartExpectedWithinSeconds).toBeNull();
    // No restart to offer either: a new version arrives as an image.
    expect(describeDeclaredTarget(config).restartCommand).toBeNull();
    expect(describeDeclaredTarget(config).remedy).toContain("Local production");
  });
});
