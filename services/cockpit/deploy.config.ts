/**
 * Deployment-target declaration for the cockpit.
 *
 * # Current target: local (since 2026-12-15, mt#5485)
 *
 * The cockpit in use is the tray-supervised daemon on the principal's Mac,
 * listening on 127.0.0.1:3737 (`src/cockpit/launchd.ts` `DEFAULT_DAEMON_PORT`).
 * The hosted Railway preview is gone: its URL answers 404 and
 * `cockpit-preview.yml` is disabled. A merged change is live once the daemon
 * runs from a commit that contains it. `/api/health` reports `commit` and
 * `processStartedAtMs`, which is what `deployment_wait-for-latest` reads for a
 * `local` target.
 *
 * The daemon does not restart itself on a checkout update, so no `selfRestart`
 * is declared: the tools tell the reader to restart it with `startCommand`.
 *
 * The Railway block below is kept, unread, and the health URL is chosen by
 * platform, so moving back is a change of `PLATFORM` alone.
 *
 * See docs/deployment-platforms.md for the full design.
 *
 * # Railway history
 *
 * The `cockpit-preview` Railway service (mt#2096, IDs filled in mt#2401). It
 * was deployed ONLY by `.github/workflows/cockpit-preview.yml` (`railway up
 * --service cockpit-preview`), never from pushes to main, so it carries no
 * `source` binding (mt#3996; mirrors `infra/index.ts` cockpitService). The
 * canonical IaC source is `infra/index.ts`.
 */

import { defineDeployment } from "@minsky/shared/deployment-config";

const PLATFORM = "local" as const;

/** The daemon's fixed port. Loopback only; it is not tunnelled. */
const LOCAL_DAEMON_PORT = 3737;
const LOCAL_ORIGIN = `http://127.0.0.1:${LOCAL_DAEMON_PORT}`;

/**
 * Source of truth for the service's health URL (mt#1302) — do not hardcode it
 * elsewhere. One per platform, so switching `PLATFORM` switches the URL too.
 * The cockpit exposes /api/health, not /health.
 */
const HEALTH_URLS = {
  local: `${LOCAL_ORIGIN}/api/health`,
  railway: "https://cockpit-preview-production.up.railway.app/api/health",
} as const;

export default defineDeployment({
  platform: PLATFORM,
  healthUrl: HEALTH_URLS[PLATFORM],
  local: {
    startCommand: "the cockpit daemon's Restart item in the tray menu",
    workingDirectory: ".",
    port: LOCAL_DAEMON_PORT,
    publicUrl: LOCAL_ORIGIN,
    trayDaemon: "cockpit",
  },
  railway: {
    projectId: "62db6727-ed10-415e-afc5-7188c9983c81",
    environmentId: "cc3d2bc3-13cc-4061-9633-cd58f48dc3fe",
    serviceId: "83273eef-b451-42af-b3e4-7e1c42b8bb50",
    build: {
      builder: "RAILPACK",
      dockerfilePath: "services/cockpit/Dockerfile",
    },
  },
});
