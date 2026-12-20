/**
 * Health of the minsky-ops loops this daemon hosts (mt#5490).
 *
 *   GET /api/ops/health: every registered loop, whether it is switched on,
 *                         and when it last ran.
 *
 * The body has the fields `minsky ops start` serves on its own `/health`
 * (`service: "minsky-ops"` and `loops[]`), so a reader written against the
 * hosted ops service reads this one unchanged. It also carries `commit`, `pid`
 * and `processStartedAtMs`, which is what the local deployment adapter reads
 * to tell which build is running; those name the cockpit daemon, the process
 * the loops run in.
 *
 * While an ops daemon (`minsky ops start --local-daemon`) is answering, this
 * daemon runs no loop, and the route answers with the ops daemon's own health
 * body as last probed: `host`, `commit`, `pid` and `processStartedAtMs` then
 * name that process (`../ops-daemon-handover.ts`).
 *
 * 503 with `status: "not-started"` when this process hosts no loops, so a
 * probe cannot mistake a daemon that never started them for a healthy one.
 *
 * GET-only and unauthenticated like `/api/health` and `/api/sweeps`; the body
 * holds names, cadences, counts and timestamps, and no error text.
 */
import type express from "express";
import { getForwardedOpsDaemonBody } from "../ops-daemon-handover";
import { getHostedOpsLoopHealth, OPS_SERVICE_NAME, type OpsLoopHealth } from "../ops-loop-host";
import { getSchemaReadiness } from "../schema-readiness";
import { getGitCommit, getProcessStartedAtMs } from "./health";

export interface OpsHealthBody {
  service: typeof OPS_SERVICE_NAME;
  status: "ok" | "not-started";
  /** The process the loops run in. */
  host: "minsky-cockpit";
  timestamp: string;
  commit: string;
  pid: number;
  processStartedAtMs: number;
  schema: ReturnType<typeof getSchemaReadiness>;
  loops: OpsLoopHealth[];
}

export function buildOpsHealthBody(loops: OpsLoopHealth[] | null, nowMs: number): OpsHealthBody {
  return {
    service: OPS_SERVICE_NAME,
    status: loops === null ? "not-started" : "ok",
    host: "minsky-cockpit",
    timestamp: new Date(nowMs).toISOString(),
    commit: getGitCommit(),
    pid: process.pid,
    processStartedAtMs: getProcessStartedAtMs(),
    schema: getSchemaReadiness(),
    loops: loops ?? [],
  };
}

export function mountOpsRoutes(
  app: express.Express,
  /** The ops daemon's last probed body, or null while this daemon hosts the loops. */
  forwardedBody: (nowMs: number) => Record<string, unknown> | null = getForwardedOpsDaemonBody
): void {
  app.get("/api/ops/health", (_req, res) => {
    const nowMs = Date.now();
    const forwarded = forwardedBody(nowMs);
    if (forwarded !== null) {
      res.status(200).json(forwarded);
      return;
    }
    const body = buildOpsHealthBody(getHostedOpsLoopHealth(), nowMs);
    res.status(body.status === "ok" ? 200 : 503).json(body);
  });
}
