/**
 * useSystemHealth — shared hook aggregating real health signals for three
 * plant-board surfaces (mt#2590):
 *
 *   - The header banner ("system nominal" / degraded / unknown).
 *   - The Infra Supply node's per-service dots (mcp server / postgres /
 *     credentials / embeddings / reviewer bot / ops daemon). `reviewerBot` is
 *     derived from the `reviewer-bot-status` widget's health probe (mt#5481);
 *     it stays "unknown" only when that widget cannot be read. `opsDaemon`
 *     (mt#5823) is the Services page's Ops card status, from the same widget
 *     through the same function: only "healthy" there is healthy here.
 *   - The S4 deploy chip ("build -> smoke -> live"), reusing the
 *     `mcp-server-status` widget's already-computed `deploy.status` field
 *     (no new endpoint needed — mt#2590 constraint 2).
 *
 * Each source degrades INDEPENDENTLY: a failure in one does not blank the
 * others. Per the honest-fallback rule, "unknown" is a distinct rendered
 * state from "healthy" / "unhealthy" — never silently coerced to a color.
 *
 * Sources (all pre-existing; zero new server.ts routes):
 *   - GET /api/widget/basic-health/data — reachability probe only.
 *   - GET /api/widget/mcp-server-status/data — health.ok + deploy.status.
 *   - GET /api/widget/embeddings-health/data — status field.
 *   - GET /api/widget/reviewer-bot-status/data — health.ok.
 *   - GET /api/widget/ops-daemon-status/data — health + anomalies.
 *   - GET /api/health — `db` field (Postgres connectivity, from the
 *     cockpit's own perspective).
 *   - GET /api/credentials — `configured` field per provider.
 *
 * Query key: ["plant-board", "system-health"]
 * staleTime: 10s, refetchInterval: 15s (fastest of the constituent widgets'
 * own polling intervals, so the plant board never lags behind any one source).
 */
import { useQuery } from "@tanstack/react-query";
import { fetchWidgetData } from "../lib/widget-client";
import {
  OPS_DAEMON_WIDGET_ID,
  overallStatus,
  STATUS_LABEL,
  type DaemonStatusPayload,
  type OverallStatus,
} from "../widgets/DaemonStatus";

export type ServiceHealth = "healthy" | "unhealthy" | "unknown";
export type HeaderHealth = "nominal" | "degraded" | "unknown";

export interface SystemHealthSnapshot {
  header: HeaderHealth;
  infra: {
    mcpServer: ServiceHealth;
    postgres: ServiceHealth;
    credentials: ServiceHealth;
    embeddings: ServiceHealth;
    /** From the reviewer-bot-status widget's health probe; unknown if unreadable. */
    reviewerBot: ServiceHealth;
    /** From the ops-daemon-status widget; unknown if unreadable. */
    opsDaemon: ServiceHealth;
  };
  /** The status the Services page's Ops card shows, or null when it is unknown. */
  opsDaemonStatus: OverallStatus | null;
  /** That card's own word for the status, or "Unknown". */
  opsDaemonLabel: string;
  /** DeploymentStatus enum value (e.g. "SUCCESS", "FAILED"), or null if unreachable. */
  deployStatus: string | null;
}

// ---------------------------------------------------------------------------
// Frontend-local mirrors of server payload shapes (no server imports on the
// frontend, per the existing widget-frontend convention — see Attention.tsx).
// ---------------------------------------------------------------------------

interface McpServerStatusPayload {
  health: { ok: boolean };
  deploy: { status: string } | null;
}

interface ReviewerBotStatusPayload {
  health: { ok: boolean };
}

interface EmbeddingsHealthPayload {
  status: "healthy" | "degraded" | "exhausted";
}

interface ApiHealthResponse {
  db: "ok" | "degraded" | "unreachable";
}

interface CredentialListing {
  provider: string;
  configured: boolean;
}

interface CredentialsResponse {
  credentials: CredentialListing[];
}

export async function fetchSystemHealth(): Promise<SystemHealthSnapshot> {
  const [
    basicHealthResult,
    mcpResult,
    embeddingsResult,
    reviewerResult,
    opsDaemonResult,
    apiHealthResult,
    credentialsResult,
  ] = await Promise.allSettled([
    fetchWidgetData("basic-health"),
    fetchWidgetData("mcp-server-status"),
    fetchWidgetData("embeddings-health"),
    fetchWidgetData("reviewer-bot-status"),
    fetchWidgetData(OPS_DAEMON_WIDGET_ID),
    fetch("/api/health").then((r) => {
      if (!r.ok) throw new Error(`api/health: ${r.status}`);
      return r.json() as Promise<ApiHealthResponse>;
    }),
    fetch("/api/credentials").then((r) => {
      if (!r.ok) throw new Error(`api/credentials: ${r.status}`);
      return r.json() as Promise<CredentialsResponse>;
    }),
  ]);

  const basicHealthReachable =
    basicHealthResult.status === "fulfilled" && basicHealthResult.value.state === "ok";

  let mcpHealthy: ServiceHealth = "unknown";
  let deployStatus: string | null = null;
  if (mcpResult.status === "fulfilled" && mcpResult.value.state === "ok") {
    const payload = mcpResult.value.payload as McpServerStatusPayload;
    mcpHealthy = payload.health.ok ? "healthy" : "unhealthy";
    deployStatus = payload.deploy?.status ?? null;
  }

  let embeddingsHealthy: ServiceHealth = "unknown";
  if (embeddingsResult.status === "fulfilled" && embeddingsResult.value.state === "ok") {
    const payload = embeddingsResult.value.payload as EmbeddingsHealthPayload;
    embeddingsHealthy = payload.status === "healthy" ? "healthy" : "unhealthy";
  }

  let reviewerHealthy: ServiceHealth = "unknown";
  if (reviewerResult.status === "fulfilled" && reviewerResult.value?.state === "ok") {
    const payload = reviewerResult.value.payload as ReviewerBotStatusPayload | undefined;
    if (typeof payload?.health?.ok === "boolean") {
      reviewerHealthy = payload.health.ok ? "healthy" : "unhealthy";
    }
  }

  let opsDaemonStatus: OverallStatus | null = null;
  if (opsDaemonResult.status === "fulfilled" && opsDaemonResult.value?.state === "ok") {
    const payload = opsDaemonResult.value.payload as Partial<DaemonStatusPayload> | undefined;
    if (typeof payload?.health?.ok === "boolean" && payload.anomalies) {
      opsDaemonStatus = overallStatus(payload as DaemonStatusPayload);
    }
  }
  const opsDaemonHealthy: ServiceHealth =
    opsDaemonStatus === null ? "unknown" : opsDaemonStatus === "healthy" ? "healthy" : "unhealthy";

  let postgresHealthy: ServiceHealth = "unknown";
  if (apiHealthResult.status === "fulfilled") {
    postgresHealthy = apiHealthResult.value.db === "ok" ? "healthy" : "unhealthy";
  }

  let credentialsHealthy: ServiceHealth = "unknown";
  if (credentialsResult.status === "fulfilled") {
    const { credentials } = credentialsResult.value;
    credentialsHealthy =
      credentials.length > 0 && credentials.some((c) => c.configured) ? "healthy" : "unhealthy";
  }

  // Header derivation: unknown if we can't even confirm the cockpit API is
  // reachable; degraded if any known source reports unhealthy; else nominal.
  let header: HeaderHealth = "unknown";
  if (basicHealthReachable) {
    const anyUnhealthy = [
      mcpHealthy,
      embeddingsHealthy,
      postgresHealthy,
      reviewerHealthy,
      opsDaemonHealthy,
    ].includes("unhealthy");
    header = anyUnhealthy ? "degraded" : "nominal";
  }

  return {
    header,
    infra: {
      mcpServer: mcpHealthy,
      postgres: postgresHealthy,
      credentials: credentialsHealthy,
      embeddings: embeddingsHealthy,
      reviewerBot: reviewerHealthy,
      opsDaemon: opsDaemonHealthy,
    },
    opsDaemonStatus,
    opsDaemonLabel: opsDaemonStatus === null ? "Unknown" : STATUS_LABEL[opsDaemonStatus],
    deployStatus,
  };
}

export function useSystemHealth() {
  return useQuery({
    queryKey: ["plant-board", "system-health"],
    queryFn: fetchSystemHealth,
    staleTime: 10_000,
    refetchInterval: 15_000,
  });
}
