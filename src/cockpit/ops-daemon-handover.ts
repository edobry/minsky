/**
 * Hands the minsky-ops loops from the cockpit daemon to the ops daemon (mt#5508).
 *
 * The loops belong to `minsky ops start --local-daemon`, a daemon of their own
 * that the tray supervises. A tray installed before that entry existed never
 * starts one, so the cockpit daemon keeps its own host as the fallback and
 * asks, before every due check, whether an ops daemon is answering. While one
 * is, the cockpit starts no tick, and `GET /api/ops/health` serves the ops
 * daemon's own health body, so a reader of that route sees the process that
 * runs the loops.
 *
 * "Answering" means a 200 from the daemon's `/health` on the loopback port
 * whose body carries both the ops service identity and the ops daemon's host
 * name. Anything else (nothing listening, a timeout, another program on the
 * port, the cockpit's own body) reads as "no ops daemon", and the cockpit
 * goes on hosting.
 */
import { OPS_SERVICE_NAME } from "./ops-loop-host";

/**
 * The ops daemon's loopback port. One above the MCP daemon's 48765. Mirrored
 * by `OPS_PORT` in `cockpit-tray/src-tauri/src/supervisor/registry.rs`, which
 * is what the tray probes; the two must stay equal.
 */
export const OPS_LOCAL_DAEMON_PORT = 48766;

/** The `host` value in the ops daemon's health body. */
export const OPS_DAEMON_HOST_NAME = "minsky-ops-daemon";

/** The ops daemon answers on loopback in well under this; a slower answer is treated as none. */
export const OPS_DAEMON_PROBE_TIMEOUT_MS = 1_500;

/**
 * How long a forwarded body stays servable after the probe that fetched it.
 * A failed probe drops the body at once; this bound covers a host that has
 * stopped probing (its scheduler stalled), so a body three due checks old is
 * never served as current.
 */
export const FORWARDED_BODY_MAX_AGE_MS = 180_000;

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
  /** The host's `standDown` check: true while an ops daemon answers. */
  standDown(): Promise<boolean>;
  /** The ops daemon's last health body, while it is recent enough to serve. */
  forwardedBody(nowMs: number): OpsDaemonHealthBody | null;
}

export function createOpsDaemonHandover(
  probe: () => Promise<OpsDaemonHealthBody | null> = () => probeOpsDaemon(),
  now: () => number = Date.now
): OpsDaemonHandover {
  let last: { body: OpsDaemonHealthBody; atMs: number } | null = null;
  return {
    async standDown() {
      const body = await probe();
      last = body === null ? null : { body, atMs: now() };
      return body !== null;
    },
    forwardedBody(nowMs) {
      if (last === null || nowMs - last.atMs > FORWARDED_BODY_MAX_AGE_MS) return null;
      return last.body;
    },
  };
}

// epoch-exempt: holds a parsed health body and a timestamp, no provider-derived handle.
let activeHandover: OpsDaemonHandover | null = null;

/** The handover the cockpit daemon's host uses. One per process. */
export function getOpsDaemonHandover(): OpsDaemonHandover {
  activeHandover ??= createOpsDaemonHandover();
  return activeHandover;
}

/** The ops daemon's body to serve from `/api/ops/health`, or null when the cockpit hosts the loops. */
export function getForwardedOpsDaemonBody(nowMs: number): OpsDaemonHealthBody | null {
  return activeHandover?.forwardedBody(nowMs) ?? null;
}
