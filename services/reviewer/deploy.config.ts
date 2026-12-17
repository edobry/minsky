/**
 * Deployment-target declaration for the PR reviewer (`minsky-reviewer[bot]`).
 *
 * # Current target: local (since 2026-12-15, mt#5248 / mt#5327)
 *
 * The live reviewer runs on the principal's Mac, as the launchd job
 * `local.minsky.reviewer`. The job runs `scripts/local-start.ts` from this
 * directory, and launchd restarts it whenever the process exits. The reviewer is
 * published through Tailscale Funnel, and the GitHub App's webhook points at that
 * Funnel host. A merged reviewer change is live only once that process restarts
 * from a checkout containing it; `deployment_wait-for-latest` reports exactly that
 * for a `local` target.
 *
 * `startCommand` is therefore the launchd restart, not `local-start.ts`. Starting a
 * second copy by hand while the job is loaded collides with launchd's own restart
 * on port 3000. See the README's "Local development" section for the full setup,
 * including how to recreate the job, which does not survive a reboot or logout.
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
    startCommand: "launchctl kickstart -k gui/$(id -u)/local.minsky.reviewer",
    workingDirectory: "services/reviewer",
    port: 3000,
    publicUrl: LOCAL_PUBLIC_URL,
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
