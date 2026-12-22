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
  formatElapsed,
  type ServiceRuntimePayload,
} from "../components/ServiceRuntimeRows";
import {
  RestartLoopBanner,
  ServiceRestartRows,
  type ServiceRestartPayload,
} from "../components/ServiceRestartRows";

// Status cards for the two tray-supervised daemons the MCP and reviewer cards
// do not cover: the ops daemon (with its background loops) and the cockpit
// daemon. Mirrors DaemonStatusPayload in src/cockpit/widgets/daemon-status.ts.

export const OPS_DAEMON_WIDGET_ID = "ops-daemon-status";
export const COCKPIT_DAEMON_WIDGET_ID = "cockpit-daemon-status";

interface OpsLoopRow {
  name: string;
  enabled: boolean;
  /** Null from a daemon build that does not report it. */
  /** `execute` comes from a cockpit server from before `live`. */
  mode: "off" | "dry-run" | "live" | "execute" | null;
  isRunning: boolean;
  intervalMs: number;
  lastStartedAt: string | null;
  lastRunAt: string | null;
  lastErrorAt: string | null;
  errorCount: number;
  erroring: boolean;
  overdue: boolean;
  overdueByMs: number | null;
}

export interface DaemonStatusPayload {
  health: {
    ok: boolean;
    statusCode: number | null;
    lastProbeAt: string;
    downForMs: number;
  };
  target?: { platform: string | null; healthUrl: string; remedy: string };
  runtime?: ServiceRuntimePayload;
  restarts?: ServiceRestartPayload | null;
  /** Absent on a daemon without loops; null when the daemon did not report them. */
  loops?: OpsLoopRow[] | null;
  anomalies: {
    daemonDown: boolean;
    restartLoop: boolean;
    restartOverdue: boolean;
    schemaNotCurrent: boolean;
    publicUnreachable: boolean;
    loopErroring?: boolean;
    loopOverdue?: boolean;
  };
}

export type OverallStatus = "healthy" | "attention" | "stale" | "unreachable" | "down";

/** The card's one-word state; the plant board's ops dot reads it too (mt#5823). */
export function overallStatus(payload: DaemonStatusPayload): OverallStatus {
  const { anomalies } = payload;
  if (anomalies.daemonDown || anomalies.restartLoop) return "down";
  if (!payload.health.ok || anomalies.publicUnreachable) return "unreachable";
  // The daemon answers and a loop it runs is failing or late: the process is
  // fine and its work is not, which is neither "healthy" nor "out of date".
  if (anomalies.loopErroring || anomalies.loopOverdue) return "attention";
  if (anomalies.restartOverdue || anomalies.schemaNotCurrent) return "stale";
  return "healthy";
}

export const STATUS_LABEL: Record<OverallStatus, string> = {
  healthy: "Healthy",
  attention: "Loop needs attention",
  stale: "Out of date",
  unreachable: "Unreachable",
  down: "Down",
};

function statusDotColor(status: OverallStatus): string {
  if (status === "healthy") return "bg-emerald-500";
  return status === "down" ? "bg-destructive" : "bg-amber-500";
}

function statusBadgeColor(status: OverallStatus): string {
  if (status === "healthy") return "bg-emerald-500/10 text-emerald-500";
  return status === "down"
    ? "bg-destructive/10 text-destructive"
    : "bg-amber-500/10 text-amber-500";
}

const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

/** A loop's cadence as the largest whole unit: "15m", "24h", "5d". */
export function formatInterval(ms: number): string {
  const minutes = Math.round(ms / MS_PER_MINUTE);
  if (minutes % MINUTES_PER_HOUR !== 0) return `${minutes}m`;
  const hours = minutes / MINUTES_PER_HOUR;
  if (hours <= HOURS_PER_DAY || hours % HOURS_PER_DAY !== 0) return `${hours}h`;
  return `${hours / HOURS_PER_DAY}d`;
}

/** What the loop last did, in one phrase. */
function describeLoopActivity(loop: OpsLoopRow): string {
  if (loop.isRunning) return "running now";
  if (loop.lastRunAt) return `ran ${formatRelative(loop.lastRunAt)}`;
  if (loop.lastStartedAt) return `started ${formatRelative(loop.lastStartedAt)}, never finished`;
  return "not run yet";
}

function loopTitle(loop: OpsLoopRow): string {
  return [
    `last start: ${loop.lastStartedAt ?? "never"}`,
    `last success: ${loop.lastRunAt ?? "never"}`,
    `last error: ${loop.lastErrorAt ?? "never"}`,
  ].join("\n");
}

function LoopModeBadge({ loop }: { loop: OpsLoopRow }) {
  // An off loop already says "disabled" beside this.
  if (loop.mode === null || loop.mode === "off") return null;
  const mode = loop.mode === "execute" ? "live" : loop.mode;
  return (
    <span
      data-testid={`ops-loop-mode-${loop.name}`}
      className={cn(
        "text-xs px-1.5 py-0.5 rounded",
        // Live is the mode that writes, so it is the one that stands out.
        mode === "live" ? "bg-amber-500/10 text-amber-500" : "bg-muted text-muted-foreground"
      )}
    >
      {mode}
    </span>
  );
}

function LoopRows({ loops }: { loops: OpsLoopRow[] }) {
  if (loops.length === 0) {
    return <p className="text-muted-foreground text-sm">The daemon reports no loops.</p>;
  }
  return (
    <ul className="flex flex-col" data-testid="ops-loops">
      {loops.map((loop) => (
        <li
          key={loop.name}
          className="py-1.5 border-b border-border last:border-0 text-sm"
          data-testid={`ops-loop-${loop.name}`}
          title={loopTitle(loop)}
        >
          <div className="flex items-center justify-between gap-2">
            <span className={cn("font-mono text-xs", !loop.enabled && "text-muted-foreground")}>
              {loop.name}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <LoopModeBadge loop={loop} />
              <span
                className={cn(
                  "text-xs px-1.5 py-0.5 rounded",
                  loop.enabled
                    ? "bg-emerald-500/10 text-emerald-500"
                    : "bg-muted text-muted-foreground"
                )}
              >
                {loop.enabled ? "enabled" : "disabled"}
              </span>
            </span>
          </div>
          <div className="mt-0.5 flex items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
            <span>
              every {formatInterval(loop.intervalMs)} · {describeLoopActivity(loop)}
            </span>
            <span
              className={cn(
                loop.erroring && "text-destructive",
                !loop.erroring && loop.overdue && "text-amber-500"
              )}
            >
              {loop.erroring && loop.lastErrorAt
                ? `failed ${formatRelative(loop.lastErrorAt)} · `
                : ""}
              {loop.overdue && loop.overdueByMs !== null
                ? `overdue by ${formatElapsed(loop.overdueByMs)} · `
                : ""}
              {loop.errorCount} {loop.errorCount === 1 ? "error" : "errors"}
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}

function namesOf(loops: OpsLoopRow[] | null | undefined, pick: (loop: OpsLoopRow) => boolean) {
  return (loops ?? [])
    .filter(pick)
    .map((loop) => loop.name)
    .join(", ");
}

interface DaemonStatusBodyProps {
  query: UseQueryResult<WidgetData, Error>;
  /** What the banners call the daemon: "Ops daemon", "Cockpit daemon". */
  noun: string;
  /** Letter the card's anomaly codes start with, like the M and A of the other cards. */
  codePrefix: string;
}

function DaemonStatusBody({ query, noun, codePrefix }: DaemonStatusBodyProps) {
  if (query.isError) {
    return <p className="text-muted-foreground text-sm">Failed to load: {query.error.message}</p>;
  }
  if (query.isLoading || !query.data) {
    return <p className="text-muted-foreground text-sm">Loading…</p>;
  }
  if (query.data.state === "degraded") {
    return <p className="text-muted-foreground text-sm">{query.data.reason}</p>;
  }

  const payload = query.data.payload as DaemonStatusPayload;
  const status = overallStatus(payload);
  const { anomalies, loops } = payload;
  const remedy = payload.target?.remedy ?? "Check the daemon's log.";

  return (
    <>
      <div className="flex items-center gap-1.5 mb-2">
        <span
          className={cn("inline-block h-2 w-2 rounded-full", statusDotColor(status))}
          aria-label={`Status: ${STATUS_LABEL[status]}`}
        />
        <span className={cn("text-xs px-1.5 py-0.5 rounded", statusBadgeColor(status))}>
          {STATUS_LABEL[status]}
        </span>
      </div>

      {anomalies.daemonDown && (
        <AnomalyBanner
          message={`${codePrefix}1 — ${noun} not answering for ${formatElapsed(payload.health.downForMs)}. ${remedy}`}
        />
      )}
      <RestartLoopBanner
        active={anomalies.restartLoop}
        code={`${codePrefix}2`}
        restarts={payload.restarts}
      />
      <ServiceRuntimeBanners
        runtime={payload.runtime}
        codes={{
          restartOverdue: `${codePrefix}3`,
          schemaNotCurrent: `${codePrefix}4`,
          publicUnreachable: `${codePrefix}7`,
        }}
      />
      {anomalies.loopErroring && (
        <AnomalyBanner
          message={`${codePrefix}5 — Last run failed: ${namesOf(loops, (loop) => loop.enabled && loop.erroring)}. Read the daemon's log for the error.`}
        />
      )}
      {anomalies.loopOverdue && (
        <AnomalyBanner
          variant="warning"
          message={`${codePrefix}6 — Past its own interval without starting: ${namesOf(loops, (loop) => loop.overdue)}.`}
        />
      )}

      <dl>
        <Row label="Health check">
          {payload.health.ok ? (
            <span className="text-emerald-500">200 OK</span>
          ) : (
            <span className="text-destructive">{payload.health.statusCode ?? "no response"}</span>
          )}
        </Row>
        <ServiceRuntimeRows runtime={payload.runtime} />
        <ServiceRestartRows restarts={payload.restarts} />
      </dl>

      {loops !== undefined && (
        <div className="mt-3">
          <h3 className="mb-1 text-eyebrow font-mono uppercase text-muted-foreground">Loops</h3>
          {loops === null ? (
            <p className="text-muted-foreground text-sm">
              Unknown while the daemon is not answering.
            </p>
          ) : (
            <LoopRows loops={loops} />
          )}
        </div>
      )}
    </>
  );
}

interface Props {
  /** Render-context variant; defaults to the home-grid card frame. */
  variant?: WidgetVariant;
  /** Title from the registry; defaults to the widget's canonical title. */
  title?: string;
}

function useDaemonStatus(widgetId: string): UseQueryResult<WidgetData, Error> {
  return useQuery<WidgetData, Error>({
    queryKey: ["widget", widgetId],
    queryFn: () => fetchWidgetData(widgetId),
    staleTime: 20_000,
    refetchInterval: 30_000,
  });
}

export function OpsDaemonStatus({ variant = "card", title = "Ops daemon" }: Props) {
  const query = useDaemonStatus(OPS_DAEMON_WIDGET_ID);
  return (
    <WidgetShell variant={variant} title={title}>
      <DaemonStatusBody query={query} noun="Ops daemon" codePrefix="O" />
    </WidgetShell>
  );
}

export function CockpitDaemonStatus({ variant = "card", title = "Cockpit daemon" }: Props) {
  const query = useDaemonStatus(COCKPIT_DAEMON_WIDGET_ID);
  return (
    <WidgetShell variant={variant} title={title}>
      <DaemonStatusBody query={query} noun="Cockpit daemon" codePrefix="C" />
    </WidgetShell>
  );
}
