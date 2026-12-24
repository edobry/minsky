// Descriptions of command-string registry guards that no longer fit in
// `interceptor-descriptions.ts`, which is at the `max-lines` ceiling (mt#6354).
//
// The seam is the guard family of `registry-command-string-guards.ts`: the older
// ones are still in the main file, and a new one is described here.
//
// @see .minsky/hooks/interceptor-descriptions.ts — the store this feeds

import type { InterceptorDescription } from "./interceptor-descriptions";
import { HOOK_FILES_RULE, hook } from "./interceptor-provenance-paths";

/**
 * Spread into `INTERCEPTOR_DESCRIPTIONS` by the main module, so there is still exactly one
 * map and one lookup for every consumer.
 */
export const COMMAND_STRING_DESCRIPTIONS: readonly (readonly [string, InterceptorDescription])[] = [
  [
    "block-live-cluster-deletion",
    {
      description:
        "Denies a command that would delete the live local cluster or its data: `minikube delete` without another profile named, removing or stopping its containers and volumes, the backup's containers and compose project, the old database containers, and the docker prunes.",
      // No data-loss class exists; the live database is the durable record at stake.
      failureClasses: ["corrupt-record"],
      provenance: [hook("block-live-cluster-deletion"), HOOK_FILES_RULE],
      stratum: "registry",
    },
  ],
];
