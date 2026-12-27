/**
 * The status widget shared by the two tray-supervised daemons that had no
 * card: the ops daemon and the cockpit daemon itself (mt#5516). Each is
 * registered from its own module, `ops-daemon-status.ts` and
 * `cockpit-daemon-status.ts`.
 *
 * Both are built from the modules the MCP-server and reviewer cards read, so
 * all four cards carry the same rows from the same code:
 *
 *   - `declared-target.ts`: where the service's deploy config says it answers.
 *   - `service-runtime.ts`: reachability, running commit, start time, whether
 *     it is behind its checkout, schema state.
 *   - `service-restarts.ts`: restarts and crashes, from the tray's log.
 *
 * The ops card adds what is specific to it: one entry per background loop,
 * read from the daemon's own health body, with two anomalies decided from
 * that entry (see {@link describeOpsLoops}).
 *
 * The cockpit card is served by the process it describes, so it can never
 * render "down". It is there for the other rows: which commit the daemon runs,
 * when it started, whether it is behind its checkout, and its restarts.
 */

import type { WidgetContext, WidgetData, WidgetModule } from "../types";
import { describeWidgetDegradedReason } from "../db-providers";
import {
  DUE_CHECK_INTERVAL_MS,
  loopDueAtMs,
  type PersistedLoopState,
} from "../../commands/ops/loop-host";
import { resolveDeclaredTarget, type DeclaredTarget } from "./declared-target";
import {
  createCheckoutStalenessCheck,
  createServiceRuntimeReader,
  probeHealthEndpoint,
  type CheckStalenessFn,
  type ProbeEndpointFn,
  type ServiceRuntimePayload,
} from "./service-runtime";
import {
  createRestartDataReader,
  isRestartLoop,
  toRestartPayload,
  type ServiceRestartData,
  type ServiceRestartPayload,
} from "./service-restarts";

/** Both cards poll at this interval; it is also the allowance the runtime reader adds to declared bounds. */
export const DAEMON_STATUS_POLL_INTERVAL_MS = 30_000;

/**
 * How long a daemon must stay unanswering before the card raises "down". A
 * daemon restarting itself onto new code is away for a few seconds, and one
 * poll landing in that gap is not an outage.
 */
export const DOWN_ANOMALY_AFTER_MS = 60_000;

export const OPS_DAEMON_WIDGET_ID = "ops-daemon-status";
export const COCKPIT_DAEMON_WIDGET_ID = "cockpit-daemon-status";

// ---------------------------------------------------------------------------
// Payload (consumed by web/widgets/DaemonStatus.tsx)
// ---------------------------------------------------------------------------

export type OpsLoopMode = "off" | "dry-run" | "live";

export interface OpsLoopRow {
  name: string;
  enabled: boolean;
  /** Null when the daemon is a build that does not report it. */
  mode: OpsLoopMode | null;
  isRunning: boolean;
  intervalMs: number;
  lastStartedAt: string | null;
  lastRunAt: string | null;
  lastErrorAt: string | null;
  /** Failed ticks since the daemon process started. */
  errorCount: number;
  /** The last attempt that finished, failed. */
  erroring: boolean;
  /** Enabled, not running, and past its own interval since its last start. */
  overdue: boolean;
  /** How far past its interval, when overdue. */
  overdueByMs: number | null;
}

export interface DaemonStatusPayload {
  health: {
    ok: boolean;
    statusCode: number | null;
    lastProbeAt: string;
    /** How long this cockpit has seen the daemon unanswering (0 while it answers). */
    downForMs: number;
  };
  target: { platform: string | null; healthUrl: string; remedy: string };
  runtime: ServiceRuntimePayload;
  restarts: ServiceRestartPayload | null;
  /**
   * The ops daemon's loops. Absent on a card for a daemon without loops; null
   * when the daemon did not answer or its body carried no loop list.
   */
  loops?: OpsLoopRow[] | null;
  anomalies: {
    /** Unanswering for longer than {@link DOWN_ANOMALY_AFTER_MS}. */
    daemonDown: boolean;
    /** More than 3 crashes in the last hour (the shared restart-loop rule). */
    restartLoop: boolean;
    /** Behind the checkout for longer than the declared restart bound. */
    restartOverdue: boolean;
    schemaNotCurrent: boolean;
    publicUnreachable: boolean;
    /** A loop's last finished attempt failed. Ops card only. */
    loopErroring?: boolean;
    /** An enabled loop is past its own interval. Ops card only. */
    loopOverdue?: boolean;
  };
}

// ---------------------------------------------------------------------------
// Loops
// ---------------------------------------------------------------------------

function isoOrNull(value: unknown): string | null {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null;
}

/**
 * The mode a health entry reports. An Ops build from before `off` and `live`
 * says `execute` for live, and may still be running when this cockpit is newer.
 */
function readLoopMode(value: unknown): OpsLoopMode | null {
  if (value === "execute") return "live";
  return value === "off" || value === "dry-run" || value === "live" ? value : null;
}

/**
 * The slack added to a loop's interval before it counts as overdue: the
 * daemon looks for due loops once per `DUE_CHECK_INTERVAL_MS`, and this card
 * sees the result at most one poll later. Two check periods, because a loop
 * found due on one check is started on it and its start is visible on the
 * next read.
 */
export const LOOP_OVERDUE_ALLOWANCE_MS = 2 * DUE_CHECK_INTERVAL_MS + DAEMON_STATUS_POLL_INTERVAL_MS;

/**
 * When the loop is due, or null when it is not waiting to start.
 *
 * The daemon's own answer (`dueAt` in its health entry) is used whenever the
 * entry carries the field, null included: only the daemon knows whether a
 * recorded start belongs to a tick that died with an earlier process, and its
 * scheduler does not count such a start. Reading `lastStartedAt` here instead
 * would hide a loop that stopped being scheduled after a restart for a whole
 * interval.
 *
 * A daemon build from before the field existed gets the scheduler's rule
 * applied to the timestamps it does report, which cannot see an interrupted
 * start. A loop never attempted is due at once, which here means when the
 * daemon started.
 */
function dueAtMsOf(
  loop: Record<string, unknown>,
  record: PersistedLoopState,
  intervalMs: number,
  daemonStartedAt: string | null
): number | null {
  if ("dueAt" in loop) {
    const reported = isoOrNull(loop["dueAt"]);
    return reported === null ? null : Date.parse(reported);
  }
  const computed = loopDueAtMs(record, intervalMs);
  if (computed !== null) return computed;
  return daemonStartedAt === null ? null : Date.parse(daemonStartedAt);
}

/**
 * Project the `loops` array of the ops daemon's health body onto card rows.
 * Pure. Returns null when the body carries no loop array; skips entries that
 * are not loop-shaped.
 *
 * - **Erroring**: the loop has failed and has not succeeded since
 *   (`lastErrorAt` later than `lastRunAt`, or no success at all).
 * - **Overdue**: an enabled loop that is not running, and whose due time (see
 *   {@link dueAtMsOf}) passed more than {@link LOOP_OVERDUE_ALLOWANCE_MS}
 *   ago. The due time comes from the loop's own `intervalMs`, so 40 minutes
 *   of silence is overdue for a 15-minute loop and nothing for a daily one.
 */
export function describeOpsLoops(
  body: unknown,
  daemonStartedAt: string | null,
  nowMs: number
): OpsLoopRow[] | null {
  if (typeof body !== "object" || body === null) return null;
  const raw = (body as Record<string, unknown>)["loops"];
  if (!Array.isArray(raw)) return null;

  const rows: OpsLoopRow[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const loop = entry as Record<string, unknown>;
    const name = loop["name"];
    const intervalMs = loop["intervalMs"];
    if (typeof name !== "string" || typeof intervalMs !== "number" || !(intervalMs > 0)) continue;

    const enabled = loop["enabled"] === true;
    const isRunning = loop["isRunning"] === true;
    const lastStartedAt = isoOrNull(loop["lastStartedAt"]);
    const lastRunAt = isoOrNull(loop["lastRunAt"]);
    const lastErrorAt = isoOrNull(loop["lastErrorAt"]);
    const mode = loop["mode"];

    const erroring =
      lastErrorAt !== null &&
      (lastRunAt === null || Date.parse(lastErrorAt) > Date.parse(lastRunAt));

    const dueAtMs = dueAtMsOf(
      loop,
      { lastStartedAt, lastRunAt, lastErrorAt },
      intervalMs,
      daemonStartedAt
    );
    const overdueByMs =
      enabled && !isRunning && dueAtMs !== null
        ? nowMs - dueAtMs - LOOP_OVERDUE_ALLOWANCE_MS
        : null;
    const overdue = overdueByMs !== null && overdueByMs > 0;

    rows.push({
      name,
      enabled,
      mode: readLoopMode(mode),
      isRunning,
      intervalMs,
      lastStartedAt,
      lastRunAt,
      lastErrorAt,
      errorCount: typeof loop["errorCount"] === "number" ? loop["errorCount"] : 0,
      erroring,
      overdue,
      overdueByMs: overdue ? overdueByMs : null,
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Widget factory
// ---------------------------------------------------------------------------

/** Injectable IO seams; the real ones are bound in the exports below. */
export interface DaemonStatusDeps {
  /** Must resolve (never reject). */
  resolveTarget: () => Promise<DeclaredTarget>;
  /** Must resolve (never reject). */
  probeHealth: ProbeEndpointFn;
  /** Restart counts, or null when the platform has none. May reject; the row then reads as absent. */
  getRestartData: () => Promise<ServiceRestartData | null>;
  /** Absent: no checkout row. */
  checkStaleness?: CheckStalenessFn;
  now: () => number;
}

export interface DaemonStatusWidgetSpec {
  id: string;
  title: string;
  /** Names the daemon in a degraded reason. */
  label: string;
  fallbackHealthUrl: string;
  /** True for the ops daemon: read its loops and raise the loop anomalies. */
  withLoops: boolean;
}

export function createDaemonStatusWidget(
  spec: DaemonStatusWidgetSpec,
  deps: DaemonStatusDeps
): WidgetModule {
  const runtimeReader = createServiceRuntimeReader({
    probe: deps.probeHealth,
    checkStaleness: deps.checkStaleness,
    now: deps.now,
    pollIntervalMs: DAEMON_STATUS_POLL_INTERVAL_MS,
  });
  // This cockpit's own observation, so a cockpit restart starts the clock
  // again: that delays the anomaly by one bound and never invents one.
  let downSinceMs: number | null = null;

  return {
    id: spec.id,
    title: spec.title,
    updateMode: { type: "polling", intervalMs: DAEMON_STATUS_POLL_INTERVAL_MS },
    async fetch(_ctx: WidgetContext): Promise<WidgetData> {
      try {
        const now = deps.now();
        const target = await deps.resolveTarget();
        const probeUrl = target.processHealthUrl ?? target.healthUrl ?? spec.fallbackHealthUrl;
        const reading = await runtimeReader.read({
          processHealthUrl: probeUrl,
          publicHealthUrl: target.publicHealthUrl,
          restartCommand: target.restartCommand,
          restartExpectedWithinSeconds: target.restartExpectedWithinSeconds,
        });
        const probe = reading.process;
        const runtime = reading.payload;

        if (probe.ok) {
          downSinceMs = null;
        } else {
          downSinceMs ??= now;
        }
        const downForMs = downSinceMs === null ? 0 : now - downSinceMs;

        let restartData: ServiceRestartData | null = null;
        try {
          restartData = await deps.getRestartData();
        } catch {
          // intentional-swallow: an unreadable restart source renders as no restart row, like the other cards.
          restartData = null;
        }

        const payload: DaemonStatusPayload = {
          health: {
            ok: probe.ok,
            statusCode: probe.statusCode,
            lastProbeAt: new Date(now).toISOString(),
            downForMs,
          },
          target: { platform: target.platform, healthUrl: probeUrl, remedy: target.remedy },
          runtime,
          restarts: toRestartPayload(restartData),
          anomalies: {
            daemonDown: downForMs > DOWN_ANOMALY_AFTER_MS,
            restartLoop: isRestartLoop(restartData),
            restartOverdue: runtime.anomalies.restartOverdue,
            schemaNotCurrent: runtime.anomalies.schemaNotCurrent,
            publicUnreachable: runtime.anomalies.publicUnreachable,
          },
        };

        if (spec.withLoops) {
          const loops = probe.ok ? describeOpsLoops(probe.body, runtime.startedAt, now) : null;
          payload.loops = loops;
          payload.anomalies.loopErroring =
            loops?.some((loop) => loop.enabled && loop.erroring) ?? false;
          payload.anomalies.loopOverdue = loops?.some((loop) => loop.overdue) ?? false;
        }

        return { state: "ok", payload };
      } catch (err) {
        return { state: "degraded", reason: describeWidgetDegradedReason(spec.label, err) };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Real-wired seams
// ---------------------------------------------------------------------------

/**
 * The seams bound to `service`'s deploy config: its declared health URL, the
 * checkout that config lives in, and the restart source its platform names.
 * The two widgets (`ops-daemon-status.ts`, `cockpit-daemon-status.ts`) differ
 * only in the service they pass here and in whether they read loops.
 */
export function realDaemonStatusDeps(service: string): DaemonStatusDeps {
  return {
    resolveTarget: () => resolveDeclaredTarget(service),
    probeHealth: probeHealthEndpoint,
    getRestartData: createRestartDataReader(service),
    checkStaleness: createCheckoutStalenessCheck(service),
    now: () => Date.now(),
  };
}
