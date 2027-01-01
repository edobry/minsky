// Descriptions of pre-commit steps that no longer fit in `interceptor-descriptions.ts`
// (mt#7168): one more entry put it over the 1500-line `max-lines` ceiling. New pre-commit
// step descriptions live here and are spread into `INTERCEPTOR_DESCRIPTIONS`.
//
// @see .minsky/hooks/interceptor-descriptions.ts — the store this feeds

import type { InterceptorDescription } from "./interceptor-descriptions";
import { PRECOMMIT } from "./interceptor-provenance-paths";

/** Spread into `INTERCEPTOR_DESCRIPTIONS` by the main module, so there is still one map. */
export const PRECOMMIT_EXTRA_DESCRIPTIONS: readonly (readonly [string, InterceptorDescription])[] =
  [
    [
      "temporary-mechanism-check",
      {
        description:
          "Warn-only pre-commit step that reports newly added code comments calling a mechanism temporary without naming both a retiring task ID and an escalation limit (count or time window). Logs decision=warn and never blocks.",
        failureClasses: ["stale-context"],
        provenance: [PRECOMMIT, "src/hooks/temporary-mechanism-detector.ts"],
        stratum: "precommit",
      },
    ],
  ];
