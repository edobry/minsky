/**
 * Unit tests for the MCP-server status widget (mt#2077).
 *
 * Exercises createMcpServerStatusWidget() with injected IO seams so the probe,
 * deployment domain, and history store are all faked — no network, no Railway.
 * Covers the v1 acceptance behaviors: healthy render (7 fields), M1 (health
 * failing >60s), M2 (failed deploy), graceful degradation.
 */

import { describe, test, expect } from "bun:test";
import {
  createMcpServerStatusWidget,
  FALLBACK_MCP_HEALTH_URL,
  type DeploymentData,
  type McpServerStatusDeps,
  type McpServerStatusPayload,
  type MetricsData,
  type ProbeResult,
} from "./mcp-server-status";
import type { ProbeHistory, ProbeSample } from "../mcp-probe-history";
import { UNREADABLE_TARGET, type DeclaredTarget } from "./declared-target";

const WIDGET_ID = "mcp-server-status";
const NOW = 1_000_000_000;
const SECOND = 1000;
const RAILWAY_REMEDY = "Check Railway logs.";
const TEST_URL = "http://127.0.0.1:48765/health";
const LOCAL_TARGET: DeclaredTarget = {
  platform: "local",
  healthUrl: TEST_URL,
  remedy: "Restart the local daemon: minsky mcp restart --execute.",
  processHealthUrl: TEST_URL,
  publicHealthUrl: null,
  restartCommand: "minsky mcp restart --execute",
  restartExpectedWithinSeconds: 120,
};

function isoAt(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

function makeDeps(over: Partial<McpServerStatusDeps> = {}): {
  deps: McpServerStatusDeps;
  written: { current: ProbeHistory };
} {
  const written = { current: { samples: [] as ProbeSample[] } as ProbeHistory };
  const deps: McpServerStatusDeps = {
    resolveTarget: async () => LOCAL_TARGET,
    probeHealth: async (): Promise<ProbeResult> => ({ ok: true, statusCode: 200 }),
    getDeploymentData: async (): Promise<DeploymentData | null> => null,
    getMetricsData: async (): Promise<MetricsData | null> => null,
    readHistory: () => ({ samples: [] }),
    writeHistory: (h) => {
      written.current = h;
    },
    now: () => NOW,
    ...over,
  };
  return { deps, written };
}

async function run(deps: McpServerStatusDeps): Promise<McpServerStatusPayload> {
  const widget = createMcpServerStatusWidget(deps);
  const data = await widget.fetch({ id: WIDGET_ID });
  expect(data.state).toBe("ok");
  if (data.state !== "ok") throw new Error("expected ok");
  return data.payload as McpServerStatusPayload;
}

function healthyDeploy(): DeploymentData {
  return {
    commitHash: "abcdef1234567890",
    commitMessage: "feat: ship it",
    lastDeployAt: isoAt(-5 * 60 * SECOND),
    status: "SUCCESS",
    recentErrors: [],
  };
}

describe("widget identity", () => {
  test("declares id, title, and 30s polling", () => {
    const widget = createMcpServerStatusWidget(makeDeps().deps);
    expect(widget.id).toBe(WIDGET_ID);
    expect(widget.updateMode).toEqual({ type: "polling", intervalMs: 30_000 });
  });
});

describe("healthy state (acceptance test 1)", () => {
  test("renders all 7 reachable fields with no anomalies", async () => {
    const { deps } = makeDeps({
      probeHealth: async () => ({ ok: true, statusCode: 200 }),
      getDeploymentData: async () => healthyDeploy(),
    });
    const payload = await run(deps);

    // Field 1: health ping
    expect(payload.health.ok).toBe(true);
    expect(payload.health.statusCode).toBe(200);
    // Field 2: last downtime — none yet
    expect(payload.lastDowntimeAt).toBeNull();
    // Field 3: uptime — 100% (single ok sample)
    expect(payload.uptime24hPct).toBe(100);
    // Fields 4-6: deploy commit / time / outcome
    expect(payload.deploy?.commitHash).toBe("abcdef1234567890");
    expect(payload.deploy?.status).toBe("SUCCESS");
    expect(payload.deploy?.lastDeployAt).toBe(isoAt(-5 * 60 * SECOND));
    // Field 7: recent errors
    expect(payload.recentErrors).toEqual([]);
    // No anomalies
    expect(payload.anomalies).toEqual({
      m1HealthFailing: false,
      m2DeployFailed: false,
      m3RestartLoop: false,
      m5RestartOverdue: false,
      m6SchemaNotCurrent: false,
      m7PublicUnreachable: false,
    });
  });

  test("persists the probe sample to history", async () => {
    const { deps, written } = makeDeps({
      probeHealth: async () => ({ ok: true, statusCode: 200 }),
    });
    await run(deps);
    expect(written.current.samples.length).toBe(1);
    expect(written.current.samples[0]?.ok).toBe(true);
  });
});

describe("M1 — health-check failing (acceptance test 2)", () => {
  test("a single fresh failure does NOT fire M1 (<60s)", async () => {
    const { deps } = makeDeps({
      probeHealth: async () => ({ ok: false, statusCode: null }),
      readHistory: () => ({ samples: [] }),
    });
    const payload = await run(deps);
    expect(payload.health.ok).toBe(false);
    expect(payload.anomalies.m1HealthFailing).toBe(false);
  });

  test("fires M1 once the failing run exceeds 60s", async () => {
    const { deps } = makeDeps({
      probeHealth: async () => ({ ok: false, statusCode: 503 }),
      // Prior failures starting 70s ago; the current probe extends the run.
      readHistory: () => ({
        url: TEST_URL,
        samples: [
          { at: isoAt(-70 * SECOND), ok: false, statusCode: 503 },
          { at: isoAt(-40 * SECOND), ok: false, statusCode: 503 },
        ],
      }),
    });
    const payload = await run(deps);
    expect(payload.anomalies.m1HealthFailing).toBe(true);
    expect(payload.health.consecutiveFailureMs).toBe(70 * SECOND);
    expect(payload.lastDowntimeAt).toBe(isoAt(0));
  });

  test("does not crash when deployment data is unavailable during an outage", async () => {
    const { deps } = makeDeps({
      probeHealth: async () => ({ ok: false, statusCode: null }),
      getDeploymentData: async () => {
        throw new Error("railway unreachable");
      },
    });
    const payload = await run(deps);
    expect(payload.deploy).toBeNull();
    expect(payload.recentErrors).toEqual([]);
    expect(payload.health.ok).toBe(false);
  });
});

describe("M2 — recent deploy failed (acceptance test 3)", () => {
  test("fires M2 when the latest deploy outcome is not SUCCESS", async () => {
    const { deps } = makeDeps({
      probeHealth: async () => ({ ok: true, statusCode: 200 }),
      getDeploymentData: async () => ({ ...healthyDeploy(), status: "FAILED" }),
    });
    const payload = await run(deps);
    expect(payload.anomalies.m2DeployFailed).toBe(true);
    expect(payload.deploy?.status).toBe("FAILED");
  });

  test("does not fire M2 when there is no deployment data", async () => {
    const { deps } = makeDeps({ getDeploymentData: async () => null });
    const payload = await run(deps);
    expect(payload.anomalies.m2DeployFailed).toBe(false);
    expect(payload.deploy).toBeNull();
  });

  test("surfaces recent error log lines from the deployment", async () => {
    const { deps } = makeDeps({
      getDeploymentData: async () => ({
        ...healthyDeploy(),
        recentErrors: ["boom one", "boom two"],
      }),
    });
    const payload = await run(deps);
    expect(payload.recentErrors).toEqual(["boom one", "boom two"]);
  });
});

describe("graceful degradation", () => {
  test("returns degraded (not a throw) when an injected seam throws unexpectedly", async () => {
    const { deps } = makeDeps({
      readHistory: () => {
        throw new Error("disk gone");
      },
    });
    const widget = createMcpServerStatusWidget(deps);
    const data = await widget.fetch({ id: WIDGET_ID });
    expect(data.state).toBe("degraded");
    if (data.state !== "degraded") throw new Error("expected degraded");
    expect(data.reason).toContain("disk gone");
  });
});

// ---------------------------------------------------------------------------
// Restart counts + M3 (mt#2317, trimmed by mt#5480)
// ---------------------------------------------------------------------------

function metrics(over: Partial<MetricsData> = {}): MetricsData {
  return { restartCount24h: 0, restartCount1h: 0, ...over };
}

describe("restart counts + M3", () => {
  test("M3 fires when the 1h restart count exceeds 3", async () => {
    const { deps } = makeDeps({
      getMetricsData: async () => metrics({ restartCount24h: 5, restartCount1h: 4 }),
    });
    const payload = await run(deps);

    expect(payload.metrics).toEqual({ restartCount24h: 5 });
    expect(payload.anomalies.m3RestartLoop).toBe(true);
  });

  test("M3 stays off when the 1h count is within bound, whatever the 24h count", async () => {
    const { deps } = makeDeps({
      getMetricsData: async () => metrics({ restartCount24h: 6, restartCount1h: 2 }),
    });
    const payload = await run(deps);

    expect(payload.anomalies.m3RestartLoop).toBe(false);
    expect(payload.metrics?.restartCount24h).toBe(6);
  });

  test("payload carries no CPU, memory or M4 fields for any platform", async () => {
    const { deps } = makeDeps({ getMetricsData: async () => metrics() });
    const payload = await run(deps);

    expect(Object.keys(payload.metrics ?? {})).toEqual(["restartCount24h"]);
    expect("m4ResourceNearLimit" in payload.anomalies).toBe(false);
  });

  test("metrics degrade to null independently — deploy + health still render", async () => {
    const { deps } = makeDeps({
      probeHealth: async () => ({ ok: true, statusCode: 200 }),
      getDeploymentData: async () => healthyDeploy(),
      getMetricsData: async () => {
        throw new Error("metrics unreachable");
      },
    });
    const payload = await run(deps);

    expect(payload.metrics).toBeNull();
    expect(payload.anomalies.m3RestartLoop).toBe(false);
    expect(payload.deploy?.status).toBe("SUCCESS");
    expect(payload.health.ok).toBe(true);
  });

  test("null restart counts do not fire M3", async () => {
    const { deps } = makeDeps({
      getMetricsData: async () => metrics({ restartCount24h: null, restartCount1h: null }),
    });
    const payload = await run(deps);

    expect(payload.anomalies.m3RestartLoop).toBe(false);
    expect(payload.metrics).toEqual({ restartCount24h: null });
  });
});

// ---------------------------------------------------------------------------
// Restart history from a source that tells crashes from intended restarts
// ---------------------------------------------------------------------------

describe("restart history with a crash count", () => {
  const CRASH_AT = "2026-12-19T22:30:54.123Z";

  test("four crashes in the hour fire M3 and the payload names the last crash", async () => {
    const { deps } = makeDeps({
      getMetricsData: async () =>
        metrics({
          restartCount24h: 6,
          restartCount1h: 4,
          crashCount1h: 4,
          lastExit: { exitClass: "crash", cause: "unprompted", operator: false, at: CRASH_AT },
        }),
    });
    const payload = await run(deps);

    expect(payload.anomalies.m3RestartLoop).toBe(true);
    expect(payload.restarts).toEqual({
      count24h: 6,
      unknownReason: null,
      loopBasis: "crashes",
      lastCrash: { exitClass: "crash", cause: "unprompted", at: CRASH_AT },
    });
  });

  test("four operator restarts in the hour do not fire M3", async () => {
    const { deps } = makeDeps({
      getMetricsData: async () =>
        metrics({
          restartCount24h: 4,
          restartCount1h: 4,
          crashCount1h: 0,
          lastExit: {
            exitClass: "stopped",
            cause: "operator-restart",
            operator: true,
            at: CRASH_AT,
          },
        }),
    });
    const payload = await run(deps);

    expect(payload.anomalies.m3RestartLoop).toBe(false);
    expect(payload.restarts?.count24h).toBe(4);
    expect(payload.restarts?.lastCrash).toBeNull();
  });

  test("a source that could not answer reads unknown with its reason, never zero", async () => {
    const reason = "the tray app has written no log on this machine";
    const { deps } = makeDeps({
      getMetricsData: async () =>
        metrics({
          restartCount24h: null,
          restartCount1h: null,
          crashCount1h: null,
          unknownReason: reason,
          lastExit: null,
        }),
    });
    const payload = await run(deps);

    expect(payload.anomalies.m3RestartLoop).toBe(false);
    expect(payload.restarts).toEqual({
      count24h: null,
      unknownReason: reason,
      loopBasis: "crashes",
      lastCrash: null,
    });
  });

  test("no restart source at all leaves the block null", async () => {
    const { deps } = makeDeps({ getMetricsData: async () => null });

    expect((await run(deps)).restarts).toBeNull();
  });

  test("a platform without a crash count is still judged on every restart", async () => {
    const { deps } = makeDeps({
      getMetricsData: async () => metrics({ restartCount24h: 5, restartCount1h: 4 }),
    });
    const payload = await run(deps);

    expect(payload.anomalies.m3RestartLoop).toBe(true);
    expect(payload.restarts?.loopBasis).toBe("restarts");
  });
});

// ---------------------------------------------------------------------------
// Declared target (mt#5480)
// ---------------------------------------------------------------------------

describe("declared target (mt#5480)", () => {
  test("probes the declared health URL and reports a healthy local daemon with no anomaly", async () => {
    const probed: string[] = [];
    const { deps } = makeDeps({
      probeHealth: async (url) => {
        probed.push(url);
        return { ok: true, statusCode: 200 };
      },
      getDeploymentData: async () => healthyDeploy(),
    });
    const payload = await run(deps);

    expect(probed).toEqual([TEST_URL]);
    expect(payload.health.ok).toBe(true);
    expect(Object.values(payload.anomalies).some(Boolean)).toBe(false);
    expect(payload.target).toEqual({
      platform: "local",
      healthUrl: TEST_URL,
      remedy: LOCAL_TARGET.remedy,
    });
  });

  test("falls back to the loopback URL and generic remedy when the config is unreadable", async () => {
    const probed: string[] = [];
    const { deps } = makeDeps({
      resolveTarget: async () => ({
        ...UNREADABLE_TARGET,
        remedy: "Check the service's logs.",
      }),
      probeHealth: async (url) => {
        probed.push(url);
        return { ok: true, statusCode: 200 };
      },
    });
    const payload = await run(deps);

    expect(probed).toEqual([FALLBACK_MCP_HEALTH_URL]);
    expect(payload.target.platform).toBeNull();
    expect(payload.health.ok).toBe(true);
  });

  test("history written for URL A is not counted when the probe URL is B", async () => {
    const { deps, written } = makeDeps({
      resolveTarget: async () => ({
        ...LOCAL_TARGET,
        healthUrl: "http://B.example/health",
        processHealthUrl: "http://B.example/health",
      }),
      probeHealth: async () => ({ ok: true, statusCode: 200 }),
      readHistory: () => ({
        url: "https://A.example/health",
        samples: [
          { at: isoAt(-300 * SECOND), ok: false, statusCode: 404 },
          { at: isoAt(-270 * SECOND), ok: false, statusCode: 404 },
        ],
      }),
    });
    const payload = await run(deps);

    expect(payload.uptime24hPct).toBe(100);
    expect(payload.lastDowntimeAt).toBeNull();
    expect(payload.anomalies.m1HealthFailing).toBe(false);
    expect(written.current.url).toBe("http://B.example/health");
    expect(written.current.samples.length).toBe(1);
  });

  test("history from before the url field existed is treated as another target's", async () => {
    const { deps } = makeDeps({
      readHistory: () => ({
        samples: [{ at: isoAt(-300 * SECOND), ok: false, statusCode: 404 }],
      }),
    });
    const payload = await run(deps);

    expect(payload.uptime24hPct).toBe(100);
  });

  test("history for the same URL is kept", async () => {
    const { deps } = makeDeps({
      probeHealth: async () => ({ ok: true, statusCode: 200 }),
      readHistory: () => ({
        url: TEST_URL,
        samples: [{ at: isoAt(-300 * SECOND), ok: false, statusCode: 503 }],
      }),
    });
    const payload = await run(deps);

    expect(payload.uptime24hPct).toBe(50);
  });

  test("switching the declared platform to railway swaps URL and remedy with no code change", async () => {
    const probed: string[] = [];
    const { deps } = makeDeps({
      resolveTarget: async () => ({
        ...UNREADABLE_TARGET,
        platform: "railway",
        healthUrl: "https://minsky-mcp-production.up.railway.app/health",
        processHealthUrl: "https://minsky-mcp-production.up.railway.app/health",
        remedy: RAILWAY_REMEDY,
      }),
      probeHealth: async (url) => {
        probed.push(url);
        return { ok: false, statusCode: 404 };
      },
    });
    const payload = await run(deps);

    expect(probed).toEqual(["https://minsky-mcp-production.up.railway.app/health"]);
    expect(payload.target.remedy).toBe(RAILWAY_REMEDY);
  });
});

describe("runtime facts (mt#5483)", () => {
  const RUNNING = "c4773be4f98c00b5f1ec72522b0fa3254f2abdde";
  const HEAD = "177d43b12d0b51c8ac811671b53d8f0e854cba4e";
  const STARTED = "2026-12-19T22:55:47.398Z";
  const body = { status: "ok", commit: RUNNING, startedAt: STARTED, schema: { state: "current" } };

  test("the payload carries the running commit, start time, schema and checkout state", async () => {
    const { deps } = makeDeps({
      probeHealth: async () => ({ ok: true, statusCode: 200, body }),
      checkStaleness: async () => ({ state: "current", head: RUNNING }),
    });
    const payload = await run(deps);

    expect(payload.runtime.runningCommit).toBe(RUNNING);
    expect(payload.runtime.startedAt).toBe(STARTED);
    expect(payload.runtime.schema).toEqual({ state: "current" });
    expect(payload.runtime.checkout?.state).toBe("current");
    // The daemon's public URL is its loopback origin: one reachability fact.
    expect(payload.runtime.reachability.public).toBeNull();
    expect(payload.anomalies.m5RestartOverdue).toBe(false);
    expect(payload.anomalies.m6SchemaNotCurrent).toBe(false);
    expect(payload.anomalies.m7PublicUnreachable).toBe(false);
  });

  test("M5 fires once the daemon has been behind past its declared bound plus one poll, naming the start command", async () => {
    let now = NOW;
    const { deps } = makeDeps({
      probeHealth: async () => ({ ok: true, statusCode: 200, body }),
      checkStaleness: async () => ({ state: "behind", files: ["src/mcp/server.ts"], head: HEAD }),
      now: () => now,
    });
    const widget = createMcpServerStatusWidget(deps);
    const poll = async () => {
      const data = await widget.fetch({ id: WIDGET_ID });
      if (data.state !== "ok") throw new Error("expected ok");
      return data.payload as McpServerStatusPayload;
    };

    expect((await poll()).anomalies.m5RestartOverdue).toBe(false);
    now = NOW + 150 * SECOND;
    expect((await poll()).anomalies.m5RestartOverdue).toBe(false);
    now = NOW + 151 * SECOND;
    const overdue = await poll();
    expect(overdue.anomalies.m5RestartOverdue).toBe(true);
    expect(overdue.runtime.checkout?.restartCommand).toBe("minsky mcp restart --execute");
    expect(overdue.runtime.checkout?.head).toBe(HEAD);
  });

  test("M6 fires when the daemon reports its schema behind", async () => {
    const { deps } = makeDeps({
      probeHealth: async () => ({
        ok: true,
        statusCode: 200,
        body: { ...body, schema: { state: "behind", pendingTags: ["0123_x"], apply: "apply-it" } },
      }),
    });
    const payload = await run(deps);
    expect(payload.anomalies.m6SchemaNotCurrent).toBe(true);
    expect(payload.runtime.schema).toEqual({
      state: "behind",
      pendingTags: ["0123_x"],
      apply: "apply-it",
    });
  });

  test("a target with a distinct public URL is probed at both, and M7 says the process is up", async () => {
    const publicUrl = "https://mcp.example.com/health";
    const { deps } = makeDeps({
      resolveTarget: async () => ({
        ...LOCAL_TARGET,
        healthUrl: publicUrl,
        publicHealthUrl: publicUrl,
      }),
      probeHealth: async (url) =>
        url === publicUrl ? { ok: false, statusCode: 502 } : { ok: true, statusCode: 200, body },
    });
    const payload = await run(deps);

    expect(payload.health.ok).toBe(true);
    expect(payload.runtime.reachability.process.url).toBe(TEST_URL);
    expect(payload.runtime.reachability.public).toEqual({
      url: publicUrl,
      ok: false,
      statusCode: 502,
    });
    expect(payload.anomalies.m7PublicUnreachable).toBe(true);
    expect(payload.anomalies.m1HealthFailing).toBe(false);
  });

  test("a railway target produces the same payload shape, with whatever its health body reports", async () => {
    const url = "https://minsky-mcp-production.up.railway.app/health";
    const { deps } = makeDeps({
      resolveTarget: async () => ({
        ...UNREADABLE_TARGET,
        platform: "railway",
        healthUrl: url,
        processHealthUrl: url,
        remedy: RAILWAY_REMEDY,
      }),
      probeHealth: async () => ({ ok: true, statusCode: 200, body }),
    });
    const payload = await run(deps);

    expect(payload.runtime.reachability.process.url).toBe(url);
    expect(payload.runtime.reachability.public).toBeNull();
    expect(payload.runtime.runningCommit).toBe(RUNNING);
    expect(payload.runtime.startedAt).toBe(STARTED);
    expect(payload.runtime.schema).toEqual({ state: "current" });
  });
});
