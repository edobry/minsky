import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { fetchWidgetData, type WidgetData } from "../lib/widget-client";
import { cn } from "../lib/utils";
import { WidgetShell, type WidgetVariant } from "../components/WidgetShell";
import { formatRelative } from "../lib/format";
import { Row } from "../components/WidgetRow";
import { AnomalyBanner } from "../components/AnomalyBanner";
import {
  ServiceRuntimeBanners,
  ServiceRuntimeRows,
  type ServiceRuntimePayload,
} from "../components/ServiceRuntimeRows";
import {
  RestartLoopBanner,
  ServiceRestartRows,
  type ServiceRestartPayload,
} from "../components/ServiceRestartRows";

// Mirrors McpServerStatusPayload in src/cockpit/widgets/mcp-server-status.ts.
type DeploymentStatus =
  | "BUILDING"
  | "DEPLOYING"
  | "SUCCESS"
  | "FAILED"
  | "CANCELLED"
  | "CRASHED"
  | "UNKNOWN";

interface McpServerStatusPayload {
  health: {
    ok: boolean;
    statusCode: number | null;
    lastProbeAt: string;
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
  metrics: {
    restartCount24h: number | null;
  } | null;
  /** Restart rows shared with the reviewer card; absent from older servers. */
  restarts?: ServiceRestartPayload | null;
  /** Declared deployment target the probe followed; absent from older servers. */
  target?: {
    platform: string | null;
    healthUrl: string;
    remedy: string;
  };
  /** Runtime facts shared with the reviewer card; absent from older servers. */
  runtime?: ServiceRuntimePayload;
  anomalies: {
    m1HealthFailing: boolean;
    m2DeployFailed: boolean;
    m3RestartLoop: boolean;
    m5RestartOverdue?: boolean;
    m6SchemaNotCurrent?: boolean;
    m7PublicUnreachable?: boolean;
  };
}

type OverallStatus = "healthy" | "stale" | "unreachable" | "down";

function overallStatus(payload: McpServerStatusPayload): OverallStatus {
  // M1 (health failing) and M3 (crash loop) are both down-class signals.
  if (payload.anomalies.m1HealthFailing || payload.anomalies.m3RestartLoop) return "down";
  if (!payload.health.ok || payload.anomalies.m7PublicUnreachable) return "unreachable";
  // Answering, but not running what the checkout holds: a "Healthy" badge
  // beside a restart-overdue banner would contradict it.
  if (payload.anomalies.m5RestartOverdue || payload.anomalies.m6SchemaNotCurrent) return "stale";
  return "healthy";
}

/** Remedy sentence for an anomaly, from the declared platform; generic when the payload lacks it. */
function remedyText(payload: McpServerStatusPayload): string {
  return payload.target?.remedy ?? "Check the service's logs.";
}

/**
 * True when the Version row would repeat the Running commit row: the deploy
 * record names the commit the process reports, or there is no deploy record
 * beside a reported commit. A deploy of a different commit (a build that has
 * not replaced the old process, or failed to) keeps its row.
 */
function deployRepeatsRunningCommit(payload: McpServerStatusPayload): boolean {
  const running = payload.runtime?.runningCommit;
  if (!running) return false;
  const deployed = payload.deploy?.commitHash;
  if (!deployed) return true;
  return running.startsWith(deployed) || deployed.startsWith(running);
}

/**
 * True when the deploy record is the running process described a second time:
 * a successful "deploy" stamped with the process's own start time.
 */
function deployRepeatsStart(payload: McpServerStatusPayload): boolean {
  const startedAt = payload.runtime?.startedAt;
  return (
    payload.deploy !== null &&
    payload.deploy.status === "SUCCESS" &&
    startedAt != null &&
    payload.deploy.lastDeployAt === startedAt
  );
}

function statusDotColor(status: OverallStatus): string {
  switch (status) {
    case "healthy":
      return "bg-emerald-500";
    case "stale":
    case "unreachable":
      return "bg-amber-500";
    case "down":
      return "bg-destructive";
  }
}

function statusLabel(status: OverallStatus): string {
  switch (status) {
    case "healthy":
      return "Healthy";
    case "stale":
      return "Out of date";
    case "unreachable":
      return "Unreachable";
    case "down":
      return "Down";
  }
}

// Param is `string`, not `DeploymentStatus`: the payload arrives as an untrusted
// JSON cast (`as McpServerStatusPayload`), so the domain could add a status value
// the web bundle hasn't been rebuilt for. The `default` branch keeps any unseen
// value rendering with muted styling instead of an undefined className.
function deployStatusColor(status: string): string {
  switch (status) {
    case "SUCCESS":
      return "bg-emerald-500/10 text-emerald-500";
    case "BUILDING":
    case "DEPLOYING":
      return "bg-amber-500/10 text-amber-500";
    case "FAILED":
    case "CRASHED":
    case "CANCELLED":
      return "bg-destructive/10 text-destructive";
    case "UNKNOWN":
    default:
      return "bg-muted text-muted-foreground";
  }
}

function formatDuration(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h`;
}

function shortSha(hash: string | null): string {
  if (!hash) return "—";
  return hash.slice(0, 7);
}

// ---------------------------------------------------------------------------
// Chrome-agnostic body — no Card/CardHeader/CardTitle in any branch
// ---------------------------------------------------------------------------

interface McpServerStatusBodyProps {
  query: UseQueryResult<WidgetData, Error>;
}

function McpServerStatusBody({ query }: McpServerStatusBodyProps) {
  if (query.isError) {
    return <p className="text-muted-foreground text-sm">Failed to load: {query.error.message}</p>;
  }

  if (query.isLoading || !query.data) {
    return <p className="text-muted-foreground text-sm">Loading…</p>;
  }

  if (query.data.state === "degraded") {
    return <p className="text-muted-foreground text-sm">{query.data.reason}</p>;
  }

  const payload = query.data.payload as McpServerStatusPayload;
  const status = overallStatus(payload);

  return (
    <>
      {/* Status badge row — replaces original CardHeader status area */}
      <div className="flex items-center gap-1.5 mb-2">
        <span
          className={cn("inline-block h-2 w-2 rounded-full", statusDotColor(status))}
          aria-label={`Status: ${statusLabel(status)}`}
        />
        <span
          className={cn(
            "text-xs px-1.5 py-0.5 rounded",
            status === "healthy"
              ? "bg-emerald-500/10 text-emerald-500"
              : status === "unreachable" || status === "stale"
                ? "bg-amber-500/10 text-amber-500"
                : "bg-destructive/10 text-destructive"
          )}
        >
          {statusLabel(status)}
        </span>
      </div>

      {payload.anomalies.m1HealthFailing && (
        <AnomalyBanner
          message={
            <>
              M1 — Health check failing for {formatDuration(payload.health.consecutiveFailureMs)}.
              MCP server is down. {remedyText(payload)}
            </>
          }
        />
      )}
      {payload.anomalies.m2DeployFailed && payload.deploy && (
        <AnomalyBanner
          message={
            <>M2 — Latest deploy outcome is {payload.deploy.status}. Revert or push a fix.</>
          }
        />
      )}
      <RestartLoopBanner
        active={payload.anomalies.m3RestartLoop}
        code="M3"
        restarts={payload.restarts}
      />

      <ServiceRuntimeBanners
        runtime={payload.runtime}
        codes={{ restartOverdue: "M5", schemaNotCurrent: "M6", publicUnreachable: "M7" }}
      />

      <dl>
        <Row label="Health check">
          {payload.health.ok ? (
            <span className="text-emerald-500">200 OK</span>
          ) : (
            <span className="text-destructive">{payload.health.statusCode ?? "no response"}</span>
          )}
        </Row>

        <ServiceRuntimeRows runtime={payload.runtime} />

        <Row label="Uptime (24h)">
          {payload.uptime24hPct === null ? "—" : `${payload.uptime24hPct.toFixed(1)}%`}
        </Row>

        <Row label="Last downtime">
          {payload.lastDowntimeAt ? (
            <span title={payload.lastDowntimeAt}>{formatRelative(payload.lastDowntimeAt)}</span>
          ) : (
            <span className="text-muted-foreground">none recorded</span>
          )}
        </Row>

        {/* The deploy record's commit and time are shown only where they say
            something the running process has not already said above: a
            platform that deploys builds reports its own, while a service run
            from a checkout reports the same commit and start time twice. */}
        {!deployRepeatsRunningCommit(payload) && (
          <Row label="Version">
            {payload.deploy ? (
              <span title={payload.deploy.commitMessage ?? undefined}>
                {shortSha(payload.deploy.commitHash)}
              </span>
            ) : (
              "—"
            )}
          </Row>
        )}

        {!deployRepeatsStart(payload) && (
          <Row label="Last deploy">
            {payload.deploy ? (
              <span className="inline-flex items-center gap-1.5">
                {payload.deploy.lastDeployAt ? (
                  <span className="text-muted-foreground" title={payload.deploy.lastDeployAt}>
                    {formatRelative(payload.deploy.lastDeployAt)}
                  </span>
                ) : null}
                <span
                  className={cn(
                    "text-xs px-1.5 py-0.5 rounded",
                    deployStatusColor(payload.deploy.status)
                  )}
                >
                  {payload.deploy.status}
                </span>
              </span>
            ) : (
              "—"
            )}
          </Row>
        )}

        <Row label="Recent errors">
          {payload.recentErrors.length === 0 ? (
            <span className="text-muted-foreground">none</span>
          ) : (
            <span className="text-destructive" title={payload.recentErrors.join("\n")}>
              {payload.recentErrors.length}
            </span>
          )}
        </Row>

        {/* An older server sends only `metrics`; the restart block supersedes it. */}
        <ServiceRestartRows
          restarts={
            payload.restarts !== undefined
              ? payload.restarts
              : payload.metrics
                ? {
                    count24h: payload.metrics.restartCount24h,
                    unknownReason: null,
                    lastCrash: null,
                  }
                : null
          }
        />
      </dl>
    </>
  );
}

// ---------------------------------------------------------------------------
// Main widget export (mt#2373)
// ---------------------------------------------------------------------------

interface Props {
  /** Render-context variant; defaults to the home-grid card frame. */
  variant?: WidgetVariant;
  /** Title from the registry; defaults to the widget's canonical title for back-compat. */
  title?: string;
}

export function McpServerStatus({ variant = "card", title = "MCP Server" }: Props) {
  const query = useQuery<WidgetData, Error>({
    queryKey: ["widget", "mcp-server-status"],
    queryFn: () => fetchWidgetData("mcp-server-status"),
    staleTime: 20_000,
    refetchInterval: 30_000,
  });

  return (
    <WidgetShell variant={variant} title={title}>
      <McpServerStatusBody query={query} />
    </WidgetShell>
  );
}
