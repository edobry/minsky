import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { CircleAlert, CircleDashed, CircleHelp } from "lucide-react";
import { InstanceScopeCue } from "../components/InstanceScopeCue";
import {
  COCKPIT_DAEMON_WIDGET_ID,
  CockpitDaemonStatus,
  type DaemonStatusPayload,
  OPS_DAEMON_WIDGET_ID,
  OpsDaemonStatus,
} from "../widgets/DaemonStatus";
import { EmbeddingsHealth } from "../widgets/EmbeddingsHealth";
import { McpServerStatus } from "../widgets/McpServerStatus";
import { ReviewerBotStatus } from "../widgets/ReviewerBotStatus";
import { HomeAlarmDetails } from "./HomeAlarmDetails";
import { fetchWidgetData, type WidgetData } from "../lib/widget-client";

type SubstrateId =
  | "mcp-server-status"
  | "reviewer-bot-status"
  | typeof OPS_DAEMON_WIDGET_ID
  | typeof COCKPIT_DAEMON_WIDGET_ID
  | "embeddings-health";

type Reading = "checking" | "unavailable" | "alarm" | "alarm-link" | "healthy";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const REQUIRED_FLAGS = {
  "mcp-server-status": [
    "m1HealthFailing",
    "m2DeployFailed",
    "m3RestartLoop",
    "m5RestartOverdue",
    "m6SchemaNotCurrent",
    "m7PublicUnreachable",
  ],
  "reviewer-bot-status": [
    "a1ServiceUnreachable",
    "a2StaleInflight",
    "a3FailureRateSpike",
    "a4LatencyRegression",
    "a5CostTrend",
    "a6VerdictDrift",
    "a7RestartOverdue",
    "a8SchemaNotCurrent",
    "a9WebhooksNotArriving",
    "a10RestartLoop",
  ],
} as const;

const DAEMON_FLAGS = [
  "daemonDown",
  "restartLoop",
  "restartOverdue",
  "schemaNotCurrent",
  "publicUnreachable",
] as const;

const OPS_FLAGS = [...DAEMON_FLAGS, "loopErroring", "loopOverdue"] as const;

// Keep the complete live alarm sets in step with the widget producers. The
// Cockpit daemon has no loop inventory. Only Ops reports those two flags.
function hasReading(id: SubstrateId, data: WidgetData): boolean {
  if (data.state !== "ok" || !record(data.payload)) return false;
  const { health, anomalies, status, db } = data.payload;
  if (id === "embeddings-health") {
    return status === "healthy" || status === "degraded" || status === "exhausted";
  }
  if (!record(health) || typeof health.ok !== "boolean" || !record(anomalies)) return false;
  const required =
    id === OPS_DAEMON_WIDGET_ID
      ? OPS_FLAGS
      : id === COCKPIT_DAEMON_WIDGET_ID
        ? DAEMON_FLAGS
        : REQUIRED_FLAGS[id];
  if (
    !required.every((key) => typeof anomalies[key] === "boolean") ||
    !Object.values(anomalies).every((flag) => typeof flag === "boolean")
  )
    return false;
  if (id === "reviewer-bot-status" && db != null) {
    if (!record(db)) return false;
    const failed = db.queryFailureCount;
    if (
      failed !== undefined &&
      (typeof failed !== "number" || !Number.isInteger(failed) || failed < 0)
    )
      return false;
  }
  return true;
}

function validLoopTime(value: unknown): boolean {
  return value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)));
}

// DaemonStatus reads every row, including its name and mode. A malformed
// row must neither certify health nor break the detail card for an alarm.
function validOpsLoop(row: unknown): boolean {
  if (!record(row)) return false;
  const { intervalMs, errorCount, mode, overdueByMs } = row;
  return (
    typeof row.name === "string" &&
    row.name.trim().length > 0 &&
    typeof row.enabled === "boolean" &&
    typeof row.isRunning === "boolean" &&
    typeof row.erroring === "boolean" &&
    typeof row.overdue === "boolean" &&
    (mode === null ||
      mode === "off" ||
      mode === "dry-run" ||
      mode === "live" ||
      mode === "execute") &&
    typeof intervalMs === "number" &&
    Number.isFinite(intervalMs) &&
    intervalMs > 0 &&
    typeof errorCount === "number" &&
    Number.isInteger(errorCount) &&
    errorCount >= 0 &&
    validLoopTime(row.lastStartedAt) &&
    validLoopTime(row.lastRunAt) &&
    validLoopTime(row.lastErrorAt) &&
    (row.overdue
      ? typeof overdueByMs === "number" && Number.isFinite(overdueByMs) && overdueByMs > 0
      : overdueByMs === null)
  );
}

function validOpsLoops(loops: unknown): loops is NonNullable<DaemonStatusPayload["loops"]> {
  return Array.isArray(loops) && loops.every(validOpsLoop);
}

function reading(
  id: SubstrateId,
  query: Pick<
    UseQueryResult<WidgetData>,
    "data" | "isPending" | "isError" | "isPaused" | "failureCount"
  >
): Reading {
  // TanStack retains the previous payload after a failed background refresh,
  // including during retries when isError has not yet changed.
  if (query.isError || query.isPaused || query.failureCount > 0) return "unavailable";
  if (query.isPending) return "checking";
  const { data } = query;
  if (!data) return "unavailable";
  // Independent evidence of an alarm outranks a gap elsewhere in this reading.
  // Detail cards dereference both health and anomalies. If either is missing,
  // keep the alarm and its destination without rendering a broken card.
  if (isSubsystemAnomalous(id, data)) {
    if (data.state === "ok" && id !== "embeddings-health") {
      const p = data.payload;
      if (
        !record(p) ||
        !record(p.health) ||
        typeof p.health.ok !== "boolean" ||
        !record(p.anomalies) ||
        (id === OPS_DAEMON_WIDGET_ID && p.loops != null && !validOpsLoops(p.loops))
      )
        return "alarm-link";
    }
    return "alarm";
  }
  if (!hasReading(id, data)) return "unavailable";
  if (data.state !== "ok" || !record(data.payload)) return "unavailable";
  if (id === "reviewer-bot-status") {
    const db = data.payload.db;
    if (!record(db) || db.queryFailureCount !== 0) return "unavailable";
  }
  if (id === OPS_DAEMON_WIDGET_ID) {
    const loops = data.payload.loops;
    if (!validOpsLoops(loops)) return "unavailable";
    // The producer derives loopErroring and loopOverdue from these rows.
    // Contradictory evidence is not a verified all-clear.
    if (loops.some((row) => (row.enabled && row.erroring) || row.overdue)) return "unavailable";
  }
  // One missed daemon probe during a restart is neither an outage nor a successful read.
  if (id !== "embeddings-health") {
    const health = data.payload.health;
    if (!record(health) || health.ok !== true) return "unavailable";
  }
  return "healthy";
}

function servicePath(id: SubstrateId) {
  return id === "reviewer-bot-status" ? "/reviewer" : `/services#${id}`;
}

/**
 * Per-subsystem anomaly predicates. Each mirrors the top-level status
 * derivation its widget component renders (kept intentionally small — the
 * full detail renders via the widget card itself when anomalous):
 *
 * - A widget-level `degraded` state is always anomalous.
 * - MCP: any anomaly flag set, or health probe not ok (mirrors
 *   McpServerStatus's `overallStatus`).
 * - Reviewer: any per-cycle DB query failure (the mt#2758 convention —
 *   failed-query zeros must never render as healthy), a failed health probe,
 *   or any anomaly flag set — the card's own rule: if it would render an
 *   anomaly banner, home expands it. The reviewer DB is separate from the
 *   reviewer process, so queries keep succeeding while the process is down.
 *   Trend flags (a4-a6) are included: no firing-rate history exists to justify
 *   excluding them; restrict to outage flags (a1-a3) if they prove noisy
 *   (measurement and decision tracked in mt#5491).
 * - Ops daemon and cockpit daemon: any anomaly flag set. For the ops daemon
 *   that covers a daemon that has stayed down, a loop whose last run failed,
 *   and a loop past its own interval. A single unanswered probe is not one:
 *   these daemons restart themselves onto new code several times a day, and
 *   the card's own "down" flag waits out that gap before it is raised.
 * - Embeddings: provider status not "healthy".
 */
export function isSubsystemAnomalous(id: SubstrateId, data: WidgetData | undefined): boolean {
  if (!data) return false; // loading — not yet an anomaly
  if (data.state === "degraded") return typeof data.reason === "string";
  if (data.state !== "ok") return false;
  const payload = data.payload as Record<string, unknown>;
  // A malformed/absent payload on an "ok" response is treated like loading,
  // not like an alarm (PR #2021 R1): the widget-level degraded state and the
  // field-guarded per-subsystem checks below carry the real signal; alarming
  // on shape alone would false-positive during version skew.
  if (payload == null || typeof payload !== "object") return false;

  switch (id) {
    case "mcp-server-status": {
      const anomalies = payload["anomalies"] as Record<string, boolean> | undefined;
      const health = payload["health"] as { ok?: boolean } | undefined;
      if (record(anomalies) && Object.values(anomalies).includes(true)) return true;
      return health?.ok === false;
    }
    case "reviewer-bot-status": {
      const db = payload["db"] as { queryFailureCount?: number } | undefined;
      const health = payload["health"] as { ok?: boolean } | undefined;
      const anomalies = payload["anomalies"] as Record<string, boolean> | undefined;
      const failures = db?.queryFailureCount;
      if (typeof failures === "number" && Number.isInteger(failures) && failures > 0) return true;
      if (health?.ok === false) return true;
      return record(anomalies) && Object.values(anomalies).includes(true);
    }
    case OPS_DAEMON_WIDGET_ID:
    case COCKPIT_DAEMON_WIDGET_ID: {
      const anomalies = payload["anomalies"] as Record<string, boolean> | undefined;
      return record(anomalies) && Object.values(anomalies).includes(true);
    }
    case "embeddings-health": {
      const status = payload["status"];
      return status === "degraded" || status === "exhausted";
    }
    default:
      return false;
  }
}

const SUBSTRATE_WIDGETS: {
  id: SubstrateId;
  label: string;
  Card: React.ComponentType<{ title?: string }>;
}[] = [
  { id: "mcp-server-status", label: "MCP", Card: McpServerStatus },
  { id: "reviewer-bot-status", label: "reviewer", Card: ReviewerBotStatus },
  { id: OPS_DAEMON_WIDGET_ID, label: "ops", Card: OpsDaemonStatus },
  { id: COCKPIT_DAEMON_WIDGET_ID, label: "cockpit", Card: CockpitDaemonStatus },
  { id: "embeddings-health", label: "embeddings", Card: EmbeddingsHealth },
];

function useSubstrateHealth() {
  // These widgets report on the instance across all projects. Use the same
  // keys and refresh intervals as their detail cards.
  const queries = useQueries({
    queries: SUBSTRATE_WIDGETS.map(({ id }) => {
      const interval = id === "embeddings-health" ? 15_000 : 30_000;
      return {
        queryKey: ["widget", id],
        queryFn: () => fetchWidgetData(id),
        staleTime: interval,
        refetchInterval: interval,
      };
    }),
  });
  return SUBSTRATE_WIDGETS.map(({ id, label }, index) => {
    const query = queries[index];
    return { id, label, data: query?.data, state: query ? reading(id, query) : "checking" };
  });
}

export function SubstrateBand() {
  const subsystems = useSubstrateHealth();
  const anomalous = subsystems.filter((s) => s.state === "alarm");
  const healthy = subsystems.filter((s) => s.state === "healthy");
  const unknown = subsystems.filter(
    (s) => s.state === "unavailable" || s.state === "checking" || s.state === "alarm-link"
  );

  return (
    <div className="flex flex-col gap-3">
      {/* Substrate health is instance-level (mt#4727 census); say so while a
          project filter is active (mt#4773). */}
      <InstanceScopeCue compact />
      {unknown.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {unknown.map(({ id, label, state }) => {
            const pending = state === "checking";
            const alarm = state === "alarm-link";
            const Icon = alarm ? CircleAlert : pending ? CircleDashed : CircleHelp;
            return (
              <Link
                key={id}
                to={servicePath(id)}
                className="inline-flex min-h-9 items-center gap-2 rounded-md border border-dashed border-border px-2.5 text-xs text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Icon
                  aria-hidden="true"
                  className={alarm ? "size-4 text-destructive" : "size-4 text-muted-foreground"}
                />
                {label} · {alarm ? "Alarm" : pending ? "Checking" : "Unavailable"}
              </Link>
            );
          })}
        </div>
      )}
      {/* Anomalies expand to their full existing status cards — the one off
          thing must be louder than every healthy thing combined. */}
      {anomalous.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {anomalous.map(({ id, label, data }) => {
            const entry = SUBSTRATE_WIDGETS.find((w) => w.id === id);
            if (!entry) return null;
            const { Card } = entry;
            return (
              <HomeAlarmDetails
                key={id}
                reading={data}
                fallback={
                  <Link
                    to={servicePath(id)}
                    className="inline-flex min-h-11 items-center gap-2 rounded-md border border-border px-3 text-sm focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <CircleAlert aria-hidden="true" className="size-4 text-destructive" />
                    {label} · Alarm
                  </Link>
                }
              >
                {id === "reviewer-bot-status" && (
                  <Link className="text-sm underline underline-offset-2" to="/reviewer">
                    Open Reviewer
                  </Link>
                )}
                <Card />
              </HomeAlarmDetails>
            );
          })}
        </div>
      )}

      {/* The calm line: healthy subsystems earn one line, not cards. System-
          speaks voice (warm-mono italic, brand-system.md §1) — this is
          Minsky reporting on its own substrate, not operator-facing UI copy. */}
      {healthy.length > 0 && (
        <p
          className="font-warm-mono italic text-xs text-muted-foreground"
          data-testid="substrate-calm-line"
        >
          {healthy.length === subsystems.length
            ? "Substrate healthy"
            : unknown.length
              ? "Verified healthy"
              : "Otherwise healthy"}{" "}
          ·{" "}
          {healthy.map((s, i) => (
            <span key={s.id}>
              {i > 0 && " · "}
              <Link
                to={servicePath(s.id)}
                className="hover:text-foreground transition-colors underline-offset-2 hover:underline"
                data-testid={`calm-link-${s.id}`}
              >
                {s.label}
              </Link>
            </span>
          ))}
          <Link
            to="/services"
            className="ml-2 not-italic hover:text-foreground transition-colors"
            aria-label="Service status details"
          >
            details →
          </Link>
        </p>
      )}
    </div>
  );
}
