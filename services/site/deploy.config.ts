/**
 * Deployment-target declaration for the `minsky-site` marketing service.
 *
 * Currently declared not deployed (see below). Railway IDs
 * are inlined here — the canonical IaC source is now `infra/index.ts`
 * (Pulumi with TF bridge, mt#2110).
 *
 * See docs/deployment-platforms.md for the full design.
 */

import { defineDeployment } from "@minsky/shared/deployment-config";

export default defineDeployment({
  // Not deployed (mt#5485): the Railway app answers 404 and nothing else serves
  // the site. To bring it back, set `platform: "railway"`, drop `reason`, and
  // restore `healthUrl: "https://minsky-site-production.up.railway.app/health"`
  // (the Railway block below is kept, unread, for that).
  platform: "not-deployed",
  reason:
    "the marketing site is offline; its Railway app (minsky-site-production) answers 404 and " +
    "nothing else serves it",
  railway: {
    projectId: "825920d3-fb22-4163-a50d-0e04fc724774",
    environmentId: "bd90461e-dacf-487c-8594-b50849ade1f0",
    serviceId: "bb4d7cb4-e929-4ab6-83e2-d19cd34f6805",
    source: {
      repo: "edobry/minsky",
      branch: "main",
      rootDirectory: "services/site",
    },
    build: {
      builder: "NIXPACKS",
    },
  },
});
