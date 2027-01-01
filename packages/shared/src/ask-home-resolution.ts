/**
 * Where the operator should act on an Ask before answering — as set by the
 * author at creation (metadata), not inferred from free-text wording.
 *
 * Cockpit Home uses this to choose a primary action label (`Check workspace
 * first` vs the ordinary reply control) without guessing from parentage or
 * evidence citations alone.
 */

export const ASK_HOME_RESOLUTION_PATH_KEY = "homeResolutionPath";

export type AskHomeResolutionPath = "inline" | "workspace";

/** Structured path from metadata, or `unknown` when the record does not say. */
export function readAskHomeResolutionPath(metadata: unknown): AskHomeResolutionPath | "unknown" {
  if (typeof metadata !== "object" || metadata === null) return "unknown";
  const value = (metadata as Record<string, unknown>)[ASK_HOME_RESOLUTION_PATH_KEY];
  if (value === "inline" || value === "workspace") return value;
  return "unknown";
}
