/**
 * Deployment-target declaration for the `minsky-mcp` service.
 *
 * # Current target: local (since 2026-12-15, mt#5248 / mt#5336)
 *
 * The live MCP server is the shared local daemon on the principal's Mac
 * (ADR-038), listening on 127.0.0.1:48765. The hosted Railway app is gone:
 * its URL answers 404 "Application not found". A merged change is live once
 * the daemon runs from a commit that contains it, and `/health` reports the
 * commit and start time the daemon booted with, which is what
 * `deployment_wait-for-latest` reads for a `local` target.
 *
 * The daemon restarts itself when the checkout's HEAD moves AND a file the
 * server loads changed (`src/mcp/staleness-detector.ts`). So after a merge the
 * usual step is to update the local checkout, which `selfRestart` below
 * declares; `minsky mcp restart --execute` forces it.
 *
 * The Railway block below is kept, unread, and the health URL is chosen by
 * platform, so moving back is a change of `PLATFORM` alone.
 *
 * See docs/deployment-platforms.md for the full design.
 *
 * # Railway history
 *
 * Image-based deploy of `ghcr.io/edobry/minsky:latest` (mt#2107). The
 * canonical IaC source for the Railway service is `infra/index.ts` (mt#2110).
 */

import { defineDeployment } from "@minsky/shared/deployment-config";

const PLATFORM = "local" as const;

/** ADR-038's fixed daemon port. The daemon is not tunnelled, so this is loopback only. */
const LOCAL_DAEMON_PORT = 48765;
const LOCAL_ORIGIN = `http://127.0.0.1:${LOCAL_DAEMON_PORT}`;

/**
 * Source of truth for the service's health URL (mt#1302) — do not hardcode it
 * elsewhere. One per platform, so switching `PLATFORM` switches the URL too.
 */
const HEALTH_URLS = {
  local: `${LOCAL_ORIGIN}/health`,
  railway: "https://minsky-mcp-production.up.railway.app/health",
} as const;

export default defineDeployment({
  platform: PLATFORM,
  healthUrl: HEALTH_URLS[PLATFORM],
  local: {
    startCommand: "minsky mcp restart --execute",
    workingDirectory: ".",
    port: LOCAL_DAEMON_PORT,
    publicUrl: LOCAL_ORIGIN,
    trayDaemon: "mcp",
    selfRestart: {
      how:
        "on a tool call after the checkout's HEAD has moved and a file the server loads changed " +
        "(checked at most once a minute), it exits as soon as no call is running, and the tray " +
        "respawns it. While calls keep running it serves on from the old code, usually for at most " +
        "31 minutes, or up to 61 minutes for longer calls. Check `restartWait` on its health " +
        "endpoint for the elapsed time and limit",
      expectWithinSeconds: 120,
    },
  },
  railway: {
    projectId: "0e054318-7e19-4489-8e1e-de787965161d",
    environmentId: "0289b171-1514-4540-ac93-19b30da3e2c0",
    serviceId: "a7c5195f-55de-472a-87e4-34e921a15171",
    source: {
      image: "ghcr.io/edobry/minsky:latest",
    },
  },
});
