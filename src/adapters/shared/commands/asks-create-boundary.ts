/**
 * `asks.create` parameter-boundary checks that do not need the command registry.
 */
import { ValidationError } from "@minsky/domain/errors/index";
import { validateOperatorPresentationMetadataField } from "./asks-edit";

/**
 * Cross-field coherence validation for `asks.create` MCP params.
 *
 * `windowKey` only ever meant anything alongside `serviceStrategy='scheduled'`.
 * Passing it with an *explicitly* non-scheduled strategy is a caller error caught
 * at the parameter boundary — not silently ignored later.
 *
 * When `serviceStrategy` is *absent*, the validation passes. This used to be
 * justified by the per-kind defaults: `direction.decide` resolved to `scheduled`,
 * so a caller could omit the strategy and still name a window. **No default
 * resolves to `scheduled` any more** (mt#4421), and since mt#4427 the router
 * reads neither field — both are stored on the row and ignored. The absent-
 * strategy acceptance is kept as-is rather than tightened: it is a legacy
 * acceptance of a value that now does nothing, and turning it into a rejection
 * would break callers for no behavioral gain.
 *
 * Only when `serviceStrategy` is *explicitly* set to a non-scheduled value does a
 * `windowKey` become incoherent: the caller has explicitly chosen a strategy that
 * doesn't use windows, yet is also specifying a window.
 *
 * Exported for direct testing without requiring the full command factory setup.
 * The `asks.create` command's `validate` hook delegates to this function.
 *
 * @throws {ValidationError} when `windowKey` is set AND `serviceStrategy` is explicitly non-scheduled
 */
export function validateAsksCreateParams(params: {
  windowKey?: string;
  serviceStrategy?: "asap" | "scheduled" | "deadline-bound";
  metadata?: Record<string, unknown>;
}): void {
  if (
    params.windowKey !== undefined &&
    params.serviceStrategy !== undefined &&
    params.serviceStrategy !== "scheduled"
  ) {
    throw new ValidationError(
      `windowKey is only valid when serviceStrategy='scheduled'. You explicitly set serviceStrategy='${params.serviceStrategy}' but also provided windowKey. ` +
        "Either drop windowKey or set serviceStrategy='scheduled'. Note that neither field affects " +
        "routing any more (mt#4427) — both are stored on the ask and ignored."
    );
  }
  validateOperatorPresentationMetadataField(params.metadata);
}
