// Descriptions of turn-end (`Stop`) guards and health records that no longer fit in
// `interceptor-descriptions.ts` — mt#6323.
//
// A SEPARATE MODULE for the same reason as `interceptor-descriptions-settings.ts`: one more
// entry put the main file at 1510 `max-lines`-counted lines against a ceiling of 1500. The
// seam is the guard family of `registry-turn-end-guards.ts`: its two state-keyed checks are
// here, the older scans are still in the main file, and a new turn-end guard is described here.
//
// @see .minsky/hooks/interceptor-descriptions.ts — the store this feeds

import type { InterceptorDescription } from "./interceptor-descriptions";
import { HOOK_OBSERVERS_RULE, KNOWN_NAMES, hook } from "./interceptor-provenance-paths";

const STAGE_HEALTH_NOTE =
  "UserPromptSubmit scans the prior assistant turn and Stop scans the completed turn. " +
  "The separate current-prompt correction check emits neither label. " +
  "Failed dependencies send skips to guard-health. Clean runs write a RetrospectiveTriggerScan " +
  "fire-log row that clears the stage’s failure streak.";

/**
 * Spread into `INTERCEPTOR_DESCRIPTIONS` by the main module, so there is still exactly one
 * map and one lookup for every consumer.
 */
export const TURN_END_DESCRIPTIONS: readonly (readonly [string, InterceptorDescription])[] = [
  [
    "handed-back-work-check",
    {
      description:
        "Holds the turn once when the closing message gives the person a step to carry out, or answers their question with something nobody checked, and asks whether the step is needed. At most one hold between two typed messages.",
      failureClasses: ["lost-signal"],
      provenance: [hook("handed-back-work-check"), HOOK_OBSERVERS_RULE],
      stratum: "registry",
    },
  ],
  [
    "retrospective-trigger-confirm",
    {
      description:
        "Tracks provider health during assistant-turn confirmation of retrospective triggers (Rung 3).",
      failureClasses: ["blind-enforcement"],
      provenance: [hook("retrospective-trigger-scanner")],
      note: STAGE_HEALTH_NOTE,
      stratum: "standalone",
      subject: "system",
    },
  ],
  [
    "retrospective-trigger-nomination",
    {
      description:
        "Tracks provider health during assistant-turn nomination of retrospective triggers (Rung 2).",
      failureClasses: ["blind-enforcement"],
      provenance: [hook("retrospective-trigger-scanner")],
      note: STAGE_HEALTH_NOTE,
      stratum: "standalone",
      subject: "system",
    },
  ],
  [
    "stop-at-decision-scan",
    {
      description:
        "Retired Stop detector that recorded evidence added to another open task without a follow-up action or a recognized recommendation in the closing message.",
      failureClasses: ["lost-signal"],
      provenance: [KNOWN_NAMES, hook("registry-turn-end-guards")],
      provenanceStatus: "declaration-only",
      stratum: "retired",
      note: "No source module exists. Commit fbf4c3e95 retired this record-only detector on 2026-09-04 because the phrase check repeatedly missed recommendations.",
    },
  ],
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
