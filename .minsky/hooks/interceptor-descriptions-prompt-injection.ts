// Descriptions of message-hook injectors that no longer fit in `interceptor-descriptions.ts`
// (mt#7045): one more entry put it over the 1500-line `max-lines` ceiling. The seam is the
// guard family of `registry-prompt-injection-guards.ts`; a new injector is described here.
//
// @see .minsky/hooks/interceptor-descriptions.ts — the store this feeds

import type { InterceptorDescription } from "./interceptor-descriptions";
import { hook } from "./interceptor-provenance-paths";

/** Spread into `INTERCEPTOR_DESCRIPTIONS` by the main module, so there is still one map. */
export const PROMPT_INJECTION_DESCRIPTIONS: readonly (readonly [string, InterceptorDescription])[] =
  [
    [
      "cloud-reconnect",
      {
        description:
          "In a Claude cloud session, asks Claude to fetch a network key when the person's message arrives on a machine that is not connected to live Minsky.",
        failureClasses: ["stale-context"],
        provenance: [hook("cloud-reconnect")],
        stratum: "registry",
      },
    ],
  ];
