/**
 * Deployment-target declaration for the PR reviewer (`minsky-reviewer[bot]`).
 *
 * # Current target: local (since 2026-12-15, mt#5248 / mt#5327)
 *
 * The live reviewer runs on the principal's Mac, supervised by the cockpit tray
 * app as its "Reviewer daemon" entry (mt#5352; a launchd job before that). The
 * tray runs `scripts/local-start.ts` from this directory and respawns it whenever
 * the process exits. The reviewer is
 * published through Tailscale Funnel, and the GitHub App's webhook points at that
 * Funnel host. A merged reviewer change is live only once that process restarts
 * from a checkout containing it; `deployment_wait-for-latest` reports exactly that
 * for a `local` target.
 *
 * The reviewer restarts itself (`src/staleness-exit.ts`): once the checkout's
 * HEAD has moved and the commits in between touch the reviewer's deploy surface
 * (the files the post-merge check attributes to this service), it waits until no
 * review is in flight and exits, and the tray respawns it. So after a merge the
 * usual step is to update the local checkout, which `selfRestart` below declares.
 *
 * `startCommand` is the manual fallback, and it is the tray's Restart, not
 * `local-start.ts`: that restart waits for in-flight reviews before stopping the
 * process. Starting a second copy by hand while the tray supervises it collides
 * on port 3000. See the README's "Running it under the tray app" section.
 *
 * The Railway block below is kept, unread, and the health URL is chosen by
 * platform, so moving back is a change of `PLATFORM` alone (plus re-enabling
 * `.github/workflows/deploy-reviewer.yml`, disabled while the target is local).
 *
 * # Consumer (how this file is found)
 *
 * `packages/domain/src/deployment/service-resolver.ts` (`loadDeploymentConfig`)
 * resolves a service name into a config path purely by convention:
 *
 *     resolve(projectRoot, "services", service, "deploy.config.ts")
 *
 * See docs/deployment-platforms.md for the full design.
 *
 * # Railway history (mt#3117)
 *
 * On Railway this is an image-source service: the deploy workflow builds,
 * smoke-tests, migrates and pushes the image, then redeploys explicitly.
 * Railway's native repo trigger and `railway.json` are retired (mt#2472:
 * Railway rejects `config_path` alongside `source_image`). The canonical IaC
 * for the Railway service is `infra/index.ts`'s `reviewerService`.
 */

import { defineDeployment } from "@minsky/shared/deployment-config";

const PLATFORM = "local" as const;

const LOCAL_PUBLIC_URL = "https://linkslate.tail34407.ts.net";

/**
 * Source of truth for the reviewer's health URL (mt#1302) — do not hardcode it
 * elsewhere. One per platform, so switching `PLATFORM` switches the URL too.
 */
const HEALTH_URLS = {
  local: `${LOCAL_PUBLIC_URL}/health`,
  railway: "https://minsky-reviewer-webhook-production.up.railway.app/health",
} as const;

export default defineDeployment({
  platform: PLATFORM,
  healthUrl: HEALTH_URLS[PLATFORM],
  local: {
    startCommand: "the tray menu's Reviewer daemon → Restart",
    workingDirectory: "services/reviewer",
    port: 3000,
    publicUrl: LOCAL_PUBLIC_URL,
    trayDaemon: "reviewer",
    selfRestart: {
      how:
        "it checks the checkout once a minute and, when the new commits touch its deploy " +
        "surface, exits as soon as no review is in flight; the tray respawns it",
      expectWithinSeconds: 120,
    },
  },
  railway: {
    projectId: "41e5ee9c-49e6-44ff-9bfe-7f03d0e94d4b",
    environmentId: "b3ea3f5d-8560-40ea-8824-17fe3ca0b32a",
    serviceId: "3913e8a4-81ab-465a-aad8-b76b5e3f66ed",
    source: {
      image: "ghcr.io/edobry/minsky-reviewer:latest",
    },
  },
});
