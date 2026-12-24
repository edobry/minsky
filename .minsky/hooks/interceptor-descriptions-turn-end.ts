// Descriptions of turn-end (`Stop`) registry guards that no longer fit in
// `interceptor-descriptions.ts` — mt#6323.
//
// A SEPARATE MODULE for the same reason as `interceptor-descriptions-settings.ts`: one more
// entry put the main file at 1510 `max-lines`-counted lines against a ceiling of 1500. The
// seam is the guard family of `registry-turn-end-guards.ts`: its two state-keyed checks are
// here, the older scans are still in the main file, and a new turn-end guard is described here.
//
// @see .minsky/hooks/interceptor-descriptions.ts — the store this feeds

import type { InterceptorDescription } from "./interceptor-descriptions";
import { HOOK_OBSERVERS_RULE, hook } from "./interceptor-provenance-paths";

/**
 * Spread into `INTERCEPTOR_DESCRIPTIONS` by the main module, so there is still exactly one
 * map and one lookup for every consumer.
 */
export const TURN_END_DESCRIPTIONS: readonly (readonly [string, InterceptorDescription])[] = [
  [
    "turn-end-own-work-check",
    {
      description:
        "Records a chat that stops with nothing running while it owns startable tasks, or that leaves the principal a question with no ask filed. Log-only.",
      failureClasses: ["lost-signal"],
      provenance: [hook("turn-end-own-work-check"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "turn-end-unwaited-ask-check",
    {
      description:
        "Holds the turn once when a chat stops while an ask it filed is open with the operator and no background wait for it runs, and names the command to start. For an ask without a usable receipt it names a wait whose answer cannot be claimed. Keyed on the ask table and the Stop input.",
      failureClasses: ["lost-signal"],
      provenance: [hook("turn-end-unwaited-ask-check"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
];
