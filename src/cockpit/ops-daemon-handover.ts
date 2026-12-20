/**
 * Hands the minsky-ops loops from the cockpit daemon to the ops daemon (mt#5508).
 *
 * The loops belong to `minsky ops start --local-daemon`, a daemon of their own
 * that the tray supervises. A tray installed before that entry existed never
 * starts one, so the cockpit daemon keeps its own host as the fallback and
 * asks, before every due check, whether an ops daemon is answering. While one
 * is, the cockpit starts no tick, and `GET /api/ops/health` serves the ops
 * daemon's own health body, so a reader of that route sees the process that
 * runs the loops. The stand-down keeps the two hosts from taking turns; what
 * guarantees a loop is never started twice is the state lock in
 * `./ops-loop-host.ts`, which does not depend on this probe.
 *
 * "Answering" means a 200 from the daemon's `/health` on the loopback port
 * whose body carries both the ops service identity and the ops daemon's host
 * name. Anything else (nothing listening, a timeout, another program on the
 * port, the cockpit's own body) reads as "no ops daemon", and the cockpit
 * goes on hosting.
 */
import { OPS_SERVICE_NAME } from "./ops-loop-host";

/**
 * The ops daemon's loopback port. Mirrored by `OPS_PORT` in
 * `cockpit-tray/src-tauri/src/supervisor/registry.rs`, which is what the tray
 * probes; the two must stay equal, and a test on each side pins the number.
 *
 * Nothing reserves a port in this range, so another program on the machine
 * can hold it. The tray then refuses to start the daemon and says so on its
 * menu row, and the cockpit goes on hosting the loops.
 */
export const OPS_LOCAL_DAEMON_PORT = 48767;

/** The `host` value in the ops daemon's health body. */
export const OPS_DAEMON_HOST_NAME = "minsky-ops-daemon";

/** The ops daemon answers on loopback in well under this; a slower answer is treated as none. */
export const OPS_DAEMON_PROBE_TIMEOUT_MS = 1_500;

/**
 * How long the cockpit goes on standing down after the ops daemon last
 * answered. The ops daemon restarts itself onto new code several times a day
 * and is away for a few seconds each time, and a busy tick can make one probe
 * time out; neither is a reason for the cockpit to start a loop. Two due
 * checks (one minute apart) plus half of one: a daemon that has missed both is
 * taken to be gone, and the cockpit hosts again.
 */
export const STAND_DOWN_GRACE_MS = 150_000;

export type OpsDaemonHealthBody = Record<string, unknown>;

/** True when a parsed health body is the ops daemon's. */
export function isOpsDaemonHealthBody(body: unknown): body is OpsDaemonHealthBody {
  if (typeof body !== "object" || body === null) return false;
  const { service, host } = body as Record<string, unknown>;
  return service === OPS_SERVICE_NAME && host === OPS_DAEMON_HOST_NAME;
}

export type FetchLike = (
  url: string,
  init: { signal: AbortSignal }
) => Promise<{ status: number; json(): Promise<unknown> }>;

/** The ops daemon's health body, or null when no ops daemon answers on `port`. */
export async function probeOpsDaemon(
  port: number = OPS_LOCAL_DAEMON_PORT,
  fetchImpl: FetchLike = fetch,
  timeoutMs: number = OPS_DAEMON_PROBE_TIMEOUT_MS
): Promise<OpsDaemonHealthBody | null> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 200) return null;
    const body = await response.json();
    return isOpsDaemonHealthBody(body) ? body : null;
  } catch {
    // intentional-swallow: a refused connection or a timeout is the ordinary
    // "no ops daemon on this machine" answer, not a fault to report.
    return null;
  }
}

export interface OpsDaemonHandover {
  /**
   * The host's `standDown` check: true while an ops daemon answers, and for
   * {@link STAND_DOWN_GRACE_MS} after its last answer.
   */
  standDown(): Promise<boolean>;
  /**
   * The ops daemon's health body as it answers right now, or null when none
   * does. Probed on every call and never served from memory, so a daemon that
   * has stopped is not reported as running.
   */
  currentBody(): Promise<OpsDaemonHealthBody | null>;
}

export function createOpsDaemonHandover(
  probe: () => Promise<OpsDaemonHealthBody | null> = () => probeOpsDaemon(),
  now: () => number = Date.now
): OpsDaemonHandover {
  let lastAnsweredAtMs: number | null = null;
  let pending: Promise<OpsDaemonHealthBody | null> | null = null;
  // Callers that ask at the same moment (one due check per loop, a health
  // request) share one probe, so they cannot reach different conclusions.
  const probeOnce = (): Promise<OpsDaemonHealthBody | null> => {
    pending ??= probe()
      .then((body) => {
        if (body !== null) lastAnsweredAtMs = now();
        return body;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };
  return {
    async standDown() {
      if ((await probeOnce()) !== null) return true;
      return lastAnsweredAtMs !== null && now() - lastAnsweredAtMs <= STAND_DOWN_GRACE_MS;
    },
    currentBody: probeOnce,
  };
}

// epoch-exempt: holds a timestamp and an in-flight probe, no provider-derived handle.
let activeHandover: OpsDaemonHandover | null = null;

/** The handover the cockpit daemon's host uses. One per process. */
export function getOpsDaemonHandover(): OpsDaemonHandover {
  activeHandover ??= createOpsDaemonHandover();
  return activeHandover;
}

/** The ops daemon's body to serve from `/api/ops/health`, or null when no ops daemon answers. */
export function getForwardedOpsDaemonBody(): Promise<OpsDaemonHealthBody | null> {
  return getOpsDaemonHandover().currentBody();
}
