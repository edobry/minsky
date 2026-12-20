/**
 * MCP-server status widget (mt#2077, retargeted by mt#5480).
 *
 * Answers: "Is the MCP server serving the mesh?"
 *
 * Data-access is hybrid (per the mt#2075 design doc):
 *   - HTTP probe to the `healthUrl` the `minsky-mcp` deploy config declares
 *     (the local daemon since 2026-12-15; Railway when `PLATFORM` is switched
 *     back) → liveness, uptime %, last-downtime, and the M1 anomaly.
 *   - First-party `@minsky/domain/deployment` (the code behind the
 *     `mcp__minsky__deployment_status` / `deployment_logs` tools) → current
 *     commit, last-deploy time/outcome (M2), and recent error log lines.
 *   - The adapter's `getRestartCount()` (mt#2296), where the platform reports
 *     one → the Restarts row and anomaly M3 (restart loop).
 *
 *   - The shared runtime reader (`service-runtime.ts`, mt#5483) → the running
 *     commit, start time, behind-the-checkout state, schema state and public
 *     reachability, and anomalies M5-M7. The reviewer card reads the same module.
 *
 * CPU/memory rows and the M4 "resource near limit" anomaly were removed by
 * mt#5480: the adapter's `getServiceMetrics()` is untouched, the card just no
 * longer shows it. Anomaly remedy text is taken from the declared platform
 * (see `declared-target.ts`), so the card never names a platform that is not
 * the one running the service.
 *
 * Follows the `agents` widget's testable-factory pattern: pure logic lives in
 * `createMcpServerStatusWidget(deps)` with injectable IO; the real-wired export
 * `mcpServerStatusWidget` binds the live probe + deployment domain.
 */

import type { WidgetModule, WidgetContext, WidgetData } from "../types";
import type { DeploymentStatus } from "@minsky/domain/deployment";
import { describeWidgetDegradedReason } from "../db-providers";
import { resolveDeclaredTarget, type DeclaredTarget } from "./declared-target";
import {
  createCheckoutStalenessCheck,
  createServiceRuntimeReader,
  probeHealthEndpoint,
  type CheckStalenessFn,
  type EndpointProbe,
  type ServiceRuntimePayload,
} from "./service-runtime";
import {
  PROBE_HISTORY_WINDOW_MS,
  appendSample,
  consecutiveFailureMs,
  healthFailing,
  historyForUrl,
  lastDowntime,
  readProbeHistory,
  uptimePct,
  writeProbeHistory,
  type ProbeHistory,
} from "../mcp-probe-history";

/**
 * Fallback health endpoint, used only when `services/minsky-mcp/deploy.config.ts`
 * cannot be read: the local daemon's fixed loopback port (ADR-038).
 */
export const FALLBACK_MCP_HEALTH_URL = "http://127.0.0.1:48765/health";

/** Service name whose deploy.config.ts declares the MCP deployment. */
export const MCP_SERVICE = "minsky-mcp";

/** The card's poll interval; also the allowance the runtime reader adds to declared bounds. */
const POLL_INTERVAL_MS = 30_000;

/** How many recent error log lines to surface. */
const RECENT_ERRORS_LIMIT = 5;

/**
 * M3 (restart loop): restart count in the last 1 hour exceeding this fires the
 * anomaly. Source: mt#2075 design doc ("Restart count >3 in last hour").
 */
const M3_RESTART_1H_THRESHOLD = 3;
const M3_RESTART_WINDOW_HOURS = 1;

/** Window (hours) for the displayed restart-count field. */
const RESTART_DISPLAY_WINDOW_HOURS = 24;

// ---------------------------------------------------------------------------
// Payload shape (consumed by McpServerStatus.tsx)
// ---------------------------------------------------------------------------

export interface McpServerStatusPayload {
  health: {
    ok: boolean;
    statusCode: number | null;
    lastProbeAt: string;
    /** ms the /health has been continuously non-200 (0 when healthy). */
    consecutiveFailureMs: number;
  };
  lastDowntimeAt: string | null;
  uptime24hPct: number | null;
  deploy: {
    commitHash: string | null;
    commitMessage: string | null;
    lastDeployAt: string | null;
    status: DeploymentStatus;
  } | null;
  recentErrors: string[];
  /**
   * Restart count where the platform reports one (mt#2317, trimmed by mt#5480).
   * Null when the source is unavailable (cockpit outside the repo, adapter
   * without a restart count) — degrades independently of `deploy`.
   */
  metrics: {
    /** Restart count over the last 24h (displayed field). */
    restartCount24h: number | null;
  } | null;
  /**
   * The declared deployment target the probe followed (mt#5480). `remedy` is
   * the sentence an anomaly shows for recovering the service on that platform.
   */
  target: {
    platform: string | null;
    healthUrl: string;
    remedy: string;
  };
  /**
   * What the running process reports about itself, and how it compares with
   * its checkout (mt#5483). The same block the reviewer card carries.
   */
  runtime: ServiceRuntimePayload;
  anomalies: {
    /** M1 — /health non-200 for >60s. */
    m1HealthFailing: boolean;
    /** M2 — latest deploy outcome is not SUCCESS. */
    m2DeployFailed: boolean;
    /** M3 — restart count in the last 1h exceeds the threshold (crash loop). */
    m3RestartLoop: boolean;
    /** M5 — behind the checkout for longer than the declared restart bound. */
    m5RestartOverdue: boolean;
    /** M6 — the service reports its schema `behind` (or `unknown` past one poll). */
    m6SchemaNotCurrent: boolean;
    /** M7 — the process answers and its public URL does not. */
    m7PublicUnreachable: boolean;
  };
}

/** A health probe's outcome; `body` is the parsed JSON when the probe returned 200. */
export type ProbeResult = EndpointProbe;

export interface DeploymentData {
  commitHash: string | null;
  commitMessage: string | null;
  lastDeployAt: string | null;
  status: DeploymentStatus;
  recentErrors: string[];
}

/**
 * Raw metric bits the widget needs: restart counts for the display window (24h)
 * and the M3 anomaly window (1h). Produced by the metrics dep seam.
 */
export interface MetricsData {
  restartCount24h: number | null;
  restartCount1h: number | null;
}

/** Injectable IO seams — real implementations wired in the export below. */
export interface McpServerStatusDeps {
  /** Resolve the declared deployment target. Must resolve (never reject). */
  resolveTarget: () => Promise<DeclaredTarget>;
  /** Probe the given /health URL. Must resolve (never reject). */
  probeHealth: (url: string) => Promise<ProbeResult>;
  /** Fetch deploy state + recent errors, or null when unavailable. */
  getDeploymentData: () => Promise<DeploymentData | null>;
  /** Fetch restart counts, or null when unavailable. */
  getMetricsData: () => Promise<MetricsData | null>;
  /** Compare the running commit with the checkout. Absent: no checkout row. */
  checkStaleness?: CheckStalenessFn;
  readHistory: () => ProbeHistory;
  writeHistory: (history: ProbeHistory) => void;
  now: () => number;
}

// ---------------------------------------------------------------------------
// Widget factory
// ---------------------------------------------------------------------------

export function createMcpServerStatusWidget(deps: McpServerStatusDeps): WidgetModule {
  const runtimeReader = createServiceRuntimeReader({
    probe: deps.probeHealth,
    checkStaleness: deps.checkStaleness,
    now: deps.now,
    pollIntervalMs: POLL_INTERVAL_MS,
  });
  return {
    id: "mcp-server-status",
    title: "MCP Server",
    updateMode: { type: "polling", intervalMs: POLL_INTERVAL_MS },
    async fetch(_ctx: WidgetContext): Promise<WidgetData> {
      try {
        const now = deps.now();
        const nowIso = new Date(now).toISOString();

        // 1. Liveness probe → update + persist rolling history.
        const target = await deps.resolveTarget();
        const probeUrl = target.processHealthUrl ?? target.healthUrl ?? FALLBACK_MCP_HEALTH_URL;
        const reading = await runtimeReader.read({
          processHealthUrl: probeUrl,
          publicHealthUrl: target.publicHealthUrl,
          restartCommand: target.restartCommand,
          restartExpectedWithinSeconds: target.restartExpectedWithinSeconds,
        });
        const probe = reading.process;
        const runtime = reading.payload;
        const history = appendSample(
          historyForUrl(deps.readHistory(), probeUrl),
          { at: nowIso, ok: probe.ok, statusCode: probe.statusCode },
          PROBE_HISTORY_WINDOW_MS,
          now
        );
        deps.writeHistory(history);

        const m1HealthFailing = healthFailing(history, now);

        // 2. Deploy state + recent errors (degrades to null on any failure).
        let deployment: DeploymentData | null = null;
        try {
          deployment = await deps.getDeploymentData();
        } catch {
          deployment = null;
        }

        const m2DeployFailed = deployment !== null && deployment.status !== "SUCCESS";

        // 3. Restart counts (degrades to null on any
        //    failure, independently of deploy state — a metrics outage must not
        //    blank health/deploy or crash the widget).
        let metrics: MetricsData | null = null;
        try {
          metrics = await deps.getMetricsData();
        } catch {
          metrics = null;
        }

        // M3 — crash loop: restart count in the last 1h exceeds the threshold.
        const m3RestartLoop =
          metrics !== null &&
          metrics.restartCount1h !== null &&
          metrics.restartCount1h > M3_RESTART_1H_THRESHOLD;

        const payload: McpServerStatusPayload = {
          health: {
            ok: probe.ok,
            statusCode: probe.statusCode,
            lastProbeAt: nowIso,
            consecutiveFailureMs: consecutiveFailureMs(history, now),
          },
          lastDowntimeAt: lastDowntime(history),
          uptime24hPct: uptimePct(history, PROBE_HISTORY_WINDOW_MS, now),
          deploy: deployment
            ? {
                commitHash: deployment.commitHash,
                commitMessage: deployment.commitMessage,
                lastDeployAt: deployment.lastDeployAt,
                status: deployment.status,
              }
            : null,
          recentErrors: deployment?.recentErrors ?? [],
          metrics: metrics ? { restartCount24h: metrics.restartCount24h } : null,
          target: { platform: target.platform, healthUrl: probeUrl, remedy: target.remedy },
          runtime,
          anomalies: {
            m1HealthFailing,
            m2DeployFailed,
            m3RestartLoop,
            m5RestartOverdue: runtime.anomalies.restartOverdue,
            m6SchemaNotCurrent: runtime.anomalies.schemaNotCurrent,
            m7PublicUnreachable: runtime.anomalies.publicUnreachable,
          },
        };

        return { state: "ok", payload };
      } catch (err) {
        return {
          state: "degraded",
          reason: describeWidgetDegradedReason("mcp-server status", err),
        };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Real-wired implementations
// ---------------------------------------------------------------------------

/**
 * Load the `minsky-mcp` deploy config from the same root the probe target was
 * resolved from (`findServiceProjectRoot`, which searches upward from cwd and
 * then the installation tree), so liveness, deploy state and restart counts all
 * describe one declaration (mt#5480).
 */
async function loadMcpConfig() {
  // Lazy: the cockpit should not pay the deployment-domain import cost at module load.
  const deployment = await import("@minsky/domain/deployment");
  const root = deployment.findServiceProjectRoot(MCP_SERVICE) ?? process.cwd();
  const { config } = await deployment.resolveDeploymentConfig(MCP_SERVICE, root);
  return { deployment, config };
}

/**
 * Resolve the MCP deployment via the first-party deployment domain and
 * project it onto the widget's DeploymentData shape. Returns null when the
 * deployment can't be resolved (e.g. cockpit running outside the repo, or
 * Railway auth unavailable).
 */
async function fetchMcpDeploymentData(): Promise<DeploymentData | null> {
  // Imported lazily so the cockpit doesn't pay the deployment-domain import cost
  // unless this (default-disabled) widget is actually enabled and polling.
  const { deployment, config } = await loadMcpConfig();
  const adapter = deployment.resolveAdapter(config);

  const record = await adapter.getLatestDeploymentStatus();

  let recentErrors: string[] = [];
  try {
    const logs = await adapter.getDeploymentLogs(record.id, "deploy", 100);
    recentErrors = logs
      .filter((line) => line.severity.toLowerCase() === "error")
      .slice(-RECENT_ERRORS_LIMIT)
      .map((line) => line.message);
  } catch {
    // Logs are best-effort; deploy state still renders without them.
    recentErrors = [];
  }

  return {
    commitHash: record.commitHash,
    commitMessage: record.commitMessage,
    lastDeployAt: record.finishedAt ?? record.createdAt,
    status: record.status,
    recentErrors,
  };
}

/**
 * Resolve the MCP service's restart counts via the first-party deployment
 * domain (mt#2296). Returns null when the deployment can't be resolved, or when
 * the resolved adapter doesn't report restarts (the method is optional on
 * `DeploymentPlatformAdapter` because availability is platform-dependent).
 */
async function fetchMcpRestartData(): Promise<MetricsData | null> {
  const { deployment, config } = await loadMcpConfig();
  const adapter = deployment.resolveAdapter(config);

  if (!adapter.getRestartCount) {
    return null;
  }

  const [restarts24h, restarts1h] = await Promise.all([
    adapter.getRestartCount(RESTART_DISPLAY_WINDOW_HOURS),
    adapter.getRestartCount(M3_RESTART_WINDOW_HOURS),
  ]);

  return { restartCount24h: restarts24h.count, restartCount1h: restarts1h.count };
}

export const mcpServerStatusWidget: WidgetModule = createMcpServerStatusWidget({
  resolveTarget: () => resolveDeclaredTarget(MCP_SERVICE),
  probeHealth: probeHealthEndpoint,
  getDeploymentData: fetchMcpDeploymentData,
  getMetricsData: fetchMcpRestartData,
  checkStaleness: createCheckoutStalenessCheck(MCP_SERVICE),
  readHistory: readProbeHistory,
  writeHistory: writeProbeHistory,
  now: () => Date.now(),
});
