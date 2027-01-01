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

/** `asks.create` / `asks.edit` parameter name; stored under {@link ASK_HOME_RESOLUTION_PATH_KEY}. */
export const HOME_RESOLUTION_PATH_PARAM = ASK_HOME_RESOLUTION_PATH_KEY;

export const HOME_RESOLUTION_PATH_PARAM_DESCRIPTION =
  "Tells Cockpit Home how to label the primary action on /. Use 'workspace' when the " +
  "operator should inspect a cited or parent workspace before answering; use 'inline' when " +
  "the ask can be answered on the Ask page without visiting another workspace. Omit when " +
  "unknown. 'workspace' requires parentSessionId or a session in contextRefs so Home can " +
  "offer a destination.";

/** True when the Ask names a session Home can open. */
export function askHasWorkspaceDestination(input: {
  parentSessionId?: string | null;
  contextRefs?: Array<{ kind?: string; ref?: string }> | null;
}): boolean {
  if (typeof input.parentSessionId === "string" && input.parentSessionId.trim()) return true;
  if (!Array.isArray(input.contextRefs)) return false;
  return input.contextRefs.some(
    (item) => item?.kind === "session" && typeof item.ref === "string" && item.ref.trim()
  );
}

/** Stamp metadata on the stored ask row when the filing surface supplies a path. */
export function withHomeResolutionMetadata(
  metadata: Record<string, unknown> | undefined,
  path: AskHomeResolutionPath | undefined
): Record<string, unknown> | undefined {
  if (path !== "inline" && path !== "workspace") return metadata;
  return { ...(metadata ?? {}), [ASK_HOME_RESOLUTION_PATH_KEY]: path };
}
