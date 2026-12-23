/**
 * Fire-log vocabulary (mt#3586) — the string unions and ceiling constant that
 * the hooks tree (`.minsky/hooks/`), the pre-commit fire-log (`src/hooks/`),
 * and the calibration modules (`src/domain/calibration/`) all name.
 *
 * Defined once here so a change to the vocabulary is a type error at every
 * consumer rather than silent drift between structural duplicates.
 *
 * `.minsky/hooks/types.ts` deliberately keeps its own copy of
 * {@link PREFERENCE_OVERRIDE_MAX_MULTIPLE}: it is in the vendorable
 * self-containment closure and may import only node stdlib. Equality is held
 * by `.minsky/hooks/preference-override-multiple-agreement.test.ts`.
 */

/** The fire-log schema's tri-state decision axis: what a guard did with the action. */
export type FireDecision = "allow" | "warn" | "deny";

/**
 * How an overridden fire was classified: `authorized_exception` (a registered
 * escape hatch or grant), `unclassified` (an override env var not in the
 * registry), `contested` (overridden through no documented channel).
 */
export type OverrideClassification = "authorized_exception" | "unclassified" | "contested";

/**
 * Who may tune a guard's threshold: `invariant` (never), `preference`
 * (locally, within {@link PREFERENCE_OVERRIDE_MAX_MULTIPLE}), `advisory`
 * (record-only guard, nothing to tune).
 */
export type TuningOwnership = "invariant" | "preference" | "advisory";

/**
 * Ceiling on a local override of a `preference` threshold, as a multiple of
 * the shipped default. A local override is a tune, not an off switch; an
 * auto-proposal must not reach past what a human may set via env var.
 */
export const PREFERENCE_OVERRIDE_MAX_MULTIPLE = 10;
