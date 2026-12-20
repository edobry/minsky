/**
 * Restart history for a service status card, read through the deployment
 * adapter's optional `getRestartCount` so the MCP-server and reviewer cards
 * carry the same row and the same restart-loop rule from the same code.
 *
 * Where the count comes from is the adapter's business: Railway reports
 * deployment records, the local adapter reads the tray supervisor's log. The
 * cards see one shape. Three outcomes stay distinct all the way to the card:
 *
 *   - no source at all (the adapter has no `getRestartCount`, or the deploy
 *     config cannot be read): no row;
 *   - a source that could not answer (the tray has written no log yet): the
 *     row reads "unknown", with the reason;
 *   - a count, including zero.
 */

import type { RestartCountResult, RestartExit } from "@minsky/domain/deployment";

/**
 * Restart loop: more than this many in the last hour. Source: the original
 * status-card design ("Restart count >3 in last hour").
 */
export const RESTART_LOOP_1H_THRESHOLD = 3;
const RESTART_LOOP_WINDOW_HOURS = 1;
/** Window (hours) for the displayed restart-count field. */
const RESTART_DISPLAY_WINDOW_HOURS = 24;
const EXIT_CLASS_CRASH = "crash";

/** What a card's restart seam returns. */
export interface ServiceRestartData {
  /** Restarts over the last 24h (the displayed field), or null when unknown. */
  restartCount24h: number | null;
  /** Restarts over the last hour, or null when unknown. */
  restartCount1h: number | null;
  /**
   * Crashes over the last hour, where the source tells a crash from an
   * intended restart (an operator's restart, a restart onto new code).
   * Undefined when the source makes no such distinction; null when unknown.
   */
  crashCount1h?: number | null;
  /** Why the counts are null, when the source could not answer. */
  unknownReason?: string | null;
  /** The most recent recorded exit, where the source records exits. */
  lastExit?: RestartExit | null;
}

/** The restart block of a status-card payload (consumed by ServiceRestartRows.tsx). */
export interface ServiceRestartPayload {
  count24h: number | null;
  /** Set when the source exists and could not answer; the row then reads "unknown". */
  unknownReason: string | null;
  /** What the restart-loop rule counted, so the banner names the right thing. */
  loopBasis: "crashes" | "restarts";
  /** The last recorded exit, only when its class was `crash`; `cause` says what was behind it. */
  lastCrash: { exitClass: string; cause: string; at: string } | null;
}

/**
 * Whether the service is in a restart loop. Reads crashes where the source
 * counts them, so restarts an operator asked for and restarts onto new code do
 * not raise it; reads every restart where the source cannot tell them apart.
 * An unknown count never raises it.
 */
export function isRestartLoop(data: ServiceRestartData | null): boolean {
  if (data === null) return false;
  const loopCount = data.crashCount1h !== undefined ? data.crashCount1h : data.restartCount1h;
  return loopCount !== null && loopCount > RESTART_LOOP_1H_THRESHOLD;
}

/** Project the seam's data onto the payload block; null data is "no source", so no block. */
export function toRestartPayload(data: ServiceRestartData | null): ServiceRestartPayload | null {
  if (data === null) return null;
  const lastExit = data.lastExit ?? null;
  // Any crash-class exit is shown, including one a tray-menu action caused:
  // the row reports what the last exit was, and the loop rule decides blame.
  const crashed = lastExit !== null && lastExit.exitClass === EXIT_CLASS_CRASH;
  return {
    count24h: data.restartCount24h,
    unknownReason: data.restartCount24h === null ? (data.unknownReason ?? null) : null,
    loopBasis: data.crashCount1h !== undefined ? "crashes" : "restarts",
    lastCrash:
      crashed && lastExit !== null
        ? { exitClass: lastExit.exitClass, cause: lastExit.cause, at: lastExit.at }
        : null,
  };
}

/** Pure: combine the adapter's display-window and loop-window answers. */
export function combineRestartCounts(
  display: RestartCountResult,
  loop: RestartCountResult
): ServiceRestartData {
  return {
    restartCount24h: display.count,
    restartCount1h: loop.count,
    ...(loop.crashCount !== undefined ? { crashCount1h: loop.crashCount } : {}),
    unknownReason: display.unknownReason ?? loop.unknownReason ?? null,
    ...(display.lastExit !== undefined ? { lastExit: display.lastExit } : {}),
  };
}

/**
 * The real-wired seam for `service`: resolve its deploy config and ask the
 * adapter. Resolves null when the adapter reports no restarts at all; rejects
 * when the config cannot be read (each card degrades that to "no row").
 */
export function createRestartDataReader(service: string): () => Promise<ServiceRestartData | null> {
  return async () => {
    // Lazy, so the cockpit does not pay the deployment-domain import cost at module load.
    const deployment = await import("@minsky/domain/deployment");
    const root = deployment.findServiceProjectRoot(service) ?? process.cwd();
    const { config } = await deployment.resolveDeploymentConfig(service, root);
    const adapter = deployment.resolveAdapter(config);
    if (!adapter.getRestartCount) return null;
    const [display, loop] = await Promise.all([
      adapter.getRestartCount(RESTART_DISPLAY_WINDOW_HOURS),
      adapter.getRestartCount(RESTART_LOOP_WINDOW_HOURS),
    ]);
    return combineRestartCounts(display, loop);
  };
}
