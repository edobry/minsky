/**
 * Deployment-target declaration for the PR reviewer (`minsky-reviewer[bot]`).
 *
 * # Current target: local, in the Minikube cluster (since 2026-12-22, mt#5984)
 *
 * The live reviewer runs on the principal's Mac, in the local Minikube cluster,
 * and answers on 127.0.0.1:51284. It is published through Tailscale Funnel, and
 * the GitHub App's webhook points at that Funnel host.
 *
 * A merge does not reach it by itself. GitHub builds an image after the merge,
 * and only `deploy/minikube/deploy.ts --service reviewer` brings an image into
 * the cluster (`deploy/minikube/DEPLOY.md`). The Local production chat runs it,
 * until mt#6013 decides what does so by itself. So there is no `selfRestart`
 * here: `deployment_wait-for-latest` answers at once that the deploy is
 * pending, and succeeds once the running image contains the merge.
 *
 * `rollout` is what the hint after a merge and that error print: the command,
 * and who runs it. There is no `trayDaemon`: the tray app's restart records are
 * not about the cluster.
 *
 * The native reviewer under the tray app is the way back until 2027-01-05
 * (`deploy/minikube/MOVE.md`). Going back to it also means restoring its
 * declaration here (port 3000, `trayDaemon`, `selfRestart`).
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
    startCommand: "bun deploy.ts --service reviewer",
    workingDirectory: "deploy/minikube",
    port: 51284,
    publicUrl: LOCAL_PUBLIC_URL,
    rollout: {
      command: "deploy/minikube/deploy.ts --service reviewer",
      runBy: "the Local production chat (until mt#6013; options in deploy/minikube/DEPLOY.md)",
      imageFiles: ["services/reviewer/Dockerfile", ".dockerignore"],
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
